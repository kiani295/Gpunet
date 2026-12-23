# GPU Net deployment checklist

## Current state

- The selected test route is **Render free + Render Postgres**, with SQLite retained for local development.
- The Express backend has been converted to asynchronous SQLite/PostgreSQL access. Local syntax checks and the 9-test suite pass; no Render deployment or live PostgreSQL connection has been performed yet. The new Render database starts empty; the local `data/gpu-net.db` is not imported automatically.
- `render.yaml` defines a free web service and a free Postgres database. Free Render Postgres databases expire 30 days after creation; this is a test environment, not a production database.
- Render free web services spin down after 15 minutes without inbound traffic, have ephemeral filesystems, and cannot attach persistent disks. Do not deploy SQLite as the production data store.
- The native Android project builds a debug APK with application ID `com.gpunet` and the official Aptoide billing SDK. Its `apiBaseUrl` is still empty, and no device lifecycle test has run.
- Billing remains purchase/recovery-only: `connectOnStartup=false`. Live payment choices must expose **Aptoide Connect only**. Bazaar and Myket adapters may remain in source, but they are not live choices.
- The UUID `6ca9423a-a391-4f53-84b9-d11c7f9cbd9b` is intentionally unused. It is not a public key, private key, or signing credential.
- No production keystore has been supplied. The existing debug APK is not a production/store-approved artifact.
- No real Aptoide purchase, purchase recovery, consumption, or order-email notification has been tested end to end.
- Firestore rules were deployed to Firebase project `gpunet-148fb`; Firebase Functions and Hosting were not deployed. Do not retry Functions deployment unless the Firebase Blaze plan becomes available. The Spark plan does not provide the required Secret Manager workflow.

## 1. Prepare the repository

1. Put the contents of this `gpu-net` directory in a Git repository, with `render.yaml`, `package.json`, `package-lock.json`, `server.js`, `src/`, and `public/` at the repository root. If the repository is a monorepo, set the Render service `rootDir` to this directory.
2. Review `render.yaml`. It contains non-secret settings only. Do not add passwords, app passwords, private keys, database credentials, or signing keys to it.
3. Install Node.js 20.19 or newer within the Node 20 major line and validate locally. The Render Blueprint pins Node.js 20.20.2; do not let a newer default Node major change the native dependency build:

   ```bash
   npm ci
   npm test
   npm run test:firebase
   ```

The Firebase tests are mocks and do not deploy or contact Firebase.

## 2. Create the Render resources

1. Sign in to the Render Dashboard and choose **New → Blueprint** (or create a web service and Postgres database manually using the same values as `render.yaml`).
2. Select the repository containing this project and apply the Blueprint. The service is named `gpu-net`; the database is named `gpu-net-postgres`.
3. Before the first deploy, open the **gpu-net** service environment settings and fill the dashboard-only fields:

   | Variable | Value to enter |
   |---|---|
   | `ADMIN_PASSWORD` | A strong, unique bootstrap password for `bettkingstone@gmail.com`. |
   | `JWT_SECRET` | A random secret of at least 32 characters. |
   | `CREDENTIALS_SECRET` | A different random secret of at least 32 characters; it encrypts stored gateway/SMTP settings. |
   | `SMTP_HOST` | Usually `smtp.gmail.com` for Gmail. |
   | `SMTP_PORT` | `587` for STARTTLS. |
   | `SMTP_SECURE` | `false` for port 587; use `true` only for SSL-on-connect port 465. |
   | `SMTP_USER` | The full Gmail address used for SMTP. |
   | `SMTP_PASS` | A Gmail **app password**, not the normal account password. Gmail requires 2-step verification; app passwords are 16 characters. |
   | `SMTP_FROM` | An authorized sender, such as `GPU Net <your-verified-email>`. |

   `DATABASE_URL` is supplied automatically by the Blueprint from `gpu-net-postgres`; do not paste it into source control. Keep all secret values in Render's environment settings or your secret manager, never in chat or source files.

4. Deploy and inspect the build/start logs. Startup initializes the PostgreSQL schema and bootstraps the admin user only when no admin exists. A production start fails if required database/secret settings are missing or if a new admin cannot be bootstrapped.

### SMTP notes

- The administrator recipient remains `bettkingstone@gmail.com`.
- SMTP authentication verification alone does not prove that a purchase notification was delivered. Test a real order after deployment and check the administrator inbox.
- The paid-order notification is sent after server-side purchase verification; creating a pending order is not a paid notification.

## 3. Verify the deployed backend

Use the exact HTTPS URL shown by Render (normally an `onrender.com` URL):

```text
GET https://YOUR-SERVICE.onrender.com/api/health
GET https://YOUR-SERVICE.onrender.com/api/bootstrap
```

Then:

1. Open `/admin.html`, sign in with the bootstrap administrator, and confirm that settings and orders load.
2. Create a pending test order and confirm that server-owned Toman pricing, the bilingual UI, and the optional SMTP notification behave as expected.
3. Keep `ALLOW_PAYMENT_SIMULATION=false` in the deployed environment. Simulation is only for an explicitly enabled local demo.
4. Remember that a free web service may take about a minute to spin back up after idle. A cold start is expected; it is not a deployment failure by itself.

## 4. Connect the native Android app

Edit `android-native/app/src/main/assets/native-config.json` after deployment and set:

```json
"apiBaseUrl": "https://YOUR-SERVICE.onrender.com"
```

Use the service origin without `/api`; the Express routes already include `/api`.

Keep these values unchanged unless your deployment requires otherwise:

- `sourceUrl`: `https://servernet.cloud/gpu`
- `defaultUsdRate`: `293000` — reference only, not a guaranteed checkout conversion
- `connectOnStartup`: `false`
- `aptoidePublicKey`: the public key supplied for the registered Aptoide application

Do not put a private signing key, SMTP password, service-account private key, or the unused UUID in this file.

For a local debug test build with JDK 17 and Android SDK 34/35:

```bash
cd android-native
./gradlew :app:assembleDebug
```

A debug APK is only for testing. For the eventual production release, configure a production keystore and register the exact matching release certificate with Aptoide Connect. Do not reuse the debug keystore as a production credential.

## 5. Register Aptoide products and test the live flow

1. Register application ID `com.gpunet` in **Aptoide Connect**.
2. Register every required SKU using `gpu_net_<gpuId>_<duration>h`, with durations `1`, `2`, `4`, `8`, and `24` hours, or configure an explicit custom SKU mapping.
3. Register the actual SKU prices, localized metadata, and currency conversion in **Aptoide Connect**. The server calculates estimates from its own catalog; `1 USD = 293,000 Toman` is only a reference and does not guarantee the checkout price.
4. Install the appropriately signed app on a device with the supported Aptoide wallet/store integration.
5. Create an order, complete a real Aptoide purchase, and verify that the backend validates the package, SKU, developer payload, purchase token, and successful purchase state.
6. Confirm that the rental is activated only after verified payment, consume/acknowledge through the official native SDK as required, and confirm the paid email reaches `bettkingstone@gmail.com` with the purchased server specifications.
7. Test recovery after closing/reopening the app with an unfinished purchase. The billing connection should open for that recovery or a new purchase, not at ordinary startup.

## 6. Local development and backups

For local SQLite development:

```bash
cp .env.example .env
# Edit .env with strong local secrets, your admin password, and SMTP settings.
npm ci
npm start
```

Open `http://localhost:8080/`, `http://localhost:8080/admin.html`, and `http://localhost:8080/api/health`.

For a local PostgreSQL test, set `DB_CLIENT=postgres` and a `DATABASE_URL`; do not use the Render free database as a long-term backup. Back up PostgreSQL through its supported backup/export process and protect `CREDENTIALS_SECRET`, because changing it makes previously encrypted settings unreadable.

Official references: [Render free limits](https://render.com/docs/free), [Render Blueprint YAML](https://render.com/docs/blueprint-spec), [Render Node.js version](https://render.com/docs/node-version), [Gmail app passwords](https://support.google.com/mail/answer/185833?hl=en), [Aptoide Android billing](https://docs.connect.aptoide.com/docs/android-billing-sdk), and [Aptoide purchase verification](https://docs.connect.aptoide.com/apis/purchase-verification).
