# digistore-ipn

Receives Digistore24 IPNs. A payment for Golden Tool itself sends the buyer an email (through Resend): when the buyer is a Lead of The Sacred Test, the E-mail da Library (after saving the Comprador da Library and a Link de senha), otherwise the Golden Tool access email. A payment for an add-on writes an `entitlements` row (by buyer email). Contract: [IPN guide](https://www.digistore24.com/download/ipn/examples/ipn/digistore_ipn.pdf) and [example receiver](https://www.digistore24.com/download/ipn/examples/ipn/ipn_receiver.php).

| Digistore24 event | Effect |
|---|---|
| `on_payment`, Golden Tool, the buyer is a Lead | `library_buyers` row by email, `active` (a refunded Lead who buys again gets the Library back), with the Lead's name and the order; a new row has source `lead`, a row already there keeps its source, a new `library_password_links` row, and the E-mail da Library to the buyer, from The Sacred Test: its button is the Link de senha. |
| `on_payment`, Golden Tool, anyone else | access email to the buyer: a link to the app and the address to sign in with. No row. |
| `on_payment`, add-on | row `active` |
| `on_refund`, `on_chargeback`, `on_payment_missed`, add-on | row `refunded` (inserted if missing) |
| the same three for Golden Tool | the buyer's `library_buyers` row turns `refunded`, if there is one (an update, never an insert): the Library closes for a Comprador da Library, a direct Golden Tool purchase stays without effect. No email. |
| `connection_test`, anything else, unknown product | `200 OK`, ignored (logged) |

Bad signature: 403. Missing email/order_id: 400. DB failure (the Lead lookup, the Comprador da Library and its refund included: then no email at all), or the email not accepted by Resend: 500 (Digistore24 retries). The exceptions are Resend answering 422 (an address that cannot receive) or 409 (the order's `Idempotency-Key` already used for another message, such as a retry after the Lead changed their name): `200 OK`, logged. A 409 `concurrent_idempotent_requests` (the first call with that key still sending) is a 500, so Digistore24 calls again. A retried call for the same order sends no second email (`Idempotency-Key`: `access-<order>` or `library-<order>`). The log says `email=library` or `email=golden_tool` and the order, never the address: every log line masks any address in it, a database or Resend error included.

An order with upsells arrives as one call per item, all with the same `order_id`; only the Golden Tool item sends the email.

## The Sacred Test

A Lead is someone who left a first name and email at thesacredtest.com/thrive, saved in `sacred_leads` by the `sacred-lead` function. When the buyer's email (trimmed, lowercase) is a Lead's, a Golden Tool payment makes them a Comprador da Library (`library_buyers`, one row per email: a retry adds none), creates a Link de senha (`library_password_links`: only the SHA-256 of a 32-byte random token) and sends the E-mail da Library: branded only The Sacred Test, sent with the Sacred Test key (`SACRED_TEST_RESEND_API_KEY`) from `The Sacred Test <support@thesacredtest.com>`, replies to support@thesacredtest.com, subject "Your Library is ready", greeting with the Lead's name, a "Create my password" button to `https://thesacredtest.com/app/welcome/#link=<token>` (never the name or the email in the address). The Library opens "Create your password" from it, through the `library-account` function. Each call makes a new link; when Digistore24 calls again for the same order, the idempotency key holds the second email back (Resend answers 409) and the first link stays valid. Anyone else gets the Golden Tool email (ADR 0003 and 0004 of lucsetting/sacred-test-site).

The sender and the emails of The Sacred Test, and the Link de senha, live in `../_shared/sacred-test.ts`; sending through Resend in `../_shared/resend.ts`. Both are shared with `library-account`.

## Which product is which

By the product's name in Digistore24: a name containing "Unlimited" is `lifetime` (Unlimited Access: the 365-day limit ends), "Freedom" is `debts`, "Goals" is `goals`, "Vision" is `reports`, "Golden Tool" is `app` (the access email). A product whose name matches none is ignored. `DIGISTORE_PRODUCT_MAP` (product id to `app|all|debts|goals|reports|lifetime`) is optional and wins over the name; set it if a product is renamed or for the bundle (`all`).

## Secrets

```bash
npx supabase login
npx supabase link --project-ref YOUR-PROJECT-REF
npx supabase secrets set \
  DIGISTORE_IPN_PASSPHRASE='the-passphrase-you-set-in-digistore24' \
  RESEND_API_KEY='the-golden-tool-resend-key' \
  SACRED_TEST_RESEND_API_KEY='the-sacred-test-resend-key'
```

Each product sends from its own domain with its own Resend key. `RESEND_API_KEY` is Golden Tool's: a "Sending access" key limited to thegoldentool.us. `SACRED_TEST_RESEND_API_KEY` is The Sacred Test's: a "Sending access" key limited to thesacredtest.com.

Optional: `DIGISTORE_PRODUCT_MAP='{"12345":"app","12346":"debts"}'` (see above) and `ACCESS_EMAIL_FROM` (default `Golden Tool <office@thegoldentool.us>`; the domain must be verified in Resend and match the key). Replies go to office@nevian.io. `SACRED_TEST_EMAIL_FROM` (default `The Sacred Test <support@thesacredtest.com>`; the domain must be verified in Resend and match its key); replies go to support@thesacredtest.com. `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` are provided automatically.

Testing without a passphrase: leave `DIGISTORE_IPN_PASSPHRASE` empty and set `ALLOW_UNSIGNED_IPN=true`. Remove it before launch.

## Deploy

```bash
npx supabase functions deploy digistore-ipn --no-verify-jwt
```

No Supabase token check: Digistore24 sends no token. `supabase/config.toml` sets `verify_jwt = false` for this function, so any deploy from the repository root keeps it off; `--no-verify-jwt` does the same. Security comes from `sha_sign`.

URL for Digistore24: `https://YOUR-PROJECT-REF.supabase.co/functions/v1/digistore-ipn`

## Digistore24 setup

Settings -> Integrations -> IPN -> add connection, type "Generic". URL as above, same passphrase in the "SHA512" field, events: payment, refund, chargeback, payment missed (plus rebill if you sell subscriptions). Timing: "Before redirect to thankyou page" (so the add-on is ready when the buyer lands in the app). One connection can cover all products, or add one per product. Use "Send test IPN" there to check the connection.

## Local test

```bash
node supabase/functions/digistore-ipn/test.mjs
```

Needs `deno`. Runs `index.ts` against a stand-in for Resend and the database (it answers the `sacred_leads` lookup: one Lead, one email whose lookup fails, one whose Comprador da Library cannot be saved) and checks every row of the table above. The same file then tests `sacred-lead` and `library-account`. Run it before each deploy.

## Signed test

```bash
node supabase/functions/digistore-ipn/sign-test.mjs 'the-passphrase' \
  https://YOUR-PROJECT-REF.supabase.co/functions/v1/digistore-ipn \
  event=on_payment email=buyer@example.com product_id=12346 product_name='Golden Freedom' order_id=TEST-1
```

It prints a ready curl; paste it in the terminal. Expect `200` and body `OK`. With `product_name='Golden Tool'` the address receives the access email (`delivered@resend.dev` is Resend's test inbox), or the E-mail da Library if the address is a Lead in `sacred_leads`. Then `event=on_refund` with the same fields flips the row to `refunded`. Logs: Supabase dashboard -> Edge Functions -> digistore-ipn -> Logs.
