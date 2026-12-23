# GPU Net

GPU Net is a multilingual GPU-rental codebase with a Node.js backend, local SQLite development storage, a Render/PostgreSQL test deployment path, an admin panel, original GPU branding, and server-side purchase-verification adapters. The current live-payment scope is **Aptoide Connect only**; older Bazaar and Myket adapters remain for compatibility and tests.

> **Important:** this repository is source code, not a deployed service or a store-approved APK. Live payments require developer accounts, registered products, a public HTTPS backend, email configuration, and the official native Android billing SDKs. No secret gateway token is embedded in the web client or APK.

## Render/PostgreSQL test backend (current route)

The root Express app uses SQLite for local development and PostgreSQL when `DB_CLIENT=postgres` and `DATABASE_URL` are set. `render.yaml` defines the selected free Render test service and database. See `DEPLOYMENT.md` for dashboard-only secrets, deployment, native-app configuration, and the free-tier limitations. No Render deployment has been performed yet.

## Legacy Firebase serverless backend

The `functions/` directory contains a Firebase Cloud Functions API backed by Firestore. Firebase Hosting serves the existing `public/` store and admin UI and rewrites `/api/**` to the function. This is not the current deployment route. Firestore rules were deployed to `gpunet-148fb`, but Functions/Hosting were not deployed; do not retry Functions deployment unless the Firebase Blaze plan becomes available.

### Prepare the Firebase project (legacy reference only)

1. Install the Firebase CLI, run `firebase login`, and select/create a Firebase project with `firebase use --add`. Do not invent or commit a project ID in `.firebaserc`.
2. From the repository root, run `cd functions && npm install`, then return to the root. See `DEPLOYMENT.md` for the complete project, environment, and release checklist. Non-secret settings belong in `functions/.env`; the Functions v2 entry point binds `ADMIN_PASSWORD`, `JWT_SECRET`, and `CREDENTIALS_SECRET` from Secret Manager.
3. Set at least `NODE_ENV=production` and `ANDROID_PACKAGE_NAME=com.gpunet`, and create strong `ADMIN_PASSWORD`, `JWT_SECRET`, and `CREDENTIALS_SECRET` secrets. Set `PAYMENT_PROVIDERS=aptoide` and `DEFAULT_PAYMENT_PROVIDER=aptoide` for the current Aptoide-only live scope.
4. Configure EmailJS with `EMAILJS_SERVICE_ID`, `EMAILJS_TEMPLATE_ID`, and `EMAILJS_PUBLIC_KEY`. Store `EMAILJS_PRIVATE_KEY` only in the encrypted admin settings or a deliberately bound server secret; never put it in `public/`, the Android APK, or source control. EmailJS's REST endpoint is documented at <https://www.emailjs.com/docs/rest-api/send/>.
5. Deploy with `firebase deploy --only firestore:rules,functions,hosting`. Firestore rules deny direct client access; all data access goes through the Admin SDK in the function.

The EmailJS template should use `to_email` (the function sets it to `bettkingstone@gmail.com`) and can use `order_details` or the individual fields `order_id`, `customer_name`, `customer_email`, `customer_phone`, `service_name`, `gpu_name`, `gpu_vram`, `app_name`, `duration_hours`, `total_amount`, `currency`, `country_code`, `status`, and `payment_provider`. The function sends an `order.created` notification and, importantly, a `payment.paid` notification only after server-side purchase verification.

### Firebase API and tests

The function exposes the same API routes as the local Express app: bootstrap, orders, payment verify/consume/simulate, admin login, order management, and settings. EmailJS settings are returned only as safe configuration status; private keys are never returned.

```bash
node --test functions/tests/*.test.js
```

The tests use an in-memory store and mocked payment/email providers; they do not make real purchases or send real email.

### Requirements before calling the deployment “live”

- Register the Android application ID `com.gpunet` in Aptoide Connect and use the same release signing certificate throughout. The application ID is not a signing certificate, and an RSA public key is not a replacement for a keystore.
- Create and price every required SKU in Aptoide Connect. The default format is `gpu_net_<gpuId>_<duration>h`, for example `gpu_net_rtx3060_2h`; register localized price metadata in the provider console.
- The native project includes the official Aptoide Android Billing SDK. After purchase, send `orderId`, `provider=aptoide`, `packageName`, `sku`, `purchaseToken`, and `developerPayload` to `POST /api/payments/verify`; configure the deployed Render URL in `native-config.json` before testing.
- Deliver/activate the rental only after the backend returns a verified `paid` order, then acknowledge/consume through the official native SDK as required. The older standalone WebView APK does not contain this native billing bridge and is not a live-payment APK; use the separately named native debug/release artifact for further testing.
- For the legacy Firebase function, if the native app calls the function URL directly rather than through Firebase Hosting, set `ALLOWED_ORIGINS` to its exact HTTPS origin. Keep admin cookies and all secrets server-side.

Aptoide verification reference: <https://docs.connect.aptoide.com/apis/purchase-verification>.

## Included

- Persian and English UI with automatic RTL/LTR switching.
- Original GPU Net SVG icon and logo, plus PNG export assets.
- UI8-inspired dark/modern visual direction; no copied UI8 branding or assets.
- Four GPU models, three ready applications, and 1/2/4/8/24-hour durations.
- Server-owned pricing. The previous hourly Toman prices include the requested 300,000 Toman increase.
- One startup localization request: Iran defaults to Persian/Toman; other countries default to English/USD.
- Manual language and currency override, cached catalog, offline static shell, and online order/payment/admin requests.
- Validated order form with customer contact details, optional service name, and server-side total calculation.
- Admin login, order search/filter/status management, statistics, and settings.
- AES-256-GCM encrypted gateway/SMTP settings in SQLite or PostgreSQL. Secret values are never returned by the settings API.
- SMTP admin notifications and an email-failure fallback in the order response.
- Purchase verification adapters and purchase-token hashing/idempotency protection.
- Optional payment simulation only when `ALLOW_PAYMENT_SIMULATION=true`; it is disabled by default.

## Quick start (local development)

Requirements: Node.js 20.19 or newer within the Node 20 major line. The Render Blueprint pins Node.js 20.20.2 for reproducible native-dependency builds.

```bash
cp .env.example .env
# Edit .env with strong secrets, your admin password, package name, and SMTP.
npm install
npm start
```

Open:

- Store: `http://localhost:8080/`
- Admin: `http://localhost:8080/admin.html`
- Health: `http://localhost:8080/api/health`

The first admin user is bootstrapped from `ADMIN_EMAIL` and `ADMIN_PASSWORD`. Use a strong unique password and keep it in your secret manager, not in source control. For an existing production database, `ADMIN_PASSWORD` is only needed when bootstrapping a new admin user.

Run tests:

```bash
npm test
```

## Deployment

The current selected route is the free Render test environment described in `DEPLOYMENT.md`:

1. Apply `render.yaml` or create the equivalent Render web service and Postgres database. Keep `DB_CLIENT=postgres` and let Render supply `DATABASE_URL`.
2. Set `NODE_ENV=production`, `TRUST_PROXY=true`, `JWT_SECRET`, `CREDENTIALS_SECRET`, `ADMIN_EMAIL`, and a strong bootstrap `ADMIN_PASSWORD` in the Render Dashboard. Secrets must not be committed to `render.yaml` or `.env`.
3. Set `ANDROID_PACKAGE_NAME=com.gpunet` to match the app registered in Aptoide Connect. Changing a package name does not change its signing certificate.
4. Configure SMTP for real admin email notifications. Without SMTP, orders are still saved but `emailSent` is `false`.
5. Set `USD_TO_TOMAN` or enter a reference rate in the admin panel. USD amounts are estimates; the price registered in Aptoide Connect is authoritative for an in-app purchase. The reference `1 USD = 293,000 Toman` is not a checkout guarantee.
6. Configure the resulting HTTPS origin as `apiBaseUrl` in `android-native/app/src/main/assets/native-config.json`, without appending `/api`.
7. Free Render services have ephemeral filesystems and spin down after idle; free Postgres expires after 30 days. Use this route only for testing and back up PostgreSQL through its supported export process.

## Store billing setup

Live payments use **Aptoide Connect in-app billing**, not a generic web payment form. A web page alone cannot launch the native purchase flow. Older Bazaar and Myket adapters remain in source but are not live payment choices.

1. Register the app in the Aptoide Connect developer console.
2. Create products/SKUs in that console. The default SKU format is `gpu_net_<gpuId>_<duration>h`, for example `gpu_net_rtx3060_2h`. Custom SKUs can be stored in the `custom_skus` setting.
3. Register the corresponding prices and localized metadata in Aptoide Connect rather than relying on a client-side exchange-rate guess.
4. Add the public key required by the native SDK. Keep access tokens, client secrets, refresh tokens, and SMTP passwords only in the backend/admin settings.
5. In the native Android app, initialize the official billing SDK only for a purchase or recovery, launch the purchase with the order's `developerPayload`, then send the purchase response to `POST /api/payments/verify`.
6. Only after successful server validation, deliver/activate the rental and consume/acknowledge the purchase with the official native SDK as required.

Official integration references:

- [Bazaar purchase validation](https://developers.cafebazaar.ir/fa/guidelines/in-app-billing/api/validation)
- [Bazaar purchase consumption](https://developers.cafebazaar.ir/fa/guidelines/in-app-billing/api/consume)
- [Myket server verification](https://myket.ir/kb/en/pages/verification-of-in-app-purchases-on-the-server/)
- [Myket IAB concepts](https://myket.ir/docs/technical/iab/concepts/)
- [Aptoide Android Billing SDK](https://docs.connect.aptoide.com/docs/android-billing-sdk)
- [Aptoide server verification](https://docs.connect.aptoide.com/apis/purchase-verification)

## Main API routes

| Method | Route | Purpose |
|---|---|---|
| GET | `/api/bootstrap` | Catalog and one-time IP-based localization |
| POST | `/api/orders` | Validate and create a pending order; send admin email |
| GET | `/api/orders/:id/status` | Public order status |
| POST | `/api/payments/verify` | Server-side purchase verification and paid transition |
| POST | `/api/payments/consume` | Bazaar consume; native-consume instructions for other providers |
| POST | `/api/payments/simulate` | Test only when simulation is explicitly enabled |
| POST | `/api/admin/login` | Admin session login |
| GET | `/api/admin/orders` | Admin order list and statistics |
| PATCH | `/api/admin/orders/:id` | Update order status/note |
| GET/PUT | `/api/admin/settings` | Read safe settings / update encrypted settings |

## Connectivity behavior

The selected behavior is: one online bootstrap request for IP-based language/currency detection, then offline use of the cached shell. Order creation, payment verification, and admin APIs require connectivity. The admin panel is necessarily online while it is used. If strict zero-network startup is required, use manual language/currency selection instead of IP detection.

Aptoide billing is separate from that localization bootstrap: the native app uses `connectOnStartup=false` and opens the billing connection only for a new purchase or recovery of a persisted unfinished purchase.

## Security and review notes

- Use HTTPS in production; secure cookies are enabled in production mode.
- Never commit `.env`, database files, signing keys, or real gateway tokens.
- Purchase tokens are stored only as HMAC hashes; raw tokens are not returned by the admin API.
- `developerPayload` must match the order and provider response. SKU and package name are checked server-side.
- Store approval and sales cannot be guaranteed by code. Complete each store's review, privacy policy, terms, tax/legal requirements, age restrictions, and any applicable GPU-compute/service regulations before launch.

## Project layout

```text
server.js                 Express app and API routes
src/                     configuration, SQLite/PostgreSQL database, SQL translation, catalog, security, mail, payments
public/                  multilingual store and admin UI, original brand assets, service worker
render.yaml              free Render web service and PostgreSQL test blueprint
tests/                   unit, database, integration, and frontend tests
functions/               Firebase Cloud Functions, Firestore store, EmailJS mailer, and tests
firebase.json            Firebase Hosting rewrites and Functions/Firestore configuration
firestore.rules          deny direct client database access
firestore.indexes.json   Firestore index configuration
.env.example             local deployment configuration template
functions/.env.example   Firebase/EmailJS environment template (no real secrets)
```
