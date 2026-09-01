/**
 * End-to-end tests against the mock API. `node test/e2e.test.js`.
 *
 * Covers the behaviours that only show up when the whole thing runs: pagination
 * (both numeric and cursor), idempotency on re-run, repair of a deleted or
 * truncated file, SHA-1 verification, and the protected-image abort.
 */
const assert = require('node:assert')
const { execFile } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const CLI = path.join(__dirname, '..', 'bin', 'export-org.js')

function run(args, env = {}) {
  return new Promise(resolve => {
    execFile(
      process.execPath,
      [CLI, ...args],
      { env: { ...process.env, ...env }, maxBuffer: 32 * 1024 * 1024 },
      (err, stdout, stderr) => {
        resolve({ code: err ? (err.code ?? 1) : 0, stdout, stderr })
      },
    )
  })
}

function startMock(opts) {
  // Fresh module registry so MOCK_* env changes take effect per scenario.
  for (const k of Object.keys(require.cache)) {
    if (k.includes('mock-rokka')) delete require.cache[k]
  }
  const mock = require('./mock-rokka')
  const server = mock.createServer(opts)
  return new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, mock, host: `http://127.0.0.1:${server.address().port}` })
    })
  })
}

let failures = 0
async function test(name, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokka-export-'))
  try {
    await fn(dir)
    console.log(`ok    ${name}`)
  } catch (err) {
    failures += 1
    console.error(`FAIL  ${name}\n      ${err.message}`)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

/**
 * Files that are exported IMAGES.
 *
 * Excludes the metadata sidecars: they are named "<image filename>.json", so
 * without this every count in here would silently double once sidecars were
 * turned on. Reading the manifest is what makes the distinction exact — an
 * image can genuinely be named "photo.jpg.json", and a filter on the extension
 * would drop it from the count.
 */
function countFiles(dir) {
  const sidecars = new Set()
  const mf = path.join(dir, 'rokka-export.json')
  if (fs.existsSync(mf)) {
    const parsed = JSON.parse(fs.readFileSync(mf, 'utf8'))
    for (const entry of Object.values(parsed.images)) {
      if (entry && entry.metaFile) sidecars.add(entry.metaFile)
    }
  }
  return fs
    .readdirSync(dir)
    .filter(
      f =>
        f !== 'rokka-export.json' &&
        !f.startsWith('.') &&
        !f.endsWith('.part') &&
        !sidecars.has(f),
    ).length
}

/** Sidecar filenames recorded in the manifest. */
function countSidecars(dir) {
  const parsed = JSON.parse(fs.readFileSync(path.join(dir, 'rokka-export.json'), 'utf8'))
  return Object.values(parsed.images).filter(e => e && e.metaFile).length
}

async function main() {
  // ---------------------------------------------------------------------
  await test('numeric-offset pagination downloads every image exactly once', async dir => {
    const { server, mock, host } = await startMock({})
    try {
      const r = await run(['testorg', dir, '--page-size=100', '--skip-protected', '--quiet'],
        { ROKKA_API_KEY: 'k', ROKKA_API_HOST: host })
      // 1 denied (protected) + 1 missing (404) are expected, so exit 1.
      assert.strictEqual(r.code, 1, r.stdout + r.stderr)

      const expected = mock.sorted.length - 2 // protected + gone
      assert.strictEqual(countFiles(dir), expected, `files on disk: ${countFiles(dir)}`)

      const mf = JSON.parse(fs.readFileSync(path.join(dir, 'rokka-export.json'), 'utf8'))
      assert.strictEqual(Object.keys(mf.images).length, mock.sorted.length)
      assert.strictEqual(mf.crawl.complete, true)

      // Every filename distinct after case+normalisation folding.
      const keys = new Set(
        Object.values(mf.images).filter(e => e.file).map(e => e.file.normalize('NFC').toLowerCase()),
      )
      assert.strictEqual(
        keys.size,
        Object.values(mf.images).filter(e => e.file).length,
        'filename collision',
      )
    } finally {
      server.close()
    }
  })

  // ---------------------------------------------------------------------
  await test('cursor pagination yields the same set as numeric', async dir => {
    process.env.MOCK_FORCE_CURSOR = '1'
    const { server, mock, host } = await startMock({})
    try {
      const r = await run(['testorg', dir, '--page-size=100', '--skip-protected', '--quiet'],
        { ROKKA_API_KEY: 'k', ROKKA_API_HOST: host })
      assert.strictEqual(r.code, 1, r.stdout)
      const mf = JSON.parse(fs.readFileSync(path.join(dir, 'rokka-export.json'), 'utf8'))
      assert.strictEqual(
        Object.keys(mf.images).length,
        mock.sorted.length,
        'cursor pagination lost rows',
      )
      assert.ok(mf.crawl.lastCursor, 'no cursor was ever recorded')
    } finally {
      server.close()
      delete process.env.MOCK_FORCE_CURSOR
    }
  })

  // ---------------------------------------------------------------------
  await test('re-run is idempotent: everything skipped, nothing re-downloaded', async dir => {
    const { server, mock, host } = await startMock({})
    try {
      const env = { ROKKA_API_KEY: 'k', ROKKA_API_HOST: host }
      await run(['testorg', dir, '--page-size=500', '--skip-protected', '--quiet'], env)
      const before = mock.state.downloads
      const files = countFiles(dir)

      const r2 = await run(['testorg', dir, '--page-size=500', '--skip-protected', '--quiet'], env)
      assert.strictEqual(mock.state.downloads, before, 'second run re-downloaded')
      assert.strictEqual(countFiles(dir), files, 'file count changed')
      const skipped = Number((r2.stdout.match(/Skipped\s+([\d,]+)/) || [])[1]?.replace(/,/g, ''))
      assert.strictEqual(
        skipped,
        mock.sorted.length,
        `expected ${mock.sorted.length} skipped, got ${skipped}`,
      )
    } finally {
      server.close()
    }
  })

  // ---------------------------------------------------------------------
  await test('a deleted file comes back under the same name; a truncated one is repaired', async dir => {
    const { server, mock, host } = await startMock({})
    try {
      const env = { ROKKA_API_KEY: 'k', ROKKA_API_HOST: host }
      await run(['testorg', dir, '--page-size=500', '--skip-protected', '--quiet'], env)

      const mf = JSON.parse(fs.readFileSync(path.join(dir, 'rokka-export.json'), 'utf8'))
      const done = Object.entries(mf.images).filter(([, e]) => e.status === 'done')
      const [, victim] = done[0]
      const [, truncated] = done[1]

      fs.unlinkSync(path.join(dir, victim.file))
      fs.writeFileSync(path.join(dir, truncated.file), 'x')

      const before = mock.state.downloads
      await run(['testorg', dir, '--page-size=500', '--skip-protected', '--quiet'], env)

      assert.strictEqual(mock.state.downloads - before, 2, 'expected exactly 2 re-downloads')
      assert.ok(fs.existsSync(path.join(dir, victim.file)), 'deleted file not restored')
      assert.strictEqual(
        fs.statSync(path.join(dir, truncated.file)).size,
        truncated.bytes,
        'truncated file not repaired',
      )
    } finally {
      server.close()
    }
  })

  // ---------------------------------------------------------------------
  await test('--verify=hash validates bytes end to end', async dir => {
    const { server, mock, host } = await startMock({})
    try {
      const env = { ROKKA_API_KEY: 'k', ROKKA_API_HOST: host }
      await run(['testorg', dir, '--page-size=500', '--verify=hash', '--skip-protected', '--quiet'], env)

      const mf = JSON.parse(fs.readFileSync(path.join(dir, 'rokka-export.json'), 'utf8'))
      const [hash, entry] = Object.entries(mf.images).find(([, e]) => e.status === 'done')
      const onDisk = fs.readFileSync(path.join(dir, entry.file))
      assert.deepStrictEqual(onDisk, mock.bodyFor(hash), 'bytes on disk are not the original')

      // Corrupt one file; --verify=hash must notice, --verify=size must not.
      fs.writeFileSync(path.join(dir, entry.file), Buffer.alloc(onDisk.length, 0x41))
      const before = mock.state.downloads
      await run(['testorg', dir, '--page-size=500', '--skip-protected', '--quiet'], env) // size mode
      assert.strictEqual(mock.state.downloads, before, 'size mode should not notice')

      await run(['testorg', dir, '--page-size=500', '--verify=hash', '--skip-protected', '--quiet'], env)
      assert.strictEqual(mock.state.downloads - before, 1, 'hash mode missed the corruption')
      assert.deepStrictEqual(fs.readFileSync(path.join(dir, entry.file)), mock.bodyFor(hash))
    } finally {
      server.close()
    }
  })

  // ---------------------------------------------------------------------
  await test('a protected image aborts with the role message; --skip-protected continues', async dir => {
    const { server, host } = await startMock({})
    try {
      const env = { ROKKA_API_KEY: 'k', ROKKA_API_HOST: host }
      // Deliberately WITHOUT --skip-protected: this is the fail-fast path.
      const r = await run(['testorg', dir, '--page-size=500', '--quiet'], env)
      assert.strictEqual(r.code, 1)
      assert.match(r.stderr, /sourceimages:download:protected/, r.stderr)

      const dir2 = dir + '-skip'
      const r2 = await run(['testorg', dir2, '--page-size=500', '--skip-protected', '--quiet'], env)
      assert.doesNotMatch(r2.stderr, /sourceimages:download:protected/)
      assert.match(r2.stdout, /Denied\s+1/, r2.stdout)
      fs.rmSync(dir2, { recursive: true, force: true })
    } finally {
      server.close()
    }
  })

  // ---------------------------------------------------------------------
  await test('flaky 503s are retried and eventually succeed', async dir => {
    const { server, mock, host } = await startMock({})
    try {
      await run(['testorg', dir, '--page-size=500', '--skip-protected', '--quiet'],
        { ROKKA_API_KEY: 'k', ROKKA_API_HOST: host })
      const mf = JSON.parse(fs.readFileSync(path.join(dir, 'rokka-export.json'), 'utf8'))
      assert.strictEqual(mf.images[mock.FLAKY].status, 'done', 'flaky image never succeeded')
      assert.strictEqual(mf.images[mock.GONE].status, 'missing')
    } finally {
      server.close()
    }
  })

  // ---------------------------------------------------------------------
  await test('--dry-run writes nothing at all', async dir => {
    const { server, host } = await startMock({})
    try {
      const r = await run(['testorg', dir, '--page-size=500', '--dry-run', '--quiet'],
        { ROKKA_API_KEY: 'k', ROKKA_API_HOST: host })
      assert.strictEqual(r.code, 0, r.stdout + r.stderr)
      assert.ok(!fs.existsSync(path.join(dir, 'rokka-export.json')), 'wrote a manifest')
      assert.strictEqual(countFiles(dir), 0, 'wrote files')
    } finally {
      server.close()
    }
  })

  // ---------------------------------------------------------------------
  await test('changing --naming on an existing directory is refused', async dir => {
    const { server, host } = await startMock({})
    try {
      const env = { ROKKA_API_KEY: 'k', ROKKA_API_HOST: host }
      await run(['testorg', dir, '--max-images=5', '--skip-protected', '--quiet'], env)
      const r = await run(['testorg', dir, '--naming=hash', '--quiet'], env)
      assert.strictEqual(r.code, 1)
      assert.match(r.stderr, /exported with --naming=name-hash/, r.stderr)
    } finally {
      server.close()
    }
  })

  // ---------------------------------------------------------------------
  await test('every image gets a metadata sidecar with all three blocks', async dir => {
    const { server, mock, host } = await startMock({})
    try {
      await run(['testorg', dir, '--page-size=500', '--skip-protected', '--quiet'],
        { ROKKA_API_KEY: 'k', ROKKA_API_HOST: host })

      // A sidecar for EVERY listed image, including the ones whose binary
      // could not be downloaded — metadata is the half we already hold.
      assert.strictEqual(countSidecars(dir), mock.sorted.length, 'not every image got one')

      const mf = JSON.parse(fs.readFileSync(path.join(dir, 'rokka-export.json'), 'utf8'))
      assert.strictEqual(mf.images[mock.GONE].metaFile != null, true, 'no sidecar for a 404 image')
      assert.strictEqual(
        mf.images[mock.PROTECTED].metaFile != null,
        true,
        'no sidecar for a denied image',
      )

      // Pick an image that has all three metadata blocks.
      const withDynamic = mock.sorted.find(im => im.dynamic_metadata)
      const entry = mf.images[withDynamic.hash]
      const doc = JSON.parse(fs.readFileSync(path.join(dir, entry.metaFile), 'utf8'))

      assert.strictEqual(doc.image.hash, withDynamic.hash)
      assert.deepStrictEqual(doc.image.user_metadata, withDynamic.user_metadata)
      assert.deepStrictEqual(doc.image.static_metadata, withDynamic.static_metadata)
      assert.deepStrictEqual(doc.image.dynamic_metadata, withDynamic.dynamic_metadata)
      // Undeclared-but-present API fields must survive verbatim.
      assert.strictEqual(doc.image.entropy, withDynamic.entropy, 'entropy dropped')
      // `link` is per-request, not a property of the image.
      assert.strictEqual(doc.image.link, undefined, 'link should not be persisted')
    } finally {
      server.close()
    }
  })

  // ---------------------------------------------------------------------
  // The reason sidecars need their own freshness check at all.
  await test('a metadata-only change refreshes the sidecar without re-downloading', async dir => {
    const { server, mock, host } = await startMock({})
    try {
      const env = { ROKKA_API_KEY: 'k', ROKKA_API_HOST: host }
      await run(['testorg', dir, '--page-size=500', '--skip-protected', '--quiet'], env)
      const downloadsAfterFirst = mock.state.downloads

      // Edit user_metadata on every image; the bytes, size and binary_hash all
      // stay exactly as they were.
      mock.state.metaBump = 7

      const r = await run(
        ['testorg', dir, '--page-size=500', '--verify=hash', '--skip-protected', '--quiet'],
        env,
      )

      assert.strictEqual(
        mock.state.downloads,
        downloadsAfterFirst,
        'a metadata edit must not re-download anything',
      )

      const written = Number((r.stdout.match(/Metadata\s+([\d,]+)/) || [])[1]?.replace(/,/g, ''))
      assert.strictEqual(written, mock.sorted.length, `refreshed ${written} sidecars`)

      const mf = JSON.parse(fs.readFileSync(path.join(dir, 'rokka-export.json'), 'utf8'))
      const [, entry] = Object.entries(mf.images).find(([, e]) => e.status === 'done')
      const doc = JSON.parse(fs.readFileSync(path.join(dir, entry.metaFile), 'utf8'))
      assert.strictEqual(doc.image.user_metadata.revision, 7, 'sidecar still has stale metadata')

      // And a third run, with nothing changed, rewrites none of them.
      const r3 = await run(['testorg', dir, '--page-size=500', '--skip-protected', '--quiet'], env)
      const again = Number((r3.stdout.match(/Metadata\s+([\d,]+)/) || [])[1]?.replace(/,/g, ''))
      assert.strictEqual(again, 0, `rewrote ${again} unchanged sidecars`)
    } finally {
      mock.state.metaBump = 0
      server.close()
    }
  })

  // ---------------------------------------------------------------------
  await test('a deleted sidecar is restored under the same name', async dir => {
    const { server, mock, host } = await startMock({})
    try {
      const env = { ROKKA_API_KEY: 'k', ROKKA_API_HOST: host }
      await run(['testorg', dir, '--page-size=500', '--skip-protected', '--quiet'], env)

      const mf = JSON.parse(fs.readFileSync(path.join(dir, 'rokka-export.json'), 'utf8'))
      const [, entry] = Object.entries(mf.images).find(([, e]) => e.status === 'done')
      fs.unlinkSync(path.join(dir, entry.metaFile))

      const before = mock.state.downloads
      await run(['testorg', dir, '--page-size=500', '--skip-protected', '--quiet'], env)

      assert.ok(fs.existsSync(path.join(dir, entry.metaFile)), 'sidecar not restored')
      assert.strictEqual(mock.state.downloads, before, 're-downloaded the image too')
    } finally {
      server.close()
    }
  })

  // ---------------------------------------------------------------------
  await test('--metadata=none writes no sidecars', async dir => {
    const { server, host } = await startMock({})
    try {
      const r = await run(
        ['testorg', dir, '--page-size=500', '--metadata=none', '--skip-protected', '--quiet'],
        { ROKKA_API_KEY: 'k', ROKKA_API_HOST: host },
      )
      assert.strictEqual(countSidecars(dir), 0, 'wrote sidecars anyway')
      assert.doesNotMatch(r.stdout, /Metadata/, r.stdout)
      // The .json files present must be the manifest and nothing else.
      const jsons = fs.readdirSync(dir).filter(f => f.endsWith('.json'))
      assert.deepStrictEqual(jsons, ['rokka-export.json'], jsons.join(', '))
    } finally {
      server.close()
    }
  })

  // ---------------------------------------------------------------------
  // A pre-sidecar manifest must gain sidecars without re-fetching a single byte.
  await test('an existing export without sidecars upgrades in place', async dir => {
    const { server, mock, host } = await startMock({})
    try {
      const env = { ROKKA_API_KEY: 'k', ROKKA_API_HOST: host }
      await run(
        ['testorg', dir, '--page-size=500', '--metadata=none', '--skip-protected', '--quiet'],
        env,
      )
      const before = mock.state.downloads
      const images = countFiles(dir)

      await run(['testorg', dir, '--page-size=500', '--skip-protected', '--quiet'], env)

      assert.strictEqual(mock.state.downloads, before, 'upgrade re-downloaded images')
      assert.strictEqual(countFiles(dir), images, 'image count changed')
      assert.strictEqual(countSidecars(dir), mock.sorted.length, 'sidecars missing after upgrade')
    } finally {
      server.close()
    }
  })

  // ---------------------------------------------------------------------
  // A denied/missing image never gets a binary filename, so the sidecar has
  // nothing to hang off until one is derived for it.
  await test('images that never downloaded still get a sidecar on a later run', async dir => {
    const { server, mock, host } = await startMock({})
    try {
      const env = { ROKKA_API_KEY: 'k', ROKKA_API_HOST: host }
      // First pass without sidecars, so the 403 and the 404 are recorded with
      // no `file` at all.
      await run(
        ['testorg', dir, '--page-size=500', '--metadata=none', '--skip-protected', '--quiet'],
        env,
      )
      let mf = JSON.parse(fs.readFileSync(path.join(dir, 'rokka-export.json'), 'utf8'))
      // The filename is allocated BEFORE the download is attempted, so even a
      // 403/404 entry keeps one — and no binary was ever written under it.
      assert.strictEqual(mf.images[mock.GONE].status, 'missing')
      assert.ok(mf.images[mock.GONE].file, 'expected a recorded filename')
      assert.ok(
        !fs.existsSync(path.join(dir, mf.images[mock.GONE].file)),
        'a 404 image should have no file on disk',
      )

      // Second pass with sidecars on. These images are skipped (no
      // --retry-failed) but must still get their metadata.
      const r = await run(['testorg', dir, '--page-size=500', '--skip-protected', '--quiet'], env)
      assert.strictEqual(r.code, 0, r.stdout + r.stderr)

      mf = JSON.parse(fs.readFileSync(path.join(dir, 'rokka-export.json'), 'utf8'))
      for (const hash of [mock.GONE, mock.PROTECTED]) {
        const entry = mf.images[hash]
        assert.ok(entry.metaFile, `no sidecar for ${hash}`)
        const doc = JSON.parse(fs.readFileSync(path.join(dir, entry.metaFile), 'utf8'))
        assert.strictEqual(doc.image.hash, hash)
      }
    } finally {
      server.close()
    }
  })

  // ---------------------------------------------------------------------
  await test('a bad API key fails fast with a role hint', async dir => {
    const { server, host } = await startMock({})
    try {
      const r = await run(['testorg', dir, '--quiet'], { ROKKA_API_HOST: host, ROKKA_API_KEY: '' })
      assert.strictEqual(r.code, 1)
      assert.match(r.stderr, /ROKKA_API_KEY is not set/, r.stderr)
    } finally {
      server.close()
    }
  })

  console.log(failures ? `\n${failures} FAILED` : '\nall e2e tests passed')
  process.exit(failures ? 1 : 0)
}

main()
