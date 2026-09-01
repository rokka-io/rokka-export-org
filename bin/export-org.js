#!/usr/bin/env node
/**
 * Download every source image of a rokka organization into a local directory.
 */
const fs = require('node:fs')
const path = require('node:path')
const { parseArgs } = require('node:util')

const { createClient, statusOf, describeError, ConfigError } = require('../src/client')
const { crawlSourceImages, SORT } = require('../src/crawl')
const { createAllocator, allocateSidecar } = require('../src/naming')
const {
  manifestPath,
  loadManifest,
  rebuildTaken,
  writeManifestSync,
  createCheckpointer,
  recordRun,
} = require('../src/manifest')
const {
  AbortedError,
  FatalFsError,
  decide,
  decideMetadata,
  writeSidecar,
  downloadOne,
} = require('../src/download')
const {
  pLimit,
  bytes,
  duration,
  num,
  table,
  createProgress,
} = require('../src/format')

const NAMING_MODES = ['name-hash', 'name', 'hash']
const VERIFY_MODES = ['none', 'size', 'hash']
const METADATA_MODES = ['sidecar', 'none']

const USAGE = `
Download every source image of a rokka organization into a local directory.

Restartable: a manifest (rokka-export.json) in the target directory records what
was written, so a second run only fetches what is missing, truncated or new.

Usage:
  node --env-file=.env bin/export-org.js <organization> [outdir] [options]
  npm run export -- <organization> [outdir] [options]

NOTE: with npm run you MUST put -- before the arguments, otherwise npm keeps
      the flags for itself and the whole organization is exported.

Examples:
  node --env-file=.env bin/export-org.js my-org
  node --env-file=.env bin/export-org.js my-org /Volumes/backup/my-org --concurrency=16
  node --env-file=.env bin/export-org.js my-org --max-images=20 --verify=hash
  node --env-file=.env bin/export-org.js my-org --dry-run

Options:
  --api-key=<key>      Overrides ROKKA_API_KEY.
  --api-host=<url>     Overrides ROKKA_API_HOST. Default: https://api.rokka.io

  --naming=<mode>      name-hash  <name>_<short_hash>.<ext>   (default)
                       name       <name>.<ext>, _<short_hash> only on collision
                       hash       <hash>.<ext>
                       short_hash is unique per organization, so name-hash can
                       never collide and the filename is a pure function of the
                       image. Immutable for an existing export directory.

  --metadata=<mode>    sidecar  write <filename>.json next to every image with
                                its full metadata: user_metadata,
                                static_metadata (exif, content credentials, ...)
                                and dynamic_metadata (subject/crop area,
                                detections). Costs no extra requests. (default)
                       none     binaries only.
                       Sidecars are refreshed whenever the metadata changed,
                       even when the image itself did not.

  --concurrency=<n>    Parallel downloads, 1..32. Default: 8
  --page-size=<n>      Images per list request, 1..2000. Default: 500
  --verify=<mode>      none  trust the manifest
                       size  compare size on disk and after download (default)
                       hash  additionally check SHA-1 against binary_hash
  --retry-failed       Retry images previously recorded as failed or denied.
  --skip-protected     Do not abort when a protected image cannot be downloaded.
  --max-images=<n>     Stop after n images. Useful for a smoke test.
  --dry-run            List and derive filenames, report, write nothing at all.
  --quiet              Only the final summary.
  --help               Show this.

Exit codes: 0 complete, 1 finished with failures (or a fatal error),
            130 interrupted.
`

/**
 * `npm run export my-org --max-images=20 --verify=hash` silently DROPS the
 * flags: npm parses anything flag-shaped as its own config and forwards only
 * positionals, so what actually runs is a full export of the whole
 * organization. It is the one mistake here that costs real time and bandwidth.
 *
 * npm exposes what it swallowed as npm_config_<flag with dashes as underscores>,
 * and arguments passed after `--` set none of these, so this detects exactly the
 * mistake and nothing else. Cosmetic flags (--quiet, --help) are left out:
 * losing them changes nothing about what gets downloaded.
 */
const NPM_SWALLOWED = {
  npm_config_api_key: '--api-key',
  npm_config_api_host: '--api-host',
  npm_config_naming: '--naming',
  npm_config_metadata: '--metadata',
  npm_config_concurrency: '--concurrency',
  npm_config_page_size: '--page-size',
  npm_config_verify: '--verify',
  npm_config_retry_failed: '--retry-failed',
  npm_config_skip_protected: '--skip-protected',
  npm_config_max_images: '--max-images',
  npm_config_dry_run: '--dry-run',
}

function guardAgainstNpmSwallowedFlags(argv) {
  const lost = Object.entries(NPM_SWALLOWED)
    .filter(([envName]) => process.env[envName] !== undefined)
    .map(([envName, flag]) =>
      process.env[envName] === 'true' ? flag : `${flag}=${process.env[envName]}`,
    )
  if (lost.length === 0) return

  const intended = [...argv, ...lost].join(' ')
  throw new ConfigError(
    'npm kept these options for itself instead of passing them on:\n' +
      `  ${lost.join(' ')}\n\n` +
      'npm only forwards arguments that come after `--`, so this run would have\n' +
      'exported the WHOLE organization, ignoring them. Use either:\n\n' +
      `  npm run export -- ${intended}\n` +
      `  node --env-file=.env bin/export-org.js ${intended}`,
  )
}

function parseCli(argv) {
  guardAgainstNpmSwallowedFlags(argv)

  const { values, positionals } = parseArgs({
    args: argv,
    options: {
      'api-key': { type: 'string' },
      'api-host': { type: 'string' },
      naming: { type: 'string', default: 'name-hash' },
      metadata: { type: 'string', default: 'sidecar' },
      concurrency: { type: 'string', default: '8' },
      'page-size': { type: 'string', default: '500' },
      verify: { type: 'string', default: 'size' },
      'retry-failed': { type: 'boolean', default: false },
      'skip-protected': { type: 'boolean', default: false },
      'max-images': { type: 'string', default: '0' },
      'dry-run': { type: 'boolean', default: false },
      quiet: { type: 'boolean', default: false },
      help: { type: 'boolean', default: false },
    },
    strict: true,
    allowPositionals: true,
  })

  if (values.help) return { help: true }

  const organization = positionals[0]
  if (!organization) {
    throw new ConfigError('Missing <organization>.\nRun with --help for usage.')
  }
  if (!/^[0-9a-z-]+$/.test(organization)) {
    throw new ConfigError(
      `"${organization}" is not a valid organization name (allowed: a-z, 0-9, -).`,
    )
  }
  if (!NAMING_MODES.includes(values.naming)) {
    throw new ConfigError(
      `--naming must be one of ${NAMING_MODES.join(', ')} (got "${values.naming}").`,
    )
  }
  if (!METADATA_MODES.includes(values.metadata)) {
    throw new ConfigError(
      `--metadata must be one of ${METADATA_MODES.join(', ')} (got "${values.metadata}").`,
    )
  }
  if (!VERIFY_MODES.includes(values.verify)) {
    throw new ConfigError(
      `--verify must be one of ${VERIFY_MODES.join(', ')} (got "${values.verify}").`,
    )
  }

  return {
    help: false,
    organization,
    outDir: path.resolve(positionals[1] || path.join('export', organization)),
    apiKey: values['api-key'],
    apiHost: values['api-host'],
    naming: values.naming,
    metadata: values.metadata,
    concurrency: Math.min(32, Math.max(1, Number(values.concurrency) || 8)),
    pageSize: Math.min(2000, Math.max(1, Number(values['page-size']) || 500)),
    verify: values.verify,
    retryFailed: values['retry-failed'],
    skipProtected: values['skip-protected'],
    maxImages: Math.max(0, Number(values['max-images']) || 0),
    dryRun: values['dry-run'],
    quiet: values.quiet,
  }
}

async function main() {
  const opts = parseCli(process.argv.slice(2))
  if (opts.help) {
    process.stdout.write(USAGE)
    return 0
  }

  const log = msg => {
    if (!opts.quiet) process.stderr.write(msg + '\n')
  }

  const rokka = createClient({
    apiKey: opts.apiKey,
    apiHost: opts.apiHost,
    concurrency: opts.concurrency,
  })

  if (!opts.dryRun) fs.mkdirSync(opts.outDir, { recursive: true })

  const mfPath = manifestPath(opts.outDir)
  const manifest = loadManifest(mfPath, {
    organization: opts.organization,
    naming: opts.naming,
    metadata: opts.metadata,
    apiHost: opts.apiHost || process.env.ROKKA_API_HOST || null,
  })
  manifest.crawl.sort = SORT

  const { taken, conflicts } = rebuildTaken(manifest, opts.outDir)
  if (conflicts.length) {
    log(
      `warning: ${conflicts.length} filename conflict(s) in the manifest were reset ` +
        'and will be re-allocated.',
    )
  }
  const allocate = createAllocator(taken)
  const checkpoint = createCheckpointer(mfPath, manifest, { every: 250 })

  // ---- signals -----------------------------------------------------------
  let aborted = false
  const isAborted = () => aborted
  let signalArmed = false

  const onSignal = sig => {
    if (signalArmed) {
      process.stderr.write(`\n${sig} again — exiting now.\n`)
      process.exit(130)
    }
    signalArmed = true
    aborted = true
    process.stderr.write(
      `\n${sig} — letting in-flight downloads finish and writing the manifest. ` +
        'Press again to give up on them.\n',
    )
  }
  process.on('SIGINT', () => onSignal('SIGINT'))
  process.on('SIGTERM', () => onSignal('SIGTERM'))
  process.on('exit', () => {
    if (opts.dryRun) return
    try {
      if (checkpoint.dirty) writeManifestSync(mfPath, manifest)
    } catch {
      /* nothing useful to do here */
    }
  })

  // ---- run ---------------------------------------------------------------
  const started = Date.now()
  const stats = {
    listed: 0,
    downloaded: 0,
    skipped: 0,
    failed: 0,
    denied: 0,
    missing: 0,
    bytes: 0,
    metaWritten: 0,
    metaFailed: 0,
  }
  const failures = []
  const metaFailures = []
  const warnings = []
  const renamed = []
  const seen = new Set()
  let total = null
  let fatal = null
  let crawlComplete = false
  let hitMax = false

  const progress = createProgress({ quiet: opts.quiet })
  const onWarn = msg => {
    warnings.push(msg)
    if (warnings.length <= 20) log(`warning: ${msg}`)
  }

  const renderProgress = force => {
    const pct = total ? `${Math.floor((stats.listed / total) * 100)}%` : '--'
    const rate = (stats.downloaded / Math.max(1, (Date.now() - started) / 1000)).toFixed(1)
    progress.render(
      `  ${num(stats.listed)}${total ? ' / ' + num(total) : ''}  ${pct}` +
        `  ok ${num(stats.downloaded)}  skip ${num(stats.skipped)}` +
        `  fail ${num(stats.failed + stats.denied + stats.missing)}` +
        `  ${bytes(stats.bytes)}  ${rate}/s`,
      force,
    )
  }

  /** The sidecar fields of a previous run, to carry into a rewritten entry. */
  function carryMeta(entry) {
    if (!entry || !entry.metaFile) return null
    return {
      metaFile: entry.metaFile,
      metaFingerprint: entry.metaFingerprint || null,
      metaWrittenAt: entry.metaWrittenAt || null,
    }
  }

  /**
   * Write one sidecar, recording rather than throwing on failure.
   *
   * A sidecar that cannot be written must not abort the export or mark the
   * image as failed — the original is the valuable half. FatalFsError still
   * propagates: ENOSPC will hit every subsequent write anyway.
   */
  async function writeMeta(image, metaFile, previous) {
    try {
      const written = await writeSidecar(image, opts.organization, metaFile, opts.outDir)
      stats.metaWritten += 1
      return written
    } catch (err) {
      if (err instanceof FatalFsError) throw err
      stats.metaFailed += 1
      metaFailures.push({
        hash: image.hash,
        name: image.name || '',
        error: describeError(err),
      })
      // Keep the previous fingerprint so the next run retries this sidecar
      // instead of believing it is current.
      return previous
    }
  }

  /** Process one page: allocate serially, then download in parallel. */
  async function processPage(images) {
    const jobs = []
    // Sidecars for images whose BINARY is skipped. Kept apart from `jobs`
    // because the two decisions are independent: a metadata edit leaves
    // binary_hash and size untouched, so a perfectly verified image can still
    // have a stale sidecar, and re-downloading it to notice that would be
    // absurd.
    const metaOnly = []

    for (const image of images) {
      if (opts.maxImages && stats.listed >= opts.maxImages) {
        hitMax = true
        break
      }
      stats.listed += 1
      seen.add(image.hash)

      const entry = manifest.images[image.hash]
      if (entry && entry.name && image.name && entry.name !== image.name) {
        renamed.push({ hash: image.hash, was: entry.name, now: image.name })
      }

      let plan
      try {
        plan = decide(image, entry, opts.outDir, {
          verify: opts.verify,
          retryFailed: opts.retryFailed,
        })
      } catch (err) {
        if (err && err.code && err.code !== 'ENOENT') throw new FatalFsError(err)
        throw err
      }

      const metaPlan = decideMetadata(image, entry, opts.outDir, {
        metadata: opts.metadata,
      })

      if (plan.action === 'skip') {
        stats.skipped += 1
        if (metaPlan.action === 'write') {
          // The binary stays as it is; only the sidecar is rewritten. The
          // recorded filename is reused, so no allocation happens here beyond
          // the sidecar's own.
          //
          // `entry.file` is normally set even for a denied or missing image —
          // the name is allocated before the download is attempted — but
          // rebuildTaken() nulls it when a manifest claims one filename twice.
          // Falling back keeps a metadata-only pass from crashing on that.
          const file = entry.file || allocate(image, opts.naming)
          const metaFile = metaPlan.metaFile || allocateSidecar(taken, file, image)
          metaOnly.push({ image, metaFile })
        }
        continue
      }

      // Allocation is serial and in crawl order, which is what makes it
      // reproducible. A recorded filename is always reused, never re-allocated.
      const file = plan.file || allocate(image, opts.naming)
      // Allocated together with the binary so both names are decided in the
      // same serial pass and cannot race each other through `taken`.
      const metaFile =
        metaPlan.action === 'write'
          ? metaPlan.metaFile || allocateSidecar(taken, file, image)
          : null
      jobs.push({ image, file, metaFile, entry })
    }

    if (jobs.length === 0 && metaOnly.length === 0) {
      renderProgress()
      return
    }

    if (opts.dryRun) {
      for (const job of jobs) {
        stats.downloaded += 1
        if (job.metaFile) stats.metaWritten += 1
        if (!opts.quiet && stats.downloaded <= 40) {
          process.stdout.write(
            `would download  ${job.image.hash}  ->  ${job.file}` +
              (job.metaFile ? ` (+ ${job.metaFile})` : '') +
              '\n',
          )
        }
      }
      for (const job of metaOnly) {
        stats.metaWritten += 1
        if (!opts.quiet && stats.metaWritten <= 40) {
          process.stdout.write(
            `would refresh metadata  ${job.image.hash}  ->  ${job.metaFile}\n`,
          )
        }
      }
      return
    }

    await pLimit(
      opts.concurrency,
      jobs.map(job => async () => {
        if (aborted) return
        // Written first and independently of the download: metadata is the
        // cheap half and we already hold it, so a binary that fails after four
        // attempts still leaves its metadata on disk rather than nothing.
        let meta = carryMeta(job.entry)
        if (job.metaFile) {
          meta = await writeMeta(job.image, job.metaFile, meta)
        }

        const result = await downloadOne(
          rokka,
          opts.organization,
          job.image,
          job.file,
          opts.outDir,
          { verify: opts.verify, attempts: 4, isAborted, onWarn, carry: meta },
        )

        manifest.images[job.image.hash] = result.entry
        checkpoint.touch()

        if (result.ok) {
          stats.downloaded += 1
          stats.bytes += result.bytes
        } else {
          stats[result.status] += 1
          failures.push({
            hash: job.image.hash,
            name: job.image.name || '',
            error: result.error,
          })

          // Fail fast on the first protected image we are not allowed to fetch:
          // finding out after 40 000 downloads instead of after one is the
          // difference between a five-second fix and a wasted afternoon.
          if (
            result.status === 'denied' &&
            job.image.protected &&
            !opts.skipProtected
          ) {
            aborted = true
            fatal = new ConfigError(
              `Organization "${opts.organization}" contains protected images and this\n` +
                'API key cannot download them. The key needs the\n' +
                `  sourceimages:download:protected\n` +
                `role on "${opts.organization}", in addition to sourceimages:read.\n` +
                'Add it, or re-run with --skip-protected to export everything else.',
            )
          }
        }
        renderProgress()
      }),
    )

    // Images whose binary was skipped but whose metadata moved on. Purely
    // local writes, no network, so the concurrency limit is about the
    // filesystem rather than the API.
    await pLimit(
      opts.concurrency,
      metaOnly.map(job => async () => {
        if (aborted) return
        const entry = manifest.images[job.image.hash]
        const written = await writeMeta(job.image, job.metaFile, carryMeta(entry))
        if (written) {
          manifest.images[job.image.hash] = { ...entry, ...written }
          checkpoint.touch()
        }
        renderProgress()
      }),
    )

    checkpoint.maybeWrite()
  }

  try {
    const pages = crawlSourceImages(rokka, opts.organization, {
      pageSize: opts.pageSize,
      onPage: info => {
        if (info.total != null) {
          total = info.total
          manifest.crawl.total = info.total
        }
        if (info.cursor != null) manifest.crawl.lastCursor = info.cursor
        if (!progress.isTty && !opts.quiet && info.items.length) {
          log(`  page ${info.page}: ${info.items.length} images (listed ${num(stats.listed)})`)
        }
      },
    })

    // Buffer a page at a time so allocation stays serial and checkpoints land
    // on page boundaries.
    let page = []
    for await (const image of pages) {
      page.push(image)
      if (page.length >= opts.pageSize) {
        await processPage(page)
        page = []
        if (aborted || hitMax) break
      }
    }
    if (!aborted && page.length) await processPage(page)

    if (!aborted && !hitMax) crawlComplete = true
  } catch (err) {
    if (err instanceof AbortedError) {
      aborted = true
    } else if (err instanceof FatalFsError) {
      fatal = new ConfigError(
        `Filesystem error (${err.code}): ${err.message}\n` +
          `Wrote ${num(stats.downloaded)} image(s) before stopping. Fix it and re-run —\n` +
          'nothing already downloaded will be fetched again.',
      )
    } else if (statusOf(err) !== null || typeof err === 'string') {
      // A broken listing makes the whole export meaningless; there is nothing
      // to salvage by continuing.
      fatal = new ConfigError(
        `Listing source images of "${opts.organization}" failed.\n` +
          `${describeError(err)}\n` +
          (statusOf(err) === 401 || statusOf(err) === 403
            ? 'The API key needs the sourceimages:read role on this organization.'
            : ''),
      )
    } else {
      throw err
    }
  }

  progress.clear()

  // ---- finish ------------------------------------------------------------
  manifest.crawl.complete = crawlComplete
  const outcome = fatal ? 'fatal' : aborted ? 'interrupted' : crawlComplete ? 'complete' : 'partial'

  if (!opts.dryRun) {
    recordRun(manifest, {
      startedAt: new Date(started).toISOString(),
      finishedAt: new Date().toISOString(),
      outcome,
      ...stats,
    })
    checkpoint.touch()
    checkpoint.maybeWrite(true)
  }

  const stale = crawlComplete
    ? Object.keys(manifest.images).filter(h => !seen.has(h))
    : []

  const lines = []
  lines.push('')
  lines.push(
    `=== ${opts.organization} — ${opts.dryRun ? 'dry run' : outcome} in ${duration(Date.now() - started)} ===`,
  )
  lines.push('')
  lines.push(`  Listed        ${num(stats.listed)}${total ? ' of ' + num(total) : ''}`)
  lines.push(
    `  ${opts.dryRun ? 'Would fetch  ' : 'Downloaded   '} ${num(stats.downloaded)}` +
      (opts.dryRun ? '' : `   (${bytes(stats.bytes)})`),
  )
  lines.push(`  Skipped       ${num(stats.skipped)}   (already present and verified)`)
  if (opts.metadata !== 'none') {
    lines.push(
      `  ${opts.dryRun ? 'Would write   ' : 'Metadata     '} ${num(stats.metaWritten)}` +
        `   (sidecars written or refreshed)`,
    )
  }
  if (stats.metaFailed) {
    lines.push(`  Metadata failed ${num(stats.metaFailed)}   (originals unaffected)`)
  }
  if (stats.failed) lines.push(`  Failed        ${num(stats.failed)}`)
  if (stats.denied) {
    lines.push(`  Denied        ${num(stats.denied)}   (protected; key lacks sourceimages:download:protected)`)
  }
  if (stats.missing) {
    lines.push(`  Missing       ${num(stats.missing)}   (deleted between listing and download)`)
  }
  if (renamed.length) {
    lines.push('')
    lines.push(`  Renamed in rokka since export: ${num(renamed.length)}  (files on disk keep their old names)`)
  }
  if (stale.length) {
    lines.push(`  In manifest but not listed now: ${num(stale.length)}  (deleted from rokka; files left in place)`)
  }
  if (warnings.length > 20) {
    lines.push(`  Warnings: ${num(warnings.length)}  (first 20 shown above)`)
  }

  if (failures.length) {
    lines.push('')
    lines.push(`Failures (re-run with --retry-failed):`)
    lines.push(
      table(
        [
          { key: 'hash', label: 'HASH' },
          { key: 'name', label: 'NAME' },
          { key: 'error', label: 'ERROR' },
        ],
        failures.slice(0, 25),
      ),
    )
    if (failures.length > 25) lines.push(`  ... and ${num(failures.length - 25)} more`)
  }

  if (metaFailures.length) {
    lines.push('')
    lines.push('Metadata sidecars that could not be written (re-run to retry):')
    lines.push(
      table(
        [
          { key: 'hash', label: 'HASH' },
          { key: 'name', label: 'NAME' },
          { key: 'error', label: 'ERROR' },
        ],
        metaFailures.slice(0, 25),
      ),
    )
    if (metaFailures.length > 25) {
      lines.push(`  ... and ${num(metaFailures.length - 25)} more`)
    }
  }

  if (!opts.dryRun) {
    lines.push('')
    lines.push(`Manifest: ${mfPath}`)
  }
  lines.push('')
  process.stdout.write(lines.join('\n') + '\n')

  if (fatal) throw fatal
  if (aborted) return 130
  if (stats.failed + stats.denied + stats.missing > 0) return 1
  return 0
}

main()
  .then(code => process.exit(code))
  .catch(err => {
    if (err instanceof ConfigError) {
      console.error(`\n${err.message}\n`)
    } else {
      console.error(`\nFailed: ${describeError(err)}\n`)
      if (process.env.DEBUG) console.error(err)
    }
    process.exit(1)
  })
