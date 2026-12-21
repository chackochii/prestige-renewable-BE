# Prestige Business Units — Backend

Sales & Delivery pipeline API for the Prestige business units (PRS, PCC, PCI, IP).

**Stack:** Node.js (ES modules) · Express 5 · PostgreSQL · Sequelize 6 · sequelize-cli migrations

---

## Prerequisites

| Requirement | Version | Notes |
|---|---|---|
| Node.js | 20.6 or newer | Project uses ES modules (`"type": "module"`) |
| PostgreSQL | 13 or newer | Migrations use the built-in `gen_random_uuid()` |
| npm | comes with Node | — |

Make sure PostgreSQL is installed and running locally (on Windows it usually runs as a service named `postgresql-x64-<version>`).

---

## 1. Install dependencies

```bash
npm install
```

## 2. Create the `.env` file

Create a `.env` file in the project root (it is git-ignored). These are all the variables the app uses:

```env
# Server
PORT=8000
BACKEND_URL=http://localhost:8000

# PostgreSQL connection
DB_HOST=127.0.0.1
DB_PORT=5432
DB_NAME=prestige
DB_USER=postgres
DB_PASSWORD=postgres

# Production only — set to "true" when the DB requires SSL
# DB_SSL=true

# Seed data (optional — defaults shown are used if omitted)
SEED_SUPERADMIN_EMAIL=superadmin@prestige.au
SEED_SUPERADMIN_PASSWORD=ChangeMe@xml

# Public enquiry form (optional) — unit code used when the form sends none
# PUBLIC_LEAD_UNIT_CODE=PRS

# Notifications — how often to check for records past their SLA (0 disables)
# SLA_CHECK_INTERVAL_MINUTES=1440
# Days without a full Excel backup before admins are reminded (0 disables; runs in the SLA pass)
# BACKUP_REMINDER_DAYS=7

# Automated lead capture (Meta / Google Ads webhooks, ServiceM8 online booking) — see "Automated lead capture"
# META_APP_SECRET=                 # Meta app → Settings → Basic → App secret; signs every delivery
# META_WEBHOOK_VERIFY_TOKEN=       # any string you choose; typed into the Meta webhook subscription
# META_GRAPH_VERSION=v26.0
# INTEGRATION_SECRET_KEY=          # 64 hex chars (openssl rand -hex 32); seals Page tokens and ServiceM8 API keys at rest
# LEAD_SYNC_INTERVAL_MINUTES=60    # Meta poll as a safety net for missed webhooks (0 disables)
# SERVICEM8_SYNC_INTERVAL_MINUTES=5  # how often each ServiceM8 inbox is checked for new bookings (0 disables)
# SERVICEM8_API_KEY=               # used by any ServiceM8 connection saved without a key of its own

# Google Ads sign-in (Marketing → Google Ads): campaign spend for the marketing module, lead form submissions pulled by the API
# GOOGLE_CLIENT_ID=                # OAuth client ("Web application") — Google Cloud → APIs & Services → Credentials
# GOOGLE_CLIENT_SECRET=
# GOOGLE_REDIRECT_URI=http://localhost:8000/api/google-ads/callback   # registered on the OAuth client, exactly
# GOOGLE_ADS_DEVELOPER_TOKEN=      # Google Ads manager account → Tools → API Center; every Ads API call needs it
# GOOGLE_ADS_CUSTOMER_ID=          # the account a connection reports on until one is chosen (10 digits)
# GOOGLE_ADS_LOGIN_CUSTOMER_ID=    # the manager (MCC) account it is reached through, if it is
# GOOGLE_ADS_API_VERSION=v26       # each major version lives about a year (v22 was switched off Oct 2026)
# GOOGLE_ADS_SYNC_INTERVAL_MINUTES=30  # lead form + spend pull for signed-in connections (0 disables)
# FRONTEND_URL=http://localhost:3000   # where Google sign-in sends the browser back (also proposal links)

# Uploaded documents — DigitalOcean Spaces (required; the server won't start without them)
DO_SPACES_ENDPOINT=https://syd1.digitaloceanspaces.com
DO_SPACES_BUCKET=prestige-documents-a
DO_SPACES_KEY=
DO_SPACES_SECRET=
# DO_SPACES_REGION=us-east-1

# Customer proposal links — the address the link in a proposal email opens
# FRONTEND_URL=https://app.example.com
```

| Variable | Required | Purpose |
|---|---|---|
| `PORT` | no (default 8000) | Port the Express server listens on |
| `BACKEND_URL` | no | Public URL logged on startup; change per environment |
| `DB_HOST` / `DB_PORT` | yes | PostgreSQL host and port |
| `DB_NAME` | yes | Database name (`prestige`; tests use `<name>_test`) |
| `DB_USER` / `DB_PASSWORD` | yes | PostgreSQL credentials |
| `DB_SSL` | production only | `true` enables SSL for hosted databases |
| `SEED_SUPERADMIN_EMAIL` | no | Email of the seeded superadmin (default `superadmin@prestige.group`) |
| `SEED_SUPERADMIN_PASSWORD` | no | Password of the seeded superadmin, stored bcrypt-hashed (default `ChangeMe@123`) |
| `PUBLIC_LEAD_UNIT_CODE` | no | Business unit the public enquiry form files into when the request has no `businessUnit`; otherwise the first unit by code |
| `META_APP_SECRET` | for Meta | Signs Meta webhook deliveries (`X-Hub-Signature-256`); without it `POST /api/webhooks/meta` answers 503 |
| `META_WEBHOOK_VERIFY_TOKEN` | for Meta | The verify token of the Meta webhook subscription; without it the handshake answers 503 |
| `META_GRAPH_VERSION` | no | Graph API version for lead fetches (default `v26.0`, what Meta's lead-ads docs use as of Nov 2026) |
| `INTEGRATION_SECRET_KEY` | recommended | 32-byte key (hex or base64) that encrypts Page access tokens in `integration_connections.credentials`; unset = stored in clear, warned once |
| `LEAD_SYNC_INTERVAL_MINUTES` | no | How often every active Meta connection is polled for leads the webhook missed (default 60; 0 disables) |
| `SERVICEM8_SYNC_INTERVAL_MINUTES` | no | How often every active ServiceM8 connection's inbox is checked for new online bookings (default 5; 0 disables). This is how bookings arrive; ServiceM8's callback only triggers the same check early, and needs `BACKEND_URL` to be a public https address |
| `SERVICEM8_API_KEY` | no | ServiceM8 API key used by any ServiceM8 connection saved without one of its own (the connection's own key wins) |
| `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` / `GOOGLE_REDIRECT_URI` | for Google Ads sign-in | The OAuth client the Marketing page signs a Google Ads connection in with. The redirect URI is `<api>/api/google-ads/callback` and must be registered on the client exactly |
| `GOOGLE_ADS_DEVELOPER_TOKEN` | for Google Ads reporting | Sent on every Google Ads API call; without it sign-in works but no spend or lead form submission can be read. Test-account access until Google approves the token for production |
| `GOOGLE_ADS_CUSTOMER_ID` / `GOOGLE_ADS_LOGIN_CUSTOMER_ID` | no | The ad account a connection reports on until one is chosen on the Marketing page, and the manager account it is reached through |
| `GOOGLE_ADS_API_VERSION` | no (default `v26`) | Google Ads API version in the request path |
| `GOOGLE_ADS_SYNC_INTERVAL_MINUTES` | no (default 30) | How often every Google Ads connection signed in to Google is pulled: lead form submissions into the inbox, then campaign spend (0 disables) |
| `FRONTEND_URL` | no (default `http://localhost:3000`) | Where the Google sign-in sends the browser back to. Never taken from the request, so the one-time code only reaches this frontend |
| `SLA_CHECK_INTERVAL_MINUTES` | no (default 1440 — once a day) | How often to look for records past their stage SLA and notify whoever is assigned; `0` turns the check off |
| `BACKUP_REMINDER_DAYS` | no (default 7) | Days a business unit can go without a full Excel backup before everyone holding `admin.export` is reminded. Checked in the same daily pass, so `SLA_CHECK_INTERVAL_MINUTES=0` stops it too; `0` turns it off |
| `LOG_TO_FILES` | no (default on) | `false` stops writing `logs/*.log` — use it when the platform collects stdout. Production always logs JSON to stdout |
| `LOG_DIR`, `LOG_MAX_SIZE_MB`, `LOG_MAX_FILES`, `LOG_LEVEL` | no (`logs`, 10, 5, `info`) | Log folder, size at which a file rotates, how many rotated files are kept, minimum level. Never ship the log folder — it holds real request data |
| `STREAM_TOKEN_EXPIRES_IN` | no (default 12h) | Lifetime of the token that opens the notification stream |
| `DO_SPACES_ENDPOINT` | yes | The Space's region endpoint, e.g. `https://syd1.digitaloceanspaces.com` (not the bucket URL) |
| `DO_SPACES_BUCKET` | yes | Name of the Space uploaded documents are stored in |
| `DO_SPACES_KEY` / `DO_SPACES_SECRET` | yes | Spaces access key with read, write and delete on the Space |
| `DO_SPACES_REGION` | no (default `us-east-1`) | Signing region; DigitalOcean's docs use `us-east-1` |
| `DO_SPACES_PUBLIC_URL` | no | Base of the address saved for each file (`storage_url`) when a CDN or custom domain sits in front of the Space, e.g. `https://sydpro-bucket-x.syd1.cdn.digitaloceanspaces.com`. Without it the Space's own host is used (`https://<bucket>.<region>.digitaloceanspaces.com`) |
| `FRONTEND_URL` | production | Base of the link in a customer's proposal email (`<FRONTEND_URL>/proposal/<token>`). Without it the link uses the address of the app the sender is using. The email itself is sent by the sales rep from their own Gmail — the server sends no mail |

> Keep the `SEED_SUPERADMIN_*` values in `.env` — the seeder's rollback (`db:seed:undo`) matches on the same email it seeded with.

## 3. Create the database

```bash
npm run sequelize -- db:create
```

This creates the database named by `DB_NAME`. Skip if it already exists.

## 4. Run the migrations

```bash
npm run db:migrate
```

This creates all 17 tables in dependency order:

| Migration file | Creates |
|---|---|
| `20260822000001-create-business-units` | `business_units` |
| `20260822000002-create-users-referrers` | `users`, `referrers`, `user_business_units` |
| `20260822000003-create-opportunities` | `opportunities` |
| `20260822000004-create-quoting-tables` | `estimates`, `estimate_options`, `proposals`, `variations` |
| `20260822000005-create-delivery-tables` | `approvals`, `purchase_orders`, `site_work_substages`, `rebates` |
| `20260822000006-create-billing-system-tables` | `billing_requests`, `documents`, `audit_logs`, `notifications` |

## 5. Seed the superadmin

```bash
npm run db:seed
```

Inserts one superadmin user (role `ADM`) using the `SEED_SUPERADMIN_*` values, with the password bcrypt-hashed.

## 6. Start the server

```bash
npm run dev     # development (nodemon, auto-restart)
npm start       # production
```

Health check: `GET http://localhost:8000/health` → `{"status":"ok"}`

---

## Migration commands reference

| Command | What it does |
|---|---|
| `npm run db:migrate` | Apply all pending migrations |
| `npm run db:migrate:undo` | Roll back the most recent migration |
| `npm run db:migrate:undo:all` | Roll back everything (drops all tables) |
| `npm run db:seed` | Run all seeders |
| `npm run db:seed:undo` | Revert all seeders |
| `npm run db:reset` | Full rebuild: undo all → migrate → seed |
| `npm run sequelize -- <cmd>` | Run any raw sequelize-cli command (e.g. `db:migrate:status`, `db:create`, `db:drop`) |

Check which migrations have run:

```bash
npm run sequelize -- db:migrate:status
```

### Creating a new migration

```bash
npm run sequelize -- migration:generate --name add-my-change
```

**Important:** the generator creates a `.js` file — **rename it to `.cjs`** before running it. This project is ESM (`"type": "module"`), but sequelize-cli can only load CommonJS migration files. Same rule applies to `seed:generate`.

### Why `.cjs` files exist in an ESM project

All application code (`server.js`, `app.js`, models, routes) uses `import`/`export`. Four things must stay CommonJS because sequelize-cli loads them with `require()`: `config/config.cjs`, `.sequelizerc`, `migrations/*.cjs`, and `seeders/*.cjs`. None of them contain `require()` calls — they only use `module.exports` (the seeder loads bcryptjs via dynamic `import()`).

> Always use the npm scripts rather than bare `npx sequelize-cli` — the scripts preload `.env` (`node -r dotenv/config`); the bare CLI would run without your environment variables.

---

## Database schema overview

| Group | Tables |
|---|---|
| Core | `business_units`, `users`, `user_business_units`, `referrers` |
| Pipeline | `opportunities` (stages 1–11: Leads & marketing → Estimation → Proposal → (4 retired) → Approvals → Procurement & delivery → Construction → Invoicing & payments → Warranty registration → Referrals & feedback → DLP / O&M; see `stageAccess.js`) |
| Quoting | `estimates`, `estimate_options`, `proposals`, `variations` |
| Delivery | `approvals`, `purchase_orders`, `site_work_substages`, `rebates` |
| Billing & system | `billing_requests`, `documents`, `audit_logs`, `notifications`, `activity_logs` |
| Leads & quotes (Nov 2026) | `lead_assignments`, `quote_approvals` |
| Equipment & suppliers | `equipment_categories`, `equipment`, `equipment_supplier_prices`, `suppliers`, `supplier_transactions` |
| Finance | `loan_requests`, `loan_request_messages`, `customer_payments` |
| Operations | `projects`, `job_schedules`, `installations` |

All tables use UUID primary keys, snake_case columns, and foreign keys with cascade rules. Sequelize models live in `modules/<name>/model/` and are registered with their associations in `models/index.js`.

## Lead capture (stage 1) API

Leads are opportunities at stage 1. The lead fields — customer, site (incl. `siteMapUrl`), energy, source (`leadSource` + free-text `leadSourceDetails`), the mandatory-checklist fields (`leadType`, `needsClientContact` + `contactAttempts[]`, `hasOwnerDiscount` + name/amount, `needsClientVisit` + `clientVisitReason`, `customFields[]`, `notPotentialReason`) and `qualification` — go through `POST /api/opportunities` and `PATCH /api/opportunities/:id`. Everything else is an action with its own endpoint:

| Method | Route | Permission | Body → returns |
|---|---|---|---|
| `GET` | `/api/opportunities/:id/history` | `leads.read` | job history, newest first: `{ id, kind: note\|system, note, authorName, createdAt }` |
| `POST` | `/api/opportunities/:id/history` | `leads.update` | `{ note }` → the entry |
| `GET` / `POST` | `/api/opportunities/:id/meetings` | read / update | `{ attendees, outcome?, nextStep?, at? }` → the meeting entry |
| `DELETE` | `/api/opportunities/:id/meetings/:meetingId` | `leads.update` | — |
| `GET` | `/api/opportunities/:id/attachments` | `leads.read` | `[{ id, category, filename, size, mime, url, uploaderName, createdAt }]` |
| `POST` | `/api/opportunities/:id/attachments` | `leads.update` | multipart `file` + `category` (`photo` \| `sketch` \| `bill` \| `document`) → the attachment |
| `GET` | `/api/opportunities/:id/documents` | `leads.read` | generic document rows (`type`, `stage`, `label`, `fileUrl`) |
| `POST` | `/api/opportunities/:id/documents` | `leads.update` | multipart `files[]` (≤10 × 10 MB) + `type`, `stage?`, `label?` → refreshed opportunity |
| `DELETE` | `/api/opportunities/:id/documents/:docId` | `leads.update` | → refreshed opportunity |
| `GET` | `/api/opportunities/:id/documents/:docId/file` | `leads.read` or `estimation.read` | the file; `?download=1` forces a download |
| `POST` | `/api/opportunities/:id/assign-salesperson` | `leads.update` | `{ salespersonId \| null, reason? }` (reason required when unassigned) → refreshed opportunity |
| `POST` | `/api/opportunities/:id/assign-estimator` | `leads.update` | `{ estimatorId }` → refreshed opportunity |
| `POST` | `/api/opportunities/:id/assign-coordinator` | `leads.update` | `{ operationalCoordinatorId }` → refreshed opportunity |
| `POST` | `/api/opportunities/:id/notify-owner` | `leads.update` | → `{ notified, recipients[] }` — in-app `notifications` rows for the unit's active `BO` users |

Notes:

- **Unit scoping** is deny-by-default, like user management: a caller only reaches opportunities in the business units they are assigned to (`users_business_units`); ADM is unrestricted. `tokenValidator` loads the caller's unit ids onto `req.user.businessUnitIds`, `router.use("/:id", requireOpportunityAccess)` answers **404** for any record outside those units (existence is not leaked), and the list/create routes answer **403** for a `businessUnitId` outside them. Applies to every `/api/opportunities/:id/...` route, including estimation, quote and file endpoints.
- **Files** live in a DigitalOcean Space (`DO_SPACES_*`, see `utils/storage.js`), uploaded **public-read** under the name they were uploaded with. Each lead has **one folder in the Space named by its number** — `SYD-26-0001/<file>` for the job's own files and photos, `SYD-26-0001/requests/<file>` for files supplied on its requests, `SYD-26-0001/site-visit/<photo>` for what the crew sends from the site-visit form (`leadAttachmentService.leadFolder`; files stored before this keep their old `opportunities/<id>/` and `collaboration/<id>/` keys). Each row keeps the object key (`documents.url`, `collaboration_attachments.storage_key`) and the file's **permanent address in the Space** (`storage_url`, migration `20261024000002`, backfilled for files uploaded before it). That address is the `url` every attachment, document, request file and site-visit photo is presented with — it does not expire and does not depend on `BACKEND_URL`; procurement checklist answers that hold files get their links refreshed from it on every read. Anyone holding a link can open the file without signing in. The file routes still stream a file by its key (download-only token, 2 h, `DOWNLOAD_TOKEN_EXPIRES_IN`) for any row without an address. Each document also keeps the attachment `category` it was uploaded under. Files saved to local disk by older versions can be moved into the Space with `npm run storage:copy-to-spaces` (reads `./uploads`). The MIME type is derived from the extension allowlist, never from the upload.
- **Assignments** must be active users of the record's business unit (ADM anywhere), each writes a `system` history entry and notifies the person now assigned (see below).

## The lead checklist

What sales confirms with the customer before a lead becomes a potential client. The **mandatory rows** are columns on `opportunities` — contact, the customer's first name (the last name, phone and email are optional since Dec 2026; an email given must still be a valid one), site address, job requirement, billing address, house type, roof type, electrical phase, bills, finance assistance (the answer; the notes are optional), site-specific requirements, preferred timeframe and location, genuine-interest confirmation, initial comments and the lead source (the details beside it are optional; a referrer-sourced lead needs its referrer). Annual usage is optional since UAT (Oct 2026). The **job requirement** (`serviceRequirement`) is any of `solar`, `battery`, `ev`, `other`, stored as a list (`"solar,battery"`; the legacy `both` is read as solar and battery, and written as such); `other` needs the requirement typed in, `estimationInput.serviceRequirementOther`. The **referrer** is a registered one (`referrerId`) or a name typed in (`referrerName`) — a typed name that matches a registered referrer's organisation is linked to it. "Did the client have to be contacted?" (`needsClientContact`) is three-state — `null` until somebody answers it, because an unanswered question is not a "no" — and the checklist asks for an answer before handover; `true` additionally needs a logged attempt. `qualificationChecklistItems` gates on all of them: `PATCH /api/opportunities/:id` with `qualification: "qualified"` answers **400** naming what is still missing, so the API and the lead form cannot disagree about what "complete" means.

The **optional rows** — everything estimation needs but sales does not have to collect — travel in `estimation_input`, one JSONB object whose keys are listed in `ESTIMATION_INPUT_KEYS` (roof measurements, switchboard condition, panel and inverter specifics, permits, VPP, inclusions and exclusions). Unknown keys are dropped on write, and every write merges rather than replaces, because sales and the estimator both fill parts of the same object.

| Method | Route | Permission | Body → returns |
|---|---|---|---|
| `POST` | `/api/opportunities/:id/estimation/collected-inputs` | `estimation.update` | `{ input }` — a partial `estimationInput`, merged in → refreshed opportunity |
| `POST` | `/api/opportunities/:id/estimation/accept-inputs` | `estimation.update` | the estimator confirming the pack is enough to price (idempotent); tells the salesperson |
| `POST` | `/api/opportunities/:id/estimation/acknowledge-lead-change` | `estimation.update` | clears the "lead details changed" notice |
| `POST` | `/api/opportunities/:id/notify-estimator` | `leads.update` | `{ summary? }` — tells the assigned estimator the lead pack changed under them |

Editing a lead that has already been handed over (stage 2+, or an estimator assigned) stamps `lead_edited_at`; `notify-estimator` records the summary and raises the notice, and the estimator clears it with `acknowledge-lead-change`.

## Collaboration: cross-department requests and assignments

Raised from a stage when the next step belongs to another team. Two kinds, because they behave differently:

- **information** — "Sales, we're missing the client's usage data." Answered once on a form built from the fields the requester asked for (`requestedFields`), then accepted or sent back for clarification. The response lives on the request row; a draft is private to the assignee until submitted.
- **assignment** — "Operations, we need a site visit." Worked over time: assigned → scheduled → in progress → completed → report submitted, each step a `collaboration_progress` row. An entry marked `internal` stays inside the assignee's department and is stripped for everyone else. The findings coming in (the site-visit form submitted, or the assignment marked `completed` / `report_submitted`) is not the end: the requester reads them and **approves** them (`accepted` — closed; a pre-site inspection approved is what lets the job leave estimation) or **sends them back** with a note (`returned` — open again; the site-visit form reopens under the same link so operations can go again). Only the requester may do either, and only once the findings are in.

Files supplied against a request live in the Space like any other document (`collaboration_attachments`); `attachment` answers one of the requested documents, `report` is what the requester waits on at the end. The requester can copy one onto the job itself, where it lands in the record's own attachments.

| Method | Route | Permission | Body → returns |
|---|---|---|---|
| `GET` | `/api/opportunities/:id/collaboration/requests` | `leads.read` or `estimation.read` | everything raised against the job |
| `POST` | `/api/opportunities/:id/collaboration/requests` | `leads.read` or `estimation.read` | `{ kind, department, assigneeId, stage?, title, description?, priority?, dueAt?, requestedFields?, requestedDocuments?, inspectionChecklist? }` → the request. `priority`: `required \| preferred \| not_required` for every kind (default `required`; rows from before Oct 2026 may still read `low…urgent`). `requestedFields` on an information request build its response form (`{ key, label, type }`); on a pre-site inspection they are the requester's own items beyond the checklist (`{ key, label, kind }`), which the coordinator carries onto the site-visit form |
| `GET` | `/api/collaboration/requests` | read | `?businessUnitId=&scope=assigned\|raised\|all&kind=&department=&status=&overdue=&page=&pageSize=` |
| `GET` | `/api/collaboration/requests/:id` | read | the request with its response, progress, attachments |
| `GET` | `/api/collaboration/requests/:id/history` | read | `[{ id, action, detail, byName, at }]` |
| `PATCH` | `/api/collaboration/requests/:id` | read (requester) | `{ title?, description?, priority?, dueAt?, assigneeId? }` |
| `POST` | `/api/collaboration/requests/:id/response` | read (assignee) | `{ fields, note?, draft? }` |
| `POST` | `/api/collaboration/requests/:id/decision` | read (requester) | information: `{ outcome: accepted \| clarification_required \| returned, note? }` on a submitted response. Assignment: `{ outcome: accepted \| returned, note? }` once the findings are in — `returned` needs the note and reopens the site-visit form |
| `POST` | `/api/collaboration/requests/:id/progress` | read (assignee) | `{ status, note?, scheduledFor?, internal? }` — never `accepted` / `returned`, which are the requester's; refused once the report is in or the assignment is closed |
| `POST` | `/api/collaboration/requests/:id/cancel` | read (requester) | `{ reason }` |
| `POST` | `/api/collaboration/requests/:id/attachments` | read (either party) | multipart `file` + `category` (`attachment` \| `report`) + `documentKey?` → `{ request, attachment }` |
| `POST` | `/api/collaboration/requests/:id/attachments/file-on-job` | `leads.update` or `estimation.update` | `{ attachmentId, category }` — copies the file into the job's attachments |
| `GET` | `/api/collaboration/requests/:id/attachments/:attachmentId/file` | read | the file; accepts a download-scoped token in `?token=` |

Notes:

- **Permissions gate the door, not the desk.** Every route asks only for `leads.read` / `estimation.read` in the record's unit; what a person may *do* is decided per request in the service — the assignee responds and reports progress, the requester edits, decides and cancels. Asking for `leads.update` would lock out operations and procurement, who hold read on the record and are exactly who this module hands work to.
- **Unit scoping** is deny-by-default as everywhere else: a request outside the caller's business units answers 404, and a `businessUnitId` outside them answers 403.
- **Who is in a department** follows from roles (`DEPARTMENT_ROLES` in `modules/collaboration/model/collaborationRequest.js`: sales = SMM, SREP · operations = BOM, OPC, SITEOM, CREW, QSM, OMM · procurement = PROC · finance = FIN · admin = BO, SYS, HRM, ADM). The people directory stamps them on every user — `GET /api/users/directory?businessUnitId=` returns `{ id, name, title, roles, status, departments }` and `&department=` narrows it to one team — which is how the "assign to another team" form lists only the team chosen. The assignee is not otherwise checked against the department: a unit with nobody in finance yet can still hand its finance request to someone.
- **Every step is audited** in `collaboration_events` (the history tab) and notifies whoever is now waiting — see the events below.

## Proposal (stage 3) & re-quotes

Sales sends the customer a link to a saved quote version (`POST /:id/proposals`); the server sends no email — the rep sends it from their own email app. The customer accepts (the job moves on to Approvals), asks for changes, or declines through `/api/public/proposals/:token`, whose payload names the business sending it (`business: { code, name, legalName, brand }`) so the page and its PDF carry the unit's logo. Sales work needs `leads.update`; reads accept `leads.read` or `estimation.read`. See `modules/opportunity/service/proposalService.js`.

**When the customer wants changes** the job goes back to the estimator for a re-quote (`requoteService.js`, table `requote_requests`, one row per round):

| Method | Route | Body → returns |
|---|---|---|
| `GET` | `/api/opportunities/proposals?businessUnitId=` | the proposals board: stage-3 jobs, jobs away for a re-quote, and proposals answered in the last 30 days → `[{ opportunity, latestQuoteVersion, proposal, proposalCount, requote }]` |
| `GET` | `/api/opportunities/:id/proposals` | proposals on the job, newest first |
| `POST` | `/api/opportunities/:id/proposals` | `{ quoteVersionId, to?, subject?, message? }` → `{ proposal, link }` (the link is returned once) |
| `POST` | `/api/opportunities/:id/proposals/:proposalId/resend` | `{ to? }` → `{ proposal, link }` — a new link; the old one stops working |
| `POST` | `/api/opportunities/:id/proposals/:proposalId/outcome` | `{ outcome: accepted\|rejected\|renegotiate, note?, customerName? }` — an answer given by phone → `{ proposal, opportunity }` |
| `GET` | `/api/opportunities/:id/requotes` | re-quote rounds, newest first |
| `POST` | `/api/opportunities/:id/requotes` | `{ comments, estimatorId?, customerMessage?, customerName? }` → `{ requote, opportunity }` — the job moves back to **stage 2**, the estimator (the job's, unless `estimatorId` names another) is assigned and notified (`estimation.requote.requested`), and any proposal still live becomes `re-estimated` so the customer's link stops accepting answers |
| `POST` | `/api/opportunities/:id/estimation/handover` | `{ quoteVersionId?, note }` — on a re-quote the note (what changed) is **required**; the round is completed with the revised version and sales is notified (`estimation.requote.completed`) |

The customer's message is theirs: when they answered the latest proposal (renegotiate or decline, with a note) that note is carried over word for word with who and when (`customerChannel`: `customer` through the link, `staff` recorded after a call); `customerMessage` in the body only counts when there is no recorded answer. A plain `POST /:id/advance` out of stage 2 completes an open round too, on the newest saved version. The open round rides on every opportunity payload as `requote`, and `opportunities.requote_requested_at` flags it for lists and the board.

## Approvals (stage 5)

Only the approvals a job needs are tracked. **Which ones** is decided early: `opportunities.requiredApprovals` holds keys from the unit's `approvalTypes` catalogue (Admin → Unit settings; default dnsp, da, finance, strata, heritage, landlord, electrical_safety, rebate), ticked by sales on the lead (`PATCH /:id { requiredApprovals }`) or confirmed by estimation (`PUT /:id/required-approvals`). When the customer accepts and the job enters stage 5 (`moveToNextStage` → `enterApprovals`), one `approvals` row is created per key; the operations coordinators are notified with the list (`approvals.started`) and finance when `finance` is among them (`approvals.finance_required`). See `modules/opportunity/service/approvalsService.js`.

| Method | Route | Body → returns |
|---|---|---|
| `GET` | `/api/opportunities/approvals?businessUnitId=&search=` | `approvals.read` — stage-5 jobs plus ones that moved on in the last 30 days: `[{ id, number, stage, customer, site, contact, phase, existingSystem, system, acceptedValue, salesperson, enteredAt, slaDueAt, requiredApprovals, catalogue, items, history, notifications }]` — each row is the whole job (history and notices capped at 100 per job), so the approvals page is one request and opening a job none |
| `GET` | `/api/opportunities/:id/approvals` | one job, the same shape — the opportunity page's stage-5 panel |
| `PUT` | `/api/opportunities/:id/required-approvals` | `leads.update` / `estimation.update` / `approvals.update` — `{ keys: [...], custom?: [{ label }] }` validated against the job's catalogue (the unit's, plus the job's own `customApprovalTypes`); each `custom` name the list lacks is added to this job only as `{ key: custom_<n>, label }` and ticked (a name already on the list, case aside, is that approval) → the opportunity, or with `?view=approvals` the job's approvals as above (the approvals screens, so the new rows come back in the same round trip); at stage 5 the rows follow (a type taken off the list keeps its row with `required: false`) |
| `PATCH` | `/api/opportunities/:id/approvals/:type` | `approvals.update` — `{ status?, authority?, reference?, submittedAt?, decidedAt?, note?, documentName?, checklist? }` → the job's approvals. `status`: `not_started \| submitted \| approved \| rejected \| not_applicable`; `checklist` (the coordinator's CL-07/08/09 answers for dnsp/da/finance) is merged, not replaced; lodging and deciding stamp the dates and who |

**The gate.** A status change goes in the history. `rejected` notifies the salesperson, the sales & marketing managers and the business owners (`approvals.rejected`); the job stays at the stage. When the last outstanding required approval becomes `approved` (or `not_applicable`, once at least one is approved) the job moves on to the next enabled stage by itself and the procurement managers are told (`approvals.complete`). An approval marked `not_applicable` is not waited on. `POST /:id/advance` out of stage 5 refuses while any required approval is neither approved nor not applicable — a job with none required is moved by hand.

The approvals page's facts for the checklists come off the record and the accepted proposal's quote snapshot (`system`: panels × watts → kW, inverter, battery; `acceptedValue` = the accepted proposal's total). `council` is not captured on the lead and comes back null.

**DNSP networks.** The networks offered on CL-07 item 1 ("Correct DNSP or network identified for the installation address") live in `dnsp_networks` (seeded by migration `20261017000001-dnsp-networks` with the 16 Australian networks) and are maintained by the system administrator. Jobs store the network's name in their checklist answers, so renaming, retiring or deleting a network never changes a job already recorded against it. See `modules/dnsp/service/dnspNetworkService.js`.

| Method | Route | Body → returns |
|---|---|---|
| `GET` | `/api/dnsp-networks` | any signed-in user → `[{ id, name, state, isActive, sortOrder }]`, active and inactive, in dropdown order |
| `POST` | `/api/dnsp-networks` | ADM only — `{ name, state?, isActive?, sortOrder? }` → the network; names are unique ignoring case (409); new networks go last unless `sortOrder` is given |
| `PATCH` | `/api/dnsp-networks/:id` | ADM only — any of `{ name, state, isActive, sortOrder }` → the network |
| `DELETE` | `/api/dnsp-networks/:id` | ADM only |

## Procurement & delivery (stage 6)

Rebuilt Dec 2026 (migration `20261220000001`): procurement is about **securing a job's materials from stock**. The old BOQ-vs-site checklists (CL-11 to CL-14), supplier quotes and price-variation approvals were removed; purchase orders are raised in Inventory.

A quote reserves nothing. One `procurement_jobs` row per job is made when it enters the stage, with its materials list (BOQ) from the accepted quote — each line `{ key, kind, item, brand, productId, unit, proposalQty, siteQty, proposalUnitCost }`. For each product line the Operations Coordinator (`procurement.update`):

1. sees every warehouse of the unit **ranked by nearness to the job's site by postcode** (same postcode, then same state, then the closest postcode number; `jobStockService.rankWarehouses`) with how many are free in each;
2. **takes** it from one warehouse or **splits** it across several — `POST /:id/procurement/reserve { boqKey, allocations: [{ warehouseId, quantity }] }`. Nothing is reserved: the stock is **issued to the job and leaves on hand at once** (serialised products send the oldest serials in stock). `POST /:id/procurement/release { boqKey }` puts it back while the job is still in procurement;
3. **requests** the missing quantity from Inventory — `POST /:id/procurement/requests { boqKey, quantity, note? }` (never more than the line still needs; inventory stock managers are notified). Inventory orders it; on receipt the goods are issued straight to the job.

Other routes: `GET /api/opportunities/procurement?businessUnitId=` (the board, each job with a materials summary), `GET /:id/procurement` (the job: lines with needed / issued / reserved / requested / on order / to secure, the ranked warehouses with availability per line, requests, orders), `PUT /:id/procurement/boq` (site quantity, link a line to a product, add or remove a line found on site), `DELETE /:id/procurement/requests/:requestId` (an open request nobody has ordered), `PUT /:id/procurement/green-deal { jobId }`.

**The gates**: out of stage 6 every stocked product line must be issued or reserved in full (`procurementBlocker`); out of stage 7 the Green Deal job id must be recorded (`constructionBlocker`). Stock leaves on hand when procurement secures it (no reservation step); old holds still show and can be released.

## Paged lists

Six screens page their lists, 12 rows to a page with numbered pages below, newest first: Leads, the Pipeline table, Quotes, Proposals, Approvals and Procurement. Each sends `?page=&pageSize=` and gets back `{ data: [rows on this page], total, page, pageSize, ...extra }` — `total` counts every matching row, `extra` carries what the screen shows across the whole list. Paging helpers are in `utils/pagination.js`.

| Endpoint | Order | Filters | `extra` |
|---|---|---|---|
| `GET /api/opportunities` (Leads, Pipeline, Quotes) | newest created first | `stage`, `minStage`, `maxStage`, `lifecycle`, `ownerId`, `authorId` (who captured it), `status` (the pipeline card's: `blocked \| requote \| new \| variation \| none`, worked out in SQL; a referrer-sourced job counts as `none` since Dec 2026), `hasBill` (`1 \| 0`: an electricity bill is uploaded), `hasQuote` (`1 \| 0`: a quote has been started — the Quotes page sends `hasQuote=1&maxStage=2` for the open quotes, and drops `maxStage` when searching so every quote is found), `search` (number, customer name, email, phone, suburb) | `totals` with `totals=1`: `{ count, value, acceptedCount, acceptedValue }` across every match (the Quotes cards) |
| `GET /api/opportunities/proposals` | most recent activity first (sent, answered, re-quoted, or reached the stage) | `search`, `bucket` (`draft \| waiting \| changes \| requote \| accepted \| declined`) | `counts` per bucket plus `all`, before the bucket filter (the cards and chips) |
| `GET /api/opportunities/approvals` | the job that reached approvals most recently first | `search` | `counts`: `{ all, pending, approved, rejected, overdue }` (the cards) |
| `GET /api/opportunities/procurement` | the job that reached procurement most recently first | `search` | `counts`: `{ all, inStage, awaitingApproval, purchaseOrders, greenDeal }` (the cards) |

The three boards still return each job whole (history and notices included) so opening one needs no second request; those lookups are made for the rows on the page only. `pageSize` defaults to 12 on the boards and 50 on `/api/opportunities` (up to 200 — Home reads the whole list).

## Excel export

Job data can be downloaded as an `.xlsx` workbook, for keeping a copy outside the system and for reading it in a spreadsheet. The routes need **`admin.export`** ("Export all job data to Excel (backups)", migrations `20261112000001` and `20261113000001`), held by default by the superadmin (ADM), the Business Owner (BO) and the SysAdmin (SYS): an export takes customers' details out of the system, so grant it to other roles deliberately on the roles screen.

| Method | Route | Returns |
|---|---|---|
| `GET` | `/api/opportunities/:id/export` | one job: a **Summary** sheet (every field on the record, by section), then a sheet for each kind of record it has |
| `GET` | `/api/opportunities/export?businessUnitId=&stage=&lifecycle=&from=&to=` | every job in the unit: a **Jobs** sheet (one row per job, a column per field), then every record sheet. `stage` 1–11, `lifecycle` `Active \| Won \| Lost \| Closed \| all`, `from` / `to` the day created (`YYYY-MM-DD`, in the unit's timezone). With none of them it is a **full backup** (`<CODE>-backup-<date>.xlsx`). At most 5,000 jobs; 404 when nothing matches |
| `GET` | `/api/opportunities/export/backups` | the caller's units (every active one for ADM): `{ reminderDays, units: [{ id, code, name, timezone, jobCount, lastBackup: { at, byName } \| null, daysSince, due }] }` — the Control Centre → Data backup screen |

The record sheets, each row starting with the job number: Job history, Meetings, Quotes, Quote lines, Quote versions, Version lines (the lines of each saved version, as issued), Proposals, Re-quotes, Approvals, Procurement BOQ, Supplier quotes, Procurement record (the checklists, Green Deal, variation approvals and BOQ revisions, one answer a row), Purchase orders, Requests, Site visits (the CL-04 answers, one a row) and Documents (job documents and request attachments, with a link to each file — the files themselves are not in the workbook). An Export info sheet says who exported what, when, with which filters, and the timezone the times are in.

Access: the unit must be one of the caller's. The unit export includes **every stage** — `admin.export` is the backup permission, and SYS (and partly BO) read no stages day to day — while the one-job export goes through `requireOpportunityAccess` like opening the job. Every export is logged and written to `data_exports` (who, unit, job, filters, job count, `full_backup`). Data comes in one query per table for all the jobs together (`modules/export/service/exportService.js`); the layout is in `exportWorkbook.js`. Dates and money are real Excel values, times are the unit's local time, and the response is sent `Cache-Control: no-store`.

### Backup reminder

A full backup is a unit export with no stage, lifecycle or date filter. The daily SLA pass (`modules/export/service/backupReminder.js`) finds every unit that is not inactive whose newest full backup is `BACKUP_REMINDER_DAYS` (7) days old or more — or, never backed up, whose first job is that old; a unit with no jobs is skipped — and raises `backup.overdue` (high) to every active user who holds `admin.export` and is assigned to the unit (ADM: every unit): "You haven't taken a backup of <unit> for 7 days … Please download the Excel file now: Control Centre → Data backup → Download backup." The dedupe key carries the date measured from and the number of whole periods gone by, so it repeats at 14, 21… days rather than every pass. A full backup marks the unit's open reminders read for everyone; in the app the notice opens `/admin/backup`.

## Demo data

```bash
npm run demo:seed                  # 20 leads, 20 in estimation, 20 in approvals, 20 in procurement (unit PRS)
npm run demo:seed -- --count=10    # 10 at each stage instead
npm run demo:seed -- --unit=PCC    # another business unit
npm run demo:seed -- --fresh       # replace the demo jobs already there
npm run demo:remove                # take every demo job out again
```

`scripts/seed-demo-pipeline.js` fills the four stages with jobs spread across what each stage goes through: leads qualified, still being worked and not a potential client; estimation waiting for an estimator, on hold, out for a site visit and pricing the quote; approvals just arrived, lodged, nearly there, refused and overdue (with the DNSP, DA and finance checklists answered to match); procurement getting quotes, waiting on a price-variation approval, sending purchase orders, receiving deliveries and with the Green Deal job created. Later-stage jobs carry their quote, the saved version and the customer's accepted proposal, so Quotes and Proposals list them too. Leads are created through `createLead`; everything after is written directly and backdated relative to the day it runs. No notifications are sent. Customers use `@demo.example.com` addresses, and every demo job carries one history note that `demo:remove` finds them by, so it never touches a real job; removing a job takes everything attached to it.

## Notifications

Every in-app notice goes through one function — `notify()` in `modules/notification/service/notificationService.js`. Give it an event key, a title and who to tell (named user ids and/or every holder of a role in the unit); it resolves the priority, writes the rows and pushes them to any browser the recipients have open. The person who caused the event is never notified of their own action unless the caller passes `includeActor`.

```js
await notify({
    event: "assignment.estimator",          // key from notificationEvents.js
    title: `Estimator on ${opportunity.number}`,
    body: "Assigned by Priya",
    userIds: [estimator.id],                 // and/or roleCode: "SMM"
    opportunity,                             // links the notice to the record
    actor,                                   // excluded from the recipients
    dedupeKey: `sla:${opportunity.id}`,      // optional: at most one per user
});
```

**Priority** is `high`, `medium` or `low`, resolved in that order: what the caller passed → the unit's override (`business_units.notification_priorities`, edited on Admin → Unit settings) → the event's default in `modules/notification/service/notificationEvents.js`. Adding an event to that file is all a new notification needs; both the settings screen and the frontend read the list from `GET /api/notifications/events`.

**Events raised today:** the three assignments, `stage.advanced`, `lifecycle.changed` (won/lost/closed), `sla.overdue`, the three role notices (new lead, estimation on hold, site visit needed), and the collaboration ones — `request.created`, `request.response.submitted`, `request.clarification.requested`, `request.response.accepted`, `request.cancelled`, `request.overdue`, `assignment.schedule.changed`, `assignment.progressed`, `assignment.completed`, `assignment.report.submitted`, `assignment.findings.approved`, `assignment.findings.returned`, `site_visit.assigned`, `site_visit.submitted`; the approvals ones (`approvals.*`) and the procurement ones — `procurement.started`, `procurement.variation.approval_requested`, `procurement.variation.reminder`, `procurement.variation.decided`, `procurement.approvals.complete`, `procurement.delivery.discrepancy`, `procurement.green_deal.created`.

**What a notification carries:** `event`, `priority`, `title`, `body`, `read`, `opportunityId` / `opportunityNumber` and, when it is about a collaboration request, `requestId` (`notifications.request_id`) — the inbox opens that request in place rather than the job. Pass `request` (or `requestId`) to `notify()` to set it; every collaboration and site-visit notice does.

**Live delivery** is Server-Sent Events, not WebSocket — the traffic only goes one way, so the browser's own `EventSource` handles reconnection and no protocol upgrade is needed. Open connections are held in memory per process, so a multi-instance deploy needs `publish()` moved onto a shared bus (Redis pub/sub); nothing else changes.

**SLA alerts** come from a plain interval started in `server.js` (`SLA_CHECK_INTERVAL_MINUTES`, 0 disables), running **once a day** by default — breaches are measured in days, so checking more often only repeats work the dedupe key discards. The first pass is one interval after startup, not at boot, so restarts (nodemon in development, deploys in production) don't re-check everything. Each pass covers records past their stage SLA and collaboration requests past their due date, skipping anything already closed. `dedupe_key` (unique with `user_id`) makes each deadline notify a person once, which also keeps it safe if two instances run it.

| Method | Route | Body → returns |
|---|---|---|
| `GET` | `/api/notifications` | `?unread=1&priority=&event=&page=&pageSize=` → own notifications, newest first, plus `unread` |
| `GET` | `/api/notifications/unread-count` | → `{ unread }` |
| `GET` | `/api/notifications/events` | → the event catalogue with default priorities |
| `PATCH` | `/api/notifications/:id/read` | `{ read?: true }` → the notification |
| `POST` | `/api/notifications/read-all` | → `{ updated }` |
| `POST` | `/api/notifications/stream-token` | → `{ token }` — short-lived, opens the stream and nothing else |
| `GET` | `/api/notifications/stream?token=…` | SSE: `ready` (with the unread count) then a `notification` event per notice |

No permission gates these — the service scopes every query to the caller, who only ever sees their own.
## Business unit branding

Each unit trades as one of two companies, and `business_units.brand` says which: `prestige` (Prestige Renewable Solutions, the default) or `sydpro` (Sydpro Electrical). The frontend keeps the logo files and picks them by this value (`prestige-fe/src/helpers/brand.js`): on the sidebar and in the quote and BOQ PDFs from the units list, on the proposal page from `business.brand`, on the site-visit form from the task's `brand`, and on the enquiry page from `GET /api/public/leads/brand`. Only the superadmin changes it (`PATCH /api/business-units/:id` with `brand`, beside the name, legal name, timezone and status; `POST` takes it too). Migration `20261106000001` adds the column and marks units coded or named Sydpro.

## Public enquiry form (no token)

The website enquiry form (`/enquiry` in prestige-fe) talks to one unauthenticated route.

| Method | Route | Body → returns |
|---|---|---|
| `POST` | `/api/public/leads` | `{ name, email, phone }` required; `siteLine1?, siteSuburb?, siteState?, sitePostcode?, message?, businessUnit? (code)` → `{ number, businessUnit }` |
| `GET` | `/api/public/leads/brand` | `?unit=PRS` (the code on the link, optional) → `{ businessUnit, brand }` — whose logo the page shows. Resolved exactly as a submission is (below), so a bare link answers for the default unit and a stale code gets the same 400 |

A successful submission is a normal stage-1 lead (`leadSource: inbound`, `leadSourceDetails: "Website enquiry form"`, message stored in `notes`, no lead owner) and the unit's Business Owners get the same in-app notification as `notify-owner`.

### Which unit a public lead lands in

**The visitor never chooses, and never sees the list of units.** The form has no business-unit field, and there is deliberately no public route that enumerates units. The unit is decided in this order:

1. `?unit=PRS` on the link the sender followed. Signed-in staff copy these per-unit links from the Leads page or Administration → Unit settings.
2. `PUBLIC_LEAD_UNIT_CODE` in `.env`, for a bare `/enquiry` link.
3. Failing both, the first `active` or `configured` unit by code.

A `businessUnit` code that is unknown or belongs to an `inactive` unit is rejected with a "this link is not valid" message rather than quietly falling back, so a stale link is noticed instead of misfiling leads. **Set `PUBLIC_LEAD_UNIT_CODE`** if you publish the bare `/enquiry` link, otherwise the fallback unit changes if a new unit is added with an earlier code.

### Field rules

Validation lives in `modules/opportunity/service/publicLeadService.js` and runs before anything touches the database. Errors come back as `400 { message, errors: [{ field, message }] }` listing **every** problem at once. Over-long values are rejected, never truncated, so a 5-digit postcode cannot become a valid-looking 4-digit one.

| Field | Required | Rule |
|---|---|---|
| `name` | yes | 2–100 chars; Unicode letters, spaces, apostrophes, full stops, hyphens |
| `email` | yes | ≤254 chars, standard address shape, lower-cased |
| `phone` | yes | ≤30 chars of digits and `+ ( ) - space`; 8–15 digits |
| `siteLine1` | no | ≤200 chars; letters, digits, spaces and `, . ' # / -` |
| `siteSuburb` | no | ≤100 chars; letters, spaces and `' . -` |
| `siteState` | no | one of NSW ACT VIC QLD SA WA TAS NT |
| `sitePostcode` | no | exactly 4 digits |
| `message` | no | ≤2000 chars, stored in `notes` |
| `businessUnit` | no | set by the link, not the form; must exist and not be `inactive` |

### Abuse controls

| Control | Where | Behaviour |
|---|---|---|
| Body size | `routes/publicRoutes.js` | Over 8 KB → `413`; non-object JSON → `400` |
| Rate limit | `middleware/rateLimit.js` | Per IP: 10 submissions / 15 min → `429`. Tracks at most 10,000 addresses |
| Honeypot | `publicLeadService.js` | A filled `website` field returns `201` with `number: null` and creates nothing |
| Duplicate guard | `publicLeadService.js` | Same email + unit within 10 minutes returns the first lead instead of a second one |
| Input sanitising | `publicLeadService.js` | Control, zero-width and bidi characters stripped; whitespace collapsed; non-string values treated as blank |

Only these fields are accepted. Everything else in the body is ignored, so a caller cannot set `qualification`, `businessUnitId`, assignments or any other server-managed field. The response deliberately carries only the lead number and unit code, never the record.

**Behind a reverse proxy**, set `app.set("trust proxy", 1)` in `app.js` so the limiter keys on the real client IP rather than the proxy's. The limiter is per process: with several nodes, put a shared limiter in front.

## Automated lead capture (Meta, Google Ads & ServiceM8)

Leads from Facebook/Instagram lead ads, Google Ads lead forms and the ServiceM8 online booking form arrive on their own and wait in the **lead inbox** (`/leads/inbox` in prestige-fe) until sales converts or rejects them. Code: `modules/lead/` (models from migration `20260827000001`, the webhook layer from `20261103000001`; ServiceM8 needs no migration).

**Connections** (`integration_connections`, Administration → Lead connections, `admin.*`) tie one ad account to ONE business unit — leads inherit it. Meta: `externalAccountId` is the Facebook Page id and `credentials.pageAccessToken` a Page token (sealed with `INTEGRATION_SECRET_KEY`, returned only as `••••1234`). Google: the API makes a 48-character `webhookSecret`, which is the key the admin pastes into the lead form asset. ServiceM8: `credentials.apiKey` is an API key from the ServiceM8 account (sealed and masked like the Meta token), `externalAccountId` the account uuid for reference (the `strVendorUUID` in the booking link), `config.messageTypes` the inbox message types filed as leads (default `["online_booking"]`), and `webhookSecret` the key in the connection's callback address. `config.fieldMap` steers how a form's questions land on the lead (`{ "which_suburb": "suburb" }`; columns: name, firstName, lastName, email, phone, company, street, suburb, state, postcode, message, ignore); `autoConvert` skips the inbox.

| Method | Route | Auth | Notes |
|---|---|---|---|
| `GET` | `/api/webhooks/meta` | Meta verify token | Subscription handshake: answers `hub.challenge` when `hub.verify_token` = `META_WEBHOOK_VERIFY_TOKEN` |
| `POST` | `/api/webhooks/meta` | `X-Hub-Signature-256` over the raw body with `META_APP_SECRET` | `{ object: "page", entry: [{ changes: [{ field: "leadgen", value: { leadgen_id, page_id, form_id, … } }] }] }`. The page id finds the active Meta connection; the answers are fetched from the Graph API with its token. A fetch failure (expired token) still files the lead as a **stub** with `fetchError`, answered 200 so Meta does not retry; "refresh" fetches again. Unknown pages are logged and acknowledged |
| `POST` | `/api/webhooks/google-ads` | `google_key` in the body | The whole lead: `{ lead_id, google_key, user_column_data: [{ column_id, column_name, string_value }], campaign_id, adgroup_id, creative_id, form_id, is_test }`. The key finds the connection (403 if none, or switched off); `is_test` leads are filed and flagged |
| `GET` / `POST` | `/api/webhooks/servicem8?key=` | the connection's key in the address | `mode=subscribe&challenge=…` (form fields or query) → the challenge as `text/plain`. Anything else → `{ received: true }` and a poll of that connection once the answer is sent. ServiceM8 does not sign deliveries, so the body is never read for lead data. A key nobody holds → 410, which makes ServiceM8 drop the subscription. `key` is redacted from the request log |
| `GET` | `/api/inbound-leads` | `leads.read` | `?businessUnitId=&status=pending\|converted\|rejected&source=&search=&page=&pageSize=` → rows + `counts` per status, newest first |
| `GET` | `/api/inbound-leads/:id` | `leads.read` | the lead with its answers (`extras`, raw `payload`) and `matches`: opportunities in the unit already holding its email/phone |
| `POST` | `/api/inbound-leads/:id/convert` | `leads.create` | `{ overrides?: { …lead fields } }` → `{ lead, opportunity }`: a stage-1 opportunity via `createLead` with `leadSource` = the platform, `inboundLeadId` set, `leadSourceDetails` "Meta Ads · campaign · form", the message in `notes`; a system history entry and the business-owner notification follow. 409 when already converted |
| `POST` | `/api/inbound-leads/:id/reject` | `leads.update` | `{ reason? }`; 409 for a converted lead |
| `POST` | `/api/inbound-leads/:id/reopen` | `leads.update` | rejected → pending |
| `POST` | `/api/inbound-leads/:id/refresh` | `leads.update` | Meta: fetch the answers again · ServiceM8: read the inbox message again, and the job it became (contact, geocoded address) |
| `GET` | `/api/integrations/setup` | `admin.read` | `{ webhookUrls, meta: { appSecretSet, verifyToken, tokensSealed }, servicem8: { pollMinutes, callbacksReachable, tokensSealed } }` |
| `GET` / `POST` | `/api/integrations/connections` | `admin.read` / `admin.create` | `?businessUnitId=` → `[connection]` (with `leadCount`) · `{ businessUnitId, platform: meta_ads\|google_ads\|servicem8, name, externalAccountId?, credentials?: { pageAccessToken } \| { apiKey }, config?: { fieldMap, messageTypes? }, autoConvert?, isActive? }` |
| `GET` / `PATCH` / `DELETE` | `/api/integrations/connections/:id` | `admin.read` / `admin.update` / `admin.delete` | PATCH takes any field above; a blank token or key keeps the stored one. Deleting keeps the leads (`connection_id` → null) |
| `POST` | `/api/integrations/connections/:id/rotate-secret` | `admin.update` | Google: a new key · ServiceM8: a new callback address (run Test again to re-subscribe); the old one stops at once |
| `POST` | `/api/integrations/connections/:id/test` | `admin.update` | Meta: `{ ok, page, forms, subscription }` — reads the page and forms with the stored token and subscribes the page to the leadgen webhook · Google: `{ ok, webhookUrl, hint }` · ServiceM8: `{ ok, inboxTotal, typesSeen, messageTypes, recent: [{ uuid, messageType, from, subject, timestamp, convertedToJobUuid, filed }], subscription }` — reads the inbox with the key, shows which messages would be filed, and (from a public https `BACKEND_URL`) subscribes the callback to `inbox.message_received` |
| `POST` | `/api/integrations/connections/:id/sync` | `admin.update` | Meta: pulls every form's leads since the last poll (30 days on the first run) → `{ forms, fetched, created, converted }` · ServiceM8: files the inbox's bookings since the last poll (30 days on the first run) → `{ scanned, fetched, created, converted, updated }` |

Rules that apply to every lead, whichever way it came in (`inboundLeadService.ingestLead`):

- **Idempotent**: `(source, external_lead_id)` is unique, so a re-delivered lead (Meta retries, the poll overlapping the webhook) is a no-op.
- **Duplicates are kept and flagged**: a lead with the same email, or the same last nine phone digits, as an earlier inbox lead in the unit gets `duplicateOfId`; the reviewer decides.
- **Nothing is lost**: the raw platform object stays in `payload.raw`; answers that map to no column ("What is your roof type?") are written into `message` as `Label: answer` lines and kept in `payload.normalized.extras`.
- **Who hears**: the unit's Sales & Marketing Managers and Business Owners get `lead.inbound` (deduped per lead); conversion raises the usual `lead.captured`.
- **Poll**: `LEAD_SYNC_INTERVAL_MINUTES` runs `syncConnection` for every active Meta connection and `SERVICEM8_SYNC_INTERVAL_MINUTES` for every active ServiceM8 connection, and `GOOGLE_ADS_SYNC_INTERVAL_MINUTES` for every Google Ads connection signed in to Google — lead form submissions, then campaign spend (`leadSyncWatcher.js`); errors land on `integration_connections.last_error` and the connections screen.
- **Unit scoping** is as for opportunities: lists name their unit (403 outside the caller's), `/:id` routes answer 404 outside it.

Setting the platforms up:

1. **Meta** — in the Meta app (Business type): add the *Webhooks* product, subscribe the **Page** object to the `leadgen` field with callback `https://<api>/api/webhooks/meta` and the verify token from `.env`; put the app secret in `META_APP_SECRET`. Make a System User in Business Manager with access to the Page, generate a token with `leads_retrieval`, `pages_show_list`, `pages_manage_metadata` (and `ads_read` if campaign names are wanted), and create the connection with the Page id and that token. Press **Test** on the connection: it checks the token against the page, lists the lead forms and subscribes the page to the app's `leadgen` webhook (`POST /{page_id}/subscribed_apps`, which needs `pages_manage_metadata`). Then use Meta's *Lead Ads Testing Tool* to send a test lead.
2. **Google Ads** — on the lead form asset, open *Lead delivery option → Webhook integration*, paste the webhook URL and the connection's key, and press *Send test data*: the lead appears in the inbox marked **Test**. To also *pull* submissions (the only way while the API runs on localhost, which Google cannot reach) and to read campaign spend, sign the connection in to Google from **Marketing → Google Ads → Sign in with Google** (see "Marketing" below). Pulled and pushed copies of one submission are told apart by the click id (`gclid`), so both paths can stay on.
3. **ServiceM8** — in the ServiceM8 account behind the booking form, make an API key (*Settings → API Keys*) and create the connection with it — or put it in `SERVICEM8_API_KEY` and leave the connection's key blank (and, for reference, the `strVendorUUID` from the booking link). Press **Test**: it reads the inbox with the key, lists the newest messages and their types, says which would be filed, and — when `BACKEND_URL` is a public https address — subscribes the connection's callback to `inbox.message_received` so a booking is picked up within seconds. Without that, bookings arrive with the next poll (`SERVICEM8_SYNC_INTERVAL_MINUTES`, default 5). Submit a test booking through the form: it should appear in the inbox as a ServiceM8 lead. If Test shows bookings under another message type, add it to the connection's *Inbox messages to file*.

### How a ServiceM8 booking becomes a lead

The booking form is hosted by ServiceM8, so its submissions are read from the ServiceM8 API (`serviceM8Api.js`), not received directly:

- Each submission is an **inbox message** (`GET /api_1.0/inboxmessage.json`) with `message_type: "online_booking"`. Its `uuid` is the lead's `externalLeadId`; `from_name` / `from_email` and the message text give the contact; `subject` is shown as the form.
- The answers come from `message_html` (`platformLeads.parseBookingHtml`), checked against live bookings in Dec 2026: `message_text` has **no** `Question: answer` lines. The HTML is a table — *Company Name*, *Contact Name*, *Email*, *Phone*, *Address* rows — and a *Service* row whose cell holds the form option chosen (e.g. *Home Owners - Solar & Battery Enquiry (Government Rebate Eligibility)*, used as the lead's form name) then each question and its answer, blocks separated by blank lines. The contact rows map onto the lead's columns; every other answer is kept as `Question: answer` in the message. A message without that table falls back to reading `Question: answer` lines from the text. An Australian address is split into street, suburb, state and postcode; lines that are not answers stay as free text; a repeated email or phone is kept once.
- When the message has become a **job** (`converted_to_job_uuid` — ServiceM8 booked it, or staff converted it), the job (`GET /api_1.0/job/{uuid}.json`) and its contact (`jobcontact.json`) are read too: the job contact's phone and email, and the geocoded job address, take precedence. A link to the job card is added to the message. A lead filed before its job existed is refreshed by the next poll once the job appears (within a day of the booking), or by **Refresh from ServiceM8** in the inbox.
- The poll reads the inbox newest first and stops at the last poll minus a day (inbox timestamps state no timezone). Messages already filed cost no further calls. ServiceM8 allows 180 calls a minute and 20,000 a day per account; a quiet inbox costs one call per poll.
- On the external-company booking option, *Your Name / Your Company Name / Your Contact number* describe the installer who sent the job, not the customer. They are kept in the message, and the customer from the contact section is the lead.

> Checked against the live inbox (Dec 2026): bookings arrive as `online_booking` inbox messages, both already converted to jobs, and the layout above is what the form sends. Whether a *timed* booking (the external-company option) also lands in the inbox is still unconfirmed — if one goes missing, Test lists the message types the inbox holds.

## Marketing (campaigns)

Campaigns, their approval, and what each campaign produced against what it spent — the **Marketing** page in prestige-fe. Campaigns are not created by hand: the Google Ads sync makes a draft for every campaign in the account, and its brief is filled in there before it is sent for approval. Code: `modules/campaign/` (migration `20261206000001`), Google sign-in in `modules/lead/service/googleAdsAuthService.js`.

- **Workflow**: `draft` → `submitted` (sent for approval; the unit's `marketing.approve` holders are told, `marketing.campaign.submitted`) → `approved` | `rejected` (with a reason; the owner is told, `marketing.campaign.decided`). A rejected brief is edited and sent again; an approved campaign is `closed` when it ends (and can be reopened). The person who sent a brief cannot decide it (ADM excepted). Sending needs an objective, a budget and a start date.
- **What can change**: a draft or rejected brief, everything; a submitted one, nothing; an approved one, its spend, end date and ad-platform link; a closed one, its final spend.
- **Lead source**: only an **approved** campaign can be picked as a lead's campaign (`campaignId` on `POST/PATCH /api/opportunities`, the lead form's *Campaign* picker). A lead keeps a campaign it already has once that closes. Ad-platform leads attribute themselves when converted from the inbox: the brief linked to the same platform campaign id in the same unit, whatever its state — the page flags a campaign that is live in Google Ads without approval.
- **Figures** (per campaign and in total): leads = opportunities attributed; qualified; won = at approvals or beyond, or won / closed (the Quotes page's "accepted"), and their accepted value; pipeline = the open ones' value; ad-platform leads still in the inbox; cost per lead, cost per win, return on spend = (won value − spend) / spend, budget used. Spend is typed in for a manual campaign and summed from `campaign_daily_metrics` for a synced Google Ads one.
- **Google Ads sync** (`campaignSyncService.js`, *Sync now* and every `GOOGLE_ADS_SYNC_INTERVAL_MINUTES`): every campaign in the account that is not removed gets a brief — the one linked to it, or a new **draft** named after it; its cost, impressions, clicks and conversions per day (30 days the first time, 7 after) are written to `campaign_daily_metrics` and summed onto the brief; leads converted from its ads before the link are attributed. The same pass pulls the account's lead form submissions into the lead inbox.
- **Permissions**: `marketing.read/update/delete/approve` — SMM all four, BO read + approve by default. There is no create: campaigns are not made by hand. The page itself is `page.marketing.view` (and must be enabled for the unit on the pages screen).

Connecting Google Ads (once per unit):

1. In Google Cloud, the OAuth client (*Web application*) needs `GOOGLE_REDIRECT_URI` — `http://localhost:8000/api/google-ads/callback` locally, `https://<api>/api/google-ads/callback` in production — under *Authorised redirect URIs*. The Google Ads API must be enabled on the project, and while the consent screen is in *Testing*, the Google user signing in must be listed as a test user.
2. Put the developer token in `GOOGLE_ADS_DEVELOPER_TOKEN` (Google Ads manager account → *Tools → API Center*). Without it sign-in works, but every report answers "not set".
3. On **Marketing → Google Ads**, press **Sign in with Google**. The unit's Google Ads connection is used — or made, with a webhook key, if it has none. Google sends the browser back to the page, which finishes the sign-in; the refresh token is stored sealed (`INTEGRATION_SECRET_KEY`).
4. **Choose account** if it is not `GOOGLE_ADS_CUSTOMER_ID` (accounts under a manager are listed with it), then **Sync now**.

| Method | Path | Permission | Notes |
|---|---|---|---|
| `GET` | `/api/marketing/campaigns` | `marketing.read` | `?businessUnitId=&status=&platform=&search=` → `data: [campaign]`, `counts` (per status, whole unit), `totals` |
| `GET` | `/api/marketing/campaigns/options` | `marketing.read` or `leads.create` / `leads.update` | `?businessUnitId=` → the approved campaigns, for the lead form |
| `GET` | `/api/marketing/campaigns/:id` | `marketing.read` | + `daily` (90 days) and the 20 newest `leads` |
| `PATCH` | `/api/marketing/campaigns/:id` | `marketing.update` | brief fields, as the status allows (409 otherwise) |
| `DELETE` | `/api/marketing/campaigns/:id` | `marketing.delete` | draft / rejected, no leads attributed |
| `POST` | `/api/marketing/campaigns/:id/submit` · `/close` · `/reopen` | `marketing.update` | workflow steps |
| `POST` | `/api/marketing/campaigns/:id/approve` · `/reject` | `marketing.approve` | reject takes `{ reason }`; never your own submission |
| `POST` | `/api/marketing/google-ads/sync` | `marketing.update` | `{ businessUnitId, days? }` → per connection `{ campaigns, leads, error }` |
| `GET` | `/api/google-ads/status` | `marketing.read` or `admin.read` | `?businessUnitId=` → `{ setup, connections }` (no webhook keys) |
| `POST` | `/api/google-ads/authorize` | `marketing.update` or `admin.update` | `{ businessUnitId, connectionId?, returnPath? }` → `{ url }` (Google's consent page) |
| `GET` | `/api/google-ads/callback` | none (Google redirects here) | stores nothing; sends the browser to `FRONTEND_URL` + the page with `googleAdsCode` & `googleAdsState` |
| `POST` | `/api/google-ads/complete` | `marketing.update` or `admin.update` | `{ code, state }` — only the person who started may finish → `{ connection, accountError }` |
| `GET` / `PUT` | `/api/google-ads/connections/:id/accounts` · `/account` | `marketing.update` or `admin.update` | the ad accounts the Google user can open · `{ customerId, loginCustomerId? }` |
| `DELETE` | `/api/google-ads/connections/:id/authorization` | `marketing.update` or `admin.update` | forgets the sign-in (and revokes it at Google unless another connection uses the same Google user) |

## Inventory

Products and stock per business unit, warehouses, serial numbers, job reservations, and the purchase orders raised from what jobs need — the **Inventory** page. Code: `modules/inventory/` (migration `20261219000001`, starter products `seeders/products.cjs`). It replaces the old quote catalog: products are the `equipment` rows (categories, brand/model/SKU, supplier prices, margins), shared by every unit; **stock is counted per unit's warehouses**.

- **Products**: `trackSerials` (inverters, batteries, EV chargers: one serial per unit, followed to the job), `unitsPerStockItem` (13.5 for a 13.5 kWh battery quoted per kWh — quote quantities become whole units), reorder level and bin per warehouse. Services are quoted, never stocked. A product with stock history is deactivated, not deleted.
- **Stock**: every change is a `stock_movements` row written with the level it changes: opening, receipt, issue (to a job), return, transfer, adjustment (count), write-off. Stock reserved for a job can only be taken by that job. A **write-off is always pending until someone with `inventory.approve` — never the person who asked (ADM excepted) — approves it**; only then does stock drop. Low stock notifies `inventory.create` holders.
- **Jobs**: a job's BOQ lines that are products (`productId`, or matched by name for older lines) are read as needed / issued / held / requested / on order / to secure (`jobStockService`). Losing or closing a job releases its holds. Procurement reserves the stock (see Procurement below); Inventory → Jobs shows what is held for each job, in which warehouse.
- **Stock requests** (`stock_requests`, `stockRequestService`): when no warehouse can cover a job's line, procurement asks Inventory for the missing quantity. Inventory → To order is the open requests (plus products under their reorder level) grouped by supplier. A **purchase order** is raised there, allocated line by line to the requests it answers (`allocations: [{ requestId, quantity }]`), delivered to a warehouse or a job's site. Draft → **approve** (not by its creator) → send → confirmed → received line by line (part deliveries; goods for a request are issued to its job as they arrive; a request is fulfilled once everything ordered for it has come). `POST /opportunities/:id/procurement/purchase-orders` answers 409. **New purchase order** (Inventory → Purchase orders) raises an order for any supplier and products with no job (restocking), with costs defaulting to the supplier's price; orders raised on jobs before Inventory stay manageable on the job.
- **Quoting**: `GET /inventory/price-list?businessUnitId=` is what the quote builder and the AI quote read (items `product:<id>` with a sales price and the unit's free stock). Out-of-stock products can still be quoted.
- **Permissions**: `inventory.create/read/update/delete/approve` — PROC all five; BO read + approve; BOM, OPC create/read/update; SITEOM read/update; CREW, SMM, SREP, SSREP, DEST, FIN, OMM read. Costs and stock value need `pricing.cost.read`; prices and suppliers need `equipment.update`. Page `page.inventory.view`.
- **Endpoints** (`/api/inventory`): `GET /summary`, `/price-list` (with each brand's `cost` for holders of `pricing.cost.read`), `/products[/:id]`, `/warehouses` (each with suburb, postcode, state), `/movements`, `/serials`, `/jobs[/:opportunityId]`, `/to-order`, `/purchase-orders[/:id]`; `POST /products`, `/warehouses`, `/movements/{receive,issue,return,transfer,adjust,write-off}`, `/movements/:id/decision`, `/jobs/:id/{reserve,release,issue}`, `/purchase-orders`, `/purchase-orders/:id/{approve,send,status,receive}`; `PATCH /products/:id`, `/warehouses/:id`, `/purchase-orders/:id`; `DELETE /products/:id`, `/purchase-orders/:id`.

## Estimation (stage 2) & quote builder API

The estimator's workflow state lives on the opportunity (`estimation*` fields, returned by every opportunity endpoint) and each step is its own endpoint. Writes need `estimation.update`; reads accept `leads.read` or `estimation.read`. The advance gate for stage 2: client input resolved (`estimationClientInfoNeeded = false`); when a pre-site inspection is required (`estimationPreSiteInspectionRequired`, else the lead's `estimationInput.preSiteInspectionRequired` = yes) the latest operations assignment on the job must be `accepted` — the estimator approved its findings through the collaboration decision endpoint, which also sets `estimationSiteVisitCompleted`; and a quote with at least one item, **generated** (locked to a version, no draft open on it).

> The separate "did sales hand over the requirements" step was dropped from the screens in Sep 2026 — what sales collected *is* the lead checklist, which the estimator reads rather than signs off. `POST /estimation/requirements` still works for older callers, but nothing gates on `estimationRequirementsReceived` any more, and the client-input question can be answered straight away.

| Method | Route | Body → returns |
|---|---|---|
| `POST` | `/api/opportunities/:id/estimation/requirements` | `{ received: bool, checklistKeys?: string[], reason? }` — `received=false` needs `reason` (puts estimation on hold) → opportunity |
| `POST` | `/api/opportunities/:id/estimation/client-info` | `{ needed: bool }` → opportunity |
| `POST` | `/api/opportunities/:id/estimation/checklist` | `{ checklistValues?: {key: answer}, preSiteInspectionRequired?, siteVisitAssigneeId?, siteVisitCompleted? }` → opportunity |
| `POST` | `/api/opportunities/:id/notify-sales-manager` | notifies active `SMM` users in the unit + the salesperson (hold reason in the body) → `{ notified, recipients[] }` |
| `POST` | `/api/opportunities/:id/notify-operations-coordinator` | notifies active `OPC` users + the assigned coordinator → `{ notified, recipients[] }` |
| `GET` | `/api/opportunities/:id/quote` | quote or `null` — `{ …, status: draft\|generated, generatedAt, generatedVersion: version\|null, items, additionalCosts }` |
| `POST` | `/api/opportunities/:id/quote` | creates it (idempotent); server sets `quoteNumber` (`PRS-Q-26-0008`), customer, estimator, date → quote (a draft) |
| `PATCH` | `/api/opportunities/:id/quote` | `{ project?, projectType? (Solar\|Battery\|Solar + Battery\|EV\|Other, or blank — a new quote has none until picked), projectTypeOther?, quoteDate?, taxTreatment? (exclusive\|inclusive\|no_gst), gstRatePct? }` → quote; **409 once generated** |
| `POST` / `PATCH` / `DELETE` | `/api/opportunities/:id/quote/items[/:itemId]` | `{ itemKey, itemName, brand, unit, quantity, unitPrice, discountPct }` → item; 409 once generated |
| `POST` / `PATCH` / `DELETE` | `/api/opportunities/:id/quote/costs[/:costId]` | `{ kind (cost\|rebate\|discount — the builder's section), costType (blank until picked), calcType (fixed\|percentage), value, description }` → cost; 409 once generated; generating refuses while a line has no type |
| `POST` | `/api/opportunities/:id/quote/external/read` | `estimation.update` · `{ documentId }` (a PDF uploaded first as an attachment, category `external_quote`) → `{ document, meta: { supplier, quoteNumber, quoteDate }, lines: [{ description, code, quantity, unit, unitPrice, discountPct, amount, check: ok\|mismatch\|incomplete, suggestion: { itemKey, brand, score }\|null }], totals: { subtotal, gst, total, rowsTotal }, pricesIncludeGst, warnings }`. **No AI**: the PDF's text is read with its positions (`pdfjs-dist`), the table is found by its header row (Description / Qty / Unit price / Amount …); a PDF with no header falls back to lines that end in qty, price, amount; a scan has no text and is refused (422). Nothing is saved |
| `POST` | `/api/opportunities/:id/quote/external/apply` | `estimation.update` · `{ mode: replace\|add, documentId?, supplier?, quoteNumber?, items: [{ itemKey, brand, quantity, unitPrice, discountPct? }] }` → quote — the rows the user matched to products and approved go on the draft at the PDF's prices (same product + price twice = one line); 409 once generated |
| `GET` | `/api/opportunities/:id/quote/versions` | generated versions, newest first: `{ id, version, quoteNumber, invoiceNumber, grandTotal, snapshot, createdAt, createdByName }` |
| `POST` | `/api/opportunities/:id/quote/versions` | **generate**: `{ snapshot, quoteNumber?, grandTotal? }` → the version, plus `quote` (now `generated`); 409 if already generated |
| `POST` | `/api/opportunities/:id/quote/draft` | **new quote**: the generated quote becomes a draft again, pre-filled → quote; 409 unless generated |

**Draft → generated → new quote.** A quote is a `draft` while the estimator builds it — every edit above saves as it is made. **Generating** it freezes it as the next version and **locks it**: nothing on a generated quote can be edited (the write endpoints answer 409), so what sales sends is exactly what the record holds. To change anything the estimator starts a **new quote** (`POST /quote/draft`): the same quote is a draft again with every line, cost and setting of the generated version as its starting point (the rows are not copied — the lock comes off), and generating it makes the next version. Generating a draft that is unchanged from the newest version (same `snapshot.quote`, keys sorted — the comparison the client makes in `helpers/invoice.js#matchesSnapshot`) locks the quote back onto that version instead of making a duplicate: that is how a new quote nothing was done with is cancelled. Both steps write a `system` history entry. Existing quotes with a version were migrated as `generated` (`20261012000001`).

**Versions** are the quote as it stood when generated. The client sends the snapshot it rendered (`prestige-fe/src/helpers/invoice.js#invoiceSnapshot`) and the PDF is rebuilt from it on view, so nothing else needs storing. The **server owns the version number** — one past the highest this quote already has, unique per quote — so two people generating at the same moment cannot land on the same one; any `version` in the body is ignored. Generating needs at least one item. `estimatedValue` on the opportunity is set from each new version (ex GST).
| `GET` | `/api/inventory/price-list?businessUnitId=` | any signed-in user → the quote builder's products `[{ key: "product:<id>", name, unit, category, brands: [{ name, unitPrice }], stock }]` — see the Inventory section (the quote catalog was retired Dec 2026) |

Quote totals and GST are derived by the client from items and costs; the API stores no totals. Every assignment, hold, confirmation and notification writes a `system` entry to the job history. `POST /:id/assign-coordinator` accepts `leads.update` **or** `estimation.update` because both screens use it.

- **Qualification:** new leads default to `nurture`. Setting `qualification: "qualified"` (the "Potential client" decision) requires the checklist to be complete — see "The lead checklist" above for all 17 rows. `disqualified` requires `notPotentialReason`. Leaving stage 1 additionally needs an estimator (`POST /:id/advance`).

## Business operations (Nov 2026)

Migrations `20261114000001`–`20261114000005`. Run `npm run db:migrate`, and on a brand-new database `npm run db:seed` afterwards as usual. Everything below is **additive**: existing endpoints keep their request and response shapes, so the current frontend works unchanged. The two behaviour changes the current screens will notice are the lead-assignment rule and the duplicate-lead check, both of which answer with a readable `message` the screens already display.

### Switches (`.env`)

| Variable | Default | Effect |
|---|---|---|
| `LEAD_DUPLICATE_CHECK` | `warn` | `warn` saves a staff-entered lead whose phone or email matches an active lead in the unit and returns the matches as `duplicateWarnings` (a duplicate never refuses a lead; the old `block` value reads as `warn`); `off` skips the check. Inbound and public-form leads keep their own handling. |
| `QUOTE_APPROVAL_REQUIRED` | unset | `true` makes every unit refuse to send a quote version that a Senior Sales Representative has not approved. Per unit: `business_units.metadata.quoteApprovalRequired = true`. Off by default so proposals keep sending until the approval screens ship. |
| `EQUIPMENT_DEFAULT_MARGIN_PCT` | `20` | The margin applied to equipment without one of its own. |
| `PIN_SETUP_TOKEN_EXPIRES_IN` | `30m` | How long the token from a temporary-PIN login lasts. |

### Permissions and roles

New codes, editable on the roles screen like the rest: `pricing.cost.read` (purchase prices and margins — management and procurement; sales sees the sales price list only), `equipment.update`, `suppliers.credit.manage`, `loans.create|read|update|delete`, `quotes.approve`, `activity.read`. New role **SSREP — Senior Sales Representative**: a sales representative's grants plus `leads.approve` (reassign leads, override a duplicate) and `quotes.approve`. On an existing database the migration copies SREP's current grants (pages included) to SSREP.

### Users: temporary PINs

| Method | Route | Body → returns |
|---|---|---|
| `POST` | `/api/users` | as before; `password` becomes optional when `temporaryPin` (4–8 digits) or `issuePin: true` is sent → `{ data, temporaryPin }` (returned once) |
| `POST` | `/api/users/login` | `{ email, password }` or `{ email, pin }` → `{ token, user, mustChangePin }`. With a temporary PIN the token only opens `GET /users/me` and `POST /users/me/pin` |
| `POST` | `/api/users/me/pin` | `{ pin, currentPin? \| currentPassword? }` → `{ token, user }` — a full session. Repeated or sequential PINs are refused |
| `POST` | `/api/users/:id/pin/reset` | `admin.update` — `{ temporaryPin? }` → a new temporary PIN |
| `DELETE` | `/api/users/:id/pin` | `admin.update` — password-only sign-in (refused when the user has no password) |

`/users/me` and the login payload also carry `hasPin`, `mustChangePin`, `pinSetAt`. Hashes are never returned.

### Users: own password at first sign-in

Migration `20261117000001`. A password an administrator sets — adding the user (`POST /api/users`) or resetting it (`PATCH /api/users/:id/password`) — is **temporary** (`passwordIsTemporary` on the user). The first sign-in with it answers `mustChangePassword: true` with a set-up token (30 minutes, `PASSWORD_SETUP_TOKEN_EXPIRES_IN`) that only opens `GET /users/me` and `POST /users/me/password`; the person chooses their own password there and gets a full session. The web app's sign-in page shows that step. Existing accounts, users made by seeds or scripts, and administrators resetting their own password are not affected.

| Method | Route | Body → returns |
|---|---|---|
| `POST` | `/api/users/login` | also returns `mustChangePassword` |
| `POST` | `/api/users/me/password` | `{ newPassword, currentPassword? }` → `{ token, user }` — a full session. 8–100 characters with a letter and a number, not the email, not the current password. `currentPassword` is needed only to change a password the person chose themselves |

### Activity log

`GET /api/activity` (`activity.read`) — `?businessUnitId=&entityType=&entityId=&actorId=&action=&source=&from=&to=&search=&page=&pageSize=`, newest first; `GET /api/activity/entities/:type/:id` for one record. Each row: who (`actor`), when (`at`), the source (`web` for a browser, `api` otherwise, or the `X-Client-Source` header; `public`, `webhook`, `system` for those paths), the IP, and `changes: { field: { from, to } }`. Written by leads (create, edit, stage, assignments), users (create, edit, PIN and password events, logins), equipment, categories, suppliers, credit, loans, payments, projects, jobs, installations and quote approvals. A failed log write never fails the change.

### Lead management

| Method | Route | Permission | Body → returns |
|---|---|---|---|
| `POST` | `/api/opportunities/intake` | `leads.create` | `{ businessUnitId, firstName, lastName, address (string or { line1, suburb, state, postcode }), phone, email, salespersonId \| unassignedReason, …lead fields }` → the lead, assigned. Every missing mandatory field is listed in `errors` |
| `GET` | `/api/opportunities/duplicates` | `leads.read` | `?businessUnitId=&phone=&email=&excludeId=` → active leads sharing either |
| `POST` | `/api/opportunities/:id/reassign-salesperson` | `leads.approve` | `{ salespersonId, reason }` |
| `GET` | `/api/opportunities/:id/assignments` | read | `{ current, assignedAt, history: [{ kind, from, to, by, reason, at }] }` |

**One lead, one representative.** Once assigned, moving a lead to another representative — through `assign-salesperson`, `PATCH /:id` or the reassign endpoint — needs `leads.approve`; anyone else gets 409 `LEAD_ALREADY_ASSIGNED`: *"This lead has already been assigned to [name]. Please check the existing assignment before proceeding."* **Duplicates** are matched on phone (last nine digits, so `0412 345 678` = `+61 412-345-678`) and email (case ignored), never the name. A match never refuses a lead — several leads may share a phone or an email — it comes back as `duplicateWarnings` on the saved lead and is logged on its activity. An edit only re-checks contact details that actually changed. The older `POST /api/opportunities` keeps its looser required fields (what the current form sends).

### Quote approval (Senior Sales Representative)

| Method | Route | Permission | Body → returns |
|---|---|---|---|
| `POST` | `/api/opportunities/:id/quote-approvals` | `leads.update` / `estimation.update` | `{ quoteVersionId?, note? }` → `pending`, or `resubmitted` after a rejection (the note — what changed — is then required) |
| `POST` | `/api/opportunities/:id/quote-approvals/:approvalId/decision` | `quotes.approve` | `{ outcome: approved \| rejected, comments }` — comments required to reject; nobody approves their own submission |
| `GET` | `/api/opportunities/:id/quote-approvals` | read | `{ required, items }` — approver, date/time and comments kept |
| `GET` | `/api/quote-approvals` | `quotes.approve` (or sales) | the queue: `?businessUnitId=&status=pending\|resubmitted\|approved\|rejected\|all&mine=1` |

Quote versions now carry `approvalStatus`. Where approval is required, `POST /:id/proposals` answers 409 `QUOTE_APPROVAL_REQUIRED` for a version that is not approved.

### Equipment, categories, suppliers and supplier credit

| Route | Notes |
|---|---|
| `GET /api/equipment`, `GET /api/equipment/:id` | everyone signed in; `cost`, `marginPct`, `suppliers[]` only with `pricing.cost.read`. `?categoryId=&kind=&supplierId=&search=&includeInactive=&unpriced=` |
| `GET /api/equipment/price-list` | the sales price list by category (ex and inc GST) |
| `POST/PATCH/DELETE /api/equipment[/:id]`, `PATCH /:id/margin`, `POST /:id/suppliers`, `PUT/DELETE /:id/suppliers/:supplierId` | `equipment.update`. Cost = preferred supplier's price (else the lowest); sales price = cost × (1 + margin) unless `salesPriceOverride`; each price keeps its history |
| `/api/equipment-categories` | `GET` (with `itemCount`), `POST`, `PATCH` (rename), `POST /:id/deactivate`, `POST /:id/reactivate`, `DELETE` (409 while items remain). IDs `CAT-001…` |
| `/api/suppliers` | contacts: `equipment.update`; `PATCH /:id/credit` (limit, terms): `suppliers.credit.manage` |
| `GET /api/suppliers/credit`, `GET /api/suppliers/:id/credit` | `pricing.cost.read` — limit, outstanding, available, overdue (payments applied oldest-due first), next due |
| `POST /api/suppliers/:id/transactions` | procurement (`procurement.update`) — `{ kind: purchase\|payment\|credit_note, amount, reference?, transactedAt?, dueAt?, … }`; a purchase falls due after the payment terms; going over the limit warns and notifies |
| `POST /api/suppliers/:id/remind` | notifies procurement and finance; a daily pass also reminds them of overdue and over-limit accounts |

### Finance

| Route | Notes |
|---|---|
| `/api/loan-requests` | `POST` (`loans.create`) `{ opportunityId, loanAmount, financier?, termMonths?, … }` — customer, lead ID, rep and date from the lead, one open per job. `GET` (`loans.read`; a rep sees their own). `POST /:id/review` (`loans.update`) `{ status: under_review\|more_info\|approved\|declined\|withdrawn, comments?, financierReference?, financierResponse? }`. `POST /:id/messages` `{ body }` (finance ↔ rep). `POST /:id/attachments` (multipart — the financier's response, stored on the job). `DELETE /:id` (`loans.delete`) |
| `/api/customer-payments` | `invoicing.*` — `{ opportunityId, description, amountEx \| amountInc, gstRatePct?, dueAt?, … }`; GST worked out both ways; `POST /:id/receipts` `{ amount, method?, reference? }` (overpaying refused); status unpaid → partial → paid, or overdue past the due date; list `totals` = owed ex/inc GST, received, balance, overdue |

### Projects, job scheduling, completed installations

| Route | Notes |
|---|---|
| `/api/projects` | opened automatically when the customer accepts the proposal (and backfilled for jobs already at Approvals or later). `PATCH /:id` (`construction.update` / `procurement.update` / `approvals.update`): status, payment type (cash \| loan, linked loan request), installation status and %, procurement status, rep, owner. `GET /:id` adds the approvals (live), documents, signed quote, jobs, installations, payments and purchase orders |
| `/api/jobs` | `GET /routing` — installation, electrical, commissioning → crew; site inspection → operations; delivery → procurement; maintenance, service call, warranty → O&M. `POST` `{ title, jobType, scheduledStart, scheduledEnd?, opportunityId?, assigneeId? }` — the assignee must be on the team; the team is notified. `POST /:id/assign`, `POST /:id/status` (the crew can move its own jobs on) |
| `/api/installations` | `POST` (`construction.update`) `{ opportunityId, installationDate?, jobScheduleId?, signedQuoteVersionId?, paymentMethod?, invoiceStatus?, … }` — signed quote defaults to the accepted proposal's, payment method to the project's; completes the project's installation and tells finance. `PATCH` (finance) sets the invoice status |

### Dashboard and team view previews

`GET /api/dashboard?businessUnitId=` (`dashboards.read`) — sections for leads (by stage, new, unassigned, past SLA, pipeline value), quote approvals, loans, jobs, projects, installations, finance (customer payments and billing), suppliers (credit), pricing and recent activity; each appears only for callers who can read that area. `GET /api/dashboard/views/procurement` and `/views/operations` `?businessUnitId=` — what that team's screens hold plus the team's roles and permissions; open to management (`admin.read`) and the team itself.

## AI skills & commercial proposals (Solar + BESS + EV)

Migration `20261115000001`. The Prestige proposal skill (its SKILL.md is in `modules/aiSkill/defaults/energy-proposal-skill.md`) is seeded as the active skill and edited on **Admin → AI skills**.

**AI skills** (`/api/ai-skills`, read: `admin.read` or `skills.manage`; change: `skills.manage` — Business Owner, SysAdmin, ADM). A skill holds its instructions (`content`, the SKILL.md), reference files (`references` — methodology.md, worked examples, calc.py; text files up to 300,000 characters) and the calculator settings (`settings`: company details for the PDF, products and ex-GST prices, PRC/STC rules, network loss factors, finance, savings assumptions, exclusions), merged over `modules/energyProposal/service/proposalDefaults.js`. Every save is a new version with a note (`ai_skill_versions`); `POST /:id/versions/:version/restore` brings an earlier one back as a new version. One skill per purpose is active; a new skill starts inactive.

| Method | Route | Body → returns |
|---|---|---|
| `GET` | `/api/ai-skills` / `/:id` | list / one skill with content, reference names, merged settings and the defaults |
| `PATCH` | `/api/ai-skills/:id` | `{ name?, description?, content?, settings?, isActive?, note? }` — settings are validated (milestones add to 100%, 12 monthly yields, …) |
| `POST` | `/api/ai-skills/:id/files` | multipart `file` + `target: content \| reference` + `note?` |
| `GET/PUT/DELETE` | `/api/ai-skills/:id/references/:name` | read / edit `{ content }` / remove a reference file |
| `GET` | `/api/ai-skills/:id/versions[/:version]` | history / one version |
| `POST` | `/api/ai-skills/:id/settings/reset` | settings back to the defaults |

**Energy proposals** (`/api/opportunities/:id/energy-proposals`, read: `leads.read`/`estimation.read`; write: `leads.update`/`estimation.update`). The commercial proposal PDF in the Prestige template (cover, why solar + battery, energy profile, price and incentives, payment options and savings, conditions and acceptance, value adds, back page), built in the browser by prestige-fe `helpers/energyProposalPdf.js`.

1. **Draft with AI** — `POST …/ai-draft { instructions?, documentIds?, proposalId? }`: up to four bills on the job go to the AI with the active skill (and its reference files). It returns the calculator's input — bill periods, tariff rates as printed (ex or incl. GST), supply address, NMI, network, the system chosen by the skill's sizing rules or named in the instructions, and prices — plus open items. It never does the arithmetic.
2. **The calculator** (`proposalCalculator.js`, no AI) works out every figure: day-weighted usage and cost; prices incl. GST; PRCs = FLOOR(DSC × 6 h × 15 yrs × NLF × 10) with BESS4 tiers / BESS5 usable × 0.1 and zero unless new solar ≥ ¼ usable; battery STCs (≤ 100 kWh) and solar STCs FLOOR(kW × zone × 5) for ≤ 100 kW; Option A (finance on the net, 20% upfront, 24 instalments rounded down, the last absorbs the rest) and Option B (20/70/10); a month-by-month savings model (solar window, battery peak-first capped at the evening load, peak top-up from the cheapest band, export, EV revenue as an estimate); payback A / B; and the open items (oversized battery, solar over 100 kW, panel count mismatch, missing ABN/NMI, winter-only bills, …). `npm run proposal:selftest` checks it against confirmed figures from sent proposals.
3. **The words** are written from the figures (`proposalNarrative.js`) in the sent proposals' voice; `POST …/:proposalId/narrative/ai { instructions? }` has the AI rewrite the subtitle, advantages, value adds and notes to the skill. Conditions, savings basis and payment wording are always written from the figures.
4. Edit and recalculate (`PATCH …/:proposalId`, live preview `POST …/calculate`), then `POST …/finalise` (locked; a final keeps its figures even if the settings change), `POST …/revise` (new draft revision, same number), and `POST …/pdf` (multipart — files the PDF on the job's documents).

**Sending it** (migration `20261116000001`). Finalising also saves the proposal as the next version of the job's quote (`quote_versions.energy_proposal_id`; the version's `kind` is `energy_proposal`, `grandTotal` the net price incl. GST, and its snapshot `{ kind, energyProposal, quote }` — the frozen proposal the PDF is drawn from, plus the system as quote lines so procurement's BOQ, the approvals and the installation record read it like any quote). From there it goes the way a manual quote does: `POST /:id/estimation/handover { quoteVersionId }` sends it to proposal (the stage gate takes a final proposal in place of a priced, generated quote), Senior Sales approval applies where the unit requires it, `POST /:id/proposals { quoteVersionId }` gives the customer's link — which shows this PDF — and their acceptance sets the job's value to the net price ex GST. A job quoted in the quote builder sends that quote, as before.

**The template** is the Metro Petroleum St Marys V8 proposal: the battery cycles its usable capacity daily (solar first, topped up from the grid's cheapest band, shown as a "Less: battery top-up" line — settings `savings.batteryModel: daily_cycle`; `solar_first` is the earlier stored-solar + peak-shifting model), rates can be entered as printed ex GST (`tariff.ratesExGst`), a site yield can be set (`params.yieldKwhPerKwp`), a bill's same-period-last-year row is shown, not counted (`periods[].comparison`), EV can be EV-ready only (`system.ev.future` — not priced, not in the savings, excluded, its revenue a value add), and page 6 ends with "Important — estimates only".

Quote numbers are `QN` + the unit's date + a 4-digit number for the day + `-S` (prefix, suffix and validity are settings). The existing AI quote (Build with AI / Quote from bill) also gets the active skill as guidance, under its catalogue rules.

## Project structure

```
prestige-be/
├── server.js              # Entry point — loads env, connects DB, starts Express
├── app.js                 # Express app: middleware + routes
├── routes/index.js        # API router (mounted at /api)
├── config/
│   ├── config.cjs         # DB config shared by sequelize-cli and the app
│   └── db.js              # Sequelize instance + connectDB()
├── models/index.js        # Central model registry + associations
├── modules/<name>/model/  # One Sequelize model per table
├── modules/lead/          # Lead inbox: webhooks, Meta Graph client, normaliser, connections, sync poll
├── migrations/*.cjs       # Schema migrations (ordered)
└── seeders/*.cjs          # Superadmin seeder
```
