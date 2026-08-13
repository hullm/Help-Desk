# Help Desk

A self-hosted help desk: users submit tickets, a small technician team works them, and every
ticket carries a live chat thread.

Node 22 + Postgres 18, in two containers. No build step, no framework, no CDN — the frontend
is plain JavaScript served straight from the container.

---

## What it does

**For the person asking for help**

- Submit a ticket: site, room and phone, with an optional category and priority
  (priority defaults to Normal)
- See every ticket they have raised and its current status
- Chat with the technician working on it
- Choose a theme and upload a profile photo

**For technicians**

- One queue with every ticket, filterable by site, category, priority, status and assignee,
  sortable on any column, with full-text search
- One click for "assigned to me", "unassigned", or a jump straight to a site
- The requester's original description is **read-only** — a technician cannot alter it
- A separate box for the solution (the requester sees this) and one for internal notes
  (clearly marked, and never sent to a requester by the API)
- Time tracking per technician, so reassigning a ticket keeps each person's hours attributed,
  with a total for the ticket
- Optional cost lines with a running total
- Chat from the ticket header, plus a corner dock listing every conversation by ticket number

**For administrators**

- Mail server settings, with a test send
- Google and Microsoft sign-in, configured in the UI
- Add people, make them technicians and/or administrators, assign technicians to sites
- Manage sites, categories and priorities: add, disable, delete, drag to reorder
- Edit every outgoing email template, with a test send

**Chat email alerts that do not spam.** A message emails the recipient *only* if they are
not looking at the conversation. While two people are chatting, nothing is sent. See
[How the chat alerts work](#how-the-chat-alerts-work).

---

## Requirements

- Docker Engine with Compose v2
- A reverse proxy terminating TLS in front of it — the compose file carries
  [Traefik](https://traefik.io) labels and expects an external network called `proxy`
- A hostname pointed at that proxy
- An SMTP server, if you want email (everything else works without one)

---

## Install

```bash
git clone https://github.com/<you>/helpdesk.git
cd helpdesk

cp .env.example .env
chmod 600 .env
```

Edit `.env`. At minimum set `SITE_HOST`, `ORIGIN`, the three passwords, and the bootstrap
admin. Generate each secret with:

```bash
python3 -c 'import secrets; print(secrets.token_urlsafe(24))'
```

> **Quote any value containing a space** — `SITE_NAME="Help Desk"`. The migration script
> sources this file with bash.

Then, in order:

```bash
docker network create proxy      # if it does not already exist

docker compose up -d db          # 1. database first
./tools/migrate.sh               # 2. schema + the app's least-privilege role
docker compose up -d app         # 3. the app
```

The order matters on a fresh install: the app connects as a role that `migrate.sh` creates,
so it cannot start before migrations have run.

Sign in at `https://your-host/` with the bootstrap admin from `.env`.

### Not using Traefik?

Delete the `labels:` block from the `app` service, drop the `proxy` network, and publish a
port instead:

```yaml
    ports:
      - "127.0.0.1:8080:8080"
```

Then point your own proxy at `127.0.0.1:8080`. `ORIGIN` must still be the public HTTPS URL —
session cookies are set `Secure`, and OAuth redirect URIs are built from it.

---

## First run

Everything below is done from **Admin** in the top bar.

### 1. Sites, categories, priorities

Under **Sites & lists**. One site ("Main Office") and a starter set of categories and
priorities are created for you. Rename them, add your own, drag to reorder.

Priority order *is* urgency order — the top entry sorts first in the queue.

### 2. People

Under **People**. Add your technicians and tick **Technician**. Assign each one to the sites
they cover.

> **Site assignment drives automatic assignment.** A new ticket from a site goes to whichever
> technician covering that site currently has the fewest open tickets. A ticket from a site
> nobody covers lands unassigned, and shows under the "Unassigned" filter.

### 3. Email

Under **Email**. Fill in your SMTP details and press **Send test email** before saving
anything else — it connects and sends immediately, so a wrong password is obvious now rather
than the first time a ticket is raised.

Port 587 is the usual choice; leave "implicit TLS" off for it (STARTTLS is negotiated
automatically). Use it with 465.

While email is switched off, nothing is queued — no confirmations and no chat alerts. The
rest of the system works normally.

### 4. Google and Microsoft sign-in

Under **Sign-in**. The console shows you the exact **redirect URI** to paste into each
provider — copy it from there rather than typing it, since a single character out is the
most common cause of a failed setup.

**Google** — [console.cloud.google.com](https://console.cloud.google.com) → APIs & Services
→ Credentials → Create credentials → OAuth client ID → Web application. Add the redirect URI.
Copy the client ID and secret back into the console here.

**Microsoft** — [portal.azure.com](https://portal.azure.com) → Microsoft Entra ID → App
registrations → New registration. Platform: Web, with the redirect URI. Create a client
secret under Certificates & secrets. Copy the **Application (client) ID** and the secret
value.

For Microsoft, set the **Directory (tenant) ID** to your organisation's GUID to restrict
sign-in to your organisation. `common` accepts any Microsoft account, personal ones included.

Use **Permitted email domains** to restrict who may sign in. Leave it empty and any account
the provider lets through can create a help desk account.

### 5. Turn off the bootstrap account

Once an administrator can sign in with Google or Microsoft, go back to **People** and disable
the password-only admin from `.env`. The console shows a warning until you do.

You can also turn off password sign-in entirely under **Sign-in → General**. The app refuses
to do this if it would leave nobody able to sign in.

---

## How the chat alerts work

The rule: *tell someone a message is waiting, but never while they are reading it.*

Three mechanisms, all adjustable under **Admin → Chat alerts**:

| | Setting | Default | What it does |
|---|---|---|---|
| 1 | Treat as "in the chat" for | 60s | An open chat window checks in every 20 seconds. Anyone who checked in this recently is reading the thread, so **nothing is queued at all**. |
| 2 | Delay before sending | 45s | Otherwise the alert waits this long. If they open the chat inside the window it is **cancelled and never sent**. |
| 3 | Quiet period after an alert | 15 min | Once someone has been emailed about a thread, stay quiet this long however many more messages arrive. |

So a live back-and-forth generates no email at all, while someone who has walked away gets
one message telling them to go and look — not one per reply.

> Setting the delay to 0 defeats the design: every message would email immediately.

Cancelled entries in **Admin → Diagnostics** are normal, and usually mean the recipient
opened the conversation in time.

---

## Backup

Two things, and you need both:

```bash
docker exec helpdesk-db pg_dump -U helpdesk_admin -Fc helpdesk > helpdesk-$(date +%F).dump
tar czf helpdesk-uploads-$(date +%F).tar.gz -C data uploads
```

Restore into a running, empty stack:

```bash
docker exec -i helpdesk-db pg_restore -U helpdesk_admin -d helpdesk --clean --if-exists \
  < helpdesk-YYYY-MM-DD.dump
tar xzf helpdesk-uploads-YYYY-MM-DD.tar.gz -C data
```

A database restore without the uploads leaves every profile photo a broken image.

---

## Upgrading

```bash
git pull
./tools/migrate.sh                                  # idempotent; a no-op if nothing is new
docker compose build app && docker compose up -d app
```

Migrations never overwrite an email template you have edited. A new default is added with
`ON CONFLICT DO NOTHING`, so your version wins.

---

## Notes on the design

- **The requester's words are immutable.** The update endpoint does not accept `subject` or
  `body` as inputs at all, so no request can change them.
- **Internal notes, costs and per-technician time are filtered server-side.** A requester's
  API response does not contain the keys, so no frontend mistake can leak them.
- **Secrets never reach the browser.** The admin API returns `client_secret_set: true`, never
  the value. Leaving a secret field blank keeps the stored one.
- **Nothing sends mail inline.** Every notification is queued and drained by a worker, so a
  slow or dead SMTP server cannot make submitting a ticket hang or fail.
- **The app connects to Postgres as a least-privilege role** with DML only — no CREATE, DROP
  or ALTER. `tools/migrate.sh` uses the superuser; the app never does.
- **Live updates use Server-Sent Events**, which works through any ordinary HTTP proxy with
  no upgrade configuration. The connection registry is per-process, so running more than one
  app replica needs Postgres LISTEN/NOTIFY first.

## Themes

Six: system (follows the OS), light, dark, ocean, forest, and a high-contrast mode. Each is
a block of CSS custom properties in `app/public/app.css` — adding one means adding colours,
not touching any component rule.

## Licence

MIT.
