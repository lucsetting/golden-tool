# library-account

The account of the Library of The Sacred Test (`thesacredtest.com/app`, ADR 0004 of lucsetting/sacred-test-site). Only a Comprador da Library (`public.library_buyers`) has an account. The first password is created only through a Link de senha (`public.library_password_links`), which `digistore-ipn` puts in the E-mail da Library: whoever knows a buyer's email cannot create the password for them. Accounts live in this project's Supabase Auth, shared with the Golden Tool app; no Supabase Auth email is ever sent for The Sacred Test.

`POST` JSON `{action, ...}`, from the Library (cross-origin: an answer to `https://thesacredtest.com` or `https://www.thesacredtest.com` carries that origin in `access-control-allow-origin`, with `Vary: Origin`; any other origin gets none; `OPTIONS` answers `204`).

| Action | Answer |
|---|---|
| `link` `{token}` | `200 {email}`: the link can still create the password (the Library fills the email in). `404 {error:"invalid"}` unknown token, `410 {error:"used"}` the password was already created, `403 {error:"refunded"}` the buyer is `refunded`. |
| `set_password` `{token, password}` | `200 {email}`: the Auth account is created with the email confirmed, or, when an account with that email already exists (the Golden Tool app's included), its password changes. Every session of that account then ends (`library_end_sessions`: sign-up is open for the Golden Tool app, so someone may have signed up with a buyer's email first), every link of that email stops working and `password_set_at` is set. The Library then signs in with email and password. `400 {error:"weak"}` shorter than 6 (the project's minimum); link errors as above. |
| `status` `{email}` | `200 {state}`, for the Library's entry: `password` (the password exists: the entry asks for it), `link_sent` (an active buyer without a password: a new link goes by email), `not_found`, `refunded` (the Comprador da Library was refunded: the Library says so, with the support email). `500` when that email could not go (its link is deleted, so asking again can send). |
| `forgot` `{email}` | "Forgot password?": a new link by email to an active buyer. `200 {ok:true}` whatever happened (an empty or invalid email included), so the answer never tells whether an email bought. A refunded Comprador da Library gets no link and no email. |
| anything else | `400`; not `POST`: `405`; database or Auth failure: `500 {error:"server"}` |

The address in `status` and `forgot` is trimmed and lowercased. At most one link email per address every 5 minutes: a link of that email made in the last 5 minutes (asked for here, or the purchase's E-mail da Library from `digistore-ipn`) holds the next one back, and the answer stays the same. Those emails come from "The Sacred Test <support@thesacredtest.com>" with `SACRED_TEST_RESEND_API_KEY`, like the E-mail da Library (`_shared/sacred-test.ts`); nothing of Nevian or Golden Tool in them.

Every action refuses a refunded Comprador da Library (`digistore-ipn` marks them on a refund, chargeback or missed payment), in the buyer lookup they share. A link is looked up by the SHA-256 of its token; the token itself is never stored. Logs never carry an address, a token or a password.

## Deploy

Create the tables and the functions first (sections 4 to 7 of `supabase/schema.sql`, in the SQL editor; section 7, `library_accounts`, is the Conta the Library itself reads and writes; sections 6 and 7 can be run again), then:

```bash
npx supabase functions deploy library-account --no-verify-jwt
```

No Supabase token check: the buyer has no session yet. `supabase/config.toml` sets `verify_jwt = false` for this function, so any deploy from the repository root keeps it off; `--no-verify-jwt` does the same. The token of the Link de senha is the proof. `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` are provided automatically; `SACRED_TEST_RESEND_API_KEY` is the secret `digistore-ipn` already uses.

URL used by the Library: `https://YOUR-PROJECT-REF.supabase.co/functions/v1/library-account`

## Local test

```bash
node supabase/functions/digistore-ipn/test.mjs
```

Needs `deno`. The last block of that file runs this function against a stand-in for the database, Auth and Resend that keeps what it writes: a valid, unknown, used and refunded link, a short password, a new account, an account that already existed, each `status` answer (`refunded` included), `forgot` (nothing for a refunded buyer), the 5-minute limit and an email that does not go. Run it before each deploy.
