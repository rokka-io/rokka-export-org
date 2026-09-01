/**
 * The manifest is what makes a re-run cheap: it records which hash was written
 * to which filename, how big it was, and what went wrong for the ones that
 * failed.
 *
 * It is written atomically and SYNCHRONOUSLY, because it is also written from
 * the SIGINT handler and from process.on('exit'), where nothing async gets a
 * chance to run.
 */
const fs = require('node:fs')
const path = require('node:path')

const { ConfigError } = require('./client')
const { fsKey } = require('./naming')

const FORMAT = 'rokka-export-org/manifest'
const VERSION = 1
const FILENAME = 'rokka-export.json'

function manifestPath(outDir) {
  return path.join(outDir, FILENAME)
}

function freshManifest({ organization, naming, metadata, apiHost }) {
  const now = new Date().toISOString()
  return {
    format: FORMAT,
    version: VERSION,
    organization,
    naming,
    // Unlike `naming`, a change here is NOT a hard error: turning sidecars on
    // adds files, turning them off leaves the existing ones alone. Neither can
    // orphan an already-downloaded original, so it is recorded, not enforced.
    metadata: metadata || 'sidecar',
    apiHost: apiHost || null,
    createdAt: now,
    updatedAt: now,
    crawl: { sort: null, total: null, lastCursor: null, complete: false },
    runs: [],
    images: {},
  }
}

/**
 * Load and validate. Every mismatch is a hard ConfigError rather than a warning
 * or an auto-migration: silently downloading a 90 GB export a second time under
 * different filenames is the worst failure mode available here.
 */
function loadManifest(file, expected) {
  if (!fs.existsSync(file)) return freshManifest(expected)

  let parsed
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch (err) {
    // Should be impossible given the atomic write, so do not paper over it.
    throw new ConfigError(
      `${file} is not valid JSON (${err.message}).\n` +
        'It is written atomically, so this means something else touched it.\n' +
        'Move it aside and re-run to rebuild from scratch: every file already on\n' +
        'disk is re-registered and only genuinely missing images are refetched.',
    )
  }

  if (parsed.format !== FORMAT || parsed.version !== VERSION) {
    throw new ConfigError(
      `${file}: unknown manifest format/version ` +
        `(${parsed.format} v${parsed.version}).`,
    )
  }
  if (parsed.organization !== expected.organization) {
    throw new ConfigError(
      `${file} belongs to organization "${parsed.organization}", not ` +
        `"${expected.organization}".\nUse a different output directory.`,
    )
  }
  if (parsed.naming !== expected.naming) {
    throw new ConfigError(
      `This directory was exported with --naming=${parsed.naming}.\n` +
        `Running it with --naming=${expected.naming} would download every image a\n` +
        'second time under a different filename and orphan the first copy.\n' +
        'Use a different output directory, or delete this one and start over.',
    )
  }

  // Manifests written before sidecars existed carry no `metadata` key and no
  // metaFile/metaFingerprint on their entries. That upgrades by itself: absent
  // fields mean "no sidecar yet", so the next run writes them and re-downloads
  // nothing. Hence no version bump.
  parsed.metadata = expected.metadata || 'sidecar'

  if (!parsed.images || typeof parsed.images !== 'object') parsed.images = {}
  if (!parsed.crawl || typeof parsed.crawl !== 'object') {
    parsed.crawl = { sort: null, total: null, lastCursor: null, complete: false }
  }
  if (!Array.isArray(parsed.runs)) parsed.runs = []
  return parsed
}

/**
 * Rebuild the filename -> hash reverse index the allocator needs.
 *
 * Also registers files that are already in the directory but not in the
 * manifest, so a leftover from a previous tool can never be silently
 * overwritten. Those are registered with a null owner.
 */
function rebuildTaken(manifest, outDir) {
  const taken = new Map()
  const conflicts = []

  for (const [hash, entry] of Object.entries(manifest.images)) {
    if (!entry) continue

    if (entry.file) {
      const key = fsKey(entry.file)
      const owner = taken.get(key)
      if (owner && owner !== hash) {
        // A hand-edited or half-merged manifest can name the same file twice.
        // Drop the claim of the later one so it gets a fresh filename.
        conflicts.push({ file: entry.file, hashes: [owner, hash] })
        entry.file = null
        entry.status = 'pending'
      } else {
        taken.set(key, hash)
      }
    }

    // Sidecars share the namespace with the images (an image can be named
    // "photo.jpg.json"), so their claims have to be registered here too or the
    // allocator would happily hand the same name to an image on the next run.
    if (entry.metaFile) {
      const metaKey = fsKey(entry.metaFile)
      const metaOwner = taken.get(metaKey)
      if (metaOwner && metaOwner !== hash) {
        conflicts.push({ file: entry.metaFile, hashes: [metaOwner, hash] })
        entry.metaFile = null
        entry.metaFingerprint = null
      } else {
        taken.set(metaKey, hash)
      }
    }
  }

  let existing = []
  try {
    existing = fs.readdirSync(outDir, { withFileTypes: true })
  } catch {
    return { taken, conflicts }
  }

  for (const dirent of existing) {
    if (!dirent.isFile()) continue
    const name = dirent.name
    if (name === FILENAME || name.startsWith('.') || name.endsWith('.part')) continue
    const key = fsKey(name)
    if (!taken.has(key)) taken.set(key, null)
  }

  return { taken, conflicts }
}

/**
 * Atomic, synchronous write.
 *
 * Temp file lives in the SAME directory so the rename never crosses a
 * filesystem and stays atomic; the PID is in its name so two runs cannot fight
 * over it.
 */
function writeManifestSync(file, manifest) {
  manifest.updatedAt = new Date().toISOString()
  const dir = path.dirname(file)
  const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.tmp`)

  const fd = fs.openSync(tmp, 'w')
  try {
    fs.writeFileSync(fd, JSON.stringify(manifest, null, 2) + '\n')
    // Without this a power loss right after the rename can leave a renamed but
    // zero-length file: the metadata operation is durable before the data is.
    fs.fsyncSync(fd)
  } finally {
    fs.closeSync(fd)
  }

  fs.renameSync(tmp, file)

  // Make the rename itself durable. Best effort — not supported everywhere,
  // never fatal.
  try {
    const dfd = fs.openSync(dir, 'r')
    try {
      fs.fsyncSync(dfd)
    } finally {
      fs.closeSync(dfd)
    }
  } catch {
    /* ignore */
  }
}

/** Keeps the dirty flag and the checkpoint cadence in one place. */
function createCheckpointer(file, manifest, { every = 250 } = {}) {
  let dirty = false
  let sinceWrite = 0
  let lastWrite = 0

  return {
    get dirty() {
      return dirty
    },
    touch() {
      dirty = true
      sinceWrite += 1
    },
    /** Write if enough has happened, or if `force`. Returns true if written. */
    maybeWrite(force = false) {
      if (!dirty) return false
      const now = Date.now()
      if (!force && sinceWrite < every && now - lastWrite < 30000) return false
      writeManifestSync(file, manifest)
      dirty = false
      sinceWrite = 0
      lastWrite = now
      return true
    },
  }
}

function recordRun(manifest, run) {
  manifest.runs.push(run)
  if (manifest.runs.length > 20) {
    manifest.runs = manifest.runs.slice(manifest.runs.length - 20)
  }
}

module.exports = {
  FORMAT,
  VERSION,
  FILENAME,
  manifestPath,
  freshManifest,
  loadManifest,
  rebuildTaken,
  writeManifestSync,
  createCheckpointer,
  recordRun,
}
