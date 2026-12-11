// Runs library-import.ts (needs deno) against a stand-in for the database and for Resend, and checks each mode.
// Usage: node supabase/scripts/library-import.test.mjs   -> prints "library-import test OK" or throws.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const sha = (s) => createHash('sha256').update(s).digest('hex')
let buyers // the stand-in library_buyers: { email, name, status, source, password_set_at, import_email_at }
let links = [] // the stand-in library_password_links: { email, token_hash }
let emails = [] // what Resend accepted: { headers, body }
const keys = new Map() // Resend's idempotency keys: key -> the body first sent with it
const requests = [] // every request the tool makes: { method, path, body }
let resendStatus = 200
let readFails = false // the buyers lookup fails, with a message that quotes the request, addresses included
let markFails = '' // marking this email as emailed fails
const matches = (row, params) => [...params].every(([k, v]) => ['select', 'on_conflict', 'columns'].includes(k) ||
  (v.startsWith('eq.') ? String(row[k]) === v.slice(3) : v.startsWith('in.(') ? v.slice(4, -1).split(',').map((x) => x.replace(/^"|"$/g, '')).includes(row[k]) : true))
const tokenOf = (m) => (m.body.text.match(/https:\/\/thesacredtest\.com\/app\/welcome\/#link=([A-Za-z0-9_-]+)\s/) ?? [])[1]

const server = createServer((req, res) => {
  let raw = ''
  req.on('data', (c) => (raw += c)).on('end', () => {
    const body = JSON.parse(raw || 'null')
    requests.push({ method: req.method, path: req.url, body })
    const u = new URL(req.url, 'http://x')
    const send = (status, value) => res.writeHead(status, { 'content-type': 'application/json' }).end(value === undefined ? '' : JSON.stringify(value))
    if (u.pathname === '/rest/v1/library_buyers') {
      if (req.method === 'GET') {
        if (readFails) return send(500, { message: `stand-in down for ${decodeURIComponent(req.url)} and ${req.url}` })
        return send(200, buyers.filter((r) => matches(r, u.searchParams)))
      }
      if (req.method === 'POST') {
        // Prefer: resolution=ignore-duplicates -> ON CONFLICT DO NOTHING; the answer has only the rows inserted.
        assert.match(req.headers.prefer, /resolution=ignore-duplicates/)
        const added = body.filter((row) => !buyers.some((b) => b.email === row.email))
        buyers.push(...added.map((row) => ({ status: 'active', password_set_at: null, import_email_at: null, ...row })))
        return send(201, added)
      }
      if (req.method === 'PATCH' && u.searchParams.get('email') === `eq.${markFails}`) return send(500, { message: 'stand-in down' })
      if (req.method === 'PATCH') { for (const row of buyers.filter((r) => matches(r, u.searchParams))) Object.assign(row, body); return send(204) }
    }
    if (u.pathname === '/rest/v1/library_password_links') {
      if (req.method === 'POST') { links.push(body); return send(201) }
      if (req.method === 'DELETE') { links = links.filter((r) => !matches(r, u.searchParams)); return send(204) }
    }
    if (u.pathname === '/emails') {
      if (resendStatus !== 200) return send(resendStatus, { message: `stand-in refused ${body.to}` })
      // Resend: the same key with another message within 24 hours is refused with 409 and nothing is sent.
      const key = req.headers['idempotency-key']
      if (keys.has(key) && keys.get(key) !== raw) return send(409, { statusCode: 409, name: 'invalid_idempotent_request', message: 'Same idempotency key used with a different request payload.' })
      if (!keys.has(key)) { keys.set(key, raw); emails.push({ headers: req.headers, body, at: Date.now() }) }
      return send(200, { id: 'stand-in' })
    }
    send(404, { message: `stand-in has no ${req.method} ${u.pathname}` })
  })
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const stubUrl = `http://127.0.0.1:${server.address().port}`
const ENV = { SUPABASE_URL: stubUrl, SUPABASE_SERVICE_ROLE_KEY: 'test-role', SACRED_TEST_RESEND_API_KEY: 'sacred-key', RESEND_API_URL: `${stubUrl}/emails` }

const script = join(dirname(fileURLToPath(import.meta.url)), 'library-import.ts')
let output = '' // everything the tool ever printed, checked at the end
async function run(args, env = ENV) {
  requests.length = 0
  const childEnv = { ...process.env, DENO_NO_PACKAGE_JSON: '1', NO_COLOR: '1' }
  for (const k of Object.keys(ENV)) delete childEnv[k] // never the shell's own project or key
  const child = spawn('deno', ['run', '--allow-net', '--allow-env', '--allow-read', script, ...args], { env: { ...childEnv, ...env }, stdio: ['ignore', 'pipe', 'pipe'] })
  let out = '', err = ''
  child.stdout.on('data', (d) => (out += d)); child.stderr.on('data', (d) => (err += d))
  const code = await new Promise((r) => child.on('close', r))
  output += out + err
  // "key: value" lines -> { key: value }
  const counts = Object.fromEntries(out.split('\n').filter((l) => l.includes(': ')).map((l) => [l.slice(0, l.indexOf(': ')).trim(), l.slice(l.indexOf(': ') + 2).trim()]))
  return { code, out, err, counts, writes: requests.filter((q) => q.method !== 'GET' && q.path !== '/emails'), sent: requests.filter((q) => q.path === '/emails') }
}

// Fake people only. Their addresses and names must never show up in what the tool prints.
const dir = mkdtempSync(join(tmpdir(), 'library-import-'))
const csv = join(dir, 'buyers.csv')
writeFileSync(csv, '\ufeffemail,name,source\n' + [
  'zebediah.quux@example.com,ZEBEDIAH QUUX,import', // a name in capitals: "Zebediah"
  '"  Ottoline.Varga@Example.com ","ottoline van varga",lead', // spaces and capitals around the email
  'zebediah.quux@example.com,Zebediah Quux,import', // the same person again
  'no-name@example.com,,import',
  'not-an-email,Xavier Wobble,import',
  'already@example.com,Prudence Already,import', // already a Comprador da Library
  'refunded@example.com,Rufus Refunded,import',
  'has-password@example.com,Hortense Password,import',
  'odd-source@example.com,Odile Odd,partner',
].join('\n') + '\n')
const json = join(dir, 'buyers.json')
writeFileSync(json, JSON.stringify([
  { email: 'zebediah.quux@example.com', name: 'ZEBEDIAH QUUX', source: 'import' },
  { email: '  Ottoline.Varga@Example.com ', name: 'ottoline van varga', source: 'lead' },
  { email: 'zebediah.quux@example.com', name: 'Zebediah Quux', source: 'import' },
  { email: 'no-name@example.com', name: '', source: 'import' },
  { email: 'not-an-email', name: 'Xavier Wobble', source: 'import' },
  { email: 'already@example.com', name: 'Prudence Already', source: 'import' },
  { email: 'refunded@example.com', name: 'Rufus Refunded', source: 'import' },
  { email: 'has-password@example.com', name: 'Hortense Password', source: 'import' },
  { email: 'odd-source@example.com', name: 'Odile Odd', source: 'partner' },
]))
const SECRETS = /example|\w@\w|%40|zebediah|quux|ottoline|varga|xavier|wobble|prudence|rufus|hortense|odile/i

try {
  buyers = [
    { email: 'already@example.com', name: 'Prudence', status: 'active', source: 'lead', password_set_at: null, import_email_at: null },
    { email: 'refunded@example.com', name: 'Rufus', status: 'refunded', source: 'import', password_set_at: null, import_email_at: null },
    { email: 'has-password@example.com', name: 'Hortense', status: 'active', source: 'import', password_set_at: '2026-12-10T12:00:00.000Z', import_email_at: null },
  ]

  // Dry run (the default): only counts, nothing written, nothing sent. The same from the CSV and from the JSON.
  for (const args of [[csv], [json, '--dry-run']]) {
    const r = await run(args)
    assert.equal(r.code, 0, r.err)
    assert.deepEqual(r.counts, {
      mode: 'dry-run', 'rows read': '9', 'invalid email': '1', 'invalid source': '1', duplicates: '1', 'valid buyers': '6',
      'with a name': '5', 'without a name': '1', 'already in library_buyers': '3', 'would insert': '3',
    }, r.out)
    assert.deepEqual([r.writes.length, r.sent.length], [0, 0])
  }
  // Without the project's keys the dry run still counts the file; writing and sending refuse to start.
  let r = await run([csv], {})
  assert.deepEqual([r.code, r.counts['valid buyers'], r.counts['already in library_buyers']], [0, '6', 'unknown (SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY not set)'])
  for (const args of [[csv, '--write'], [csv, '--send', '--yes'], [csv, '--check']]) {
    r = await run(args, {})
    assert.notEqual(r.code, 0, args.join(' '))
    assert.match(r.err, /SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are needed/)
    assert.equal(requests.length, 0)
  }

  // Write: the missing buyers become Compradores da Library (active, the file's source, the first name). Those already there
  // are counted and left alone: never overwritten, never a second row.
  r = await run([csv, '--write'])
  assert.equal(r.code, 0, r.err)
  assert.deepEqual([r.counts.mode, r.counts.inserted, r.counts['already there, left alone']], ['write', '3', '3'], r.out)
  assert.deepEqual(r.writes.length, 1)
  assert.deepEqual(r.writes[0].body.map((b) => [b.email, b.name, b.source, b.status]), [
    ['zebediah.quux@example.com', 'Zebediah', 'import', 'active'],
    ['ottoline.varga@example.com', 'Ottoline', 'lead', 'active'],
    ['no-name@example.com', '', 'import', 'active'],
  ])
  assert.deepEqual(buyers.find((b) => b.email === 'already@example.com'), { email: 'already@example.com', name: 'Prudence', status: 'active', source: 'lead', password_set_at: null, import_email_at: null })
  assert.equal(buyers.length, 6)
  // Again: nothing new.
  r = await run([csv, '--write'])
  assert.deepEqual([r.code, r.counts.inserted, r.counts['already there, left alone'], r.writes.length, buyers.length], [0, '0', '6', 0, 6])

  // Send refuses without --yes, and without the Sacred Test's Resend key.
  for (const [args, env, why] of [[[csv, '--send'], ENV, /--yes/], [[csv, '--send', '--yes'], { ...ENV, SACRED_TEST_RESEND_API_KEY: '' }, /SACRED_TEST_RESEND_API_KEY/]]) {
    r = await run(args, env)
    assert.notEqual(r.code, 0)
    assert.match(r.err, why)
    assert.deepEqual([requests.length, emails.length], [0, 0])
  }

  // Send: every buyer of the file who is a Comprador da Library, active, without a password and not emailed yet gets one
  // email from The Sacred Test with a new Link de senha. The refunded one and the one with a password get nothing.
  r = await run([csv, '--send', '--yes'])
  assert.equal(r.code, 0, r.err)
  assert.deepEqual([r.counts.mode, r.counts.sent, r.counts['already sent earlier (Resend 409)'], r.counts.failed], ['send', '4', '0', '0'], r.out)
  assert.deepEqual([r.counts['skipped, not in library_buyers'], r.counts['skipped, refunded'], r.counts['skipped, password already set'], r.counts['skipped, import email already sent']], ['0', '1', '1', '0'])
  assert.deepEqual(emails.map((m) => m.body.to[0]).sort(), ['already@example.com', 'no-name@example.com', 'ottoline.varga@example.com', 'zebediah.quux@example.com'])
  for (const m of emails) {
    const to = m.body.to[0]
    // One key per person, the same on every run: Resend sends nothing twice within 24 hours.
    assert.equal(m.headers['idempotency-key'], `import-${sha(to).slice(0, 32)}`)
    assert.equal(m.headers.authorization, 'Bearer sacred-key')
    assert.deepEqual([m.body.from, m.body.reply_to], ['The Sacred Test <support@thesacredtest.com>', 'support@thesacredtest.com'])
    assert.equal(m.body.subject, 'Your Library now has a password')
    // The button is a new Link de senha of this person: only its hash in the database.
    const token = tokenOf(m)
    assert.ok(token, 'the Link de senha in the text')
    assert.equal(m.body.html.split(`href="https://thesacredtest.com/app/welcome/#link=${token}"`).length - 1, 2, 'a button and a plain link')
    assert.deepEqual(links.filter((l) => l.token_hash === sha(token)).map((l) => l.email), [to])
    // Only The Sacred Test: no other domain, no company, no order footer.
    for (const part of [m.body.subject, m.body.text, m.body.html, m.body.from, m.body.reply_to]) {
      for (const d of part.match(/[a-z0-9-]+(\.[a-z0-9-]+)*\.(com|io|us|org|net|online|app)\b/gi) ?? []) assert.equal(d.toLowerCase(), 'thesacredtest.com')
      assert.doesNotMatch(part, /golden tool|LLC|Inc\b/i)
    }
    for (const part of [m.body.text, m.body.html]) assert.doesNotMatch(part, /Order [A-Z0-9]/, 'no order footer')
    assert.ok(buyers.find((b) => b.email === to).import_email_at, 'marked as emailed')
  }
  const hi = (to) => emails.find((m) => m.body.to[0] === to).body.text.split('\n')[0]
  // The name saved in library_buyers: the first name from the file, or the one already there.
  assert.deepEqual(['zebediah.quux@example.com', 'ottoline.varga@example.com', 'already@example.com', 'no-name@example.com'].map(hi), ['Hi Zebediah,', 'Hi Ottoline,', 'Hi Prudence,', 'Hi,'])
  assert.equal(links.length, 4)
  // Paced to stay under Resend's rate limit.
  const at = emails.map((m) => m.at)
  for (let i = 1; i < at.length; i++) assert.ok(at[i] - at[i - 1] >= 500, `gap ${at[i] - at[i - 1]} ms`)

  // Again: nothing sent, no new link.
  r = await run([csv, '--send', '--yes'])
  assert.deepEqual([r.code, r.counts.sent, r.counts['skipped, import email already sent'], r.sent.length, links.length], [0, '0', '4', 0, 4], r.out)

  // The mark was lost (say the run stopped right after Resend accepted): within 24 hours Resend refuses the same key with
  // another Link de senha (409), so nothing goes twice. Counted as sent earlier, marked, and the unsent link deleted.
  buyers.find((b) => b.email === 'zebediah.quux@example.com').import_email_at = null
  r = await run([csv, '--send', '--yes'])
  assert.deepEqual([r.code, r.counts.sent, r.counts['already sent earlier (Resend 409)'], r.sent.length, emails.length, links.length], [0, '0', '1', 1, 4, 4], r.out)
  assert.ok(buyers.find((b) => b.email === 'zebediah.quux@example.com').import_email_at)

  // Resend down: failed, not marked, the link deleted, and the run says so (exit 1). The next run tries again.
  const ottoline = buyers.find((b) => b.email === 'ottoline.varga@example.com')
  ottoline.import_email_at = null
  keys.delete(`import-${sha('ottoline.varga@example.com').slice(0, 32)}`) // more than 24 hours later
  resendStatus = 500
  r = await run([csv, '--send', '--yes'])
  assert.deepEqual([r.code, r.counts.sent, r.counts.failed, ottoline.import_email_at, links.length], [1, '0', '1', null, 4], r.out)
  assert.match(r.err, /email failed: 500/)
  resendStatus = 200
  r = await run([csv, '--send', '--yes'])
  assert.deepEqual([r.code, r.counts.sent, r.counts.failed, emails.length, links.length], [0, '1', '0', 5, 5], r.out)

  // Sent, but the mark fails: the run says so (exit 1); running again within 24 hours marks it without a second email.
  const noName = buyers.find((b) => b.email === 'no-name@example.com')
  noName.import_email_at = null
  keys.delete(`import-${sha('no-name@example.com').slice(0, 32)}`)
  markFails = 'no-name@example.com'
  r = await run([csv, '--send', '--yes'])
  assert.deepEqual([r.code, r.counts.sent, r.counts['sent but not marked (run --send again within 24 hours)'], noName.import_email_at, emails.length], [1, '1', '1', null, 6], r.out)
  markFails = ''
  r = await run([csv, '--send', '--yes'])
  assert.deepEqual([r.code, r.counts.sent, r.counts['already sent earlier (Resend 409)'], emails.length, links.length], [0, '0', '1', 6, 6], r.out)
  assert.ok(noName.import_email_at)

  // Check: where the file's buyers stand.
  ottoline.password_set_at = '2026-12-12T12:00:00.000Z'
  r = await run([csv, '--check'])
  assert.equal(r.code, 0, r.err)
  assert.deepEqual([r.counts.mode, r.counts['in library_buyers'], r.counts.active, r.counts['password set'], r.counts['import email sent']], ['check', '6', '5', '2', '4'], r.out)
  assert.deepEqual([r.writes.length, r.sent.length], [0, 0])

  // A database error that quotes the request (addresses in it, raw and URL-encoded): reported without them.
  readFails = true
  r = await run([csv, '--check'])
  assert.equal(r.code, 1)
  assert.match(r.err, /reading library_buyers failed/)
  readFails = false

  assert.doesNotMatch(output, SECRETS)
  console.log('library-import test OK')
} catch (e) {
  console.error(output)
  throw e
} finally {
  server.close()
  rmSync(dir, { recursive: true, force: true })
}
