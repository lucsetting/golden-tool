// The Lead from thesacredtest.com/thrive: first name and email, saved in public.sacred_leads (one row per email).
// - POST with a text body holding the JSON that /thrive builds (sendLead): a text/plain beacon, so no preflight and no
//   Supabase token (deployed with --no-verify-jwt). Only `email` and `name` are read; the quiz, tracking and the rest are dropped.
// - Email: trimmed, lowercase, the page's own check. Name: the characters the page strips are stripped, at most 40.
// - 204 saved (the same email again replaces the name), 400 invalid, 405 not POST, 500 database error.
import { createClient } from 'jsr:@supabase/supabase-js@2'
import { cleanName, EMAIL_RE, siteCors } from '../_shared/sacred-test.ts'

// The fallback fetch of the page is cross-origin (CORS only for thesacredtest.com and www); the beacon does not read the answer.
Deno.serve(async (req) => {
  const reply = (status: number) => new Response(null, { status, headers: siteCors(req) })
  if (req.method !== 'POST') return reply(405)

  let j: unknown
  try { j = JSON.parse(await req.text()) } catch { return reply(400) }
  if (typeof j !== 'object' || j === null || Array.isArray(j)) return reply(400)
  const f = j as Record<string, unknown>
  const email = typeof f.email === 'string' ? f.email.trim().toLowerCase() : ''
  if (!EMAIL_RE.test(email)) return reply(400)
  const name = cleanName(typeof f.name === 'string' ? f.name : '')

  const db = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, { auth: { persistSession: false } })
  const { error } = await db.from('sacred_leads').upsert({ email, name, updated_at: new Date().toISOString() }, { onConflict: 'email' })
  if (error) {
    console.log(`sacred-lead db error: ${error.message}`) // never the address
    return reply(500)
  }
  return reply(204)
})
