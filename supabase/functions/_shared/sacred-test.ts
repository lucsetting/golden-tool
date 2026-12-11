// What the functions of The Sacred Test share: its sender, the Link de senha and its emails.
// Only The Sacred Test in them: no Nevian, no Golden Tool, no company footer.
import type { SupabaseClient } from 'jsr:@supabase/supabase-js@2'
import { type Email, esc, type Sender } from './resend.ts'

// The same check as EMAIL_RE in /thrive/index.html, for an email trimmed and in lowercase.
export const EMAIL_RE = /^[^\s@<>"',;]{1,64}@[^\s@<>"',;]{1,253}\.[a-z]{2,24}$/i

/** A name as the Library keeps it: the characters /thrive strips are stripped, at most 40 (the Library's NAME_MAX). */
export const cleanName = (name: string): string => name.replace(/[<>&"`]/g, '').trim().slice(0, 40)

export const SACRED_TEST: Sender = { keyEnv: 'SACRED_TEST_RESEND_API_KEY', fromEnv: 'SACRED_TEST_EMAIL_FROM', from: 'The Sacred Test <support@thesacredtest.com>', replyTo: 'support@thesacredtest.com' }

const WELCOME_URL = 'https://thesacredtest.com/app/welcome/'
const SITE_ORIGINS = ['https://thesacredtest.com', 'https://www.thesacredtest.com']

/** CORS for the pages of thesacredtest.com (or www): their Origin echoed; any other site gets none, so its page can neither
 *  send JSON here nor read an answer. */
export function siteCors(req: Request): Record<string, string> {
  const origin = req.headers.get('origin') ?? ''
  return SITE_ORIGINS.includes(origin) ? { 'access-control-allow-origin': origin, vary: 'Origin' } : { vary: 'Origin' }
}

/** The database keeps only this of a Link de senha token: SHA-256, lowercase hex. */
export async function hashToken(token: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token))
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

/** Creates a Link de senha for this email (lowercase) and returns its address and the saved hash, or the database error. It
 *  stays valid until the password is created; several can be valid at once. The token is 32 random bytes in base64url: only
 *  its hash is saved. */
export async function createPasswordLink(db: SupabaseClient, email: string): Promise<{ url: string; tokenHash: string } | { error: string }> {
  const token = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
  const tokenHash = await hashToken(token)
  const { error } = await db.from('library_password_links').insert({ email, token_hash: tokenHash })
  if (error) return { error: error.message }
  // base64url has no character to escape in an HTML attribute or text.
  return { url: `${WELCOME_URL}#link=${token}`, tokenHash }
}

/** The look of every Sacred Test email: a greeting, a few lines, one gold button and the same link written out. */
function layout(p: { subject: string; title: string; name: string; lines: string[]; button: string; url: string; after: string[]; footer?: string }): Omit<Email, 'to'> {
  const hi = p.name ? `Hi ${p.name},` : 'Hi,'
  const text = [hi, '', ...p.lines, '', `${p.button}: ${p.url}`, '', ...p.after, '', 'Need help? Reply to this email.', ...(p.footer ? ['', p.footer] : []), ''].join('\n')
  const html = `<!doctype html><html lang="en"><body style="margin:0;padding:0;background:#f5f5f7">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f5f5f7"><tr><td align="center" style="padding:32px 16px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px;background:#ffffff;border:1px solid #e5e5e7;border-radius:12px;font-family:Georgia,'Times New Roman',serif;color:#1a1206">
<tr><td style="padding:32px 32px 8px;font-size:15px;font-weight:600">The Sacred Test</td></tr>
<tr><td style="padding:8px 32px 0;font-size:24px;line-height:1.25;font-weight:600">${esc(p.title)}</td></tr>
<tr><td style="padding:16px 32px 0;font-size:16px;line-height:1.5">${[hi, ...p.lines].map(esc).join('<br>')}</td></tr>
<tr><td style="padding:24px 32px 0"><a href="${p.url}" style="display:inline-block;background:#e0a91d;color:#1a1206;text-decoration:none;font-size:16px;font-weight:600;padding:14px 28px;border-radius:10px">${esc(p.button)}</a></td></tr>
<tr><td style="padding:24px 32px 0;font-size:16px;line-height:1.5">${p.after.map(esc).join('<br>')}</td></tr>
<tr><td style="padding:24px 32px 0;font-size:14px;line-height:1.5;color:#6e6e73">Button not working? Copy this link: <a href="${p.url}" style="color:#6e6e73;word-break:break-all">${p.url}</a><br>Need help? Reply to this email.</td></tr>
${p.footer ? `<tr><td style="padding:24px 32px 0;font-size:12px;line-height:1.5;color:#6e6e73">${esc(p.footer)}</td></tr>\n` : ''}<tr><td style="padding:0 0 32px"></td></tr>
</table></td></tr></table></body></html>`
  return { subject: p.subject, text, html }
}

/** The E-mail da Library, after a purchase: the button is the Link de senha. */
export function libraryEmail(to: string, name: string, orderId: string, url: string): Email {
  return {
    to,
    ...layout({
      subject: 'Your Library is ready', title: 'Your Library is ready', name, url, button: 'Create my password',
      lines: ['Thank you for your order. Your Library is ready, with your name on it.', 'Tap the button below and choose a password. Your email is already filled in.'],
      after: ['Nothing to download. It opens right in your browser.', 'Next time, type thesacredtest.com/app in your browser and sign in with your email and password.'],
      footer: `Order ${orderId}`,
    }),
  }
}

/** For a buyer who had the Library before it had a password (supabase/scripts/library-import.ts): the button is the Link de senha. */
export function importEmail(to: string, name: string, url: string): Email {
  return {
    to,
    ...layout({
      subject: 'Your Library now has a password', title: 'Your Library now has a password', name, url, button: 'Create my password',
      lines: ['The Library you got with your order now opens with your email and a password, so only you can open it, on any phone.', 'Tap the button below and choose your password. Your email is already filled in.'],
      after: ['Nothing to download. It opens right in your browser.', 'Next time, type thesacredtest.com/app in your browser and sign in with your email and password.'],
    }),
  }
}

/** A new Link de senha asked for at the Library's entry, by a Comprador da Library who has not created the password yet. */
export function passwordLinkEmail(to: string, name: string, url: string): Email {
  return {
    to,
    ...layout({
      subject: 'Create your password', title: 'Create your password', name, url, button: 'Create my password',
      lines: ['Here is your link to open your Library.', 'Tap the button below and choose a password. Your email is already filled in.'],
      after: ['Next time, type thesacredtest.com/app in your browser and sign in with your email and password.', 'Did not ask for this? You can ignore this email.'],
    }),
  }
}

/** "Forgot password?" at the Library's entry: a new Link de senha to choose another password. */
export function forgotPasswordEmail(to: string, name: string, url: string): Email {
  return {
    to,
    ...layout({
      subject: 'Choose a new password', title: 'Choose a new password', name, url, button: 'Choose a new password',
      lines: ['You tapped "Forgot password?" in your Library.', 'Tap the button below and choose a new password. Your email is already filled in.'],
      after: ['Did not ask for this? You can ignore this email. Your password stays the same.'],
    }),
  }
}
