// Makes the buyers listed in a local file Compradores da Library of The Sacred Test, and sends each one, once, an email to
// create the Library password. The file stays outside Git; the tool prints only counts, never an address or a name.
//   deno run --allow-net --allow-env --allow-read supabase/scripts/library-import.ts <file.csv|file.json> [mode]
//   modes: --dry-run (default) · --write · --send --yes · --check      (see the README, "Library import")
// File: rows of email, name (the full name: only the first name is kept), source (import or lead; empty means import).
import { createClient } from 'jsr:@supabase/supabase-js@2'
import { parse } from 'jsr:@std/csv@1'
import { sendEmail } from '../functions/_shared/resend.ts'
import { cleanName, createPasswordLink, EMAIL_RE, hashToken, importEmail, SACRED_TEST } from '../functions/_shared/sacred-test.ts'

type Buyer = { email: string; name: string; source: string }

const args = Deno.args.filter((a) => !a.startsWith('--'))
const flags = new Set(Deno.args.filter((a) => a.startsWith('--')))
const modes = ['--dry-run', '--write', '--send', '--check'].filter((m) => flags.delete(m))
flags.delete('--yes')
if (args.length !== 1 || modes.length > 1 || flags.size) usage()
const mode = modes[0]?.slice(2) ?? 'dry-run'

function usage(): never {
  console.error('usage: library-import.ts <file.csv|file.json> [--dry-run | --write | --send --yes | --check]')
  Deno.exit(2)
}

/** Stops with a message that never carries an address or a name. */
function fail(message: string): never {
  console.error(`library-import: ${redact(message)}`)
  Deno.exit(1)
}

const buyers = new Map<string, Buyer>() // by email

/** Takes out of a message anything that could be an address (raw or URL-encoded, as in a request that failed) or a name. */
function redact(message: string): string {
  let out = message.replace(/\S*(@|%40)\S*/gi, '<redacted>')
  for (const { name } of buyers.values()) if (name.length > 1) out = out.replaceAll(name, '<name>').replaceAll(encodeURIComponent(name), '<name>')
  return out
}

/** The first name of a full name, cleaned like a Lead's name. One registered in capitals or in lowercase reads "Maria". */
function firstName(full: string): string {
  const first = cleanName(full).split(/\s+/)[0]
  if (first !== first.toUpperCase() && first !== first.toLowerCase()) return first
  return first.charAt(0).toUpperCase() + first.slice(1).toLowerCase()
}

// Read the file. A parse error is reported without its text: it can quote the file.
let rows: unknown[]
try {
  const raw = (await Deno.readTextFile(args[0])).replace(/^\ufeff/, '')
  rows = args[0].toLowerCase().endsWith('.json') ? JSON.parse(raw) : parse(raw, { skipFirstRow: true })
} catch {
  fail('could not read the file: a JSON array, or a CSV with the header email,name,source')
}
if (!Array.isArray(rows)) fail('could not read the file: a JSON array, or a CSV with the header email,name,source')

const count = { read: rows.length, invalidEmail: 0, invalidSource: 0, duplicates: 0 }
for (const row of rows) {
  const r = (typeof row === 'object' && row ? row : {}) as Record<string, unknown>
  const email = String(r.email ?? '').trim().toLowerCase()
  const source = String(r.source ?? '').trim().toLowerCase() || 'import'
  if (!EMAIL_RE.test(email)) count.invalidEmail++
  else if (source !== 'import' && source !== 'lead') count.invalidSource++
  else if (buyers.has(email)) count.duplicates++
  else buyers.set(email, { email, name: firstName(String(r.name ?? '')), source })
}

const env = (k: string) => Deno.env.get(k) ?? ''
const db = env('SUPABASE_URL') && env('SUPABASE_SERVICE_ROLE_KEY')
  ? createClient(env('SUPABASE_URL'), env('SUPABASE_SERVICE_ROLE_KEY'), { auth: { persistSession: false } })
  : null
if (mode !== 'dry-run' && !db) fail('SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are needed')
if (mode === 'send' && !env('SACRED_TEST_RESEND_API_KEY')) fail('SACRED_TEST_RESEND_API_KEY is needed')
if (mode === 'send' && !Deno.args.includes('--yes')) fail('this sends real emails: add --yes')

type Row = { email: string; name: string; status: string; password_set_at: string | null; import_email_at: string | null }
/** The library_buyers rows of the file's buyers, by email. ponytail: one request with every email in it, fine for hundreds. */
async function saved(columns: string): Promise<Map<string, Row>> {
  if (!db) fail('SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are needed')
  if (!buyers.size) return new Map()
  const { data, error } = await db.from('library_buyers').select(columns).in('email', [...buyers.keys()])
  if (error) fail(`reading library_buyers failed: ${error.message}`)
  return new Map((data as unknown as Row[]).map((r) => [r.email, r]))
}

const print = (counts: Record<string, string | number>) => {
  for (const [k, v] of Object.entries(counts)) console.log(`${k}: ${v}`)
}

const all = [...buyers.values()]
print({
  mode, 'rows read': count.read, 'invalid email': count.invalidEmail, 'invalid source': count.invalidSource, duplicates: count.duplicates,
  'valid buyers': buyers.size, 'with a name': all.filter((b) => b.name).length, 'without a name': all.filter((b) => !b.name).length,
})

if (mode === 'dry-run') {
  if (!db) {
    print({ 'already in library_buyers': 'unknown (SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY not set)' })
  } else {
    const have = await saved('email')
    print({ 'already in library_buyers': have.size, 'would insert': buyers.size - have.size })
  }
} else if (mode === 'write') {
  // Only the buyers not there yet, and ON CONFLICT DO NOTHING besides: an existing Comprador da Library is never overwritten.
  const have = await saved('email')
  const missing = all.filter((b) => !have.has(b.email)).map((b) => ({ email: b.email, name: b.name, source: b.source, status: 'active' }))
  let inserted = 0
  if (missing.length) {
    const { data, error } = await db!.from('library_buyers').upsert(missing, { onConflict: 'email', ignoreDuplicates: true }).select('email')
    if (error) fail(`writing library_buyers failed: ${error.message}`)
    inserted = data.length
  }
  print({ inserted, 'already there, left alone': buyers.size - inserted })
} else if (mode === 'check') {
  const rows = [...(await saved('email, status, password_set_at, import_email_at')).values()]
  print({
    'in library_buyers': rows.length, active: rows.filter((r) => r.status === 'active').length,
    'password set': rows.filter((r) => r.password_set_at).length, 'import email sent': rows.filter((r) => r.import_email_at).length,
  })
} else {
  // send: one email per person, paced under Resend's rate limit (2 requests a second by default).
  const GAP_MS = 600
  const rows = await saved('email, name, status, password_set_at, import_email_at')
  const skipped = { notSaved: 0, refunded: 0, password: 0, emailed: 0 }
  let sent = 0, before = 0, failed = 0, unmarked = 0, tried = 0
  for (const b of all) {
    const row = rows.get(b.email)
    if (!row) { skipped.notSaved++; continue }
    if (row.status !== 'active') { skipped.refunded++; continue }
    if (row.password_set_at) { skipped.password++; continue }
    if (row.import_email_at) { skipped.emailed++; continue }
    if (tried++) await new Promise((r) => setTimeout(r, GAP_MS))
    const link = await createPasswordLink(db!, b.email)
    if ('error' in link) { failed++; console.error(redact(`link insert failed: ${link.error}`)); continue }
    // The same key for this person on every run: within 24 hours Resend sends nothing twice. The mark below covers later runs.
    const bad = await sendEmail(SACRED_TEST, `import-${(await hashToken(b.email)).slice(0, 32)}`, importEmail(b.email, row.name, link.url))
    // A 409 that is not "still sending" is that key already used for this person's email, with another link: it went out.
    const earlier = bad !== undefined && !bad.retry && bad.msg.startsWith('409')
    if (bad) await db!.from('library_password_links').delete().eq('token_hash', link.tokenHash) // its email did not go
    if (bad && !earlier) { failed++; console.error(redact(`email failed: ${bad.msg}`)); continue }
    const now = new Date().toISOString()
    const mark = await db!.from('library_buyers').update({ import_email_at: now, updated_at: now }).eq('email', b.email)
    if (mark.error) { unmarked++; console.error(redact(`email sent, marking it failed: ${mark.error.message}`)) }
    if (earlier) before++
    else sent++
  }
  print({
    sent, 'already sent earlier (Resend 409)': before, failed, 'sent but not marked (run --send again within 24 hours)': unmarked,
    'skipped, not in library_buyers': skipped.notSaved, 'skipped, refunded': skipped.refunded,
    'skipped, password already set': skipped.password, 'skipped, import email already sent': skipped.emailed,
  })
  if (failed || unmarked) Deno.exit(1)
}
