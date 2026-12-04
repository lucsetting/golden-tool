# Pending: Digistore24 go-live

Status on 2026-11-25: the Edge Function `digistore-ipn` is live in the Supabase project `golden-tool`
(ref `rlnfpgbtlrnitbulvwkh`) at
`https://rlnfpgbtlrnitbulvwkh.supabase.co/functions/v1/digistore-ipn`.
JWT verification is off (Digistore24 sends no token), the signature passphrase and the Resend key are set as
function secrets, and signed test calls passed: wrong signature 403, Golden Tool payment sends the access email,
add-on payment and refund write the entitlement row. Products are recognised by their name in Digistore24
(see `supabase/functions/digistore-ipn/README.md`), so no product ids are needed.

## Owner steps in Digistore24
1. DONE 2026-12-01: IPN connection created, "Test connection" answered OK (function version 5). Settings → Integrations → IPN → new connection, type "Generic", the URL above, the passphrase in the "SHA512" field,
   products: the four Golden products, timing "Before redirect to thankyou page", active. "Test connection" must say OK.
   The passphrase is not in this repository; the owner has it.
2. Replace the placeholder checkout links in `src/lib/modules.ts` (debts, goals, reports, bundle) with the real order-form URLs.

## After the first test order
Reports → IPN in Digistore24 shows each call and its answer (`OK`). The buyer address receives "Your Golden Tool access".
An add-on bought in the same order unlocks in the app on the next sign-in with that address.

## Upsell pages (site) — wire when the products exist
Pages: `/upsell/` (Golden Freedom $67, was $299) → `/upsell2/` (Golden Goals $27, was $97) → `/upsell3/` (Golden Vision $97.11, was $297) → `/upsell4/` (Unlimited Access $39, was $197) → `/thank-you/`.
2026-12-03: prices changed in place on each product's single payment plan (772947 plan 1576046, 772948 plan 1576047, 772950 plan 1576049, 772945 plan 1576044), with "Display original price" on for the struck price.
2026-12-03: Unlimited Access (772945) moved from order bump (add-on row switched off, not deleted) to upsell 4, after Golden Vision on all 8 paths of the conversion cockpit. The IPN connection covers all products.
Thank-you page per upsell product (enter these as each add-on product's thank-you URL in the platform; each one shows "added to your order" and a Continue button to the next step):
`/upsell/thank-you/` → continues to `/upsell2/` · `/upsell2/thank-you/` → `/upsell3/` · `/upsell3/thank-you/` → `/upsell4/` · `/upsell4/thank-you/` → `/thank-you/`.
Each page has a script with `ACCEPT` / `DECLINE` patterns left EMPTY and a session id read from `?upsell_session=` or `?session=`.
When the platform is connected: set ACCEPT to its one-click "yes" URL pattern and DECLINE to the "no" pattern (both with `{sid}`), and make the
page read the platform's own session parameter name. Register each page as the upsell page of the previous product. The owner's rule (2026-11-09):
no visible mention of the payment platform anywhere on the site until the product is live there; CTAs point to `#checkout` until then.

## Golden Tool checkout (live 2026-12-03)
- Four payment plans on product 772944: $27 (1576043), $47 (1591864), $77 (1591865), $100 (1591866).
  The sales page links each amount to `https://www.checkout-ds24.com/product/772944?plan=<id>&hide_plans`, so the buyer only sees that amount.
- Order form "Golden Tool checkout" (Cart Builder, id 257600) is assigned to the product (product → Order form tab).
  Its custom CSS is `digistore/checkout.css` in this repository: no product name, no top header ("Checkout by" + steps bar),
  "Your order is reserved for" above a 10-minute countdown (Countdown component, "Time after last visit"; at zero it only shows 00:00).
- Product settings: company field off (no "I order as Private/Business"), phone number always asked (optional field, `address_phone_no` in the IPN).
- Delivery no longer depends on product names: the function secret `DIGISTORE_PRODUCT_MAP` maps product ids to access
  (tested 2026-12-03 with a nameless product).
- Several order forms per product are possible (`/product/772944/<form id>`); not used, one form covers all four plans.
