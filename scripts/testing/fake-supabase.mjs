// A tiny stand-in for the parts of Supabase Auth that scripts/verify-supabase.ps1 talks to, so that script can be
// tested without a project. It is NOT Supabase: it only mimics the request/response shapes we rely on
//   POST /auth/v1/token?grant_type=password   -> { access_token, expires_in, ... }
//   GET  /auth/v1/.well-known/jwks.json       -> { keys: [...] }   (asymmetric mode)
// and issues tokens with iss = <base>/auth/v1, aud = authenticated.  Test credentials only.
//
//   node scripts/testing/fake-supabase.mjs --mode hs256|es256 [--port N] [--secret S] [--aud authenticated]
//        [--ttl 3600] [--bad-password-only]   prints one line "READY <base-url>" when listening
import crypto from 'node:crypto'
import http from 'node:http'

const arg = (name, dflt) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : dflt }
const mode = arg('mode', 'hs256')
const port = Number(arg('port', 0))
const secret = arg('secret', 'fake-supabase-jwt-secret-0123456789abcdef')
const aud = arg('aud', 'authenticated')
const ttl = Number(arg('ttl', 3600))
const EMAIL = 'tester@example.test'
const PASSWORD = 'fake-test-password'
const b64u = (v) => Buffer.from(v).toString('base64url')

const kid = 'fake-key-1'
const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' })
const jwk = { ...publicKey.export({ format: 'jwk' }), kid, alg: 'ES256', use: 'sig' }

let base = ''
function mint(sub) {
  const header = { alg: mode === 'es256' ? 'ES256' : 'HS256', typ: 'JWT', ...(mode === 'es256' ? { kid } : {}) }
  const now = Math.floor(Date.now() / 1000)
  const payload = { sub, aud, role: 'authenticated', iss: `${base}/auth/v1`, iat: now, exp: now + ttl, email: EMAIL }
  const signing = `${b64u(JSON.stringify(header))}.${b64u(JSON.stringify(payload))}`
  const sig = mode === 'es256'
    ? crypto.sign('sha256', Buffer.from(signing), { key: privateKey, dsaEncoding: 'ieee-p1363' })
    : crypto.createHmac('sha256', secret).update(signing).digest()
  return `${signing}.${b64u(sig)}`
}

const server = http.createServer((req, res) => {
  const send = (code, body) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)) }
  const url = new URL(req.url, 'http://x')
  if (req.method === 'POST' && url.pathname === '/auth/v1/token' && url.searchParams.get('grant_type') === 'password') {
    if (!req.headers.apikey) return send(401, { message: 'No API key found in request' })
    let raw = ''
    req.on('data', (c) => (raw += c))
    req.on('end', () => {
      let b = {}
      try { b = JSON.parse(raw) } catch { /* fall through to invalid */ }
      if (b.email !== EMAIL || b.password !== PASSWORD) return send(400, { error_code: 'invalid_credentials', msg: 'Invalid login credentials' })
      send(200, { access_token: mint('11111111-2222-4333-8444-555555555555'), token_type: 'bearer', expires_in: ttl, refresh_token: 'fake-refresh' })
    })
    return
  }
  if (req.method === 'GET' && url.pathname === '/auth/v1/.well-known/jwks.json') {
    return mode === 'es256' ? send(200, { keys: [jwk] }) : send(404, { msg: 'not found' })
  }
  send(404, { msg: 'not found' })
})
server.listen(port, '127.0.0.1', () => {
  base = `http://127.0.0.1:${server.address().port}`
  console.log(`READY ${base}`)
})
