# JejeMethod Mobile (iPhone PWA + iOS IPA)

A second, separate app for the **Jeje Method** feature only — built for iPhone as
both an installable **PWA** (hosted on Netlify) and a native **iOS app / IPA**
(Capacitor wrapper). It reuses the same Supabase project and TIKQUICK APIs as the
Windows desktop app, so credits, plans, weekly resets, redeem codes and the
"Jeje Method" pipeline are shared between your PC and your iPhone.

- **No PC needed**: the Optimize (cloud encode) + Orion patch steps run through the
  TIKQUICK API; the browser only handles the final metadata rebrand and UI.
- **Same Discord account on one PC + one iPhone**: `users.hwid` (existing desktop
  slot) and `users.mobile_hwid` (new phone slot). A third device is refused with
  `Account is locked to another phone!`.
- **Secrets stay server-side**: the TIKQUICK API key and Discord client secret live
  only in Supabase Edge Functions. The app talks to two functions (`mobile-auth`
  and `tikquick`), never to TIKQUICK with the API key, and never directly to the
  `*_mobile` database RPCs.

---

## Contents

1. [Architecture](#architecture)
2. [Project layout](#project-layout)
3. [One-time setup](#one-time-setup)
4. [Using it on iPhone](#using-it-on-iphone)
5. [Local development](#local-development)
6. [Credits, limits and rules](#credits-limits-and-rules)
7. [Security notes](#security-notes)
8. [Troubleshooting](#troubleshooting)
9. [Reset a phone lock (SQL)](#reset-a-phone-lock-sql)
10. [Testing](#testing)
11. [Known limitations](#known-limitations)

---

## Architecture

```
┌────────────────────────── iPhone ──────────────────────────┐
│  PWA (Safari "Add to Home Screen")   or   IPA (WKWebView)   │
│                                                            │
│  src/auth.js     credits / redeem / login session          │
│  src/pipeline.js Optimize → Orion patch → metadata rebrand │
└───────────────┬──────────────────────────────┬─────────────┘
                │ POST (session token)         │ POST (session token)
                ▼                              ▼
   ┌────────────────────────┐      ┌────────────────────────┐
   │ mobile-auth (Edge Fn)  │      │ tikquick (Edge Fn)     │
   │  • GET ?action=config  │      │  • verify HMAC session │
   │  • exchange  (OAuth)   │      │  • get_credits_mobile  │
   │  • complete  (login)   │      │  • TIKQUICK genotu /   │
   │  • credits/spend/redeem│      │    genenc (API key)    │
   └───────────┬────────────┘      └───────────┬────────────┘
               │ service_role key              │ service_role key
               ▼                               ▼
   ┌─────────────────────────────────────────────────────────┐
   │ Supabase Postgres: users (+ mobile_hwid) + 4 RPCs       │
   │   discord_login_mobile · get_credits_mobile ·            │
   │   spend_credits_mobile · redeem_code_mobile              │
   │   EXECUTE revoked from anon/authenticated → service_role │
   └─────────────────────────────────────────────────────────┘
```

### Login flow (same hosted callback for PWA and IPA)

1. The app gets the Discord client config from `mobile-auth?action=config`, creates
   a random OAuth `state` = base64url(JSON `{ n: nonce, native, t }`), stores it in
   **its own** `localStorage` (`jm_oauth_state`), and opens Discord's authorize URL
   (`scope=identify`).
2. Discord redirects to `https://<your-domain>/auth/callback?code=...&state=...`
   (a static page: `www/auth/callback.html`).
3. That page calls `mobile-auth` `{ action: "exchange", code, state }`. The function
   swaps the code for a Discord token using the **client secret**, fetches the
   profile, and returns a short-lived (10 min) HMAC-signed **ticket** bound to the
   OAuth nonce `n`. The raw Discord code never reaches the app.
4. Hand-back:
   - **PWA**: the page redirects to `/#auth=<ticket>` (same origin, in the PWA's
     scope). On iOS 12.2+ the in-app browser closes and the installed web app
     receives the URL; its hash is read and cleared immediately.
   - **IPA**: the page redirects to `jejemethod://auth/callback?ticket=<ticket>`.
     Safari opens the app; a warm app receives `appUrlOpen`, a cold start uses
     `App.getLaunchUrl()`.
5. The app calls `mobile-auth` `{ action: "complete", ticket, state, hwid, tz }`.
   The function verifies the ticket signature, checks the ticket nonce equals the
   nonce inside the app's stored `state`, runs `discord_login_mobile(...)` with the
   service role (binding `users.mobile_hwid`), and returns a 30-day HMAC **login
   session** `{ username, session, discord }` that the app stores in `jm_user`.
6. Every later account action (`credits`, `spend`, `redeem`) and every `tikquick`
   token mint requires that signed session. `tikquick` also requires the request's
   username and phone device ID to match the session.

If the ticket is captured by another app (custom URL schemes can be claimed by
other apps), it is useless without the nonce in the app's own `localStorage`.
Browser storage is never shared between Safari and the installed PWA.

### What is gated where

| Call | Reaches | Protection |
| --- | --- | --- |
| `GET mobile-auth?action=config` | `mobile-auth` | public (client id + redirect URI only) |
| `exchange` | Discord + `mobile-auth` | Discord code, server-side client secret, 10-min ticket |
| `complete` | `discord_login_mobile` | ticket signature + nonce match + phone lock |
| `credits` / `spend` / `redeem` | `*_mobile` RPCs | HMAC session (30 days) |
| `tikquick genotu` / `genenc` | `get_credits_mobile` + TIKQUICK | HMAC session + username/device match + credit balance |
| any `*_mobile` RPC directly | PostgREST | `EXECUTE` revoked from `PUBLIC`, `anon`, `authenticated` — only `service_role` |

---

## Project layout

```
jejemethod-mobile/
├─ src/
│  ├─ app.js          UI controller + login/session flow + run/credits flow
│  ├─ auth.js         device ID, OAuth state, session, credits/spend/redeem actions
│  ├─ native.js       Capacitor App/browser helpers (PWA-safe no-ops)
│  ├─ pipeline.js     runJejeMethod: optimize → patch → rebrand, validation
│  ├─ tikquick.js     Optimize encoder, Orion patch (PS), fallbacks, uploads
│  ├─ rebrand.js      in-place MP4 metadata rebrand (JejeMethod / jejemethod.io)
│  ├─ share.js        save result: native share sheet / Web Share / download
│  ├─ supabase.js     Edge Function + RPC fetch wrappers
│  └─ config.js       public config (Supabase URL/anon key, API endpoints, limits)
├─ www/               static site (deployed to Netlify)
│  ├─ index.html, styles.css, app.js (built), logo.png, icons/, manifest.webmanifest
│  ├─ sw.js           service worker (offline app shell; never caches /auth/*)
│  └─ auth/callback.html   Discord OAuth callback page (PWA + native hand-back)
├─ supabase/
│  ├─ migrations/20261222000000_mobile_devices.sql   columns + 4 mobile RPCs
│  └─ functions/
│     ├─ _shared/mobile.ts   HMAC tokens, CORS/JSON helpers, service RPC client
│     ├─ mobile-auth/index.ts  Discord OAuth + session-gated account actions
│     └─ tikquick/index.ts     session-gated TIKQUICK token minting
├─ scripts/build.mjs  esbuild bundle + static/precache/callback config checks
├─ scripts/serve.mjs  local static server (clean URLs, default port 4173)
├─ tests/             node:test suites (pipeline, auth, edge functions, callback)
├─ ios/               Capacitor iOS project (SPM, bundle id io.jejemethod.mobile)
├─ assets/ios/AppIcon-1024.png
├─ .github/workflows/ios-ipa.yml   builds unsigned IPA on GitHub Actions (macOS)
├─ capacitor.config.json, netlify.toml, package.json
```

---

## One-time setup

You need your own accounts for Supabase, Discord, Netlify (PWA hosting) and GitHub
(IPA build). Nothing here has been deployed for you.

### Prerequisites

- Node.js **22.18+** (Node 24 recommended; the tests import `.ts` Edge Function
  helpers directly), npm, and the Supabase CLI (`npm i -g supabase` or
  `npx supabase`).
- The existing JejeMethod database schema from the desktop app, including
  `supabase_plans_redeem.sql` (`users`, `plan_weekly_allowance`,
  `oliver_next_reset`, `credit_transactions`, `redeem_codes`, `redeem_code_uses`).

The public config in `src/config.js` already points at the existing project
(`https://dqntdxnoumjwqaiktlxb.supabase.co`, legacy anon key). If you ever change
it, update `www/auth/callback.html` too — `npm run build` fails if they differ.

### 1. Database migration

In **Supabase → SQL Editor**, run
[`supabase/migrations/20261222000000_mobile_devices.sql`](supabase/migrations/20261222000000_mobile_devices.sql)
after the existing desktop schema. It is idempotent and:

- adds `users.mobile_hwid` and `users.mobile_last_login` (+ index);
- creates `discord_login_mobile`, `get_credits_mobile`, `spend_credits_mobile`,
  `redeem_code_mobile`;
- revokes `EXECUTE` on those four functions from `PUBLIC`, `anon`, `authenticated`
  and grants it to `service_role` only;
- leaves the desktop RPCs and columns untouched.

With the CLI: `supabase db push` (after `supabase link --project-ref dqntdxnoumjwqaiktlxb`).

### 2. Discord application

In the [Discord Developer Portal](https://discord.com/developers/applications) open
your application (or create one):

- **OAuth2 → Redirects**: add `https://<your-netlify-site>/auth/callback`
  (and `http://localhost:4173/auth/callback` for local testing). The value must
  match exactly — scheme, host (apex vs `www`), path, no trailing slash.
- Copy **Client ID** and **Client Secret** (OAuth2 → General). The app only asks
  for the `identify` scope; no bot or privileged intents are needed.

### 3. Edge Function secrets

From this folder, logged in to the Supabase CLI:

```bash
supabase link --project-ref dqntdxnoumjwqaiktlxb
supabase secrets set \
  DISCORD_CLIENT_ID=... \
  DISCORD_CLIENT_SECRET=... \
  DISCORD_REDIRECT_URI=https://<your-netlify-site>/auth/callback \
  TIKQUICK_API_KEY=... \
  MOBILE_SESSION_SECRET=<random 64 hex chars>
```

- `MOBILE_SESSION_SECRET` signs login tickets and sessions. It is optional; if
  unset, `SUPABASE_SERVICE_ROLE_KEY` is used. Changing it logs everyone out.
  Generate one with `openssl rand -hex 64` (or any long random string).
- `SUPABASE_URL`, `SUPABASE_ANON_KEY` and `SUPABASE_SERVICE_ROLE_KEY` are provided
  automatically by the Edge Function runtime (a `SUPABASE_SECRET_KEYS` JSON is also
  read as a fallback for service keys). Make sure the service role key is present
  in your function secrets/runtime — the mobile RPCs are not callable without it.

### 4. Deploy Edge Functions

```bash
supabase functions deploy mobile-auth --no-verify-jwt
supabase functions deploy tikquick  --no-verify-jwt
```

`--no-verify-jwt` is required: the gateway must let the browser reach the
functions without a Supabase Auth JWT; each function enforces its own checks.

### 5. Smoke test

```bash
curl "https://dqntdxnoumjwqaiktlxb.supabase.co/functions/v1/mobile-auth?action=config"
# -> {"valid":true,"client_id":"...","redirect_uri":"https://<domain>/auth/callback"}
# A 503 with "Mobile login is not configured yet" means a Discord secret is missing.

curl "https://dqntdxnoumjwqaiktlxb.supabase.co/functions/v1/tikquick?action=ping"
# -> {"ok":true,"service":"tikquick","key_configured":true}
# If key_configured is false, set TIKQUICK_API_KEY and redeploy the secret.
```

The functions return JSON with
`Access-Control-Allow-Origin: *`. A POST without a session must be refused with
`401` — that confirms the session gate is active:

```bash
curl -i -X POST "https://dqntdxnoumjwqaiktlxb.supabase.co/functions/v1/mobile-auth" \
  -H "Content-Type: application/json" -d '{"action":"credits"}'
# -> HTTP/2 401  {"valid":false,"error":"Your login session has expired. Please log in with Discord again."}
```

### 6. Deploy the PWA + callback page (Netlify)

1. Push this folder to the GitHub repository (`main` branch).
2. In Netlify, **Add new site → Import an existing project → GitHub** and pick
   the repository. `netlify.toml` already sets:
   - **Build command**: `npm run build`
   - **Publish directory**: `www`
   - **Node version**: 24
   - no-cache headers for `/sw.js` and `/app.js`, `no-store` for `/auth/*`,
     manifest content type
   - rewrite `/auth/callback` → `/auth/callback.html` (status 200, query string
     preserved) so Discord's redirect URI works without `.html`
   Leave **Base directory** empty (repo root). Trigger the first deploy; later
   pushes to `main` auto-deploy.
3. Note the production URL (e.g. `https://jejemethodmobile.netlify.app`).
   Custom domains work too — use the same host (apex vs `www`) everywhere.
   If you already have a site with no deploy, click **Trigger deploy → Clear
   cache and deploy site** after this repo is connected.
4. Make sure `DISCORD_REDIRECT_URI` (function secret) equals
   `https://<that-domain>/auth/callback`, and that the identical URL is listed in
   Discord → OAuth2 → Redirects. Re-run `supabase secrets set` and redeploy the
   functions if you set them up before the Netlify URL existed.

Manual alternative (no GitHub connection): from this folder run
`npx netlify-cli deploy --prod --dir=www` after `npm run build`, or drag the
`www/` folder onto Netlify Drop. `www/app.js` is built by `npm run build` and is
committed, so the `www/` folder is self-contained. `sw.js` caches the app shell
for offline launch; it never intercepts `/auth/*`.

### 7. (Optional) Re-run the native sync after web changes

After changing `www/` or Capacitor plugins, run `npm run sync:ios` so the iOS
project's bundled `public/` folder is up to date (CI also does this).

---

## Using it on iPhone

### Option A — PWA (no Apple Developer account)

1. Open the Netlify URL in **Safari** on the iPhone and sign in once, or go straight
   to step 2.
2. Tap **Share → Add to Home Screen → Add**. Open the new home-screen icon.
3. Tap **Continue with Discord**. iOS opens an in-app browser for Discord; after
   you approve, the callback page finishes and automatically returns you to the
   home-screen app logged in. (If it does not return on an unusual iOS version or
   a non-Safari home-screen shortcut, use the site in Safari or build the IPA.)
4. Pick a video from Photos, tap **Run JejeMethod**, keep the app open while it
   uploads/processes, then preview and tap **Save to Photos** → in the iOS share
   sheet choose **Save Video**.
5. Account sheet (avatar, top right): credits, plan, weekly reset, redeem code,
   plans link, support link, logout.

> Installed home-screen web apps have their own storage, separate from Safari.
> That is expected: the OAuth hand-back uses a URL hash + signed ticket, not
> shared cookies/localStorage.

### Option B — Native IPA (Capacitor wrapper)

The IPA cannot be built on Windows. A GitHub Actions workflow builds an
**unsigned** IPA on a free `macos-15` runner.

1. Push the repo to GitHub and open **Actions → "Build iOS IPA (unsigned)" → Run
   workflow** (or push a tag like `v1.0.0`).
2. Download the artifact **`JejeMethod-unsigned-ipa`** → `JejeMethod-unsigned.ipa`.
3. Install with any of:
   - **Sideloadly** (Windows/macOS): sign with your Apple ID. A free Apple ID gives
     7-day provisioning (re-sign weekly); a paid Apple Developer Program account
     gives 1 year.
   - **AltStore / SideStore** (needs AltServer on a computer, same Apple ID).
   - **Apple Developer account (TestFlight / App Store)**: on a Mac, open
     `ios/App/App.xcodeproj` (or `App.xcworkspace` if CocoaPods is added), set your
     Team + a **bundle ID unique to your team** (the project ships with
     `io.jejemethod.mobile`; change `PRODUCT_BUNDLE_IDENTIFIER` in Xcode or in
     `ios/App/App.xcodeproj/project.pbxproj`), then Archive → Distribute.
     Alternatively re-sign the CI IPA with your certificate.

Native specifics already configured:

- Bundle display name **JejeMethod**, deployment target **iOS 16.0**, version 1.0.
- URL scheme `jejemethod` registered in `Info.plist` (and re-applied by CI).
- `ITSAppUsesNonExemptEncryption=false`; photo library usage strings present.
- App icon and launched splash screens rebranded to JejeMethod.
- Native login: **Continue with Discord** opens Discord in system Safari
  (`UIApplication.open` via Capacitor's outside-origin handling); after approval
  the callback page redirects to `jejemethod://auth/callback?ticket=...` and iOS
  switches back to the app, including cold starts (`App.getLaunchUrl()`).
- **Save to Photos**: the app writes the MP4 to its cache and opens the iOS share
  sheet with the file; tap **Save Video** to store it in Photos.

---

## Local development

```bash
npm install
npm run build          # src/app.js -> www/app.js (+ static checks)
npm run dev            # http://localhost:4173 (PORT=4174 to change)
npm test               # 61 unit tests: pipeline, auth, edge functions, callback page
npm run verify         # build + tests
```

- For local login testing, add `http://localhost:4173/auth/callback` to Discord
  redirects and set `DISCORD_REDIRECT_URI` to that value temporarily, then restore
  the production URL when done.
- The service worker is not registered on `localhost`/`127.0.0.1` or inside the
  native app, so rebuild + refresh is enough during development.
- `ios/` was generated with `npx cap add ios` (Capacitor 9, Swift Package Manager).
  `npm run add:ios` only works on macOS.

---

## Credits, limits and rules

- **Cost**: 10 credits per successful Jeje Method run. Charged once after the
  run succeeds; cancelled or failed runs are not charged.
- **Weekly allowances** (shared with the PC): Free 20, Plus 50, Unlimited
  unlimited, plus any bonus credits. Admin accounts are unlimited. Resets Monday
  06:00 in the user's timezone (the first timezone seen is stored in
  `users.reset_tz`; the app sends the iPhone's timezone).
- **Same account on PC + phone**: desktop slot `users.hwid`, phone slot
  `users.mobile_hwid`. Existing accounts claim the phone slot on first phone login
  or first mobile credit check. A different phone is refused
  (`Account is locked to another phone!`).
- **Video limits**:
  - Optimize (cloud encode) route: up to **1500 MB**.
  - Direct Orion patch fallback (used when both Optimize encoders are unreachable
    or an encoder job fails): only for files up to **300 MB**.
  - Patch server (PS) hard limit: **400 MB** chunks/request limits enforced by the
    API; the pipeline uses 20 MB chunks, 2 at a time, with retries.
  - Larger videos when encoders are down fail with a message to retry later.
- **Routes**: Optimize picks the least loaded of `vapi` / `vapi2` (probe
  `/loadz`); if both are down or the job fails it falls back to direct chunked
  Orion patch on `byte.tikqcapi.site` (with backup PS domains
  `ps.tikquick.online`, `tqps.exliatycl.online`). After patching, the vendor
  metadata tag is rewritten in place to `JejeMethod Quality Method -
  https://jejemethod.io/...` (same algorithm as the desktop rebrand).
- Keep the screen on while a run is in progress; iOS can pause uploads when the
  app is backgrounded.

---

## Security notes

- **No secrets in the client.** `src/config.js` holds only the public Supabase
  URL/anon key and public API endpoints. `TIKQUICK_API_KEY`, `DISCORD_CLIENT_SECRET`
  and the service role key exist only as Edge Function secrets.
- **Signed tickets and sessions** use HMAC-SHA256 with `MOBILE_SESSION_SECRET`
  (or the service role key). Tokens are base64url payload + signature, compared
  with Web Crypto's constant-time `verify`.
  - Ticket: `{ k: "t", did, un, gn, av, n, native, exp }`, 10 minutes. It contains
    only profile info the app needs; no Discord access token.
  - Session: `{ k: "s", u, h, exp }`, 30 days, bound to username + phone device ID.
- **Database lock-down.** The four `*_mobile` RPCs can only be executed by
  `service_role`. Calling them with the public anon key returns a permission error.
  The Edge Functions call them via PostgREST with the service role key.
- **Custom URL scheme risk is contained.** `jejemethod://` can be claimed by
  another app, but a captured ticket cannot be redeemed without the matching
  OAuth state nonce stored in the real app's local storage. Tickets also expire in
  10 minutes. Only `identify` is requested from Discord.
- **PWA hand-back** carries the ticket in the URL fragment (`#auth=...`), which is
  never sent to the web server, logs, or the service worker; it is stripped from
  history immediately on boot.
- The TIKQUICK tokens the app receives (`genotu` / `genenc`) are short-lived,
  single-run API tokens scoped to that job, not the TIKQUICK API key.
- Rotate `MOBILE_SESSION_SECRET` to force all phones to log in again. Remove a
  user's phone access with the SQL in [Reset a phone lock](#reset-a-phone-lock-sql)
  (`mobile_hwid = NULL`).

---

## Troubleshooting

| Symptom | Likely cause / fix |
| --- | --- |
| Login button shows "Mobile login is not configured yet…" | `DISCORD_CLIENT_ID`, `DISCORD_CLIENT_SECRET` or `DISCORD_REDIRECT_URI` is missing on `mobile-auth`, or the function was not redeployed after setting secrets. |
| `?action=config` returns 503 | Same as above. |
| Discord shows **redirect_uri mismatch** | The URL in Discord → OAuth2 → Redirects must equal `DISCORD_REDIRECT_URI` and `https://<domain>/auth/callback` exactly (no trailing slash, same apex/`www`). |
| Netlify shows **"Page not found"** (404) on the site | No deploy published yet, or the site was created before `netlify.toml` existed. In Netlify → Site configuration → Build & deploy: connect the GitHub repo (`main`), Base directory empty, Build command `npm run build`, Publish directory `www`, then **Trigger deploy → Clear cache and deploy site**. Check the deploy log for the build output. |
| After Discord you land on the site but are not signed in | Make sure you opened the site from the installed icon (PWA) and that the callback URL returns to the same origin. In the PWA, check that you are not still inside the in-app browser overlay; go back to the home-screen app. Re-tap Continue with Discord. |
| "Your login session has expired. Please log in with Discord again." | 30-day session expired, `MOBILE_SESSION_SECRET` was rotated, or storage was cleared. Log in again. |
| "Your login session does not match this account…" | The stored session belongs to a different username/device than the one sent. Log out and log in again. |
| "Mobile backend is not installed yet…" | Run `supabase/migrations/20261222000000_mobile_devices.sql` in the SQL editor, then reload. |
| "Service \"mobile-auth\" is not deployed on Supabase yet." | Deploy the functions with `--no-verify-jwt`. |
| "Account is locked to another phone!" | This Discord account already has a different `mobile_hwid`. Use the same install, or clear it with the SQL below (e.g. after reinstalling the app / clearing storage). |
| "Account is locked to another PC!" on a phone | You're hitting a desktop RPC/route. The mobile screens use `*_mobile`; redeploy the latest functions/DB migration. |
| "The cloud encoder is unavailable right now … too large for the direct patch route" | Both Optimize encoders are down or the encoder job failed, and the file is over 300 MB. Retry later. |
| "TIKQUICK API key was rejected" / `key_configured: false` | Set a valid `TIKQUICK_API_KEY` secret and redeploy. |
| "TIKQUICK API usage limit reached" | The shared API key hit its rate/usage limit; wait and retry. |
| Not enough credits | 10 credits per run; check the account sheet for balance/reset time, redeem a code, or get a plan. |
| Native app: after Discord login, app doesn't reopen | Make sure Safari shows the "Open in JejeMethod" prompt (auto-redirect after ~40 ms); tap the manual **Open JejeMethod** button. If the scheme is missing, rebuild the IPA from the current repo (CI re-adds `jejemethod`). |
| Native app: Save opens share sheet but no "Save Video" | Swipe the share sheet's app row and choose **Save Video** (or Save to Files); the usage strings in `Info.plist` must be present (CI sets them). |
| IPA build fails on GitHub | Check the Actions log: `npm test` must pass; Xcode project/scheme detection falls back from `App.xcworkspace` to `App.xcodeproj`; the artifact is always **unsigned**. |
| Service worker serves an old version | `/sw.js` is no-cache; bump `CACHE_VERSION` in `www/sw.js` when changing the precache list, and redeploy. |
| Codes redeem but credits look stale | Open the account sheet or pull the balance by returning to the app; the app refreshes credits when it becomes visible. |

---

## Reset a phone lock (SQL)

A phone's device ID is stored in the app's local storage (`jm_device_id`, from
`@capacitor/device` on native). Reinstalling the IPA or clearing website data
creates a new ID, which the account lock will reject. Clear the phone slot for
that user in the Supabase SQL editor:

```sql
-- inspect current slots
SELECT username, discord_id, hwid, mobile_hwid, mobile_last_login
  FROM users
 WHERE LOWER(username) = LOWER('YOUR_USERNAME');

-- release the phone slot (desktop slot is untouched)
UPDATE users
   SET mobile_hwid = NULL
 WHERE LOWER(username) = LOWER('YOUR_USERNAME');
```

Log in again on the phone to claim the slot with its new device ID.

---

## Testing

```bash
npm test
```

- `tests/pipeline.test.mjs` — rebrand/metadata patcher + full Optimize→Orion→rebrand
  pipeline, encoder selection, direct-patch fallback, backup patch domains, and the
  session requirement.
- `tests/auth.test.mjs` — OAuth state creation/storage, `complete` handshake,
  stored session rules, credits/spend/redeem actions, device ID.
- `tests/edge.test.mjs` — the real `mobile-auth` and `tikquick` handlers with a
  Deno shim and mocked fetch: exchange/complete, ticket+nonce checks, phone lock,
  session-gated account actions, service-role headers, credit checks, upstream
  error mapping, admin/unlimited handling. (Node 22.18+/24 imports the `.ts`
  helpers via native type stripping.)
- `tests/callback.test.mjs` — the actual inline script of `www/auth/callback.html`
  for PWA and native success/error/retry paths (fake DOM + mocked fetch).

CI ([`.github/workflows/ios-ipa.yml`](.github/workflows/ios-ipa.yml)) runs
`npm test` and `npm run build` on every IPA build.

---

## Known limitations

- **Live end-to-end validation has not been done here**: no Supabase project
  changes were applied, no functions were deployed, no live TIKQUICK/Discord calls
  were made, and the IPA has not been compiled or run on a device/simulator. The
  unit tests cover the logic with mocks; do the one-time setup above and test one
  real login + run on an iPhone before sharing.
- **iOS IPA needs macOS/Xcode**: use the GitHub Actions workflow to produce the
  unsigned IPA, then sign/install with Sideloadly/AltStore or your own Apple
  Developer account. Windows cannot build or sign it.
- **Custom URL scheme, not Universal Links**: fine for personal/sideload use;
  Universal Links would need an `apple-app-site-association` file and a paid team.
- **App Store review is uncertain**: apps that depend on third-party video
  processing/credit services or are thin wrappers can be rejected under Apple's
  review guidelines (e.g. minimum functionality, external purchase/credits). Test
  via TestFlight or sideloading first. `ITSAppUsesNonExemptEncryption=false` is
  already set to avoid export-compliance questions.
- **PWA login depends on iOS in-app browser return behavior** (iOS 12.2+ returns
  to the installed web app when the callback redirects into scope). On unusual
  configurations or very old iOS, use Safari or the IPA.
- **Client-side charge**: credits are deducted by the app after a successful run
  (same rule as the desktop app). A modified client could skip that call; balance
  is still checked before each token mint. Do not treat credits as a
  tamper-proof billing system without server-side charging.
- **TIKQUICK availability** is outside this app: encoders/patch servers can be
  offline or rate-limited; see the error messages above.
