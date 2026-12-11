// The Library's account (thesacredtest.com/app): what a Comprador da Library does before having a session.
// - POST JSON {action, ...} from the Library, cross-origin: CORS `*`, OPTIONS answered. No Supabase token (verify_jwt off).
// - link {token} -> 200 {email} (to fill "Create your password") · 404 invalid · 410 used · 403 refunded.
// - set_password {token, password} -> creates the Supabase Auth account with the email confirmed, or changes the password of
//   the account that already has this email (the Golden Tool app's included); every Link de senha of that email stops
//   working; library_buyers.password_set_at is set. -> 200 {email}; the Library then signs in with email and password.
//   Shorter than the project's minimum -> 400 weak. Link errors as above.
// - status {email} -> 200 {state}: refunded · not_found · password · link_sent. forgot {email} -> 200 {ok:true} always.
// - A refunded Comprador da Library is refused by every action, in the one buyer lookup they all share.
// - Logs never carry an address, a token or a password.
import { createClient, type SupabaseClient } from 'jsr:@supabase/supabase-js@2'
import { hashToken } from '../_shared/sacred-test.ts'

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'POST, OPTIONS',
  'access-control-allow-headers': 'authorization, apikey, content-type, x-client-info',
}
const reply = (status: number, body: Record<string, unknown>) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, 'content-type': 'application/json' } })
const MIN_PASSWORD = 6 // the project's minimum in Supabase Auth

type Fail = { status: number; error: string }
const SERVER: Fail = { status: 500, error: 'server' }
const REFUNDED: Fail = { status: 403, error: 'refunded' }

/** The Comprador da Library of this email (lowercase) while active, null when there is none. A refunded one is refused
 *  here, for every action: 403 refunded. */
async function activeBuyer(db: SupabaseClient, email: string): Promise<{ password_set_at: string | null } | null | Fail> {
  const buyer = await db.from('library_buyers').select('status, password_set_at').eq('email', email).maybeSingle()
  if (buyer.error) return log('buyer lookup', buyer.error.message)
  if (buyer.data && buyer.data.status !== 'active') return REFUNDED
  return buyer.data
}

/** The email of a Link de senha that can still create the password, or why not. */
async function checkLink(db: SupabaseClient, token: unknown): Promise<{ email: string } | Fail> {
  if (typeof token !== 'string' || !token) return { status: 404, error: 'invalid' }
  const link = await db.from('library_password_links').select('email, used_at').eq('token_hash', await hashToken(token)).maybeSingle()
  if (link.error) return log('link lookup', link.error.message)
  if (!link.data) return { status: 404, error: 'invalid' }
  if (link.data.used_at) return { status: 410, error: 'used' }
  const buyer = await activeBuyer(db, link.data.email)
  if (!buyer) return { status: 404, error: 'invalid' }
  if ('error' in buyer) return buyer
  return { email: link.data.email }
}

function log(step: string, message: string): Fail {
  console.log(`library-account ${step} failed: ${message}`)
  return SERVER
}

async function setPassword(db: SupabaseClient, token: unknown, password: unknown): Promise<{ email: string } | Fail> {
  const link = await checkLink(db, token)
  if ('error' in link) return link
  if (typeof password !== 'string' || password.length < MIN_PASSWORD) return { status: 400, error: 'weak' }
  const { email } = link
  // An account with this email may already exist (the Golden Tool app shares the project): change its password then.
  const existing = await db.rpc('library_auth_user_id', { p_email: email })
  if (existing.error) return log('account lookup', existing.error.message)
  const auth = existing.data
    ? await db.auth.admin.updateUserById(existing.data, { password, email_confirm: true })
    : await db.auth.admin.createUser({ email, password, email_confirm: true })
  if (auth.error) return auth.error.code === 'weak_password' ? { status: 400, error: 'weak' } : log('auth', auth.error.message)
  const now = new Date().toISOString()
  const used = await db.from('library_password_links').update({ used_at: now }).eq('email', email).is('used_at', null)
  if (used.error) return log('links update', used.error.message)
  const buyer = await db.from('library_buyers').update({ password_set_at: now, updated_at: now }).eq('email', email)
  if (buyer.error) return log('buyer update', buyer.error.message)
  console.log(`library-account password set (${existing.data ? 'existing' : 'new'} account)`)
  return { email }
}

const lower = (email: unknown): string => (typeof email === 'string' ? email.trim().toLowerCase() : '')

/** What the Library's entry shows for this email. */
async function status(db: SupabaseClient, email: unknown): Promise<{ state: string } | Fail> {
  const buyer = await activeBuyer(db, lower(email))
  if (!buyer) return { state: 'not_found' }
  if ('error' in buyer) return buyer === REFUNDED ? { state: 'refunded' } : buyer
  // #27: link_sent sends a new Link de senha here (at most one every 5 minutes).
  return { state: buyer.password_set_at ? 'password' : 'link_sent' }
}

/** "Forgot password?": a new Link de senha for an active Comprador da Library (#27 sends it); the same answer for anyone. */
async function forgot(db: SupabaseClient, email: unknown): Promise<{ ok: true } | Fail> {
  const buyer = await activeBuyer(db, lower(email))
  if (buyer && 'error' in buyer && buyer !== REFUNDED) return buyer
  return { ok: true }
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS })
  if (req.method !== 'POST') return reply(405, { error: 'method' })

  let body: unknown
  try { body = await req.json() } catch { return reply(400, { error: 'bad_request' }) }
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return reply(400, { error: 'bad_request' })
  const f = body as Record<string, unknown>

  const db = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, { auth: { persistSession: false } })
  let result: { email: string } | { state: string } | { ok: true } | Fail
  if (f.action === 'link') result = await checkLink(db, f.token)
  else if (f.action === 'set_password') result = await setPassword(db, f.token, f.password)
  else if (f.action === 'status') result = await status(db, f.email)
  else if (f.action === 'forgot') result = await forgot(db, f.email)
  else return reply(400, { error: 'unknown_action' })
  return 'error' in result ? reply(result.status, { error: result.error }) : reply(200, result)
})
