/**
 * Unit tests for the pure filename logic. `node test/naming.test.js`.
 *
 * These are the parts that can silently destroy an export (overwrite a file,
 * escape the target directory), so they get tested without touching the API.
 */
const assert = require('node:assert')
const path = require('node:path')

const {
  fsKey,
  sanitize,
  pickExtension,
  deriveFilename,
  createAllocator,
  allocateSidecar,
  MAX_NAME_BYTES,
} = require('../src/naming')
const { metaFingerprint, stableStringify, buildSidecar } = require('../src/metadata')

let passed = 0
function test(name, fn) {
  try {
    fn()
    passed += 1
  } catch (err) {
    console.error(`FAIL  ${name}\n      ${err.message}`)
    process.exitCode = 1
  }
}

const img = (over = {}) => ({
  hash: 'c421f4e8cefe0fd3aab22832f51e85bacda0a47a',
  short_hash: 'c421f4e',
  name: 'bag.jpg',
  format: 'jpg',
  mimetype: 'image/jpeg',
  size: 1234,
  ...over,
})

// --- sanitize -------------------------------------------------------------

test('strips path traversal', () => {
  assert.strictEqual(sanitize('../../etc/passwd'), 'passwd')
  assert.strictEqual(sanitize('/etc/passwd'), 'passwd')
  assert.strictEqual(sanitize('..\\..\\windows\\system32'), 'system32')
})

test('strips leading dots so nothing becomes a dotfile', () => {
  assert.strictEqual(sanitize('.env'), 'env')
  assert.strictEqual(sanitize('..'), '')
})

test('removes control characters', () => {
  assert.strictEqual(sanitize('a\u0000b\nc.jpg'), 'abc.jpg')
})

test('replaces shell/SMB-hostile characters', () => {
  assert.strictEqual(sanitize('a"b<c>d|e?f*g:h.jpg'), 'a_b_c_d_e_f_g_h.jpg')
})

test('empty and whitespace-only names collapse to empty', () => {
  assert.strictEqual(sanitize(''), '')
  assert.strictEqual(sanitize('   '), '')
  assert.strictEqual(sanitize(null), '')
  assert.strictEqual(sanitize(undefined), '')
})

test('trailing dots and spaces are trimmed', () => {
  assert.strictEqual(sanitize('name.jpg. . '), 'name.jpg')
})

// --- extensions -----------------------------------------------------------

test('extension comes from the name when it looks like one', () => {
  assert.strictEqual(pickExtension(img(), 'bag.JPG'), '.jpg')
})

test('falls back to format, then mimetype, then .bin', () => {
  assert.strictEqual(pickExtension(img({ format: 'png' }), 'noext'), '.png')
  assert.strictEqual(
    pickExtension(img({ format: null, mimetype: 'image/tiff' }), 'noext'),
    '.tif',
  )
  assert.strictEqual(
    pickExtension(img({ format: null, mimetype: null }), 'noext'),
    '.bin',
  )
})

// --- deriveFilename -------------------------------------------------------

test('name-hash always appends the short hash', () => {
  assert.strictEqual(deriveFilename(img(), 'name-hash'), 'bag_c421f4e.jpg')
})

test('name mode keeps the bare name', () => {
  assert.strictEqual(deriveFilename(img(), 'name'), 'bag.jpg')
})

test('hash mode uses the full hash', () => {
  assert.strictEqual(
    deriveFilename(img(), 'hash'),
    'c421f4e8cefe0fd3aab22832f51e85bacda0a47a.jpg',
  )
})

test('an empty name falls back to the hash as the stem', () => {
  const out = deriveFilename(img({ name: '' }), 'name-hash')
  assert.ok(out.startsWith('c421f4e8cefe0fd3aab22832f51e85bacda0a47a_'), out)
  assert.ok(out.endsWith('.jpg'), out)
})

test('a 4000-character name is truncated to a usable length', () => {
  const out = deriveFilename(img({ name: 'a'.repeat(4000) + '.jpg' }), 'name-hash')
  assert.ok(
    Buffer.byteLength(out) <= MAX_NAME_BYTES,
    `${Buffer.byteLength(out)} bytes > ${MAX_NAME_BYTES}`,
  )
  assert.ok(out.endsWith('_c421f4e.jpg'), out)
})

test('truncation never splits a multi-byte character', () => {
  const out = deriveFilename(img({ name: 'ä'.repeat(4000) + '.jpg' }), 'name-hash')
  assert.ok(Buffer.byteLength(out) <= MAX_NAME_BYTES)
  assert.strictEqual(out, out.normalize('NFC'))
  assert.ok(!out.includes('�'), 'replacement character in ' + out)
})

test('a reserved device name is escaped', () => {
  assert.strictEqual(deriveFilename(img({ name: 'nul.jpg' }), 'name'), '_nul.jpg')
})

// --- the APFS trap --------------------------------------------------------

const NFC = 'A\u0308rmel.jpg'.normalize('NFC')
const NFD = 'A\u0308rmel.jpg'.normalize('NFD')

test('fsKey folds case and Unicode normalisation', () => {
  assert.notStrictEqual(NFC, NFD, 'fixture is not actually NFC vs NFD')
  assert.strictEqual(fsKey('Bag.jpg'), fsKey('bag.jpg'))
  assert.strictEqual(fsKey(NFC), fsKey(NFD))
})

test('name mode: Bag.jpg and bag.jpg do not collide on disk', () => {
  const taken = new Map()
  const allocate = createAllocator(taken)
  const a = allocate(img({ name: 'Bag.jpg' }), 'name')
  const b = allocate(
    img({ name: 'bag.jpg', hash: 'd'.repeat(40), short_hash: 'd5e6f7a' }),
    'name',
  )
  assert.strictEqual(a, 'Bag.jpg')
  assert.strictEqual(b, 'bag_d5e6f7a.jpg')
  assert.notStrictEqual(fsKey(a), fsKey(b))
})

test('name mode: NFC and NFD spellings do not collide on disk', () => {
  const taken = new Map()
  const allocate = createAllocator(taken)
  const a = allocate(img({ name: NFC }), 'name')
  const b = allocate(
    img({ name: NFD, hash: 'e'.repeat(40), short_hash: 'e5f6a7b' }),
    'name',
  )
  assert.notStrictEqual(fsKey(a), fsKey(b))
})

test('name-hash mode: same name, different images, never collide', () => {
  const taken = new Map()
  const allocate = createAllocator(taken)
  const names = new Set()
  for (const short of ['aaaaaa', 'bbbbbb', 'cccccc']) {
    names.add(
      fsKey(allocate(img({ name: 'bag.jpg', hash: short.repeat(7), short_hash: short }), 'name-hash')),
    )
  }
  assert.strictEqual(names.size, 3)
})

test('name-hash mode: an image named after another suffixed file still resolves', () => {
  const taken = new Map()
  const allocate = createAllocator(taken)
  const a = allocate(img({ name: 'bag.jpg' }), 'name-hash') // bag_c421f4e.jpg
  const b = allocate(
    img({ name: 'bag_c421f4e.jpg', hash: 'f'.repeat(40), short_hash: 'f7a8b9c' }),
    'name-hash',
  )
  assert.strictEqual(a, 'bag_c421f4e.jpg')
  assert.notStrictEqual(fsKey(a), fsKey(b))
})

// --- containment ----------------------------------------------------------

test('no derived filename escapes the output directory', () => {
  const outDir = path.resolve('/tmp/export')
  const hostile = [
    '../../etc/passwd',
    '/etc/passwd',
    '..',
    '.',
    '',
    '....//....//x.jpg',
    'a/b/c/../../../../../../etc/shadow',
  ]
  for (const name of hostile) {
    for (const mode of ['name-hash', 'name', 'hash']) {
      const file = deriveFilename(img({ name }), mode)
      const target = path.resolve(outDir, file)
      assert.ok(
        target === outDir || target.startsWith(outDir + path.sep),
        `"${name}" (${mode}) -> ${file} escaped to ${target}`,
      )
      assert.ok(!file.includes('/'), `"${name}" (${mode}) -> ${file} has a separator`)
    }
  }
})

// --- sidecar naming -------------------------------------------------------

test('sidecar name is the image name plus .json', () => {
  const taken = new Map()
  assert.strictEqual(allocateSidecar(taken, 'bag_c421f4e.jpg', img()), 'bag_c421f4e.jpg.json')
})

test('sidecar keeps the image extension, so photo.jpg and photo.png differ', () => {
  const taken = new Map()
  const a = allocateSidecar(taken, 'photo.jpg', img())
  const b = allocateSidecar(taken, 'photo.png', img({ hash: 'b'.repeat(40) }))
  assert.notStrictEqual(a, b)
})

test('sidecar yields to an image genuinely named "<something>.json"', () => {
  // In --naming=name mode an image can be called "photo.jpg.json" and get
  // exactly the filename another image's sidecar wants. The image must win.
  const taken = new Map([[fsKey('photo.jpg.json'), 'someotherhash']])
  const side = allocateSidecar(taken, 'photo.jpg', img())
  assert.notStrictEqual(side, 'photo.jpg.json')
  assert.ok(side.endsWith('.json'), side)
})

test('sidecar names stay within the 255-byte component limit, .part included', () => {
  // deriveFilename budgets to 250 bytes; ".json" + ".part" is 10 more, which
  // overflows APFS and ext4. The 4000-character fixture name hits this.
  const long = deriveFilename(img({ name: 'a'.repeat(4000) + '.jpg' }), 'name-hash')
  const taken = new Map()
  const side = allocateSidecar(taken, long, img())
  assert.ok(
    Buffer.byteLength(side + '.part', 'utf8') <= 255,
    `${Buffer.byteLength(side + '.part', 'utf8')} bytes: ${side}`,
  )
})

test('a colliding overlong sidecar still fits with its suffix', () => {
  const long = deriveFilename(img({ name: 'ä'.repeat(4000) + '.jpg' }), 'name-hash')
  const taken = new Map([[fsKey(long + '.json'), 'other']])
  const side = allocateSidecar(taken, long, img())
  assert.ok(
    Buffer.byteLength(side + '.part', 'utf8') <= 255,
    `${Buffer.byteLength(side + '.part', 'utf8')} bytes`,
  )
})

// --- metadata fingerprint -------------------------------------------------

test('fingerprint ignores key order', () => {
  const a = { hash: 'x', user_metadata: { a: 1, b: 2 }, static_metadata: { z: { y: 1 } } }
  const b = { static_metadata: { z: { y: 1 } }, user_metadata: { b: 2, a: 1 }, hash: 'x' }
  assert.strictEqual(metaFingerprint(a), metaFingerprint(b))
})

test('fingerprint respects array order', () => {
  // detection_face `data` is an ordered list; reordering it is a real change.
  const a = { hash: 'x', static_metadata: { d: { data: [1, 2] } } }
  const b = { hash: 'x', static_metadata: { d: { data: [2, 1] } } }
  assert.notStrictEqual(metaFingerprint(a), metaFingerprint(b))
})

test('fingerprint ignores link but sees every other field', () => {
  const base = { hash: 'x', name: 'a.jpg', entropy: 1 }
  assert.strictEqual(
    metaFingerprint({ ...base, link: '/one' }),
    metaFingerprint({ ...base, link: '/two' }),
  )
  // A rename, a protected flip and a re-detected entropy are all invisible to
  // a size or hash check on the binary, so the fingerprint must catch them.
  assert.notStrictEqual(metaFingerprint(base), metaFingerprint({ ...base, name: 'b.jpg' }))
  assert.notStrictEqual(metaFingerprint(base), metaFingerprint({ ...base, protected: true }))
  assert.notStrictEqual(metaFingerprint(base), metaFingerprint({ ...base, entropy: 2 }))
})

test('fingerprint is stable across a serialise/parse round trip', () => {
  const image = { hash: 'x', user_metadata: { b: 2, a: [3, { d: 4, c: 5 }] } }
  const doc = buildSidecar(image, 'org')
  const round = JSON.parse(stableStringify(doc.image))
  assert.strictEqual(metaFingerprint(image), metaFingerprint(round))
})

test('sidecar drops link and keeps undeclared API fields', () => {
  const doc = buildSidecar(
    { hash: 'x', link: '/sourceimages/o/x', entropy: 3.5, locked: true },
    'org',
  )
  assert.strictEqual(doc.image.link, undefined)
  assert.strictEqual(doc.image.entropy, 3.5)
  assert.strictEqual(doc.image.locked, true)
})

console.log(`${passed} passed${process.exitCode ? ', some FAILED' : ''}`)
