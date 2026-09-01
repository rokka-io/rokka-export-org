# CLAUDE.md

Guidance for Claude Code when working in this repository.

## What this is

A single-purpose CLI: download every source image of a rokka organization into a
local directory, restartably. Plain CommonJS, Node 22+, one runtime dependency
(`rokka`). Conventions follow `../rokka-js-keys-overview`: thin `bin/`, logic in
`src/`, `parseArgs` from `node:util`, no CLI framework, no dotenv (Node's
`--env-file` instead), hand-rolled `pLimit`.

```bash
npm test                              # unit + e2e, no network, no credentials
MOCK_COUNT=1200 node test/e2e.test.js # e2e at a larger scale
node test/mock-rokka.js 8099          # run the mock API on its own
```

## Six things that will silently break an export

These are the reason this is not a 40-line loop. All six are verified in the
rokka source or against the live API; do not "simplify" them away.

### 1. `sourceimages.download()` corrupts binaries — use `downloadAsBuffer()`

`rokka-js/src/apis/sourceimages.ts:349` passes `fallBackToText: true`, so
`getResponseBody()` returns `response.text()` — a UTF-8-decoded **string** — for
a `200 image/jpeg`. Its declared `ReadableStream` return type is wrong. The bug
survives rokka.js's own test suite only because the fixture image is an SVG.

`downloadAsBuffer()` (`:370`) has no such flag and returns a real `Buffer`.
`--verify=hash` is the check that catches this class of corruption.

### 2. The API's default sort silently loses rows when paging

Cursor pagination is Elasticsearch `search_after`
(`rokka-api/src/App/Infrastructure/ElasticSearchHandler.php:515-527`), which is
*strictly after* the last hit's sort tuple. `buildSearchSort()` emits only the
fields you ask for, and rokka indexes `created` at **whole-second** resolution.
So the API default of a single-field `created desc` drops every row that shares
a page-boundary second — and a bulk upload writes hundreds of images per second.

Hence `SORT = 'created asc,hash asc'` in `src/crawl.js`. `hash` is a keyword
field and unique per organization, which makes the tuple unique. It is
deliberately **not** a CLI flag: exposing it invites silent data loss.

Ascending, not descending, also because images uploaded *during* a crawl then
append at the tail instead of shifting the window, and because it keeps
filename allocation stable in `--naming=name` mode.

### 3. `links.next` is present even on the last page

In cursor mode the API reports `offset: 0`, so `getNextAndPrevUrl()`'s
`$diff = $total - ($limit + 0)` stays positive forever. **Terminate on an empty
`items` array**, never on the absence of `links.next`.

Related: `body.cursor` only appears once `total >= 10000` *or* you are already
paging by cursor (`SearchController.php:186`). So the loop starts with a numeric
offset and switches to the cursor the moment one shows up. Both branches are
covered by e2e tests (`MOCK_FORCE_CURSOR=1` exercises the cursor branch with a
small dataset).

### 4. `image.name` is hostile input

`PUT /sourceimages/{org}/{hash}/name` accepts any string with no validation, so
a name can be `../../etc/passwd`, contain newlines or quotes, be 4000 characters
or be empty. Only the *upload* paths basename it. Everything goes through
`sanitize()` in `src/naming.js`, and `writeAtomic()` re-checks containment
against the output directory as defence in depth.

### 5. APFS is case- AND normalization-insensitive

macOS's default volume folds both case and Unicode normalization while
preserving them. `Bag.jpg` and `bag.jpg` are **one file**; so are NFC and NFD
spellings of `Ärmel.jpg`. A `Map` keyed on the raw string sees two keys, happily
allocates both, and the second `rename()` silently overwrites the first — the
manifest then claims two files exist and a size check passes on both.

**Every uniqueness decision goes through `fsKey()`** (NFC + lowercase), never
the raw name. Applied on Linux too, so a manifest round-trips between platforms.

The default `--naming=name-hash` sidesteps this entirely: `short_hash` is unique
per organization (`SourceImageRepository::getShortestHash()` extends the prefix
until it is), so appending it unconditionally makes the filename a pure function
of the image. `--naming=name` still needs the allocator, hence `createAllocator`.

### 6. Metadata goes stale without the binary changing

`PUT /sourceimages/{org}/{hash}/meta/user` rewrites `user_metadata` and touches
nothing else: `binary_hash`, `size` and the bytes on disk all stay valid. So
**no `--verify` mode can see a metadata edit** — `size` and `hash` both check
the binary, and both correctly conclude the image is fine.

Hence the sidecar carries its own fingerprint (`metaFingerprint` in
`src/metadata.js`, recorded per entry in the manifest) and `decideMetadata()` is
a *separate* decision from `decide()`. An image can be skipped for its binary
and rewritten for its metadata in the same run; that is the `metaOnly` list in
`processPage()`.

The fingerprint covers the whole image record, not just the three metadata
blocks — a rename, a `protected` flip or a re-detected `entropy` are equally
invisible to a byte check. It sorts object keys at every depth first
(`stableStringify`), because neither the API nor Elasticsearch promises a key
order and an unsorted fingerprint would rewrite every sidecar on every run.
Array order is preserved: `detection_face.data` is an ordered list.

Two more things about sidecars:

- **The list response carries all the metadata already**, so sidecars cost zero
  extra requests. It also returns fields `interface Sourceimage` in rokka.js
  does not declare — `locked`, `entropy`, `opaque`, `animated` — which is why
  `buildSidecar()` stores the item **verbatim** instead of picking known keys.
  Only `link` is stripped, so the fingerprint does not depend on the API host.
- **`<file>.json` needs its own length budget.** `deriveFilename()` budgets to
  `MAX_NAME_BYTES` (250) and the atomic write appends `.part`, so
  `<250 bytes>.json.part` is 260 and dies with `ENAMETOOLONG` on both APFS and
  ext4. `sidecarStem()` trims for it. The 4000-character-name fixture in the
  mock is what caught this; keep it.
  Sidecar names also go through the same `taken` map as images, because an
  image can genuinely be called `photo.jpg.json` — and in that fight the image
  wins and the sidecar takes the suffixed variant.

## Other gotchas found the hard way

- **Pass an agent matching the API host's protocol.** `src/client.js` picks
  `http.Agent` vs `https.Agent` from the URL. Giving node-fetch an `https.Agent`
  for an `http://` URL does not error — it **hangs**, which looks like a dead
  API rather than a config mistake. Only shows up with `--api-host` pointed at a
  local mock.
- **The client throws its response object, not an `Error`,** on any status
  >= 400 — hence `statusOf()` / `describeError()`.
- **`stream2buffer()` rejects with a bare template string,** not an `Error`, so
  `err.message` is `undefined` and there is no `statusCode`. `describeError()`
  has an explicit `typeof err === 'string'` branch for it. This is also the one
  failure rokka.js's own retry cannot see: by the time the body dies mid-transfer
  the fetch promise has already resolved. `fetchWithRetry()` in `src/download.js`
  exists for exactly that case and retries when `statusCode === null`.
- **`transport.retries` is 3, not the library default of 10,** because our own
  retry multiplies with it. At 10 × 4 attempts with backoff, one unreachable
  host stalls a single image for minutes before anything is reported.
- **`downloadAsBuffer` holds the whole original in RAM.** rokka originals can be
  100 MB+ TIFF/PSD, so concurrency 8 can peak near 1 GB; `--concurrency` is
  capped at 32. If that ever bites, the escape hatch is
  `rokka.request('sourceimages/<org>/<hash>/download')`, whose `body` is a Node
  `Readable` that can be `pipeline()`d into the `.part` file.
- **The manifest is written synchronously.** It is written from the SIGINT
  handler and from `process.on('exit')`, where nothing async runs. Keep
  `writeManifestSync` sync: tmp file in the same directory → `fsync` → `rename`.
- **A `--naming` mismatch is a hard error, never an auto-migration.** Silently
  re-downloading a 90 GB export under different filenames is the worst available
  failure mode.
- **The mock's `Content-Disposition` is sanitized** even though the real API's
  is not — Node refuses to send a header containing control characters, so the
  fixture names would crash the mock. The CLI never reads that header; it uses
  the `name` field from the list response.
