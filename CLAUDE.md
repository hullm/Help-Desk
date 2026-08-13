# helpdesk

## What this is

`sshd.gotohull.com` — a help desk. Users raise tickets, technicians work them, and every
ticket carries a chat thread. Two services: a locally built Node 22 app and its own
`postgres:18.4`.

**This project is NOT part of the `/opt/docker-compose` monorepo.** It is its own git
repository published to GitHub so someone else can deploy it. The parent `.gitignore`
excludes `helpdesk/` entirely for that reason — the same arrangement `oakforest/app/` uses,
except the whole directory is excluded here rather than just the application, because a
person cloning it needs the compose file too.

The practical consequence: **nothing in here may reference a sibling stack or a path on
this host.** No `../traefik`, no `/opt/docker-compose/...`. The only external dependency is
the `proxy` network, which is named in `.env` and documented below.

## Ports

| Host | Container | Purpose | Exposed to |
|---|---|---|---|
| *(none)* | app 8080 | web UI + API | Traefik, over the `proxy` network |
| *(none)* | db 5432 | Postgres | the app only, over `internal` |

Nothing is published to the host. The database is not on `proxy` at all, so Traefik cannot
reach it even by accident. Get a psql prompt with:

```bash
docker exec -it helpdesk-db psql -U helpdesk_admin -d helpdesk
```

## Volumes

| Path | Contents | Disposable? |
|---|---|---|
| ./data/db | Postgres data directory | **NO — every ticket, account and message** |
| ./data/uploads | user avatars | **NO** — photographs of real people; not reproducible |

`./data/db` is owned by uid 999 (the image's postgres user) and needs sudo to inspect from
the host. That is correct for a database.

The db mount is the **parent** of PGDATA, not PGDATA itself: Postgres 18 lives at
`/var/lib/postgresql/18/docker`, and mounting the parent leaves a future major version
somewhere to put its own directory.

Uploads are separate from the database on purpose, so restoring a database dump never has
to reason about files on disk.

## Dependencies

- `proxy` network (external) — must exist first: `docker network create proxy`.
- Traefik, for TLS and routing. The wildcard `*.gotohull.com` certificate already covers
  this hostname, so **no certificate work was needed and none is needed to move it.**
- Cloudflare tunnel ingress + DNS, added with the monorepo's
  `www/tools/add-tunnel-hostname.sh` on 2026-08-13. That script lives outside this repo by
  design; a deployment elsewhere just needs the hostname pointed at Traefik somehow.
- **Startup order on a fresh deployment**: `db` healthy → `tools/migrate.sh` → `app`. The
  app connects as a role the migration script creates, so it cannot start before migrations
  have run. `depends_on` cannot express this — it waits for the database's health, not for
  its schema.

## Secrets

Required in `.env` (see `.env.example`):

| Key | What it is | Where it came from |
|---|---|---|
| DB_PASSWORD | Postgres superuser | generated locally |
| APP_DB_PASSWORD | the app's least-privilege role | generated locally |
| AUTH_SECRET | signs session cookies and the OAuth state | generated locally |
| BOOTSTRAP_ADMIN_EMAIL / _PASSWORD | first admin, setup only | chosen |

**SMTP credentials and the Google/Microsoft OAuth client secrets are deliberately NOT in
`.env`.** They are configured from the admin console and stored in the `settings` table,
because you must be able to sign in before you can enter them — a chicken-and-egg the
environment file cannot solve. The API masks them on the way out: it returns
`client_secret_set: true`, never the value, so an admin's browser never holds the mail
password.

`chmod 600 .env`.

## Roles

`is_tech` and `is_admin` are independent flags, not one role column.

- **admin implies every technician permission** in the API. `is_tech` alone controls whether
  someone appears in assignment dropdowns and the auto-assign pool.
- An admin who is not a tech is a real case (someone who configures sites but is never
  assigned tickets), which is why they are separate.

## The things that are easy to get wrong

### The chat email rule

The requirement was: email someone that a chat message is waiting, but **not** while they
are sat in the chat window. All of it lives in `app/lib/notify.mjs`, in three parts:

1. **Presence.** The browser POSTs `/api/chat/:id/presence` every 20s while the thread is
   open and the tab is visible. Anyone seen within `presence_grace_seconds` (default 60) is
   reading it now, so nothing is queued.
2. **A delay.** Otherwise the alert is queued with `send_after` set `alert_delay_seconds`
   (default 45) in the future. Opening the thread inside that window cancels the row.
3. **A cooldown.** After an alert has been sent, no further alert for that thread reaches
   that person for `alert_cooldown_minutes` (default 15).

All three are adjustable under **Admin → Chat alerts**. **Setting the delay to 0 defeats the
whole design** — every message would then email immediately, which is exactly what the
system exists to avoid.

The unique partial index `email_outbox_pending_dedupe_idx` does the deduplication in the
database, so two techs replying at the same instant cannot both queue an alert.

Nothing sends mail inline. Every notification is a row in `email_outbox` drained by a
worker, so a dead SMTP server can never make "create ticket" hang or fail.

### "Cancelled" in the mail queue is usually success

Admin → Diagnostics shows cancelled messages. For a chat alert that almost always means the
recipient opened the conversation before it came due. It is the system working.

### The requester's text is immutable by omission

`PATCH /api/tickets/:id` does not accept `subject` or `body` as inputs at all. There is no
flag to bypass and no UI attribute doing the work — a hand-made request cannot alter them
either. If a future change adds an edit path, that guarantee goes with it.

### Internal notes are filtered server-side

`ticket_notes`, `ticket_costs` and per-tech `ticket_time` are only ever attached to the
response when `req.user.staff` is true. A requester's payload does not contain the keys at
all, so no client-side mistake can leak them.

### Deleting a site or category is refused, not cascaded

The three lookup tables are referenced `ON DELETE RESTRICT`. Deleting one that tickets use
raises 23503, which `routes/admin.mjs` turns into "disable it instead". Disabling stops it
appearing on new tickets while old ones keep working. Same for deleting a person who has
raised tickets.

### SSE is per-process

`app/lib/events.mjs` holds connections in a module-level Map. Correct for one container.
**Running more than one app replica would silently deliver live updates to only whichever
replica holds the socket** — that needs Postgres LISTEN/NOTIFY before scaling out. Email
alerts and unread badges would still be right; only the instant push would be patchy.

### Settings are cached for 10 seconds

`app/lib/settings.mjs` caches each group. Writes clear it immediately, so the admin console
is instant — but a change made directly in the database takes up to 10s to be noticed.

### `.env` is sourced by bash

`tools/migrate.sh` does `source .env`, so any value containing a space must be quoted.
`SITE_NAME=Help Desk` fails with `Desk: command not found`; `SITE_NAME="Help Desk"` is
correct. Compose itself is happy either way, which is what makes this bite only at
migration time.

## Bootstrap admin

`tools/migrate.sh` does not create it — the app does, on first boot, from
`HD_BOOTSTRAP_ADMIN_EMAIL`/`_PASSWORD`. The password must be scrypt-hashed by the same code
that later verifies it, and that code is JavaScript.

It is created **only into an empty users table**, guarded on the table being empty rather
than on the address being absent, so deleting the account does not make the next restart
recreate it.

It exists to configure OAuth and mail. Once a real admin can sign in with Google or
Microsoft, disable it under Admin → People. The console shows a warning until you do.

## Routine operations

```bash
# apply a new migration (safe to re-run; every migration is idempotent)
./tools/migrate.sh

# deploy a code change
docker compose build app && docker compose up -d app

# watch the mail queue
docker exec helpdesk-db psql -U helpdesk_admin -d helpdesk \
  -c "SELECT to_email, template_key, send_after, sent_at, cancelled_at, last_error
        FROM email_outbox ORDER BY created_at DESC LIMIT 20;"
```

Asset URLs are stamped with a content hash at image build time (see `app/Dockerfile`).
Without it Cloudflare's edge serves yesterday's JavaScript against today's HTML — a real
failure on this host before, and the reason the `sed` in the Dockerfile is not optional.

## Backup / restore

Two things, and both are needed:

```bash
# backup
docker exec helpdesk-db pg_dump -U helpdesk_admin -Fc helpdesk > helpdesk-$(date +%F).dump
tar czf helpdesk-uploads-$(date +%F).tar.gz -C data uploads

# restore, into a running empty stack
docker exec -i helpdesk-db pg_restore -U helpdesk_admin -d helpdesk --clean --if-exists \
  < helpdesk-YYYY-MM-DD.dump
tar xzf helpdesk-uploads-YYYY-MM-DD.tar.gz -C data
```

A database restore without the uploads leaves every avatar a broken image; the paths are in
`users.avatar_path` and the files are not reproducible.

## Known gaps

- **No file attachments on tickets.** Only avatars are uploaded. Adding attachments means a
  new table and a second upload path — the avatar route is deliberately narrow (data URL,
  magic-byte checked, 300kB cap) and is not a general uploader.
- **No SLA timers or escalation.** Priority is a label and a sort order, nothing acts on it.
- **No split-horizon DNS entry.** Where the deployment sits behind a tunnel or an external
  proxy, LAN clients resolve the public name and hairpin out and back instead of going
  direct. It works; it is just a longer path. Adding an internal DNS override for the
  hostname pointing at the Docker host fixes it. Not done here.
