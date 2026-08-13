// Runtime configuration: SMTP, the OAuth client credentials, chat alert timing.
//
// These live in the database rather than the environment because you have to sign in to
// enter them, and the account you sign in with is created before any of them exist. A
// container rebuild to change a mail password would also be absurd.
//
// Every read goes through a short-lived cache. The values are consulted on nearly every
// request (site name in the header, chat timings on each message) and they change perhaps
// twice in a deployment's life, so a 10-second TTL costs nothing and removes the query.
// Writes clear the cache immediately, so an admin's save takes effect on the next request
// rather than up to 10 seconds later.

import { one, query } from './db.mjs';

const TTL_MS = 10_000;
const cache = new Map(); // key -> { value, expires }

/**
 * Defaults for every group. A missing row reads as these, so a fresh database needs no
 * seed and an added key needs no migration — it simply appears with its default.
 *
 * `secret: [...]` lists the fields that must never leave the server. maskSecrets() below
 * replaces them with a boolean "is it set", which is all the admin UI needs to render.
 */
export const SCHEMA = {
  general: {
    defaults: {
      // Overrides HD_SITE_NAME from the environment once an admin sets it.
      site_name: '',
      // Whether the email/password form appears on the sign-in page. Leave on until an
      // OAuth provider is working, or nobody can get in.
      allow_local_login: true,
      // Create an account automatically the first time someone signs in with Google or
      // Microsoft. Off means an admin has to add the address first — appropriate if the
      // provider's tenant is broader than the people who should have a help desk account.
      auto_create_users: true,
    },
    secret: [],
  },
  smtp: {
    defaults: {
      enabled: false,
      host: '',
      port: 587,
      // false = STARTTLS on 587 (the usual choice); true = implicit TLS on 465.
      secure: false,
      user: '',
      pass: '',
      from_email: '',
      from_name: '',
      reply_to: '',
      // Skip certificate verification. Only for an internal relay with a self-signed
      // cert; it makes the connection interceptable, so it is off and stays off unless
      // someone deliberately turns it on.
      allow_self_signed: false,
    },
    secret: ['pass'],
  },
  oauth_google: {
    defaults: {
      enabled: false,
      client_id: '',
      client_secret: '',
      // Empty = any Google account. Otherwise a list of email domains permitted to sign
      // in, which is what stops the whole internet reaching a public help desk.
      allowed_domains: [],
    },
    secret: ['client_secret'],
  },
  oauth_microsoft: {
    defaults: {
      enabled: false,
      client_id: '',
      client_secret: '',
      // 'common' accepts any Microsoft account, work or personal. A directory (tenant)
      // GUID restricts sign-in to one organisation, which is normally what you want.
      tenant: 'common',
      allowed_domains: [],
    },
    secret: ['client_secret'],
  },
  chat: {
    defaults: {
      // How long a chat alert waits before being sent. The recipient opening the thread
      // inside this window cancels it. This is the knob that makes a live conversation
      // silent: set it to 0 and every message emails, which is what the spec forbids.
      alert_delay_seconds: 45,
      // Once an alert HAS gone out for a thread, stay quiet this long no matter how many
      // more messages arrive. Prevents an away recipient collecting a mailbox full.
      alert_cooldown_minutes: 15,
      // A heartbeat newer than this counts as "in the chat window". Must comfortably
      // exceed the client's 20s heartbeat or a live reader is treated as absent.
      presence_grace_seconds: 60,
    },
    secret: [],
  },
};

/** Full settings group, defaults merged under whatever is stored. */
export async function getSettings(group) {
  const spec = SCHEMA[group];
  if (!spec) throw new Error(`unknown settings group: ${group}`);

  const hit = cache.get(group);
  if (hit && hit.expires > Date.now()) return hit.value;

  const row = await one('SELECT value FROM settings WHERE key = $1', [group]);
  const value = { ...spec.defaults, ...(row?.value ?? {}) };
  cache.set(group, { value, expires: Date.now() + TTL_MS });
  return value;
}

/**
 * Merge a patch into a group.
 *
 * A secret field is only overwritten when the caller sends a non-empty string. The admin
 * UI renders secrets as empty boxes (it never receives the real value), so submitting the
 * form without retyping the password must not erase the stored one.
 */
export async function saveSettings(group, patch) {
  const spec = SCHEMA[group];
  if (!spec) throw new Error(`unknown settings group: ${group}`);

  const current = await getSettings(group);
  const next = { ...current };

  for (const [key, value] of Object.entries(patch)) {
    if (!(key in spec.defaults)) continue;           // ignore unknown keys silently
    if (spec.secret.includes(key) && (value === '' || value == null)) continue;
    next[key] = value;
  }

  await query(
    `INSERT INTO settings (key, value, updated_at) VALUES ($1, $2, now())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
    [group, JSON.stringify(next)],
  );
  cache.delete(group);
  return next;
}

/**
 * Replace every secret field with `<field>_set: boolean`, dropping the value.
 *
 * Applied to everything the admin API returns. The alternative — sending the real secret
 * so the form can round-trip it — puts an SMTP password and an OAuth client secret into
 * the DOM of any admin's browser and into any proxy that logs response bodies.
 */
export function maskSecrets(group, value) {
  const spec = SCHEMA[group];
  const out = { ...value };
  for (const field of spec.secret) {
    out[`${field}_set`] = Boolean(out[field]);
    delete out[field];
  }
  return out;
}

/** Site name: the admin's override if set, else the environment, else a plain default. */
export async function siteName() {
  const general = await getSettings('general');
  return general.site_name || process.env.HD_SITE_NAME || 'Help Desk';
}

export function clearSettingsCache() {
  cache.clear();
}
