/**
 * Metadata sidecars.
 *
 * Every source image gets a `<filename>.json` next to its binary holding the
 * full list-response object for that image: user_metadata, static_metadata
 * (exif, content_credentials, ...), dynamic_metadata (subject_area, crop_area,
 * detection_*) and the plain attributes.
 *
 * Two things make this cheap and two make it subtle:
 *
 *   cheap  — GET /sourceimages/{org} already returns all three metadata blocks
 *            on every item, so there is no per-image request to make. Verified
 *            against the live API, not just the (incomplete) rokka.js types:
 *            the response also carries `locked`, `entropy`, `opaque` and
 *            `animated`, which `interface Sourceimage` does not declare. Hence
 *            we persist the item VERBATIM rather than picking known fields —
 *            an export that silently drops whatever rokka adds next is not an
 *            export.
 *
 *   subtle — metadata mutates without the binary changing. PUT .../meta/user
 *            leaves `binary_hash` and `size` untouched, so neither --verify=size
 *            nor --verify=hash can see a metadata edit. The sidecar therefore
 *            carries its own fingerprint, compared on every run by
 *            decideMetadata() in download.js.
 *
 *   subtle — the sidecar name must not collide with an image called
 *            "photo.jpg.json". That is a real filename a real image can have,
 *            so sidecar paths go through the same allocator-owned `taken` map
 *            as the images themselves.
 */
const crypto = require('node:crypto')

/** Metadata blocks, in the order they are written into the sidecar. */
const META_KEYS = ['user_metadata', 'dynamic_metadata', 'static_metadata']

const SIDECAR_FORMAT = 'rokka-export-org/image-metadata'
const SIDECAR_VERSION = 1

/**
 * Stable JSON: object keys sorted at every depth.
 *
 * The API does not promise a key order, and Elasticsearch does not preserve
 * the insertion order of a metadata object across reindexes. Without this the
 * fingerprint would flap and rewrite every sidecar on every run.
 * Arrays keep their order — that IS meaningful (detection_face `data`).
 */
function stableStringify(value) {
  return JSON.stringify(sortDeep(value))
}

function sortDeep(value) {
  if (Array.isArray(value)) return value.map(sortDeep)
  if (value && typeof value === 'object') {
    const out = {}
    for (const key of Object.keys(value).sort()) out[key] = sortDeep(value[key])
    return out
  }
  return value
}

/**
 * Build the sidecar document for one image.
 *
 * `image` is stored whole under `image`. `link` is dropped: it is a per-request
 * convenience URL, not a property of the image, and keeping it would make the
 * fingerprint depend on the API host.
 */
function buildSidecar(image, organization) {
  const { link, ...rest } = image
  return {
    format: SIDECAR_FORMAT,
    version: SIDECAR_VERSION,
    organization,
    exportedAt: new Date().toISOString(),
    image: rest,
  }
}

/**
 * Fingerprint of everything in the sidecar that comes from rokka.
 *
 * Deliberately covers the WHOLE image object, not just the three metadata
 * blocks: a rename, a protected-flag flip or a re-detected `entropy` all belong
 * in the sidecar too, and all of them are invisible to a size or hash check on
 * the binary.
 */
function metaFingerprint(image) {
  const { link, ...rest } = image
  return crypto.createHash('sha1').update(stableStringify(rest)).digest('hex')
}

module.exports = {
  META_KEYS,
  SIDECAR_FORMAT,
  SIDECAR_VERSION,
  stableStringify,
  buildSidecar,
  metaFingerprint,
}
