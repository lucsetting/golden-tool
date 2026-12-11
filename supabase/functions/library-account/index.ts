// The Library's account (thesacredtest.com/app): what a Comprador da Library does before having a session.
// - POST JSON {action, ...} from the Library, cross-origin: CORS `*`, OPTIONS answered. No Supabase token (verify_jwt off).
// - link {token} -> 200 {email} (to fill "Create your password") · 404 invalid · 410 used · 403 refunded.
// - set_password {token, password} -> creates the Supabase Auth account with the email confirmed, or changes the password of
//   the account that already has this email (the Golden Tool app's included); every Link de senha of that email stops
//   working; library_buyers.password_set_at is set. -> 200 {email}; the Library then signs in with email and password.
//   Shorter than the project's minimum -> 400 weak. Link errors as above.
// - Logs never carry an address, a token or a password.
import { createClient, type SupabaseClient } from 'jsr:@supabase/supabase-js@2'
import { hashToken } from '../_shared/sacred-test.ts'

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'POST, OPTIONS',
  'access-control-allow-headers': 'authorization, apikey, content-type, x-client-info',
}
const reply = (status: number, body: Record<string, string>) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, 'content-type': 'application/json' } })
const MIN_PASSWORD = 6 // the project's minimum in Supabase Auth

type Fail = { status: number; error: string }
const SERVER: Fail = { status: 500, error: 'server' }

/** The email of a Link de senha that can still create the password, or why not. */
async function checkLink(db: SupabaseClient, token: unknown): Promise<{ email: string } | Fail> {
  if (typeof token !== 'string' || !token) return { status: 404, error: 'invalid' }
  const link = await db.from('library_password_links').select('email, used_at').eq('token_hash', await hashToken(token)).maybeSingle()
  if (link.error) return log('link lookup', link.error.message)
  if (!link.data) return { status: 404, error: 'invalid' }
  if (link.data.used_at) return { status: 410, error: 'used' }
  const buyer = await db.from('library_buyers').select('status').eq('email', link.data.email).maybeSingle()
  if (buyer.error) return log('buyer lookup', buyer.error.message)
  if (!buyer.data) return { status: 404, error: 'invalid' }
  if (buyer.data.status !== 'active') return { status: 403, error: 'refunded' }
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

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS })
  if (req.method !== 'POST') return reply(405, { error: 'method' })

  let body: unknown
  try { body = await req.json() } catch { return reply(400, { error: 'bad_request' }) }
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return reply(400, { error: 'bad_request' })
  const f = body as Record<string, unknown>

  const db = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, { auth: { persistSession: false } })
  let result: { email: string } | Fail
  if (f.action === 'link') result = await checkLink(db, f.token)
  else if (f.action === 'set_password') result = await setPassword(db, f.token, f.password)
  else return reply(400, { error: 'unknown_action' })
  return 'error' in result ? reply(result.status, { error: result.error }) : reply(200, { email: result.email })
})
