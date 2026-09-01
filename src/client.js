/**
 * Rokka client + shared error helpers.
 *
 * `require('rokka')` exports `{ Rokka, default }` — the package has no
 * `exports` map and its `main` is a CommonJS rollup bundle, so the class has
 * to be destructured. Calling the module itself as a factory (the pre-4.0
 * style) does not work here.
 */
const http = require('node:http')
const https = require('node:https')
const { Rokka } = require('rokka')

const DEFAULT_API_HOST = 'https://api.rokka.io'

/**
 * Keep-alive agent matching the API host's protocol.
 *
 * This has to follow the protocol: node-fetch takes whatever agent it is given
 * and an https.Agent on an http:// URL does not error, it HANGS — which then
 * looks like a dead API rather than a config mistake. Only shows up when
 * pointing --api-host at a local mock or dev instance over http.
 */
function agentFor(host, concurrency) {
  const opts = { keepAlive: true, maxSockets: Math.max(16, concurrency * 2) }
  let protocol = 'https:'
  try {
    protocol = new URL(host).protocol
  } catch {
    /* fall back to https */
  }
  return protocol === 'http:' ? new http.Agent(opts) : new https.Agent(opts)
}

/** Errors we raise ourselves, so bin/ can print them without a stack trace. */
class ConfigError extends Error {}

function createClient({ apiKey, apiHost, concurrency = 8 } = {}) {
  const key = apiKey || process.env.ROKKA_API_KEY
  if (!key) {
    throw new ConfigError(
      'ROKKA_API_KEY is not set.\n' +
        'Copy env.example to .env, put a key with sourceimages:read on the\n' +
        'organization in it, and run via\n' +
        '  node --env-file=.env bin/export-org.js <organization>\n' +
        'or pass --api-key=<key>.',
    )
  }

  const host = apiHost || process.env.ROKKA_API_HOST || DEFAULT_API_HOST

  const config = {
    apiKey: key,
    transport: {
      // 30000 (the library default) is tight for a 100 MB original.
      requestTimeout: 120000,
      // 429/502/503/504 and fetch rejections are retried for us here. What is
      // NOT covered is a body that dies mid-transfer — see fetchWithRetry in
      // download.js, which adds its own attempts on top.
      //
      // Deliberately lower than the library default of 10: our own retry
      // multiplies with this one, and against a genuinely unreachable host
      // 10 x 4 attempts with backoff means a single image can stall for
      // minutes before the run reports anything.
      retries: 3,
      minTimeout: 1000,
      maxTimeout: 10000,
      randomize: true,
      // Without keep-alive every download opens a fresh TLS connection, which
      // dominates the wall clock at any real concurrency. Honoured by the
      // library: it passes transport.agent straight into the fetch options.
      agent: agentFor(host, concurrency),
    },
  }

  if (host !== DEFAULT_API_HOST) config.apiHost = host

  return new Rokka(config)
}

/**
 * The rokka client throws its response object (not an Error) on any status
 * >= 400, carrying `statusCode`, `body`, `error` and `message`.
 */
function statusOf(err) {
  return err && typeof err.statusCode === 'number' ? err.statusCode : null
}

function describeError(err) {
  const status = statusOf(err)
  if (status === null) {
    // stream2buffer() in rokka.js rejects with a plain template string, not an
    // Error ("error converting stream - ..."), so `.message` is undefined.
    // Do not lose the text.
    if (typeof err === 'string') return err
    return err && err.message ? err.message : String(err)
  }
  const body = err.body
  const detail =
    body && typeof body === 'object'
      ? body.error && body.error.message
        ? body.error.message
        : body.message || JSON.stringify(body)
      : String(body)
  return `HTTP ${status}: ${detail}`
}

module.exports = { createClient, statusOf, describeError, ConfigError }
