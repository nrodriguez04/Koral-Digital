# Deployment guide

Target: **Cloudflare Workers** (Next.js through the
[OpenNext Cloudflare adapter](https://opennext.js.org/cloudflare)) with **managed PostgreSQL**
(Supabase recommended; Neon works too), and the domain's DNS on **Cloudflare**.

Cloudflare builds and deploys from GitHub (**Workers Builds**): every push to `master` deploys
production. The site is safe to deploy before the optional integrations are configured — each one
reports "not configured" instead of failing silently.

---

## 0. Environment variables

No `.env` file is committed; `.gitignore` excludes them all. Every value lives in Cloudflare, in
one of two places:

- **Runtime variables and secrets** — Worker → Settings → _Variables and Secrets_. Add public
  values as type **Text** and credentials as type **Secret**. The Worker reads both on every
  request, and `wrangler.jsonc` sets `keep_vars`, so a deploy never wipes them.
- **Build variables** — Worker → Settings → Build → _Variables and secrets_. Visible only to the
  build and deploy commands: migrations, and the `NEXT_PUBLIC_*` values that Next.js writes into
  the pages at build time.

| Variable                                                                                                                     | Set in                                | Where it comes from                                   | Notes                                                               |
| ---------------------------------------------------------------------------------------------------------------------------- | ------------------------------------- | ----------------------------------------------------- | ------------------------------------------------------------------- |
| `NEXT_PUBLIC_SITE_URL`                                                                                                       | Runtime variable                      | `https://koraldigital.com`                            | Canonical URLs, sitemap, invitation links; this is also the default |
| `NEXT_PUBLIC_DESCOPE_PROJECT_ID`                                                                                             | Runtime variable                      | Descope console → Project settings                    | Public by design (it ships to the browser)                          |
| `NEXT_PUBLIC_DESCOPE_SIGN_IN_FLOW_ID`                                                                                        | Runtime variable                      | Descope flow ID                                       | `koral-digital-sign-in` — a sign-in-only flow, see step 2           |
| `NEXT_PUBLIC_DESCOPE_BASE_URL`                                                                                               | Runtime variable                      | Descope custom domain                                 | `https://auth.koraldigital.com` — required, see step 2              |
| `NEXT_PUBLIC_GOOGLE_SITE_VERIFICATION`, `NEXT_PUBLIC_BING_SITE_VERIFICATION`                                                 | Build variable                        | Search Console / Bing Webmaster Tools                 | Optional; or verify via DNS instead                                 |
| `NEXT_PUBLIC_PLAUSIBLE_DOMAIN`                                                                                               | Build variable                        | `koraldigital.com`                                    | Optional cookieless analytics                                       |
| `DATABASE_URL`                                                                                                               | Runtime secret **and** build variable | Postgres provider (pooled URL)                        | Supabase: _Transaction pooler_, port 6543                           |
| `DATABASE_URL_UNPOOLED`                                                                                                      | Build variable                        | Postgres provider (direct URL)                        | Used only by migrations                                             |
| `APP_SECRET`                                                                                                                 | Runtime secret                        | `openssl rand -base64 48`                             | Signs rate-limit fingerprints; 32+ chars                            |
| `DESCOPE_MANAGEMENT_KEY`                                                                                                     | Runtime secret                        | Descope → Company → Management keys                   | Required: invitations and role changes go through it, see step 2    |
| `RESEND_API_KEY`                                                                                                             | Runtime secret                        | resend.com → API keys                                 | Staff notifications for new inquiries/tickets                       |
| `EMAIL_FROM`, `LEAD_NOTIFICATION_EMAILS`                                                                                     | Runtime secret                        | e.g. `Koral Digital <notifications@koraldigital.com>` | Domain must be verified in Resend                                   |
| `GOOGLE_OAUTH_CLIENT_ID` / `GOOGLE_OAUTH_CLIENT_SECRET`                                                                      | Runtime variable / runtime secret     | Google Cloud → APIs & Services → Credentials          | Outreach mailbox only, see Outreach below                           |
| `STORAGE_DRIVER`, `S3_ENDPOINT`, `S3_REGION`, `S3_BUCKET`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`, `S3_FORCE_PATH_STYLE` | Runtime secret                        | Cloudflare R2 / Supabase Storage / AWS                | `s3` or `none`; `local` is development-only                         |
| `SITE_INDEXING`                                                                                                              | Runtime secret                        | `auto`                                                | `auto` = production builds are indexable                            |
| `AUTH_DEV_MOCK`                                                                                                              | Never in prod                         | —                                                     | Ignored in production builds                                        |

**Never deploy from your own machine** (`npm run cf:deploy` locally). The build bundles every
`.env*` file it finds, including your `.env.local`. Let Workers Builds deploy from GitHub.

## 1. PostgreSQL (≈10 minutes)

**Supabase (recommended):**

1. Create a project named `koral-digital`, region **US East (N. Virginia)**, close to most of
   the traffic. Choose a strong database password and keep it in a password manager.
2. Project → **Connect** → copy the **Transaction pooler** URI (port 6543) → `DATABASE_URL`, and
   the **Session pooler** URI (port 5432) → `DATABASE_URL_UNPOOLED`. The username must include
   the project ref (`postgres.<ref>`). Avoid the **Direct connection** host: it is IPv6-only, and
   neither the Worker nor the build can count on reaching it.
3. Set both as **build variables** too: every production deploy runs the migrations first and
   stops if `DATABASE_URL` is missing, rather than ship code the database can't serve.
4. Recommended: Project Settings → **Data API** → disable it (this app does not use it).
   Migration `0001_enable_rls` also enables row-level security on every table and revokes
   `anon`/`authenticated` access, so the public anon key cannot read data even if the API is on.
5. Backups: daily backups require a paid plan; enable Point-in-Time Recovery when you have
   paying clients. Until then, schedule a weekly `pg_dump` to secure storage.

On Workers, each request opens its own connection (a socket cannot outlive the request that
opened it), so always use the pooler URL at runtime. If database pages feel slow, put
[Hyperdrive](https://developers.cloudflare.com/hyperdrive/) in front of Postgres later.

Migrations and the content bootstrap run in the **deploy** step (`npm run cf:deploy`), which
Workers Builds runs only for the production branch, so preview branches never touch the
database schema. To run them manually from your machine:

```bash
DATABASE_URL="postgres://…direct…" npm run db:migrate
```

```bash
DATABASE_URL="postgres://…direct…" npm run db:bootstrap
```

Never run `db:seed:dev` against production — it refuses non-local databases.

## 2. Descope (≈15 minutes)

Set the project ID and the flow ID (`koral-digital-sign-in`) as runtime variables (step 0), and
set `NEXT_PUBLIC_DESCOPE_BASE_URL` to the project's custom domain, `https://auth.koraldigital.com`.
Descope keeps the refresh token in a cookie on whichever host the site calls. On the default
`api.descope.com` that cookie is third-party, browsers block it, the session can't be renewed,
and the server sees no valid session. Through `auth.koraldigital.com` it is first-party.

1. **Authentication methods:** the flow offers email, passkeys, Google, Microsoft and Apple.
   Each social provider must be enabled under Authentication Methods for its button to work.
2. **Management key (required):** Company settings → Management Keys → create one, and set it
   as the `DESCOPE_MANAGEMENT_KEY` secret. The app uses it to invite people, assign and remove
   roles, create each client's tenant and read profiles (email).
3. **Project → Approved domains:** add `koraldigital.com`, `www.koraldigital.com` and `localhost`.
4. **Session:** keep the default (the SDK stores the session token in the `DS` cookie, which the
   server validates on every request). Session timeout of 1–7 days is reasonable. Keep the
   `tenants` claim in the session token (it is there by default): roles are read from it.
5. **Roles and tenants:** with the key in `.env.local`, run `npm run descope:setup`. It creates
   what is missing and leaves the rest alone.

**Roles live in Descope.** Who holds which role is decided in Descope and read from the
session token on every request; what each role may do is the app's rule
(`src/lib/auth/permissions.ts`). The database keeps a copy for staff and member lists, refreshed
at each sign-in.

| Who               | Descope tenant                                                         | Roles                                                                      |
| ----------------- | ---------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| AI agents         | `koral-digital-internal`                                               | `Internal:Agent`                                                           |
| Koral staff       | `koral-digital-internal`                                               | `Internal:Owner`, `Internal:Employee`, `Internal:Contractor`               |
| A client's people | one tenant per client, `client-<slug>`, under `koral-digital-external` | `External:ClientOwner`, `External:ClientMember`, `External:ClientReadOnly` |

- **Owner:** everything. **Employee:** everything except staff, site settings and the audit log.
  **Contractor:** clients, projects, support and files; no leads, proposals, invoices or analytics.
  **Agent:** leads, proposals, projects, support and tasks; no invoices, exports, files, people,
  publishing or settings.
- A client's tenant is created when a lead is converted to a client (or at its first invitation).
- Invitations, role changes and removals made in the app go to Descope first. Changes made in
  the Descope console apply at that person's next request; they show in the app's lists after
  their next sign-in.

**Agents (OpenAI dots, Claude Duet and the like):** an agent is an account of its own with the
`Internal:Agent` role, added by an Owner under `/app/settings` → Agents. Never give an agent a
person's login. To let agents connect:

1. Run `npm run descope:setup` again: it adds the `Internal:Agent` role and permission.
2. Descope console → Project Settings → OIDC → Client Registration: add the approved domain
   `https://chatgpt.com/oauth/client.json` (the exact address admits ChatGPT and nothing else),
   then turn on **Enable CIMD**. Leave **Enable DCR** off.
3. Descope console → Agentic Identity Hub → MCP Servers: add `https://koraldigital.com/mcp` with
   the scopes `koral:read`, `koral:write` and `koral:send`, described as in `AGENT_SCOPES`
   (`src/lib/auth/descope-roles.ts`), and a consent screen. Leave "Always include all user
   authorization info on the token" off.
4. `/app/settings` → Agents: add the agent with an email address only it uses. An alias of your
   own mailbox works, since that is where its sign-in codes go.
5. In the agent's app, add `https://koraldigital.com/mcp` as a custom MCP server with OAuth. When
   Descope asks who you are, sign in **as the agent's address**, then approve what it may do.

An agent whose app cannot add a custom server can sign in at `/sign-in` in a browser of its own,
with the same account and the same limits.

**First administrator:** in the Descope console → Users, add yourself to the
`koral-digital-internal` tenant with the `Internal:Owner` role, then sign in.

## 3. Email notifications — Resend (≈15 minutes + DNS propagation)

1. Create a Resend account → **Domains** → add `koraldigital.com` (Resend uses a `send.`
   subdomain for bounce handling, so your existing inbox MX records are not touched).
2. Add the DKIM/SPF/MX records Resend shows in **Cloudflare → DNS**, with the proxy **off**
   (grey cloud, "DNS only") on every one of them. Wait for "Verified".
3. Create an API key with _Sending access_ → `RESEND_API_KEY`.
4. `EMAIL_FROM="Koral Digital <notifications@koraldigital.com>"`,
   `LEAD_NOTIFICATION_EMAILS=hello@koraldigital.com` (or set recipients in `/app/settings`).
5. Before relying on it, confirm `hello@koraldigital.com` actually receives mail (send it a
   test from a personal account). Then tick "mailbox verified" in `/app/settings` to show the
   address publicly.

Until this is configured, every new lead shows "No email notification was sent" in the portal
and the overview lists it under setup items — check `/app/leads` daily.

## 4. Client document storage (≈10 minutes, optional)

**Cloudflare R2** (same account as the Worker):

1. R2 → **Create bucket** `koral-client-files`. Leave public access off.
2. R2 → **Manage API tokens** → create a token with _Object Read & Write_ on that bucket.
3. Set `STORAGE_DRIVER=s3`, `S3_ENDPOINT=https://<account-id>.r2.cloudflarestorage.com`,
   `S3_REGION=auto`, `S3_BUCKET=koral-client-files`, `S3_ACCESS_KEY_ID`,
   `S3_SECRET_ACCESS_KEY`, `S3_FORCE_PATH_STYLE=true`.

**Supabase Storage** works the same way: a private `client-files` bucket, Storage → Settings →
**S3 Connection**, `S3_ENDPOINT=https://<project-ref>.supabase.co/storage/v1/s3`.

Uploads are limited to 4 MB and PDF, PNG, JPG, WebP, TXT, CSV, DOCX, XLSX, PPTX (checked by
extension and file signature). There is no antivirus scanning yet — see `SECURITY.md`.

## 5. Cloudflare Workers (≈10 minutes)

1. **Create the page-cache bucket.** R2 → **Create bucket** → `koral-digital-cache` (the name
   in `wrangler.jsonc`). Deploys fail until it exists. R2 has a free tier but must be enabled
   on the account once.
   Create `koral-digital-media` the same way, also without public access: it holds the cover
   images of Insights articles, which the Worker serves itself.
2. Workers & Pages → `koral-digital` → **Settings → Build**:
   - Git repository: `nrodriguez04/Koral-Digital`, production branch `master`.
   - **Build command:** `npm run cf:build`
   - **Deploy command:** `npm run cf:deploy` (migrate → bootstrap → deploy)
   - **Non-production branches** (pull requests): turn them off under _Branch control_. To keep
     them, give them build command `npm run cf:build` and deploy command
     `npx opennextjs-cloudflare upload`. Cloudflare's defaults (`npm run build`, then
     `npx wrangler preview`) skip the OpenNext step and fail on the missing `previews` block in
     `wrangler.jsonc`. A preview version uses the production database and secrets.
3. Add the **build variables** and the **runtime variables and secrets** from step 0.
4. Push to `master` (or Retry the latest build). Check
   `https://koral-digital.<your-subdomain>.workers.dev/api/health` →
   `{"status":"ok","database":"ok",…}`.

To try the production build locally in the Workers runtime: `npm run preview`
(http://localhost:8787). It needs Node 20.19+ (22+ recommended), and a `.dev.vars` file
containing `NEXTJS_ENV=development`.

## 6. Domain on Cloudflare

The nameservers moved from Hostinger to Cloudflare, which imported the old DNS records.

1. **Keep the email records:** `MX`, `TXT` (SPF, DKIM, DMARC, verification) and any mail
   `CNAME`s. Check that their proxy status is **DNS only**.
2. **Delete the old web records:** the `A`/`AAAA` records for `koraldigital.com` and the `www`
   record that point at Hostinger's servers. While these are proxied, Cloudflare tries to reach
   Hostinger and fails with **HTTP 525** (SSL handshake failed).
3. Worker → **Settings → Domains & Routes → Add → Custom domain**: add `koraldigital.com`, then
   `www.koraldigital.com`. Cloudflare creates the DNS records and certificates itself.
4. **Rules → Redirect Rules →** template "Redirect from WWW to root" (301), so
   `www.koraldigital.com` lands on `koraldigital.com`.
5. **SSL/TLS → Edge Certificates →** turn on _Always Use HTTPS_.
6. **Let AI crawlers in:** Security → Bots → turn off _Block AI bots_. In AI Crawl Control,
   allow the crawlers `robots.txt` allows. Leave _Bot Fight Mode_ off; it challenges search and
   AI crawlers.
7. Verify: `https://koraldigital.com` loads, `http://` and `www.` redirect to it, and your email
   still sends and receives.

## 7. Booking link

The historical Calendly URL (`https://calendly.com/contact-koraldigital`) is pre-filled but
**not displayed** until verified. Open it in a private window, book a test meeting, confirm the
notification arrives, then tick "I tested this link" in `/app/settings`. `/book` then embeds it;
until then it shows the inquiry form.

## 8. Go-live verification (≈15 minutes)

1. Submit the form at `/contact` from a phone using a personal email.
2. Confirm: the lead appears in `/app/leads`, the notification email arrives (or the lead shows
   "notification not configured"), and the confirmation message displayed.
3. Create a test client from that lead, invite a second personal email as `client_owner`, accept
   the invitation, and confirm the portal shows only that workspace. Then archive the test lead.
4. Log out and confirm `/app` and `/portal/<slug>` redirect to sign-in.
5. `https://koraldigital.com/robots.txt` allows crawling; `/sitemap.xml` lists the public pages.
6. Run Google's Rich Results Test on `/` and `/services/lead-to-booked` (see `SEO_LAUNCH_CHECKLIST.md`).

## Operations

- **Logs:** Worker → Observability (enabled in `wrangler.jsonc`). Application logs are
  structured JSON with PII keys redacted.
- **Health:** `/api/health` (no secrets; suitable for an uptime monitor).
- **Rollbacks:** Worker → Deployments → roll back to a previous version. Migrations are additive.
- **Rotating secrets:** update the secret in the dashboard; it takes effect on the next request.
  Rotating `APP_SECRET` only resets rate-limit fingerprints.
- **Content freshness:** public pages are cached in R2 and regenerate every 5 minutes, so an
  edited setting or a newly published article goes live within 5 minutes.

## Automation

Koral → **Automation** (owners only) runs two jobs. Each has its own switch: **Off**, **Preview**
(write what would happen to the automation log, change nothing else) or **Live**. A **Pause**
switch stops everything. A new install starts with every job in Preview.

- **New website inquiries.** Assigns the lead to the lead owner and adds a high-priority
  "Reply to …" task due within the response time, counted in working hours (Mon–Fri, 9–5
  Central). It can also email the sender a fixed acknowledgment, which you edit on that page.
  The acknowledgment goes only to inquiries less than two hours old and at most once every 14
  days per lead, from `EMAIL_FROM`, with replies going to the contact email in Settings. It is a
  reply to someone who wrote to Koral, so it is allowed under Resend's terms. Cold email is not.
- **Daily digest.** One email after the chosen hour (Central) to the notification addresses in
  Settings: overdue tasks and next steps, tasks due today, new leads, what each agent did in
  Koral, the open pipeline, and what automation did or previewed.

How it runs:

- The contact form follows up an inquiry as soon as it is saved. The Worker's cron trigger
  (`wrangler.jsonc` → `triggers`, every 15 minutes) catches anything missed in the last three
  days and sends the digest. `custom-worker.ts` is the Worker entry: it wraps OpenNext's
  `.open-next/worker.js` and hands each scheduled run to `/api/internal/automation` in the same
  isolate with a single-use token, so there is no extra secret to configure.
- Every action is claimed in `automation_actions` before it runs, keyed per lead or per day and
  mode, so the form and the schedule never do the same thing twice. A failed live action is
  retried on the next pass, up to three attempts. Live actions also appear on the lead's
  timeline and in the audit log as "Koral automation".
- The Automation page shows when the schedule last ran. If that is more than 40 minutes ago,
  check Worker → Settings → Triggers and the Worker's Cron Events.
- To test the schedule locally, build the Worker (`npm run cf:build`), serve it with
  `node node_modules/wrangler/bin/wrangler.js dev --test-scheduled`, and open
  `http://localhost:8787/__scheduled?cron=*/15+*+*+*+*`. Point `.dev.vars` at a scratch database.

## Insights articles by agents

An agent connected at `/mcp` can write and publish Insights articles with `list_articles`,
`get_article`, `save_article` and `publish_article`. It needs no new sign-in: drafts use the
`koral:write` scope and publishing uses `koral:send`. After a deploy that adds tools, refresh the
plugin in ChatGPT so it sees them.

- An agent changes and publishes **only articles it created**, and only until they are live. After
  that, only the owner or an employee can change or archive them, in Koral → Insights content. It
  cannot open that editor.
- At most two articles in 24 hours per agent. The byline is the business name.
- Covers are PNG, JPEG or WebP, landscape, at least 800 pixels wide and up to 10 MB. Koral
  downloads the image, turns it into a JPEG at most 1600 pixels wide through the `IMAGES` binding,
  and keeps it in the `koral-digital-media` bucket. The cover is shown on the article, on its card
  and when a link to it is shared.
- `/api/health` says `"covers":"ready"` when the bucket is connected.
- To stop an agent, pause it under Settings → Agents.

## Outreach

Koral → **Outreach** (owners only) runs cold email. Agents research businesses and draft with
the `draft_outreach` tool; an owner approves each sequence (or turns approval off); the
15-minute schedule sends from a separate outreach mailbox inside the sending hours and daily
limit, follows up in the same thread, and stops the moment someone replies, bounces or opts
out. A reply becomes a high-priority task and, if switched on, an email to the notification
addresses. Sending starts in **Preview**, which logs what would be sent and when.

Koral adds the sender's name, the business, the website, a postal address and an unsubscribe
line to every email, and sets `List-Unsubscribe` with one-click unsubscribe. Opt-outs and
bounces are kept for good in `outreach_suppressions`. Nobody is emailed twice within 180 days,
and only one person per company domain has a sequence at a time. Countries are limited to the
list in the settings (US by default): Canada, the UK and the EU have stricter consent rules.

### Setting up the outreach mailbox (once, about an hour plus DNS time)

Cold email never goes from `koraldigital.com` or Resend: a spam complaint there would hurt the
main domain and break Resend's terms. It goes from a second domain that only does outreach.

1. **Buy a second domain** in Cloudflare → Domain Registration (at cost, about $10 a year), for
   example `trykoraldigital.com` or `koraldigitalhq.com`. In Cloudflare → Rules → Redirect Rules,
   send every request for it to `https://koraldigital.com`.
2. **Add it to Google Workspace** as a _secondary domain_ (Admin console → Account → Domains →
   Manage domains → Add a domain → Secondary domain), verify it, and create one user on it, for
   example `nicolas@trykoraldigital.com` (one more licence, about $7–8 a month). Keeping it in the
   same Workspace is what lets the Google app below stay _Internal_.
3. **DNS on the new domain** (Cloudflare → DNS): Google's MX record; SPF
   `v=spf1 include:_spf.google.com ~all`; DKIM from Admin console → Apps → Gmail → Authenticate
   email (generate, add the TXT record, then press _Start authentication_); DMARC
   `_dmarc` TXT `v=DMARC1; p=none; rua=mailto:<the outreach mailbox>`. Move DMARC to
   `p=quarantine` after a month without problems.
4. **Warm the mailbox up.** Use it by hand for a week or two (a few real emails a day, replies
   included) before Koral sends from it, and keep **Emails per day** at 10 for the first few
   weeks. Raise it slowly, to 25–30 at most per mailbox.
5. **Google Cloud app** (sign in to console.cloud.google.com with the Workspace admin account, so
   the project belongs to the Koral organisation):
   - Create a project, then APIs & Services → Library → enable the **Gmail API**.
   - OAuth consent screen → User type **Internal** → app name "Koral outreach", support email,
     no scopes needed here. Internal apps need no Google review.
   - Credentials → Create credentials → OAuth client ID → **Web application**, authorised
     redirect URI `https://koraldigital.com/api/outreach/google/callback`.
   - In Cloudflare, add `GOOGLE_OAUTH_CLIENT_ID` as a runtime **Text** variable and
     `GOOGLE_OAUTH_CLIENT_SECRET` as a runtime **Secret**.
6. **Connect it.** Koral → Outreach → _Connect the outreach mailbox_, sign in as the outreach
   user and allow both permissions (send email; read the mailbox, which is how Koral notices
   replies and bounces). Koral stores only the refresh token, encrypted with `APP_SECRET`;
   changing `APP_SECRET` means reconnecting.
7. **Settings.** Fill in the postal address (required by CAN-SPAM; a PO box or a mail-service
   address works), check the sender name and hours, run a few days in Preview, then switch
   **Sending** to Live.

Replies arrive in the outreach mailbox, so answer them from there (the task and the reply email
link to it). If Google ever refuses the token, sending stops, the page and the digest say the
mailbox needs reconnecting, and nothing is lost: scheduled emails wait.

The mailbox is behind one small interface (`OutreachSender` in `src/server/gmail.ts`), so a
cold-email platform can replace it later without changing drafting, approval, opt-outs or
follow-ups.

## Known limits of the Cloudflare build

- **`postgres` is pinned to 3.4.9.** With postgres 4.x the adapter cannot bundle the server
  ([opennextjs-cloudflare#1485](https://github.com/opennextjs/opennextjs-cloudflare/issues/1485)).
  Upgrade when that issue is fixed.
- **`src/middleware.ts`, not `proxy.ts`.** Next 16 prints a deprecation notice. A Node-runtime
  `proxy.ts` is experimental on Workers and adds about 4 MB to the Worker
  ([#1373](https://github.com/opennextjs/opennextjs-cloudflare/issues/1373)).
- **No tag cache**, so `revalidatePath()` does not purge cached public pages; the 5-minute
  regeneration does. Add a D1 or Durable Object tag cache if changes must appear instantly.
- **Worker size** is about 2.4 MB gzipped: inside the Free plan's 3 MB limit, with little room.
  The Workers Paid plan allows 10 MB and more CPU time per request.
- **Cron runs and CPU time.** Each 15-minute run goes through the Next.js handler. On the Free
  plan a scheduled run has the same small CPU allowance as a request; if Cron Events show
  `exceededCpu`, move to Workers Paid or run the schedule less often.
