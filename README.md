# rokka-export-org

[![test](https://github.com/rokka-io/rokka-export-org/actions/workflows/test.yml/badge.svg)](https://github.com/rokka-io/rokka-export-org/actions/workflows/test.yml)

Download **every source image** of a rokka organization into a local directory,
with its **metadata** alongside it.

Built for one-off exports and backups of large organizations (tens of thousands
of images). The run is restartable: a manifest in the target directory records
what was written, so starting it again only fetches what is missing, truncated
or new.

## Setup

```bash
npm install
cp env.example .env      # put an API key with sourceimages:read in it
```

Needs Node 22+ (for the built-in `--env-file`).

## Usage

```bash
node --env-file=.env bin/export-org.js <organization> [outdir]
```

```bash
# everything, into ./export/my-org
npm run export my-org

# somewhere else, faster
node --env-file=.env bin/export-org.js my-org /Volumes/backup/my-org --concurrency=16

# try it out first: 20 images, verifying every byte
node --env-file=.env bin/export-org.js my-org --max-images=20 --verify=hash

# see what it would do, write nothing
npm run export:dry my-org
```

Run `--help` for the full flag list.

## Filenames

By default each file is named `<original name>_<short hash>.<ext>`:

```
bag_c421f4e.jpg
bag_7aa70c3.jpg      <- a second image also called "bag.jpg"
```

The short hash is unique per organization, so **the filename is a pure function
of the image**: two images can never collide, the name does not depend on the
order the export happened to run in, and a re-run always produces the same
answer. That is what makes the whole thing safely restartable.

Other modes:

| `--naming=` | Result | Notes |
| --- | --- | --- |
| `name-hash` *(default)* | `bag_c421f4e.jpg` | collision-free by construction |
| `name` | `bag.jpg`, then `bag_7aa70c3.jpg` | prettier; short hash only on the 2nd+ duplicate, matching rokka's own zip export |
| `hash` | `c421f4e8….jpg` | |

`image.name` comes straight from the API and is not sanitized server-side, so
names are cleaned before use: path separators, control characters, leading dots
and shell-hostile characters are stripped, overlong names are truncated to 250
bytes, and an empty name falls back to the hash.

**The naming mode is fixed for a directory once it has been used.** Re-running
with a different one is refused, rather than silently downloading everything a
second time under different names.

## Metadata

Every image gets a `<filename>.json` sidecar next to it:

```
bag_c421f4e.jpg
bag_c421f4e.jpg.json
```

It holds the image's full API record — all three metadata blocks plus the plain
attributes:

```json
{
  "format": "rokka-export-org/image-metadata",
  "version": 1,
  "organization": "my-org",
  "exportedAt": "2026-09-04T20:14:21.375Z",
  "image": {
    "binary_hash": "a8e880420762e1cba3a6f995b861238f2c0190c6",
    "created": "2022-10-19T13:13:17+00:00",
    "dynamic_metadata": { "subject_area": { "x": 169, "y": 102 } },
    "hash": "c421f4e8cefe0fd3aab22832f51e85bacda0a47a",
    "name": "bag.jpg",
    "static_metadata": { "detection_face": { "number_of_faces": 0 } },
    "user_metadata": { "source": "cms" }
  }
}
```

This costs **no extra requests**: the listing already returns every block on
every item. The record is stored verbatim rather than field-by-field, so
whatever rokka adds later (`entropy`, `locked`, content credentials, …) ends up
in the export too. Only `link` is dropped — it is a per-request URL, not a
property of the image.

**Sidecars are refreshed whenever the metadata changed, even when the image did
not.** Editing `user_metadata` leaves `binary_hash` and `size` untouched, so
neither `--verify=size` nor `--verify=hash` can see it; each sidecar carries a
fingerprint of the record it was written from, and that is what a re-run
compares. Unchanged sidecars are not rewritten.

`--metadata=none` turns them off. Unlike `--naming`, this is not fixed for a
directory: adding sidecars to an existing export re-downloads nothing, and
turning them off leaves the ones already written in place.

## Restarting

Everything lives in `<outdir>/rokka-export.json`. On a second run each image is:

- **skipped** if the manifest says it is done and the file is on disk at the
  recorded size (`--verify=hash` additionally checks SHA-1 against the API's
  `binary_hash`);
- **re-downloaded** if the file is gone (it comes back under the same name),
  the size does not match, or the previous attempt failed;
- **left alone** if it previously returned 403 (protected, no role) or 404
  (deleted) — pass `--retry-failed` to try those again.

Its metadata sidecar is decided separately, and is rewritten if the metadata
changed or the sidecar was deleted. An image whose download keeps failing still
gets its metadata exported — that half is already in hand.

Ctrl-C stops scheduling new downloads, lets the in-flight ones finish, and
writes the manifest. Press it twice to give up immediately; the manifest is
still flushed.

Files are written to `<name>.part` and renamed into place, so an interrupted
download never leaves a half file that looks complete.

If an image was renamed in rokka since it was exported, that is reported at the
end but the local file is **not** renamed.

## Protected images

Downloading a protected image needs `sourceimages:download:protected` on top of
`sourceimages:read`. If the key does not have it, the run stops at the *first*
such image and says so, rather than discovering it after 40 000 downloads. Use
`--skip-protected` to export everything else and record the rest as denied.

## Exit codes

| | |
| --- | --- |
| `0` | crawl completed, nothing failed |
| `1` | finished with failures, or a fatal error |
| `130` | interrupted |

## Tests

```bash
npm test
```

Unit tests for the filename logic, plus end-to-end tests against a built-in
mock API (`test/mock-rokka.js`) covering both pagination modes, idempotency,
repair of deleted/truncated files, hash verification and the protected-image
abort. No network, no credentials.

## Notes

See `CLAUDE.md` for the non-obvious API behaviours this works around — there are
four, and all of them silently corrupt or truncate an export if ignored.
