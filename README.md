# joshpass - QR entry system for the office party

Implements `QR Entry System - Office Party Design.md` on **Supabase** (Postgres + Google sign-in). There is no server code to run:
desk phones call a few database functions directly, and the tables are locked down so those functions are the only way in.

```
web/scanner/      PWA for desk phones: Google sign-in, html5-qrcode, offline Ed25519 verify + queue
web/dashboard/    live ops dashboard (admins only, polls every 5 s)
supabase/         schema.sql (tables + functions + access rules), test.sql (behaviour tests)
shared/ticket.js  Ed25519 sign/verify (Node; scanner has a WebCrypto twin)
scripts/          keys, generate-tickets, reissue, set-admin, export-csv (talk to Postgres via SUPABASE_DB_URL)
qr-app/           local QR generator web app (CSV upload, print cards, email tickets) - NOT hosted
legacy-firebase/  the old Firestore rules/config, kept for reference only
```

## How it works
- Tickets are signed offline with an Ed25519 **private** key that never leaves the printing machine. Phones hold only the public key.
- A scan calls `checkin()`: one atomic step that locks the ticket row, requires `ISSUED`, and writes `USED` (+ time, gate, device, operator).
  Two desks racing for the same ticket: one wins, the other gets DUPLICATE. Calling it again with the same scan id returns the first result.
- Failures (DUPLICATE, REVOKED, NOT_FOUND, ...) and offline duplicates are written to `scan_log` by the function itself; a good scan is recorded
  on the ticket. Phones send a heartbeat every 60 s (dashboard flags > 150 s) with their p95 scan time.
- **Temporary exit / re-entry:** the scanner bar has an ENTRY / EXIT button (always starts on ENTRY). An EXIT scan marks a guest who is inside as out; an ENTRY scan for a guest who is out is accepted as a re-entry. Entering twice without exiting is still a DUPLICATE; exiting someone who is out or never entered is `NOT_INSIDE`. The dashboard shows "Inside now" and who is out.
- No answer in 3 s -> the phone accepts a validly signed ticket (amber), blocks repeats locally, and syncs later.
- **Roster pre-load:** employee details (name, dept, location) come from the CSV into the `tickets` table. Before the event, on office Wi-Fi, each
  phone signs in and taps **Sync roster** (about 8000 people, under 1 MB, kept in the phone's IndexedDB and checked against a server checksum).
  Offline scans then show name, Emp ID, dept and location like online ones. The login screen and the scan bar show `#abc123`, a short checksum:
  every phone should show the same value. **Wipe** removes it after the event; signing out does not.
- Access: the browser only holds the public anon key. Every function requires a Google sign-in whose address ends in `vvdntech.com` or
  `vvdntech.in` (edit `is_operator()` in `supabase/schema.sql`); the dashboard also requires a row in `admins` (role `viewer`: dashboard only; `manager`: also the admin page).
  Tables themselves have no policies, so the anon key alone can read or write nothing.

## Setup
1. Supabase project (done: `joshpass`). **Authentication > Providers**: enable Google (create an OAuth client in Google Cloud Console, add the
   Supabase callback URL it shows). **Authentication > Sign In / Providers**: turn **off** email signups. **URL Configuration**: Site URL and
   Redirect URLs = where you host `web/` (e.g. `https://joshpass.pages.dev/**`; add `http://localhost:5000/**` to test).
2. `npm install`, then in `.env` set `SUPABASE_DB_URL` (see `.env.example`). Create the schema: `npm run db:init`
   (or paste `supabase/schema.sql` into the SQL Editor). Check it: `npm run test:sql` (writes test rows, then rolls back).
3. `npm run keys` -> creates `keys/private.pem` (back up offline) and prints `PUBLIC_KEY`. Put it, `SUPABASE_URL` and `SUPABASE_ANON_KEY`
   (Project Settings > API) in `web/config.js`.
4. Host the `web/` folder as static files over HTTPS (Cloudflare Pages, Netlify, GitHub Pages: no build step; `web/_headers` keeps `sw.js` fresh).
   Scanner: `/scanner/`, dashboard: `/dashboard/`. HTTPS is required for the camera.
5. **T-1 day, in the office:** every desk phone and spare: open `/scanner/`, sign in, tap **Sync roster**, confirm the count and `#checksum`
   match across phones, then add the page to the home screen (helps Chrome keep the data). Re-sync on the event morning if tickets were added.
6. Access: `npm run set-admin -- ops@yourcompany.com --role viewer` (dashboard only) or `--role manager` (default; also the admin page: upload tickets, clear data). Re-run to change a role, add `--remove` to revoke. Effective immediately.
7. **Free plan pauses a project after about a week of inactivity.** Open the project (or upgrade for the event month) before the load test
   and again the day before the event. In **Authentication > Sessions** consider a longer JWT expiry so phones that are offline for a while keep working.

## Tickets
```
npm run tickets -- --csv employees.csv     # columns: emp_id,name,dept,location ; --dry-run skips the database
npm run reissue -- --emp 104523            # lost ticket: revokes old, prints new (refuses if already USED, unless --force)
npm run export                             # CSVs for Sheets / Looker Studio
```

## QR generator web app (with email)
```
npm run web        # http://localhost:3000  (PORT=… to change)
```
Run it on the **printing machine only** - it signs with `keys/private.pem`, so it listens on 127.0.0.1 and must never be hosted
(it lives in `qr-app/`, outside the hosted `web/` folder, on purpose). Upload or paste the CSV, generate, then print the cards,
download the CSV, or email each employee their QR (inline image + PNG attachment).

- CSV: `emp_id,name,dept,location,email` - `email` optional; bad addresses are ignored with a warning. Emails are **not** stored in the database.
- Re-uploading the same CSV is safe: employees with an `ISSUED` ticket reuse it (so you can email/resend later); `USED` ones are skipped.
- Dry run does not register tickets, so emailing is disabled for it (they'd be rejected at the gate).
- Email needs SMTP settings in `.env` (see `.env.example`: `SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS, MAIL_FROM`). Use the **test address**
  box first to send yourself a sample. Sent/failed is tracked per row until you restart; failed rows can be re-sent.
- Subject/message support `{name} {emp_id} {event} {date}`. Web output goes to `out/web/`.
- **Remote access / sharing:** simplest is to send the other person `out/web/tickets.html` / `tickets.csv`. To let them use the app itself,
  put both machines on Tailscale (private, encrypted - never port-forward this to the internet) and set `QR_APP_PASSWORD`, `QR_APP_HOST=0.0.0.0`
  and `QR_APP_ALLOWED_HOSTS` (the machine's Tailscale name/IP) in `.env`. They open `http://<machine>:3000`, sign in, and can also
  "Add to Home screen" on Android. Anyone who signs in can print/email tickets, so share the password only with people you'd trust with that.
  The server refuses to start on a non-loopback host without a password. The private key and database URL still stay on the host machine.
- The CLI (`npm run tickets`) accepts the same CSV, and `out/tickets.csv` now includes an `email` column.

## Tests
`npm test` covers ticket signing. `npm run test:sql` covers the check-in logic and access rules against the real database (rolls back).
Not covered: the browser, the camera, Google sign-in - do the load test from the rollout plan before the event.

## Pass delivery: email and WhatsApp

Guests can get their QR pass by email, from the WhatsApp bot, or both. Contact details live on the ticket: CSV columns `email` and `phone`
(`emp_id,name,dept,location,email,phone`; only emp_id and name are required). Phones are stored as digits with the country code
(`919876543210`); numbers without one get the "Default country code" on the admin page (CLI: `DEFAULT_COUNTRY_CODE`, default 91).
When the admin page uploads tickets it also stores each ticket's signed QR text (public data; the private key stays in the browser).

- **Email:** admin page > *Pass delivery* > **Queue invites** marks every guest with an email who has not yet been emailed and has not fetched
  the pass on WhatsApp. Then, on the PC that has `SMTP_*` / `MAIL_FROM` / `EVENT_NAME` / `EVENT_DATE` in `.env`, run `npm run send-invites`
  (`-- --dry-run` to see the count, `-- --test-to me@company.com` to send one test mail, `-- --limit 50`). Each sent guest gets `invite_sent_on_email`;
  failures stay queued, run it again. Guests without an email just use WhatsApp.
- **WhatsApp bot** (`supabase/functions/whatsapp-webhook`, guests ask, the bot answers; it never sends first):
  1. Meta for Developers: create an app with the *WhatsApp* product, add the event number, note the **Phone number ID**, a permanent **access token**
     (system user) and the **App secret**.
  2. `supabase functions deploy whatsapp-webhook --no-verify-jwt`, then
     `supabase secrets set WHATSAPP_TOKEN=... WHATSAPP_PHONE_NUMBER_ID=... WHATSAPP_VERIFY_TOKEN=<any long random string> WHATSAPP_APP_SECRET=...`
  3. In the Meta app: WhatsApp > Configuration > Webhook: callback URL `https://<project-ref>.supabase.co/functions/v1/whatsapp-webhook`, the same verify token,
     subscribe to **messages**.
  4. Admin page > *WhatsApp bot*: fill in event name, date, INFO and HELP texts and tick **Bot enabled**.
  A guest whose number is on the list gets their QR as an image for any message; `INFO` / `HELP` give the texts you set. Unknown numbers are told to
  contact the help desk; one number shared by two employees is refused; 5 passes per number per hour. Replying within 24 hours of the guest's
  message is free-form and needs no template.

