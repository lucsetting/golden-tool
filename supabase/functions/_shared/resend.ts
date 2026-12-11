// Sending one email through Resend, for every function here. Each product sends from its own domain with its own key
// (a "Sending access" key that can send only from that domain).
export type Sender = { keyEnv: string; fromEnv: string; from: string; replyTo: string }
export type Email = { to: string; subject: string; text: string; html: string }
export type EmailError = { retry: boolean; msg: string }

/** A log line with every email address in it (raw or URL-encoded) masked: a database or Resend error can quote one. */
export const maskEmails = (line: string): string => line.replace(/[^\s"'<>()[\]{},;:]*(?:@|%40)[^\s"'<>()[\]{},;:]*/gi, '<email>')

/** Escapes text for HTML (text and attribute values). */
export const esc = (s: string): string => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)

/** Sends one email. Returns undefined when sent, otherwise what went wrong and whether trying again can help. */
export async function sendEmail(sender: Sender, idempotencyKey: string, email: Email): Promise<EmailError | undefined> {
  const key = Deno.env.get(sender.keyEnv)
  if (!key) return { retry: true, msg: `${sender.keyEnv} not set` }
  try {
    const res = await fetch(Deno.env.get('RESEND_API_URL') ?? 'https://api.resend.com/emails', {
      method: 'POST',
      // The key makes a repeated call for the same thing (a Digistore24 retry) send nothing twice.
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json', 'idempotency-key': idempotencyKey },
      body: JSON.stringify({
        from: Deno.env.get(sender.fromEnv) ?? sender.from,
        to: [email.to], reply_to: sender.replyTo, subject: email.subject, text: email.text, html: email.html,
      }),
    })
    if (res.ok) return undefined
    const body = await res.text()
    // 422 is Resend refusing the message itself (an address that cannot receive). A 409 other than
    // concurrent_idempotent_requests is the idempotency key already used for another message (Digistore24 calling again
    // after the Lead changed their name, or with a new Link de senha in it): the first email went out. Either way the same
    // call again fails the same way. Anything else (service down, rate limit, a key that stopped working, the first call
    // with this key still sending) can succeed later, so the caller must try again.
    const final = res.status === 422 || (res.status === 409 && !body.includes('concurrent_idempotent_requests'))
    return { retry: !final, msg: `${res.status} ${body.slice(0, 200)}` }
  } catch (e) {
    return { retry: true, msg: String(e) }
  }
}
