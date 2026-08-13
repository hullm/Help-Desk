-- Help desk schema, initial version.
--
-- Run by tools/migrate.sh as the superuser. Idempotent: every object is IF NOT EXISTS or
-- ON CONFLICT DO NOTHING, so re-running it on a populated database is a no-op and safe.
--
-- Conventions used throughout:
--   * Lookup tables the admin console manages (sites, categories, priorities) carry
--     sort_order + is_active. Rows are DISABLED rather than deleted once tickets reference
--     them; the foreign keys are ON DELETE RESTRICT so the database enforces that, and the
--     API turns the resulting error into "disable it instead".
--   * Money is numeric(12,2), never float.
--   * Every timestamp is timestamptz. The app never stores a naive local time.

BEGIN;

-- ---------------------------------------------------------------------------
-- Settings: runtime configuration the admin console edits.
--
-- SMTP credentials and the OAuth client secrets live here rather than in .env,
-- because the bootstrap admin has to sign in to enter them in the first place —
-- a chicken-and-egg the environment file cannot solve. Secret values are stored
-- as-is; the API never sends them back to the browser (see routes/admin.mjs).
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS settings (
  key         text PRIMARY KEY,
  value       jsonb NOT NULL,
  updated_at  timestamptz NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------
-- Users
--
-- is_tech and is_admin are independent flags, not a single role column: the spec
-- calls for "techs and/or admins", and an admin who is not on the tech rota is a
-- real case (an office manager who configures sites but is never auto-assigned).
-- Admin implies every tech permission in the API regardless of is_tech; is_tech
-- controls whether they appear in assignment dropdowns and the auto-assign pool.
--
-- password_hash is nullable. Google/Microsoft accounts never have one, and the
-- login route refuses a password attempt against a NULL hash rather than falling
-- through to a comparison that could succeed on an empty string.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS users (
  id             bigserial PRIMARY KEY,
  email          text NOT NULL UNIQUE,          -- always stored lowercased by the app
  name           text NOT NULL DEFAULT '',
  password_hash  text,                          -- scrypt; NULL for federated-only accounts
  google_sub     text UNIQUE,                   -- OIDC subject claim, stable per account
  microsoft_sub  text UNIQUE,
  is_tech        boolean NOT NULL DEFAULT false,
  is_admin       boolean NOT NULL DEFAULT false,
  is_active      boolean NOT NULL DEFAULT true,
  theme          text NOT NULL DEFAULT 'system',
  avatar_path    text,                          -- relative to the uploads volume
  -- Remembered from the last ticket this person filed, to prefill the new-ticket form.
  -- Convenience only; each ticket stores its own copy of these values.
  last_site_id   bigint,
  last_room      text,
  last_phone     text,
  created_at     timestamptz NOT NULL DEFAULT now(),
  last_login_at  timestamptz
);

CREATE INDEX IF NOT EXISTS users_tech_idx  ON users (is_tech)  WHERE is_tech;
CREATE INDEX IF NOT EXISTS users_admin_idx ON users (is_admin) WHERE is_admin;

-- ---------------------------------------------------------------------------
-- Sessions: server-side, so an admin disabling an account ends its sessions on the
-- next request rather than whenever a self-contained cookie happens to expire.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS sessions (
  id          text PRIMARY KEY,                 -- 32 random bytes, base64url
  user_id     bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at  timestamptz NOT NULL DEFAULT now(),
  expires_at  timestamptz NOT NULL,
  user_agent  text,
  ip          text
);

CREATE INDEX IF NOT EXISTS sessions_user_idx    ON sessions (user_id);
CREATE INDEX IF NOT EXISTS sessions_expires_idx ON sessions (expires_at);

-- ---------------------------------------------------------------------------
-- Admin-managed lookups
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS sites (
  id          bigserial PRIMARY KEY,
  name        text NOT NULL UNIQUE,
  address     text NOT NULL DEFAULT '',
  sort_order  integer NOT NULL DEFAULT 0,
  is_active   boolean NOT NULL DEFAULT true,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS categories (
  id          bigserial PRIMARY KEY,
  name        text NOT NULL UNIQUE,
  sort_order  integer NOT NULL DEFAULT 0,
  is_active   boolean NOT NULL DEFAULT true,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS priorities (
  id          bigserial PRIMARY KEY,
  name        text NOT NULL UNIQUE,
  -- Drives the colour of the priority pill in the UI. Hex, validated by the API.
  color       text NOT NULL DEFAULT '#6b7280',
  -- Lower sorts first AND ranks more urgent, so ORDER BY priority sort_order puts the
  -- fire at the top of the tech queue without a second "severity" column to keep in step.
  sort_order  integer NOT NULL DEFAULT 0,
  is_active   boolean NOT NULL DEFAULT true,
  is_default  boolean NOT NULL DEFAULT false,
  created_at  timestamptz NOT NULL DEFAULT now()
);

-- At most one default priority. A partial unique index is the only way to say this in
-- Postgres; without it two rows can both be default and the new-ticket form silently
-- picks whichever the planner returned first.
CREATE UNIQUE INDEX IF NOT EXISTS priorities_one_default_idx
  ON priorities (is_default) WHERE is_default;

-- Now that sites exists, point the user's remembered site at it. Done as a separate
-- statement because users is created first (sites has no dependency on users).
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'users_last_site_fk'
  ) THEN
    ALTER TABLE users ADD CONSTRAINT users_last_site_fk
      FOREIGN KEY (last_site_id) REFERENCES sites(id) ON DELETE SET NULL;
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- Tech coverage: which techs are responsible for which sites.
--
-- This is what drives automatic assignment. A ticket filed at a site with covering
-- techs goes to whichever of them currently holds the fewest open tickets; a ticket
-- at an uncovered site lands unassigned in the queue.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS tech_sites (
  tech_id  bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  site_id  bigint NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
  PRIMARY KEY (tech_id, site_id)
);

CREATE INDEX IF NOT EXISTS tech_sites_site_idx ON tech_sites (site_id);

-- ---------------------------------------------------------------------------
-- Tickets
--
-- site/room/phone are copied onto the ticket rather than read through the requester,
-- because they describe where the problem is, not where the person usually sits. A
-- teacher filing from home about a lab machine must be able to say so.
--
-- The ON DELETE RESTRICT on the three lookups is deliberate; see the header note.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS tickets (
  id            bigserial PRIMARY KEY,
  number        integer NOT NULL UNIQUE,        -- human-facing, allocated from a sequence
  requester_id  bigint NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  site_id       bigint     REFERENCES sites(id)      ON DELETE RESTRICT,
  room          text NOT NULL DEFAULT '',
  phone         text NOT NULL DEFAULT '',
  category_id   bigint     REFERENCES categories(id) ON DELETE RESTRICT,
  priority_id   bigint     REFERENCES priorities(id) ON DELETE RESTRICT,
  subject       text NOT NULL,
  -- The requester's original description. The API never issues an UPDATE touching this
  -- column for a tech; the ticket-edit route does not accept it as an input at all.
  body          text NOT NULL,
  status        text NOT NULL DEFAULT 'open'
                  CHECK (status IN ('open','in_progress','waiting','resolved','closed')),
  assigned_to   bigint     REFERENCES users(id) ON DELETE SET NULL,
  -- Tech-authored resolution. Shown to the requester.
  solution      text NOT NULL DEFAULT '',
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  resolved_at   timestamptz,
  closed_at     timestamptz
);

CREATE SEQUENCE IF NOT EXISTS ticket_number_seq AS integer START 1001;
ALTER TABLE tickets ALTER COLUMN number SET DEFAULT nextval('ticket_number_seq');

CREATE INDEX IF NOT EXISTS tickets_requester_idx ON tickets (requester_id, created_at DESC);
CREATE INDEX IF NOT EXISTS tickets_assigned_idx  ON tickets (assigned_to, status);
CREATE INDEX IF NOT EXISTS tickets_site_idx      ON tickets (site_id, status);
CREATE INDEX IF NOT EXISTS tickets_status_idx    ON tickets (status, created_at DESC);
-- Backs the free-text box above the tech queue. Covers the fields a tech actually types
-- into it: the summary, the description, and the room.
CREATE INDEX IF NOT EXISTS tickets_search_idx ON tickets
  USING gin (to_tsvector('english', subject || ' ' || body || ' ' || room));

-- ---------------------------------------------------------------------------
-- Internal notes. Never exposed on any requester-facing route.
--
-- An append-only log rather than one text column on tickets: a ticket can pass between
-- techs, and "who observed this, and when" is exactly what the next tech needs. The UI
-- still presents a single box to type into, so it reads the way the spec asked.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS ticket_notes (
  id          bigserial PRIMARY KEY,
  ticket_id   bigint NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  author_id   bigint     REFERENCES users(id) ON DELETE SET NULL,
  body        text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ticket_notes_ticket_idx ON ticket_notes (ticket_id, created_at);

-- ---------------------------------------------------------------------------
-- Worked time, recorded per tech.
--
-- tech_id is captured on the entry rather than read from tickets.assigned_to, which is
-- the whole point: reassigning a ticket must not move the hours the previous tech spent
-- on it. Totals are summed per tech and overall for the ticket.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS ticket_time (
  id          bigserial PRIMARY KEY,
  ticket_id   bigint NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  tech_id     bigint     REFERENCES users(id) ON DELETE SET NULL,
  minutes     integer NOT NULL CHECK (minutes > 0),
  note        text NOT NULL DEFAULT '',
  worked_on   date NOT NULL DEFAULT CURRENT_DATE,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ticket_time_ticket_idx ON ticket_time (ticket_id);
CREATE INDEX IF NOT EXISTS ticket_time_tech_idx   ON ticket_time (tech_id);

-- ---------------------------------------------------------------------------
-- Optional costs. line_total is generated, so the stored total can never drift from
-- the quantity and unit price that produced it.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS ticket_costs (
  id           bigserial PRIMARY KEY,
  ticket_id    bigint NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  description  text NOT NULL,
  quantity     numeric(12,3) NOT NULL DEFAULT 1 CHECK (quantity > 0),
  unit_amount  numeric(12,2) NOT NULL DEFAULT 0,
  line_total   numeric(12,2) GENERATED ALWAYS AS (round(quantity * unit_amount, 2)) STORED,
  created_by   bigint     REFERENCES users(id) ON DELETE SET NULL,
  created_at   timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ticket_costs_ticket_idx ON ticket_costs (ticket_id);

-- ---------------------------------------------------------------------------
-- Ticket timeline. Status changes, assignment handoffs, time and cost entries.
-- Requester-visible entries are flagged; internal ones are filtered out for them.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS ticket_events (
  id          bigserial PRIMARY KEY,
  ticket_id   bigint NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  actor_id    bigint     REFERENCES users(id) ON DELETE SET NULL,
  kind        text NOT NULL,                    -- created | status | assigned | time | cost | solution
  detail      jsonb NOT NULL DEFAULT '{}'::jsonb,
  is_public   boolean NOT NULL DEFAULT false,   -- visible to the requester
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ticket_events_ticket_idx ON ticket_events (ticket_id, created_at);

-- ---------------------------------------------------------------------------
-- Chat, one thread per ticket.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS chat_messages (
  id          bigserial PRIMARY KEY,
  ticket_id   bigint NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  sender_id   bigint     REFERENCES users(id) ON DELETE SET NULL,
  body        text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS chat_messages_ticket_idx ON chat_messages (ticket_id, id);

-- Who currently has this ticket's chat window OPEN. The browser heartbeats every 20s
-- while the window is visible; "present" means last_seen_at is within the grace period
-- defined in lib/notify.mjs. This is the single input to the "don't email someone who is
-- already reading it" rule — the entire reason the table exists.
CREATE TABLE IF NOT EXISTS chat_presence (
  ticket_id     bigint NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  user_id       bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  last_seen_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (ticket_id, user_id)
);

CREATE INDEX IF NOT EXISTS chat_presence_seen_idx ON chat_presence (last_seen_at);

-- High-water mark per person per thread; drives the unread dot on every chat icon.
CREATE TABLE IF NOT EXISTS chat_reads (
  ticket_id            bigint NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  user_id              bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  last_read_message_id bigint NOT NULL DEFAULT 0,
  updated_at           timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (ticket_id, user_id)
);

-- ---------------------------------------------------------------------------
-- Email templates, editable from the admin console.
--
-- body_html and body_text are both stored so the sender can post a proper multipart
-- message; a text/plain part is what keeps these out of spam folders. Placeholders are
-- {{name}} style and substituted in lib/templates.mjs, which HTML-escapes every value
-- on the way into body_html.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS email_templates (
  key         text PRIMARY KEY,
  name        text NOT NULL,
  description text NOT NULL DEFAULT '',
  subject     text NOT NULL,
  body_html   text NOT NULL,
  body_text   text NOT NULL,
  variables   text[] NOT NULL DEFAULT '{}',     -- documented placeholders, shown in the editor
  is_enabled  boolean NOT NULL DEFAULT true,
  updated_at  timestamptz NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------
-- Outgoing mail queue.
--
-- Chat alerts are queued with send_after in the FUTURE (see lib/notify.mjs). If the
-- recipient opens the thread before then, the row is cancelled and no mail goes out.
-- That is what stops a live back-and-forth generating one email per message while
-- still alerting someone who has genuinely walked away.
--
-- dedupe_key collapses repeat alerts for the same thread and person: a pending row is
-- reused rather than stacked, so ten messages while they are away still send one email.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS email_outbox (
  id            bigserial PRIMARY KEY,
  to_email      text NOT NULL,
  to_user_id    bigint     REFERENCES users(id) ON DELETE CASCADE,
  ticket_id     bigint     REFERENCES tickets(id) ON DELETE CASCADE,
  template_key  text NOT NULL,
  subject       text NOT NULL,
  body_html     text NOT NULL,
  body_text     text NOT NULL,
  dedupe_key    text,
  send_after    timestamptz NOT NULL DEFAULT now(),
  sent_at       timestamptz,
  cancelled_at  timestamptz,
  attempts      integer NOT NULL DEFAULT 0,
  last_error    text,
  created_at    timestamptz NOT NULL DEFAULT now()
);

-- The worker's query: due, not yet sent, not cancelled.
CREATE INDEX IF NOT EXISTS email_outbox_due_idx ON email_outbox (send_after)
  WHERE sent_at IS NULL AND cancelled_at IS NULL;
-- One pending row per dedupe_key. Makes "reuse the pending alert" an upsert rather than
-- a read-then-write race between two techs replying at the same moment.
CREATE UNIQUE INDEX IF NOT EXISTS email_outbox_pending_dedupe_idx ON email_outbox (dedupe_key)
  WHERE dedupe_key IS NOT NULL AND sent_at IS NULL AND cancelled_at IS NULL;
CREATE INDEX IF NOT EXISTS email_outbox_history_idx ON email_outbox (dedupe_key, sent_at DESC)
  WHERE sent_at IS NOT NULL;

-- ---------------------------------------------------------------------------
-- Audit log for administrative actions.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS audit_log (
  id          bigserial PRIMARY KEY,
  actor_id    bigint     REFERENCES users(id) ON DELETE SET NULL,
  action      text NOT NULL,
  entity      text NOT NULL DEFAULT '',
  entity_id   text NOT NULL DEFAULT '',
  detail      jsonb NOT NULL DEFAULT '{}'::jsonb,
  ip          text,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS audit_log_created_idx ON audit_log (created_at DESC);

-- ---------------------------------------------------------------------------
-- Seed data. ON CONFLICT DO NOTHING everywhere: re-running never overwrites an
-- admin's later edits.
-- ---------------------------------------------------------------------------
INSERT INTO priorities (name, color, sort_order, is_active, is_default) VALUES
  ('Critical', '#dc2626', 10, true, false),
  ('High',     '#ea580c', 20, true, false),
  ('Normal',   '#2563eb', 30, true, true),
  ('Low',      '#6b7280', 40, true, false)
ON CONFLICT (name) DO NOTHING;

INSERT INTO categories (name, sort_order) VALUES
  ('Hardware',        10),
  ('Software',        20),
  ('Network',         30),
  ('Account / Login', 40),
  ('Printer',         50),
  ('Audio / Visual',  60),
  ('Other',           99)
ON CONFLICT (name) DO NOTHING;

INSERT INTO sites (name, sort_order) VALUES
  ('Main Office', 10)
ON CONFLICT (name) DO NOTHING;

COMMIT;
