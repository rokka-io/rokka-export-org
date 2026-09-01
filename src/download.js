/**
 * Per-image skip decision, retry, verification and the atomic write.
 */
const crypto = require('node:crypto')
const fs = require('node:fs')
const fsp = require('node:fs/promises')
const path = require('node:path')

const { statusOf, describeError } = require('./client')
const { buildSidecar, metaFingerprint, stableStringify } = require('./metadata')

/**
 * Statuses worth another attempt.
 *
 * `null` is in here implicitly (see fetchWithRetry): rokka.js retries
 * [429,502,503,504] and fetch rejections itself, but by the time stream2buffer
 * runs the fetch promise has already resolved, so a TCP reset partway through a
 * 10 MB original surfaces as a bare string with no statusCode and nothing
 * retries it. Over tens of thousands of downloads that will happen.
 */
const RETRYABLE = new Set([408, 425, 429, 500, 502, 503, 504])

/** Filesystem errors that will hit every subsequent image, so stop the run. */
const FATAL_FS = new Set(['ENOSPC', 'EACCES', 'EROFS', 'EDQUOT', 'EMFILE', 'EPERM'])

class AbortedError extends Error {}

class FatalFsError extends Error {
  constructor(err) {
    super(err.message)
    this.code = err.code
    this.cause = err
  }
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

function sha1(buf) {
  return crypto.createHash('sha1').update(buf).digest('hex')
}

/**
 * Decide what to do with one image.
 *
 * Returns { action: 'skip' | 'download', reason, file }.
 * `file` is set when the recorded filename must be reused rather than
 * re-allocated.
 *
 * This covers the BINARY only. Metadata is decided separately by
 * decideMetadata(), because the two go stale independently: editing
 * user_metadata leaves binary_hash and size untouched, so an image whose
 * binary is correctly skipped here can still need its sidecar rewritten.
 */
function decide(image, entry, outDir, { verify = 'size', retryFailed = false } = {}) {
  if (!entry) return { action: 'download', reason: 'new' }

  if (entry.status === 'done') {
    if (!entry.file) return { action: 'download', reason: 'no-filename' }

    const abs = path.join(outDir, entry.file)
    let stat
    try {
      stat = fs.statSync(abs)
    } catch (err) {
      if (err.code === 'ENOENT') {
        // Deleted by hand. Put it back under the SAME name — the recorded name
        // is the contract, we do not hand it a fresh one.
        return { action: 'download', reason: 'missing-file', file: entry.file }
      }
      throw err
    }

    if (verify === 'none') return { action: 'skip', reason: 'manifest' }

    const expected = entry.bytes != null ? entry.bytes : entry.size
    if (expected != null && stat.size !== expected) {
      return { action: 'download', reason: 'size-mismatch', file: entry.file }
    }

    if (verify === 'hash' && entry.binaryHash) {
      const actual = sha1(fs.readFileSync(abs))
      if (actual !== entry.binaryHash) {
        return { action: 'download', reason: 'hash-mismatch', file: entry.file }
      }
    }

    return { action: 'skip', reason: 'verified' }
  }

  if (entry.status === 'denied' || entry.status === 'missing') {
    // Terminal by nature: no role, or the image is gone.
    if (!retryFailed) return { action: 'skip', reason: entry.status }
    return { action: 'download', reason: 'retry', file: entry.file || undefined }
  }

  // 'failed' or 'pending' — transient by nature, always retried.
  return { action: 'download', reason: 'retry', file: entry.file || undefined }
}

/**
 * Decide whether the metadata sidecar for one image needs writing.
 *
 * Returns { action: 'skip' | 'write', reason, metaFile }, where `metaFile` is
 * the recorded sidecar name to reuse, or undefined when one must be allocated.
 *
 * Independent of the binary decision on purpose: PUT .../meta/user changes the
 * metadata and nothing else, so `binary_hash`, `size` and the bytes on disk all
 * stay valid. Only the fingerprint sees it.
 */
function decideMetadata(image, entry, outDir, { metadata = 'sidecar' } = {}) {
  if (metadata === 'none') return { action: 'skip', reason: 'disabled' }

  if (!entry || !entry.metaFile) return { action: 'write', reason: 'new' }

  const metaFile = entry.metaFile
  if (entry.metaFingerprint !== metaFingerprint(image)) {
    return { action: 'write', reason: 'changed', metaFile }
  }

  // Deleted by hand — put it back under the same name, like the binary path.
  if (!fs.existsSync(path.join(outDir, metaFile))) {
    return { action: 'write', reason: 'missing-file', metaFile }
  }

  return { action: 'skip', reason: 'unchanged', metaFile }
}

/**
 * Write one metadata sidecar. Returns the fields to merge into the entry.
 *
 * Uses the same atomic .part + rename as the binaries: the sidecar is a
 * deliverable of the export, not a scratch file, and a half-written one would
 * be indistinguishable from a complete one on the next run.
 */
async function writeSidecar(image, organization, metaFile, outDir) {
  const doc = buildSidecar(image, organization)
  // stableStringify for the fingerprint, pretty JSON on disk: the sidecar is
  // meant to be read and diffed by a human.
  const body = Buffer.from(JSON.stringify(sortedDoc(doc), null, 2) + '\n')
  await writeAtomic(outDir, metaFile, body)
  return {
    metaFile,
    metaFingerprint: metaFingerprint(image),
    metaWrittenAt: doc.exportedAt,
  }
}

/** Same key ordering on disk as in the fingerprint, so diffs stay minimal. */
function sortedDoc(doc) {
  return { ...doc, image: JSON.parse(stableStringify(doc.image)) }
}

async function fetchWithRetry(rokka, organization, image, { attempts = 4, isAborted } = {}) {
  let lastErr
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    if (isAborted && isAborted()) throw new AbortedError()
    try {
      // downloadAsBuffer, NOT download(): download() passes fallBackToText:true,
      // so rokka.js returns response.text() for a 200 image/jpeg and
      // UTF-8-decodes the binary into garbage. Its ReadableStream return type
      // is wrong. See CLAUDE.md.
      const res = await rokka.sourceimages.downloadAsBuffer(organization, image.hash)
      return res.body
    } catch (err) {
      lastErr = err
      const status = statusOf(err)
      // 403 on a protected image and 404 on one deleted since we listed it are
      // final; retrying only burns time.
      if (status !== null && !RETRYABLE.has(status)) throw err
      if (attempt === attempts) break
      const backoff = Math.min(8000, 500 * 2 ** (attempt - 1)) * (1 + Math.random())
      await sleep(backoff)
    }
  }
  throw lastErr
}

/** Write via `.part` + rename, so a reader never sees a half-written image. */
async function writeAtomic(outDir, rel, buf) {
  // Defence in depth: a hostile image.name that somehow survived sanitize(), or
  // a hand-edited manifest, must not be able to write outside the target.
  const outAbs = path.resolve(outDir)
  const target = path.resolve(outAbs, rel)
  if (target !== outAbs && !target.startsWith(outAbs + path.sep)) {
    throw new Error(`refusing to write outside ${outAbs}: ${rel}`)
  }

  const tmp = target + '.part'
  try {
    await fsp.mkdir(path.dirname(target), { recursive: true })
    const fh = await fsp.open(tmp, 'w')
    try {
      await fh.writeFile(buf)
    } finally {
      await fh.close()
    }
    await fsp.rename(tmp, target)
  } catch (err) {
    if (err && FATAL_FS.has(err.code)) throw new FatalFsError(err)
    try {
      await fsp.unlink(tmp)
    } catch {
      /* ignore */
    }
    throw err
  }
  return target
}

function classify(err) {
  const status = statusOf(err)
  if (status === 403) return 'denied' // protected image, key lacks the role
  if (status === 404) return 'missing' // deleted between listing and download
  return 'failed'
}

/**
 * Download one image and return the manifest entry for it.
 * Throws only AbortedError and FatalFsError; everything else is recorded.
 */
async function downloadOne(rokka, organization, image, file, outDir, opts) {
  const { verify = 'size', attempts = 4, isAborted, onWarn, carry } = opts

  try {
    const buf = await fetchWithRetry(rokka, organization, image, { attempts, isAborted })

    if (image.size != null && buf.length !== image.size) {
      // Not fatal on its own — image.size can be stale — but always surfaced.
      if (onWarn) {
        onWarn(`${image.hash}: got ${buf.length} bytes, API says ${image.size}`)
      }
    }

    let binaryHash = image.binary_hash || null
    if (verify === 'hash' && image.binary_hash) {
      const actual = sha1(buf)
      if (actual !== image.binary_hash) {
        throw new Error(
          `SHA-1 mismatch: got ${actual}, expected ${image.binary_hash}`,
        )
      }
      binaryHash = actual
    }

    await writeAtomic(outDir, file, buf)

    return {
      ok: true,
      bytes: buf.length,
      entry: {
        file,
        name: image.name || '',
        shortHash: image.short_hash || null,
        binaryHash,
        size: image.size != null ? image.size : null,
        bytes: buf.length,
        mimetype: image.mimetype || null,
        created: image.created || null,
        protected: Boolean(image.protected),
        status: 'done',
        downloadedAt: new Date().toISOString(),
        // Carried over from the previous run when the sidecar is untouched
        // this time; overwritten by the caller when it writes one.
        ...(carry || {}),
      },
    }
  } catch (err) {
    if (err instanceof AbortedError || err instanceof FatalFsError) throw err
    const status = classify(err)
    return {
      ok: false,
      status,
      error: describeError(err),
      entry: {
        file,
        name: image.name || '',
        shortHash: image.short_hash || null,
        size: image.size != null ? image.size : null,
        protected: Boolean(image.protected),
        status,
        error: describeError(err),
        lastAttemptAt: new Date().toISOString(),
        // A failed binary says nothing about the sidecar: it may have been
        // written successfully in this very run, or in an earlier one. Dropping
        // these would make the next run rewrite every sidecar of every image
        // whose download keeps failing.
        ...(carry || {}),
      },
    }
  }
}

module.exports = {
  AbortedError,
  FatalFsError,
  RETRYABLE,
  decide,
  decideMetadata,
  writeSidecar,
  fetchWithRetry,
  writeAtomic,
  classify,
  downloadOne,
  sha1,
}
