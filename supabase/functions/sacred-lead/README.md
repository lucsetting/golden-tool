# sacred-lead

Saves the Lead of The Sacred Test: the first name and email typed on `thesacredtest.com/thrive` go to `public.sacred_leads` (table in `supabase/schema.sql`). `digistore-ipn` reads that table to decide which email a buyer gets. Only the service role reads or writes the table (row level security on, no policy).

| Request | Effect |
|---|---|
| `POST`, text body with the JSON from `/thrive` (`email`, `name`, ...) | `204`. Row upserted by email: lowercase, no surrounding spaces; the newest name wins. Every other field (quiz answers, tracking, ...) is dropped. |
| email that fails the page's own check, or a body that is not a JSON object | `400`, nothing written |
| anything but `POST` | `405` |
| database error | `500` (logged without the address) |

The name loses the characters the page strips (`<>&"` and backtick) and is cut to 40 characters (the Library's limit). An answer to `https://thesacredtest.com` or `https://www.thesacredtest.com` carries that origin in `access-control-allow-origin` (with `Vary: Origin`); any other origin gets none (the page's fallback `fetch` is cross-origin; the beacon reads nothing).

## Deploy

Create the table first (section 3 of `supabase/schema.sql`, in the SQL editor), then:

```bash
npx supabase functions deploy sacred-lead --no-verify-jwt
```

No Supabase token check: `navigator.sendBeacon` sends no token. `supabase/config.toml` sets `verify_jwt = false` for this function, so any deploy from the repository root keeps it off; `--no-verify-jwt` does the same. A fake Lead can only be a name and a valid email, and receives the Library only if it also pays with that email. `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` are provided automatically.

URL used by `/thrive`: `https://YOUR-PROJECT-REF.supabase.co/functions/v1/sacred-lead`

## Local test

```bash
node supabase/functions/digistore-ipn/test.mjs
```

Needs `deno`. The last block of that file runs this function against a stand-in for the database: saving, the newer name, invalid emails and dropped fields. Run it before each deploy.
