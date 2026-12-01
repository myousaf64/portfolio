# Portfolio

The personal portfolio of Mohammad Yousaf. Static site: HTML, plain CSS and
JavaScript modules. No framework, no build step, no dependencies.

An optional backend in `worker/` (Cloudflare Workers + D1, free plan) adds
visitor analytics, a contact form and a private admin dashboard. The site works
the same when the backend is down or not deployed.

Live: <https://myousaf64.github.io/portfolio/>

## Project structure

- `index.html` – Home: hero, metrics, selected work, public repositories, about, contact
- `projects.html` – Delivered systems, then every public GitHub repository
- `experience.html` – Roles, skills, education, certifications
- `privacy.html` – Privacy notice
- `styles/tokens.css` – Design tokens. The only `:root` block, light and dark
- `styles/site.css` – Reset, layout, components
- `scripts/main.js` – Theme toggle and scroll reveal
- `scripts/github.js` – Public repositories, fetched from the GitHub API and cached
- `scripts/track.js` – Visit beacon and Cloudflare Web Analytics loader. Holds the API URL
- `scripts/contact.js` – Contact form with Turnstile
- `worker/` – Cloudflare Worker, D1 migrations, tests. See **Backend** below
- `assets/` – CV and favicon

## Run locally

```bash
make server
```

Then open `http://localhost:8000`.

Use a server, not `file://`. The pages load ES modules, which the browser
blocks on the `file://` scheme.

## Development

Edit the files. There is nothing to compile and nothing to install.

Sass was removed on 2026-11-01: the compiled CSS had been hand-edited and no
longer matched its `.scss` source. `styles/` now holds plain CSS only.

Before you open a pull request, run the checklist in `AGENTS.md` under
**Verify**. See `docs/decisions.md` for why the site is built this way.

## Adding project media

Each case-study card on `projects.html` has a commented `<figure>` slot. To fill one:

1. Save a still as `assets/work/<slug>.webp` and a short clip as
   `assets/work/<slug>.mp4`. The slug is the card's `id`, for example
   `emx-network-twin`.
2. Replace the `card__media--empty` figure with the commented markup below it,
   and write a real `alt` text.

Use MP4 or WebM, not GIF. A GIF of the same clip is about 5-10 times larger and
slows the page. Keep `preload="none"` and the poster, so nothing downloads until
the visitor presses play. Aim for 1600x900, under 2 MB per clip.

## Backend

### What is where

| Path | Holds |
|---|---|
| `worker/src/index.js` | Router, request guards, `/v1/hit`, `/v1/contact`, daily retention job |
| `worker/src/admin.js` | Login, session cookie, `/admin` dashboard, `/admin/api/*` |
| `worker/migrations/` | D1 schema |
| `worker/wrangler.jsonc` | Bindings, rate limits, cron, caps. No secrets |
| `worker/.env.example` | The secrets the Worker needs, with test values |
| `worker/test/` | Vitest suites that run inside the Workers runtime |

Request guards run in this order, cheapest first, so most abuse is rejected
before the database:

1. `KILL_SWITCH` config var (503 for everything).
2. Route and method allowlist (404).
3. `Content-Length` required and capped: 1 KB for hits, 8 KB for the form (411/413).
4. CORS: exact origin match against `ALLOWED_ORIGINS` (403).
5. Runtime kill switch from the dashboard (503, public routes only).
6. IP blocklist (403).
7. Per-IP rate limit, then the daily budget, then field validation.

All SQL uses prepared statements with bound values.

### Deploy

You need a free Cloudflare account. Do not add a payment method and do not
upgrade to Workers Paid.

```sh
cd worker
npm install
npx wrangler login
npx wrangler d1 create portfolio
# Paste the printed database_id into wrangler.jsonc.
npm run db:migrate:remote

# Save the admin password in a password manager, then store it as a secret.
openssl rand -base64 32                       # copy the output
npx wrangler secret put ADMIN_PASSWORD        # paste it
openssl rand -base64 32 | npx wrangler secret put SESSION_SECRET
openssl rand -base64 32 | npx wrangler secret put IP_HASH_SALT
npx wrangler secret put TURNSTILE_SECRET      # from the Turnstile widget

npx wrangler deploy                           # prints https://portfolio-api.<subdomain>.workers.dev
```

Then, in the Cloudflare dashboard and this repository:

1. **Turnstile:** add a widget for the hostnames `myousaf64.github.io` and
   `portfolio-api.<subdomain>.workers.dev`. Put the site key in
   `TURNSTILE_SITEKEY` in `worker/wrangler.jsonc` and in `scripts/contact.js`.
   Redeploy the Worker.
2. **Worker URL:** put it in `PROD_API` in `scripts/track.js`. Until then the
   site sends no beacon and keeps the form hidden.
3. **Web Analytics (optional):** add the site `myousaf64.github.io`, copy the
   token from the snippet, put it in `CF_BEACON_TOKEN` in `scripts/track.js`.
4. Merge into `main`. GitHub Pages deploys the site as before.

Search for `PLACEHOLDER` to find every value above.

The dashboard is at `https://portfolio-api.<subdomain>.workers.dev/admin`.

### Run locally

```sh
cd worker
npm run db:migrate:local
cp .env.example .dev.vars          # then edit ADMIN_PASSWORD
npm run dev                        # API on http://localhost:8787
make -C .. server                  # site on http://localhost:8000
```

On `localhost` the site calls `http://localhost:8787`. Over plain HTTP the
browser drops the `Secure` session cookie, so test the dashboard login with
`curl` or on the deployed Worker.

### Test

```sh
cd worker && npm test
```

Suites cover login, sessions and CSRF, the contact form, rate limits, daily
caps, the kill switches, CORS, the blocklist, malformed and oversized input,
and the IP retention job.

### Maintenance

- **Rotate the admin password:** `npx wrangler secret put ADMIN_PASSWORD`.
- **Log out every session:** `npx wrangler secret put SESSION_SECRET` with a new value.
- **Emergency stop:** set `KILL_SWITCH` to `"on"` in `wrangler.jsonc` and
  `npx wrangler deploy`, or use the kill switch in the dashboard (takes effect
  within 60 seconds).
- **Schema change:** add `migrations/000N_name.sql`, then `npm run db:migrate:remote`.
- **Logs:** `npx wrangler tail`.
- **Usage:** the dashboard shows today's hit, form and event counts against
  their caps. Account totals are in the Cloudflare dashboard.

### Privacy and retention

- A daily cron (03:00 UTC) sets every IP older than `IP_RETENTION_DAYS` (7) to
  `NULL` in visits, contacts and security events.
- Visits without an IP are kept for `ANON_RETENTION_DAYS` (395). Security
  events and usage counters are deleted after 30 days. Contacts stay until you
  delete them.
- Unique visitors are estimated from a SHA-256 of a secret salt, the day, the
  IP and the user agent. The hash changes every day, so it cannot follow a
  visitor across days.
- The beacon is skipped when the browser sends Do Not Track or Global Privacy
  Control. The public site sets no cookies.
- The dashboard can delete one message, visits before a date, all visits, all
  security events, or every stored IP at once.

### Cost protection

Free plan limits, from developers.cloudflare.com (read 2026-12-01):

| Service | Free limit | When it runs out |
|---|---|---|
| Workers | 100,000 requests/day, 10 ms CPU per request | Error 1027 until 00:00 UTC |
| D1 | 5 M rows read/day, 100 k rows written/day, 500 MB per database | Queries fail until 00:00 UTC |
| Turnstile | Free, unlimited challenges | - |

On the Free plan, going over a limit stops the service. It does not bill. That
holds only while the account stays on the Free plan. Workers Paid bills overage.

Inside those limits the Worker protects itself:

- Daily caps in `wrangler.jsonc`: `DAILY_HIT_CAP` (12,000), `DAILY_FORM_CAP`
  (200), `DAILY_EVENT_CAP` (2,000). A hit writes about 4 rows, so the hit cap
  uses at most about 48 k of the 100 k daily writes. Over the cap, analytics
  stops quietly and the form returns 503.
- Per-IP rate limits: 30 hits, 3 form posts and 5 logins per minute.
- Security events are sampled: at most one per IP and kind per minute.
- Oversized and unknown requests are rejected before the database.
- The frontend never retries. Every call is fire and forget or has a timeout.
- Bots that announce themselves in the user agent are not stored.

### Limitations

- **Rate limits are approximate.** Cloudflare counts per data centre and the
  counts are eventually consistent.
- **The dashboard reads scale with the range.** Each load scans the visits in
  the selected range. At high traffic a 90-day view costs many row reads.
- **No email notifications.** Cloudflare's email sending needs a domain
  onboarded to Cloudflare. Without a custom domain, check the dashboard.
- **GitHub Pages sets no headers.** There is no server-side CSP for the site and
  no way to block a visitor from the static pages. The blocklist covers the API only.
- **The CVs in `assets/` still contain the email address.**
- **`worker/` is public** in this repository and on GitHub Pages. It holds no
  secret, so that is safe. Never commit `.dev.vars` or `.env`.
