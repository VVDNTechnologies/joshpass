# QR Entry System - Office Party: Design

Nov 30, 2026 · @Selva · revised Dec 5, 2026 (Supabase backend, ticket delivery by email / WhatsApp / SMS)

## Overview

Each of the ~8000 employees gets one signed QR ticket, delivered to their phone as an image, a link or a message (and printable as a card). Android phones at several entry desks scan it, and the backend marks it used in a single atomic step, so no ticket gets in twice. The stack is Supabase (Postgres + Google sign-in) as the source of truth, a browser-based scanner on the desk phones, and a live dashboard plus CSV exports for reporting.

**Goals**

- One entry per ticket, enforced across all desks at once
- Scan to result in under 1.5 s, so each desk handles 15-20 people a minute
- Fake or edited QR codes rejected, even when the network is down
- Every employee can receive their ticket by email, WhatsApp or SMS, as a picture or a link, without installing anything
- Live view of headcount, gate throughput and failed scans

**Constraints**

- ~8000 tickets; arrival peak assumed at 40% of attendees in 30 min (~1.8 scans/s overall)
- The event is at an external venue, not on the office network: phones reach the backend over the internet (venue Wi-Fi or mobile data)
- Organisation runs on Google Workspace; desk devices are Android phones
- No app-store install: the scanner and the ticket page open as web pages in Chrome

**Open questions:** event date, venue and number of desks (assumed 8-12 below); source and consent for employee mobile numbers (needed for WhatsApp / SMS).

**Build status** (so the document can be trusted against the repo): backend, scanner (including the roster pre-load), dashboard, ticket generation, printable cards and email delivery are built. The ticket link page, WhatsApp and SMS delivery are proposed (see Ticket delivery).

## Backend options

Use Supabase. It gives atomic updates in SQL, Google sign-in, and no per-write quota, which lets every failure be logged.

| Option | Prevents re-use | Peak capacity | Scan latency | Build effort | Cost |
| --- | --- | --- | --- | --- | --- |
| **Supabase (Postgres) + web scanner** (recommended) | Yes, row lock inside one function | Far above 2 scans/s | 100-300 ms (Mumbai region) | Medium | Free plan is enough; see the pause caveat |
| Firestore + web scanner | Yes, atomic transaction | Hundreds of scans/s | 100-300 ms | Medium | Free tier covers 8000 writes/day, but has a daily write cap and needs security rules instead of SQL |
| Google Sheets + Apps Script | Yes, with LockService (scans run one at a time) | ~2-4 scans/s | 1-3 s | Low | Free |
| AppSheet (no-code) | No: desks sync with a delay, so two desks can accept one ticket | OK | Sync-dependent | Lowest | Workspace plan dependent |

**Why Supabase over Firestore:** the check-in is one SQL statement under a row lock, easy to read and test (`supabase/test.sql`); reports are plain SQL or a CSV export; and there is no daily write quota to design around. Firestore would also work, and was the first draft of this design; the repo keeps its old rules in `legacy-firebase/`.

**Why not Sheets as the primary DB:** the lock makes every desk wait in one line, and Apps Script caps at about 30 simultaneous executions. At 12 desks during a rush, that shows up as 3-5 s waits. Sheets stays useful only as a place to import the exported CSVs.

**Supabase free-plan caveat:** a free project pauses after about a week without activity, and a paused project rejects every scan. Wake it before the load test and again the day before the event, or pay for the Pro plan for the event month. Limits change, so check the current plan page.

## Architecture

```
  Printing machine (offline)            Employees' phones
  ┌────────────────────────┐   email / WhatsApp / SMS   ┌──────────────────────┐
  │ Ed25519 PRIVATE key    │ ─────────────────────────► │ ticket image or link │
  │ qr-app: sign, print,   │                            │ (QR on screen)       │
  │ send tickets           │                            └──────────┬───────────┘
  └──────────┬─────────────┘                                       │ scanned by
             │ register tickets (direct DB connection)             ▼
             ▼                                         Desk phones (PWA, Chrome)
  ┌──────────────────────────────┐   HTTPS, Google sign-in   public key only,
  │ Supabase (Postgres, Mumbai)  │ ◄───────────────────────  offline verify + queue
  │ tickets · scan_log · devices │
  │ checkin() heartbeat() ...    │ ◄── dashboard (admins, polls every 5 s)
  └──────────────────────────────┘ ──► CSV export → Sheets / Looker Studio
```

Tickets are generated once from the employee list, signed on the printing machine and registered in Supabase. At the event, every desk phone calls one `checkin()` function, and the row lock inside it makes sure only one desk can accept a given ticket. The browser only holds the public anon key and can do nothing except call the functions after a Google sign-in. Dashboards only read; they never write to tickets.

## QR content

Each QR holds a signed string. The random ticket ID is the database key, and an Ed25519 signature lets any phone reject a fake ticket without a network connection. The phones hold only the public key, so a stolen phone cannot create tickets.

```
OP26|7Q3K9XMA2B|104523|<86-character base64url signature>
```

| Field | Example | Rule |
| --- | --- | --- |
| Event code | OP26 | Fixed per event; stops old tickets being used at the next event |
| Ticket ID | 7Q3K9XMA2B | 10 random base32 characters (50 bits), CSPRNG, unique |
| Employee ID | 104523 | Shown on the desk screen with the name |
| Signature | (86 chars) | Ed25519 over the text `OP26\|ticket\|emp` |

- **Size:** about 110 characters, which is QR version 7 at error correction level M. The printed card uses 40 mm; on a phone screen it should fill most of the width. Use a white background and full brightness.
- **Keys:** the private key is generated once with `npm run keys`, lives only on the printing machine (back it up offline), and is never put in the repository, the database or the hosted web files. The public key is in `web/config.js`.
- **Printed ticket:** QR, name, employee ID, department and the event date. The name lets desk staff compare against the company ID card.
- **Reissue:** a lost ticket is marked REVOKED and a new ticket ID is issued. The old QR then scans as red, and any link to the old ticket shows "replaced".

## Ticket delivery

Tickets are delivered by email, WhatsApp or SMS. Each channel can carry a **picture** (the QR card as a PNG), a **link** (a personal ticket page) or both. The employee shows the QR from their phone screen, and the desk camera reads it from there.

### The ticket page (proposed)

A static page, for example `https://<host>/t/#Ab3dE5gH9kLm`, that shows a large QR on a white full-brightness background with name, department, employee ID and event date. It also shows "Used at 18:42, gate G3" or "Replaced, ask the help desk" when relevant, which saves help-desk calls.

- **Token:** 12 random base32 characters (60 bits) stored on the ticket row, in the URL fragment so it is not sent to the host's logs. The link is about 45 characters, short enough for an SMS.
- **Lookup:** an anonymous-callable function `ticket_by_token(token)` returns the display fields and the signed QR string only while the ticket is ISSUED. It returns nothing for unknown tokens, and should be rate limited. The signed string is stored in the database for this (the signature is not a secret; the private key never is).
- **Works for a bad network at the venue:** the page caches itself after the first load, and the employee can also screenshot it.
- **Alternative with no database lookup:** put the whole signed string in the fragment (`/t/#OP26|...`). That needs no new database function, but the link is about 150 characters, too long for one SMS, so it only suits email and WhatsApp.

### Channels

| Channel | Carries | How it is sent | Needs before the event | Notes |
| --- | --- | --- | --- | --- |
| **Email** (built) | Inline QR picture, PNG attachment, plus the link once the page exists | SMTP from the printing machine (`qr-app`) | Mailbox or SMTP relay with enough daily sending allowance | Free. Check the sending limit: 8000 emails may need to be spread over several days or sent through the Workspace SMTP relay |
| **WhatsApp** (proposed) | Image of the ticket card, and/or a link button | WhatsApp Business Platform (Meta Cloud API directly, or a provider such as Twilio or Gupshup) | Verified business account, approved message template with an image header or URL button, employee opt-in | A business-initiated message must use an approved template. Approval takes days, so start in week 1. Per-message price applies; check current pricing |
| **SMS** (proposed) | Text with the link only; no picture | An SMS provider API | In India, DLT registration of the sender ID and the message template | Plain SMS cannot carry an image, so the ticket page is what makes SMS usable. Per-message price applies |

### Sending rules

- **Contacts** come from the CSV (`emp_id,name,dept,location,email,phone`, phone in international format such as +9198xxxxxxxx). Emails and phone numbers are never written to Supabase; they stay in the printing machine's session and the CSV.
- **Order:** email first (free, picture and link), then WhatsApp for everyone with a phone number, then SMS only for those who got neither or whose WhatsApp failed. Do not send all three to everyone.
- **Message text:** short, with name, event, date and venue, plus "one entry only, do not share". Placeholders `{name} {emp_id} {event} {date} {link}`.
- **Delivery log:** a `deliveries` table (ticket_id, channel, status, provider message id, time) with no contact details. The print machine records the provider's accepted/failed answer per send; provider delivery receipts are an optional later addition.
- **Failures:** bounces and invalid numbers go to a "not delivered" list, which the help desk can resend or print. Re-sending after a reissue uses the new ticket and its new link.
- **Throttle** sends to the provider's rate limits and send in batches, so a mistake can be stopped after a few messages. Always send a test message to yourself first.

### Risks of digital delivery

- A forwarded picture or link is a copy of the ticket. First scan wins, and the name on screen is checked against the ID card (see Edge cases). The ticket page shows the name for the same reason.
- Phone numbers are personal data. Use the number only for this event, restrict who can send, and delete the CSV and delivery log with the other event data.
- Screens are harder to scan than paper (glare, low brightness, cracked glass). The ticket page forces a white background and asks the employee to raise brightness. Keep a few printed copies and a help-desk lookup.

## Database schema

Three tables plus a lookup of admins and (proposed) deliveries. The SQL is in `supabase/schema.sql`. Every table has a matching CSV in the export so the same layout feeds Sheets and Looker Studio.

**tickets** (one row per ticket, keyed by ticket_id, ~8000)

| Field | Type | Example |
| --- | --- | --- |
| ticket_id | text, key | 7Q3K9XMA2B |
| emp_id | text | 104523 |
| name, dept, location | text | A. Kumar, R&D, BLR |
| status | ISSUED / USED / REVOKED | ISSUED |
| issued_at | timestamptz | 2026-12-10 10:00 |
| used_at | timestamptz, null | 18:42:07 |
| gate_id, device_id, operator, scan_id | text, null | G3, D3-02, desk@company.com |
| replaced_by | text, null | ticket ID of the reissue |
| link_token, qr | text (proposed) | Ab3dE5gH9kLm, the signed QR string |

**scan_log** (append only; failures and offline events, not every successful scan)

| Field | Type | Notes |
| --- | --- | --- |
| scan_id | text, key | Generated on the phone, so retries cannot double-log |
| ts | timestamptz | Server time |
| ticket_id, emp_id | text | As read from the QR |
| gate_id, device_id, operator | text | |
| result | DUPLICATE / BAD_SIG / REVOKED / NOT_FOUND / OFFLINE_OK | |
| reason, first_gate | text | For example EMP_MISMATCH, and the gate that accepted it first |
| offline, offline_dup | boolean | Scan came from an offline queue; it was a duplicate found at sync |

A successful scan is recorded on the ticket itself (status, used_at, gate, operator), so the table only grows with problems.

**devices** (one per desk phone): device_id (key), gate_id, operator, last_heartbeat (sent every 60 s), last_scan_at, queued_offline, app_version, p95_ms, n.

**admins**: the email addresses allowed to see the dashboard.

**Check-in function** (simplified from `checkin()` in `schema.sql`):

```
one transaction:
  t = SELECT ... FROM tickets WHERE ticket_id = $1 FOR UPDATE    -- two desks queue here
  not found              -> NOT_FOUND
  emp_id differs         -> BAD_SIG
  status = REVOKED       -> REVOKED
  status = USED:
      same scan_id       -> OK again (a retry of the scan that already won)
      otherwise          -> DUPLICATE (return used_at, gate_id)
  else UPDATE: status=USED, used_at=now(), gate, device, operator, scan_id  -> OK (return name, dept)
failures are appended to scan_log in the same transaction
```

An offline flush passes the original scan time, which is clamped to between 24 hours ago and now.

**Access control:** no table has a policy, so the public anon key can read and write nothing. Phones and the dashboard can only call the functions, and each function requires a Google sign-in whose address ends in the allowed company domains (`is_operator()`), created through Google (the user cannot edit that field). The dashboard function additionally needs a row in `admins`. Scripts use a direct database connection with the database password, which stays on the printing machine.

## Desk app

The desk app is a web page (PWA) opened in Chrome on each Android phone, using the html5-qrcode library and the back camera. It must be served over HTTPS for the camera to work. The operator signs in with their Google Workspace account (through Supabase) and picks a gate. After that the app scans continuously.

1. Read the QR and check the event code and Ed25519 signature on the phone. A fake or edited QR shows red BAD_SIG straight away.
2. Call `checkin()`.
3. Show a full-screen result for 1.5 s, with a beep or vibration, then go back to scanning.

| Result | Screen | Desk action |
| --- | --- | --- |
| OK | Green, name, department | Glance at ID card, let in |
| DUPLICATE | Red, "Used at G2, 18:31" | Check ID; escalate to help desk |
| REVOKED | Red, "Ticket replaced" | Send to help desk |
| BAD_SIG / NOT_FOUND | Red, "Invalid ticket" | Send to help desk |
| OFFLINE_OK | Amber, name | Let in; synced later |

### Roster pre-load (built)

Employee details are static once tickets are issued, so the phones download them once, before the event, instead of syncing continuously.

1. The CSV (or an LDAP / custom-database export) already loads name, department and location into the `tickets` table when tickets are generated. Nothing else is sent to the cloud; email and phone stay on the printing machine.
2. **T-1 day, on office Wi-Fi:** each desk phone and spare signs in and taps **Sync roster**. The `roster()` database function returns one row per employee (`emp_id`, name, department, location) in pages; about 8000 people is under 1 MB. The phone stores it in IndexedDB.
3. The phone recomputes a SHA-256 over the downloaded rows and compares it with the server's `roster_info()`; a mismatch is rejected. The first 6 characters (for example `#a3f9c1`) are shown on the login screen and the scan bar, so the control desk can see at a glance that every phone holds the same roster.
4. **At the venue:** online scans show details from the server. Offline scans show the same details from the stored roster (amber screen with name, Emp ID, department, location). An employee missing from the roster (added after the sync) shows only the Emp ID until the phone is re-synced.

Care points: ask the browser to keep the data (`navigator.storage.persist()`) and add the page to the home screen, because Chrome can evict site data under storage pressure; check the roster count and `#checksum` at T-60. Starting without a roster asks for confirmation. Signing out does not delete the roster; the **Wipe** button does, and every phone is wiped after the event. The roster holds only name, department and location, never email or phone.

**Offline fallback:** if the server does not answer within 3 s, the phone accepts any ticket with a valid signature. It keeps a local list of tickets it has already scanned, so that phone blocks repeats, and queues the scans for sync. Duplicates across desks during an outage are caught at sync, flagged on the dashboard, and accepted as a known risk. Because a scan id is reused, a scan that reached the server but whose answer was lost is not counted twice.

**Sign-in lifetime:** a phone that stays offline for a long time may find its sign-in expired. Set a longer session lifetime in Supabase and have operators sign in during the T-60 check.

**Hardware per desk:** a phone on a stand with the camera facing the queue, a charger or power bank, and a spare phone shared between every 4 desks. At the venue, check mobile signal at each desk, or provide a dedicated Wi-Fi for the desk phones.

## Monitoring dashboards

There are two views. The ops team gets a live page that refreshes from the database every 5 seconds. HR gets reports from the CSV export or a direct Postgres connection from Looker Studio.

**Live ops dashboard** (on a laptop at the control desk)

| Panel | Shows | Alert when |
| --- | --- | --- |
| Headcount | Entered / 8000, % | - |
| Gate throughput | Scans per 5 min per gate, line chart | One gate is above 2x the average (queue building) |
| Failed scans feed | Latest DUPLICATE / BAD_SIG / REVOKED, with ticket, gate and time | The same ticket fails 3 or more times |
| Device health | Per phone: last heartbeat, last scan, queued offline | No heartbeat for over 150 s |
| Response time | 95th-percentile scan time per phone, reported in its heartbeat | Over 2 s |
| Offline duplicates | Tickets accepted at two desks during an outage | Any |

**HR reports** (Looker Studio or Sheets, from `npm run export`)

- Attendance by department and location
- Arrival histogram in 10-minute bins (for planning next year)
- No-show list (status still ISSUED after the event)
- Help-desk log: reissues and revoked tickets
- Ticket delivery: sent, failed and not-delivered counts per channel

## Edge cases and security

| Case | Handling |
| --- | --- |
| Ticket photocopied, forwarded or shared as a photo | First scan wins. Desk staff compare the name on screen with the company ID card |
| Lost or damaged ticket, or phone battery dead | Help desk checks ID, revokes the old ticket and prints or resends a new one (a small printer at the help desk) |
| Employee never received the message | Help desk looks the person up by employee ID, checks ID and resends or reissues |
| Wrong or missing phone number / email | Appears on the not-delivered list; fix the contact and resend |
| Forged QR | Signature fails: BAD_SIG |
| Same ticket scanned at two desks at once | Row lock in `checkin()`: exactly one desk gets OK |
| Network outage | Offline fallback (Desk app); sync-time duplicates go to the dashboard |
| Supabase project paused or down | Offline fallback keeps the gates moving; wake the project, then sync. Prevented by waking it the day before, or by the Pro plan |
| Phone dies | Swap in the spare phone; it signs in to the same gate |
| Re-entry (a guest steps out) | Not supported by default. If needed, add EXIT scans and an IN/OUT state |

**Security**

- QR codes contain only the employee ID and a random ticket ID, no other personal data
- The Ed25519 private key never leaves the printing machine; phones and the database hold only what is needed to verify
- Only signed-in company Google accounts can call the functions; turn off email sign-up in Supabase so no other login method exists
- The anon key and the Supabase URL are public by design; the database password and the SMTP / WhatsApp / SMS credentials stay in `.env` on the printing machine
- Contact details (email, phone) are never stored in Supabase; desk phones hold only name, department and location, and are wiped after the event
- The printing app listens on localhost only; remote access only over a private network with a password
- Delete or anonymise scan_log, the delivery log and the contact CSVs 30 days after the event, per company data policy

**On-the-day runbook**

0. T-1 day (office Wi-Fi): sync the roster on every phone and spare; confirm the same count and `#checksum` everywhere.
1. T-60 min: power on the phones, sign in, check the roster count and `#checksum`, test-scan one valid ticket and one used ticket per gate, confirm all devices show green on the dashboard.
2. During the event: the control desk watches throughput and alerts, and moves staff to slow gates.
3. On alerts: no heartbeat → swap the phone; response time over 2 s → check Wi-Fi or mobile data; repeated duplicates → send security to that gate.
4. Help desk: look up by employee ID, check ID, resend by the best channel or print.
5. After: sync all offline queues, then export the final reports.

## Rollout plan

Allow about 3 weeks before the event, and start the WhatsApp and SMS approvals first, because they run in parallel and take days. The load test is the go/no-go gate for the backend.

1. **Week 0-1, in parallel:** apply for the WhatsApp Business template and, for SMS in India, the DLT sender ID and template. Ask HR for phone numbers and confirm consent. Decide who can send messages.
2. **Week 1:** create the Supabase project, run `supabase/schema.sql`, enable Google sign-in, turn off email sign-up. Import the employee list from Workspace Directory or HR. Generate the signing keys and the tickets.
3. **Week 1:** host the scanner PWA and dashboard over HTTPS. Build the ticket page and the WhatsApp and SMS senders.
4. **Week 2 - load test (gate):** 10-12 phones scanning test tickets together at about 5 scans/s for 10 minutes, on mobile data as well as Wi-Fi, plus a forced network-off test. Pass means a 95th-percentile response under 1.5 s, zero double-accepts, and the offline queue syncing cleanly. If it fails on the free plan, try the Pro plan before changing the design.
5. **Week 2:** send test tickets to yourself on every channel, then send to everyone in batches (email first, then WhatsApp, then SMS for the rest). Print cards for those who need paper.
6. **Week 3:** a 15-minute training session for desk staff and a rehearsal at the venue (signal or Wi-Fi at every desk, screen scanning of tickets in daylight and indoors).
7. **T-1 day:** sync the roster on every desk phone in the office (see Roster pre-load).
8. **Event day:** run the runbook. Afterwards, send HR the reports and purge data on schedule.
