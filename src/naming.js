/**
 * Filename derivation. Pure functions, no I/O — everything here is unit
 * testable against a plain object.
 *
 * `image.name` is hostile input: PUT /sourceimages/{org}/{hash}/name accepts
 * any string with no validation at all, so a name can be "../../etc/passwd",
 * contain newlines or quotes, or be empty. Only the upload paths basename it.
 */
const path = require('node:path')

/** APFS and ext4 both cap a single path component at 255 bytes. */
const MAX_NAME_BYTES = 250

/** Windows/SMB reserved device names, in case the export lands on a share. */
const RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i

const MIME_EXT = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'image/avif': '.avif',
  'image/heic': '.heic',
  'image/heif': '.heif',
  'image/tiff': '.tif',
  'image/svg+xml': '.svg',
  'image/vnd.adobe.photoshop': '.psd',
  'application/pdf': '.pdf',
  'video/mp4': '.mp4',
  'video/quicktime': '.mov',
  'video/mp2t': '.ts',
}

/**
 * Uniqueness key for a filename.
 *
 * macOS's default APFS volume is case-insensitive AND normalisation-insensitive
 * (while preserving both), so "Bag.jpg" and "bag.jpg" are ONE file on disk, and
 * so are NFC and NFD spellings of "Ärmel.jpg". A Map keyed on the raw string
 * sees two distinct keys, happily allocates both, and the second rename()
 * silently overwrites the first with no error anywhere.
 *
 * Every uniqueness decision goes through this — never through the raw name.
 * Applied on Linux too, so a manifest written there round-trips on a Mac.
 */
function fsKey(name) {
  return name.normalize('NFC').toLowerCase()
}

/** Truncate by code point, never splitting a UTF-8 sequence or surrogate pair. */
function truncateToBytes(str, maxBytes) {
  if (Buffer.byteLength(str, 'utf8') <= maxBytes) return str
  let out = ''
  for (const ch of str) {
    const next = out + ch
    if (Buffer.byteLength(next, 'utf8') > maxBytes) break
    out = next
  }
  return out
}

/** Turn an arbitrary image.name into something safe to put after path.join(). */
function sanitize(raw) {
  let s = String(raw == null ? '' : raw)
  s = s.normalize('NFC')
  s = s.split(/[\\/]/).pop() // kill every path component, both separators
  s = s.replace(/[\u0000-\u001f\u007f]/g, '') // control chars incl. NUL, newline
  s = s.replace(/[<>:"|?*]/g, '_') // hostile on Windows/SMB, confusing in a shell
  s = s.replace(/\s+/g, ' ').trim() // collapse whitespace runs
  s = s.replace(/^\.+/, '') // ".." and dotfiles
  s = s.replace(/[. ]+$/, '') // trailing dots and spaces
  return s
}

/** Always returns a lowercase extension with a leading dot. */
function pickExtension(image, cleanName) {
  const fromName = path.extname(cleanName || '')
  if (/^\.[A-Za-z0-9]{1,12}$/.test(fromName)) return fromName.toLowerCase()
  // The API derives `format` from the mimetype and falls back to the name's
  // extension, so it is the right second source.
  if (image.format) {
    const f = String(image.format).toLowerCase().replace(/[^a-z0-9]/g, '')
    if (f) return '.' + f
  }
  if (image.mimetype && MIME_EXT[image.mimetype]) return MIME_EXT[image.mimetype]
  return '.bin'
}

/** Short hash, with a fallback for the (unexpected) case the API omits it. */
function shortHashOf(image) {
  return image.short_hash || String(image.hash || '').slice(0, 8)
}

/**
 * The filename this image wants, before collision handling.
 *
 * naming:
 *   'name-hash'  {stem}_{short_hash}{ext}   collision-free by construction
 *   'name'       {stem}{ext}                deduped by the allocator
 *   'hash'       {hash}{ext}
 */
function deriveFilename(image, naming) {
  const clean = sanitize(image.name)
  const ext = pickExtension(image, clean)

  if (naming === 'hash') return image.hash + ext

  // PATHINFO_FILENAME equivalent: strip the last dot segment, whatever it is,
  // so 'name' mode matches rokka's own zip export byte for byte.
  const parsed = path.parse(clean)
  let stem = parsed.ext ? parsed.name : clean

  if (!stem) stem = image.hash // empty / all-punctuation name
  if (RESERVED.test(stem)) stem = '_' + stem

  const short = shortHashOf(image)
  // Reserve room for the short-hash suffix so the suffixed variant still fits
  // within MAX_NAME_BYTES. Applied in 'name' mode too, since a collision there
  // produces exactly the same suffixed shape.
  const budget = MAX_NAME_BYTES - Buffer.byteLength(ext) - 1 - short.length
  stem = truncateToBytes(stem, Math.max(1, budget)).replace(/[. ]+$/, '')
  if (!stem) stem = image.hash.slice(0, 16)

  if (naming === 'name-hash') return `${stem}_${short}${ext}`
  return stem + ext
}

/**
 * `taken` maps fsKey(filename) -> owning hash. Rebuilt from the manifest on
 * every start, so allocation survives a restart unchanged.
 *
 * In 'name-hash' and 'hash' mode a collision is impossible in practice —
 * short_hash is unique per organization (SourceImageRepository::getShortestHash
 * extends the prefix until it is) — but everything still routes through here so
 * the pathological cases (an API response without short_hash, an image literally
 * named after another image's suffixed filename) cannot clobber a file.
 */
function createAllocator(taken) {
  return function allocate(image, naming) {
    const base = deriveFilename(image, naming)
    if (!taken.has(fsKey(base))) {
      taken.set(fsKey(base), image.hash)
      return base
    }

    // Same rule as rokka's own zip export:
    //   pathinfo($name, PATHINFO_FILENAME) . '_' . $shortHash . '.' . extension
    const ext = path.extname(base)
    const stem = base.slice(0, base.length - ext.length)
    const short = shortHashOf(image)

    let candidate = `${stem}_${short}${ext}`
    let n = 2
    while (taken.has(fsKey(candidate))) {
      candidate = `${stem}_${short}-${n}${ext}`
      n += 1
    }
    taken.set(fsKey(candidate), image.hash)
    return candidate
  }
}

/**
 * Room a sidecar name needs beyond the image filename it is derived from:
 * ".json" (5) plus the ".part" (5) the atomic write appends before renaming.
 *
 * deriveFilename() budgets to MAX_NAME_BYTES (250) and both APFS and ext4 cap a
 * component at 255, so `<250-byte name>.json.part` is 260 and fails with
 * ENAMETOOLONG — for the image whose name is 4000 characters, which is exactly
 * the fixture that caught this.
 */
const SIDECAR_OVERHEAD = '.json'.length + '.part'.length

/**
 * Trim an image filename so `<stem>.json` and its `.part` both fit in 255
 * bytes. Truncation happens on the stem, keeping the extension, so
 * "photo.jpg" -> "photo.jpg.json" stays readable and only pathological names
 * lose anything.
 */
function sidecarStem(file, reserve = 0) {
  const room = MAX_NAME_BYTES - SIDECAR_OVERHEAD - reserve
  if (Buffer.byteLength(file, 'utf8') <= room) return file

  const ext = path.extname(file)
  const stem = file.slice(0, file.length - ext.length)
  const trimmed = truncateToBytes(stem, Math.max(1, room - Buffer.byteLength(ext, 'utf8')))
  return trimmed + ext
}

/**
 * Allocate the metadata sidecar filename for an image already assigned `file`.
 *
 * `<file>.json` rather than replacing the extension, because "photo.jpg" and
 * "photo.png" are two different images and "photo.json" would be one sidecar
 * for both.
 *
 * It still has to go through `taken`: an image can genuinely be named
 * "photo.jpg.json", and in --naming=name mode it would then be allocated
 * exactly the filename another image's sidecar wants. Losing an original to a
 * sidecar write is the worst outcome available here, so the sidecar is the one
 * that yields and takes the numbered variant.
 *
 * `taken` is the same map the image allocator uses, so both namespaces are
 * checked against each other in one place.
 */
function allocateSidecar(taken, file, image) {
  const base = sidecarStem(file) + '.json'
  if (!taken.has(fsKey(base))) {
    taken.set(fsKey(base), image.hash)
    return base
  }

  // The suffix eats into the same 255-byte budget, so trim against the widest
  // variant this loop can produce rather than against `base`.
  const short = shortHashOf(image)
  const stem = sidecarStem(file, short.length + 6) // "_<short>-99"
  let candidate = `${stem}_${short}.json`
  let n = 2
  while (taken.has(fsKey(candidate))) {
    candidate = `${stem}_${short}-${n}.json`
    n += 1
  }
  taken.set(fsKey(candidate), image.hash)
  return candidate
}

module.exports = {
  MAX_NAME_BYTES,
  fsKey,
  truncateToBytes,
  sanitize,
  pickExtension,
  shortHashOf,
  deriveFilename,
  createAllocator,
  sidecarStem,
  allocateSidecar,
}
