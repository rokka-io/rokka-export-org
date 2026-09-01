/**
 * A tiny stand-in for the rokka API, so the CLI can be exercised end to end
 * without touching a real organization.
 *
 * Started automatically by test/e2e.test.js; can also be run on its own:
 *   node test/mock-rokka.js 8099
 *
 * Env knobs:
 *   MOCK_COUNT=1200          how many ordinary images to generate
 *   MOCK_FORCE_CURSOR=1      emit a cursor even below the real 10000 threshold,
 *                            so cursor pagination is testable with a small set
 */
// `state.metaBump` lets a test mutate user_metadata WITHOUT touching the bytes,
// which is the one change neither --verify=size nor --verify=hash can see.
const crypto = require('node:crypto')
const http = require('node:http')

const COUNT = Number(process.env.MOCK_COUNT || 1200)
const FORCE_CURSOR = process.env.MOCK_FORCE_CURSOR === '1'

/** Deterministic body for a hash, so binary_hash is a real SHA-1 of real bytes. */
function bodyFor(hash) {
  const chunks = []
  for (let i = 0; i < 4; i++) {
    chunks.push(crypto.createHash('sha256').update(hash + ':' + i).digest())
  }
  return Buffer.concat(chunks)
}

function make(i, over = {}) {
  const hash = crypto.createHash('sha1').update('img-' + i).digest('hex')
  const body = bodyFor(hash)
  return {
    hash,
    short_hash: hash.slice(0, 7),
    binary_hash: crypto.createHash('sha1').update(body).digest('hex'),
    created: new Date(Date.UTC(2020, 0, 1 + Math.floor(i / 100))).toISOString(),
    name: `photo-${i}.jpg`,
    mimetype: 'image/jpeg',
    format: 'jpg',
    size: body.length,
    width: 10,
    height: 10,
    organization: 'testorg',
    protected: false,
    // Shaped like the live API's response, which returns all three blocks
    // inline on every list item (verified against a real organization) —
    // including `link`, which the sidecar drops, and fields rokka.js's
    // `interface Sourceimage` does not declare, like `entropy` and `opaque`.
    link: `/sourceimages/testorg/${hash}`,
    entropy: 4.2,
    opaque: false,
    user_metadata: { tool: 'mock', batch: i % 7 },
    static_metadata: { detection_face: { number_of_faces: i % 3, data: [] } },
    // Only some images carry dynamic metadata, as in reality.
    ...(i % 3 === 0
      ? { dynamic_metadata: { subject_area: { x: 5, y: 5, width: 2, height: 2 } } }
      : {}),
    ...over,
  }
}

const images = []
for (let i = 0; i < COUNT; i++) images.push(make(i))

// Awkward cases, appended so they always land on the last page.
const SPECIAL = [
  { name: 'bag.jpg' },
  { name: 'bag.jpg' }, // duplicate name
  { name: 'bag.jpg' }, // triplicate
  { name: 'Bag.jpg' }, // APFS case collision with the above
  { name: '../../etc/passwd' }, // traversal
  { name: '' }, // empty
  { name: 'a'.repeat(4000) + '.jpg' }, // overlong
  { name: 'no-extension' },
  { name: 'Ärmel.jpg'.normalize('NFC') },
  { name: 'Ärmel.jpg'.normalize('NFD') }, // APFS normalisation collision
  { name: 'protected.tif', protected: true, mimetype: 'image/tiff', format: 'tif' },
  { name: 'flaky.jpg' }, // 503s twice, then succeeds
  { name: 'gone.jpg' }, // always 404
]
SPECIAL.forEach((over, i) => images.push(make(COUNT + i, over)))

const byHash = new Map(images.map(im => [im.hash, im]))
const FLAKY = images[COUNT + 11].hash
const GONE = images[COUNT + 12].hash
const PROTECTED = images[COUNT + 10].hash

const state = { flakyAttempts: 0, downloads: 0, listRequests: 0, metaBump: 0 }

// Sorted the way the real API sorts under `created asc,hash asc`.
const sorted = images
  .slice()
  .sort((a, b) => (a.created < b.created ? -1 : a.created > b.created ? 1 : a.hash < b.hash ? -1 : 1))

function createServer({ allowProtected = false } = {}) {
  return http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost')
    const parts = url.pathname.split('/').filter(Boolean)

    const send = (code, obj, headers = {}) => {
      const payload = Buffer.isBuffer(obj) ? obj : Buffer.from(JSON.stringify(obj))
      res.writeHead(code, {
        'Content-Type': Buffer.isBuffer(obj) ? 'application/octect-stream' : 'application/json',
        'Content-Length': payload.length,
        ...headers,
      })
      res.end(payload)
    }

    if (!req.headers['api-key']) return send(401, { error: { message: 'no key' } })

    // GET /sourceimages/{org}
    if (parts.length === 2 && parts[0] === 'sourceimages') {
      state.listRequests += 1
      const limit = Math.min(2000, Number(url.searchParams.get('limit') || 100))
      const rawOffset = url.searchParams.get('offset') || '0'

      let from
      if (/^\d+$/.test(rawOffset)) {
        from = Number(rawOffset)
      } else {
        // search_after: the cursor carries the index of the last hit returned.
        try {
          from = JSON.parse(rawOffset)[0] + 1
        } catch {
          return send(400, { error: { message: 'bad cursor' } })
        }
      }

      let items = sorted.slice(from, from + limit)
      // Metadata edit with byte-identical images: PUT .../meta/user does not
      // touch binary_hash or size, so this is invisible to every --verify mode
      // and only the sidecar fingerprint can catch it.
      if (state.metaBump) {
        items = items.map(im => ({
          ...im,
          user_metadata: { ...im.user_metadata, revision: state.metaBump },
        }))
      }
      const total = sorted.length
      const body = { total, items, links: {} }

      // Mirrors SearchController: cursor only once total >= 10000 or we are
      // already paging by cursor.
      if ((FORCE_CURSOR || total >= 10000 || !/^\d+$/.test(rawOffset)) && items.length) {
        body.cursor = JSON.stringify([from + items.length - 1])
      }
      // links.next is present even on the last page, exactly like the real API.
      if (total > limit) body.links.next = { href: `/sourceimages/${parts[1]}?limit=${limit}` }

      return send(200, body)
    }

    // GET /sourceimages/{org}/{hash}/download
    if (parts.length === 4 && parts[0] === 'sourceimages' && parts[3] === 'download') {
      const image = byHash.get(parts[2])
      if (!image) return send(404, { error: { message: 'not found' } })
      if (image.hash === GONE) return send(404, { error: { message: 'not found' } })
      if (image.protected && !allowProtected) {
        return send(403, { error: { message: 'Access Denied' } })
      }
      if (image.hash === FLAKY && state.flakyAttempts < 2) {
        state.flakyAttempts += 1
        return send(503, { error: { message: 'try again' } })
      }
      state.downloads += 1
      // The real API interpolates getName() into this header unescaped, which
      // would be a malformed header for some of our fixture names. Node refuses
      // to send those at all, so strip them here — the CLI never reads this
      // header anyway, it uses the `name` field from the list response.
      const safeName = String(image.name).replace(/[^\x20-\x7e]/g, '_').replace(/"/g, "'")
      return send(200, bodyFor(image.hash), {
        'Content-Disposition': `attachment; filename="${safeName}"`,
      })
    }

    return send(404, { error: { message: 'no route' } })
  })
}

module.exports = { createServer, images, sorted, state, byHash, PROTECTED, FLAKY, GONE, bodyFor }

if (require.main === module) {
  const port = Number(process.argv[2] || 8099)
  createServer({ allowProtected: process.env.MOCK_ALLOW_PROTECTED === '1' }).listen(port, () => {
    console.log(`mock rokka on http://127.0.0.1:${port} — ${sorted.length} images`)
  })
}
