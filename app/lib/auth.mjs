// Passwords, sessions, and the role guards every route hangs off.

import crypto from 'node:crypto';
import { one, query } from './db.mjs';
import { forbidden, HttpError } from './async-router.mjs';

const SECRET = process.env.HD_AUTH_SECRET;
if (!SECRET || SECRET.length < 16) {
  // Refuse to boot rather than fall back to a default. A predictable secret means forged
  // session cookies, and a silent default is exactly the sort of thing that survives to
  // production because everything appears to work.
  throw new Error('HD_AUTH_SECRET is missing or too short (need >= 16 chars)');
}

export const COOKIE_NAME = 'hd_session';
const SESSION_DAYS = 30;
// Rewrite the expiry at most once a day. Without the threshold every request writes to
// the sessions table, which turns a read-only page load into a database write.
const REFRESH_AFTER_MS = 24 * 60 * 60 * 1000;

// ---------------------------------------------------------------------------
// Passwords — scrypt from node:crypto, no bcrypt dependency.
// ---------------------------------------------------------------------------

// N=16384 is the node default and costs ~50-100ms here. Stored alongside each hash so a
// future increase can be applied to new passwords without invalidating existing ones.
const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 32 };

export function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(password, salt, SCRYPT.keylen, {
    N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p,
    // scrypt needs roughly 128*N*r bytes; the default 32MB cap rejects N=16384 outright.
    maxmem: 256 * 1024 * 1024,
  });
  return ['scrypt', SCRYPT.N, SCRYPT.r, SCRYPT.p,
    salt.toString('base64'), hash.toString('base64')].join('$');
}

export function verifyPassword(password, stored) {
  // A federated-only account has no hash. Returning false here is what stops an empty
  // password from being compared against an empty string somewhere downstream.
  if (!stored || typeof stored !== 'string') return false;

  const parts = stored.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;

  const [, N, r, p, saltB64, hashB64] = parts;
  const salt = Buffer.from(saltB64, 'base64');
  const expected = Buffer.from(hashB64, 'base64');

  let actual;
  try {
    actual = crypto.scryptSync(password, salt, expected.length, {
      N: Number(N), r: Number(r), p: Number(p), maxmem: 256 * 1024 * 1024,
    });
  } catch {
    return false;
  }
  // Constant-time: a plain === leaks how many leading bytes matched through timing.
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

// ---------------------------------------------------------------------------
// Signed values — the session cookie, and the OAuth state parameter.
// ---------------------------------------------------------------------------

function sign(value) {
  return crypto.createHmac('sha256', SECRET).update(value).digest('base64url');
}

export function signValue(value) {
  return `${value}.${sign(value)}`;
}

/** Returns the payload, or null if the signature does not match. */
export function unsignValue(signed) {
  if (typeof signed !== 'string') return null;
  const idx = signed.lastIndexOf('.');
  if (idx < 1) return null;

  const value = signed.slice(0, idx);
  const mac = signed.slice(idx + 1);
  const expected = sign(value);

  // Compare as buffers of equal length; timingSafeEqual throws on a length mismatch.
  const a = Buffer.from(mac);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  return value;
}

// ---------------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------------

export async function createSession(userId, req) {
  const id = crypto.randomBytes(32).toString('base64url');
  const expires = new Date(Date.now() + SESSION_DAYS * 86400_000);

  await query(
    `INSERT INTO sessions (id, user_id, expires_at, user_agent, ip)
     VALUES ($1, $2, $3, $4, $5)`,
    [id, userId, expires, (req.get('user-agent') || '').slice(0, 300), clientIp(req)],
  );
  await query('UPDATE users SET last_login_at = now() WHERE id = $1', [userId]);
  return { id, expires };
}

export function setSessionCookie(res, session) {
  res.cookie(COOKIE_NAME, signValue(session.id), {
    httpOnly: true,
    // TLS terminates at Traefik, so the app never sees an https:// scheme itself. The
    // cookie is Secure unconditionally because this app is only ever served over HTTPS;
    // deriving it from req.protocol would silently drop the flag behind the proxy.
    secure: true,
    sameSite: 'lax',
    path: '/',
    expires: session.expires,
  });
}

export function clearSessionCookie(res) {
  res.clearCookie(COOKIE_NAME, { httpOnly: true, secure: true, sameSite: 'lax', path: '/' });
}

export async function destroySession(id) {
  await query('DELETE FROM sessions WHERE id = $1', [id]);
}

/**
 * Resolve the session cookie to req.user on every request.
 *
 * Joins users so a disabled account loses access on its very next request — the reason
 * sessions are server-side rather than a self-contained token that stays valid until it
 * expires on its own.
 */
export async function attachUser(req, res, next) {
  req.user = null;
  req.sessionId = null;

  const raw = req.cookies?.[COOKIE_NAME];
  const id = raw ? unsignValue(raw) : null;
  if (!id) return next();

  try {
    const row = await one(
      `SELECT u.id, u.email, u.name, u.is_tech, u.is_admin, u.is_active, u.theme,
              u.avatar_path, u.last_site_id, u.last_room, u.last_phone,
              (u.password_hash IS NOT NULL) AS has_password,
              s.expires_at
         FROM sessions s
         JOIN users u ON u.id = s.user_id
        WHERE s.id = $1 AND s.expires_at > now()`,
      [id],
    );

    if (!row) {
      clearSessionCookie(res);
      return next();
    }
    if (!row.is_active) {
      // Disabled between requests: end the session rather than leaving it to expire.
      await destroySession(id);
      clearSessionCookie(res);
      return next();
    }

    req.sessionId = id;
    req.user = {
      id: Number(row.id),
      email: row.email,
      name: row.name,
      is_tech: row.is_tech,
      is_admin: row.is_admin,
      // Admin is a superset of tech everywhere in the API. is_tech alone controls the
      // assignment pool; `staff` controls what the UI and the guards below permit.
      staff: row.is_tech || row.is_admin,
      theme: row.theme,
      avatar_path: row.avatar_path,
      has_password: row.has_password,
      last_site_id: row.last_site_id ? Number(row.last_site_id) : null,
      last_room: row.last_room,
      last_phone: row.last_phone,
    };

    const remaining = new Date(row.expires_at).getTime() - Date.now();
    if (remaining < (SESSION_DAYS * 86400_000) - REFRESH_AFTER_MS) {
      const expires = new Date(Date.now() + SESSION_DAYS * 86400_000);
      await query('UPDATE sessions SET expires_at = $1 WHERE id = $2', [expires, id]);
      setSessionCookie(res, { id, expires });
    }
  } catch (err) {
    // A database blip must not log everyone out; treat it as anonymous for this request.
    console.error('[auth] session lookup failed:', err.message);
  }
  next();
}

// ---------------------------------------------------------------------------
// Guards
// ---------------------------------------------------------------------------

export function requireUser(req, res, next) {
  if (!req.user) return next(new HttpError(401, 'Sign in required'));
  next();
}

export function requireStaff(req, res, next) {
  if (!req.user) return next(new HttpError(401, 'Sign in required'));
  if (!req.user.staff) return next(forbidden('Technician access required'));
  next();
}

export function requireAdmin(req, res, next) {
  if (!req.user) return next(new HttpError(401, 'Sign in required'));
  if (!req.user.is_admin) return next(forbidden('Administrator access required'));
  next();
}

/**
 * Reject cross-origin state-changing requests.
 *
 * SameSite=Lax already stops a form on another site from sending the session cookie with
 * a POST, so this is the second layer rather than the only one. It matters for older
 * browsers and for any future route that has to relax SameSite.
 */
export function sameOrigin(req, res, next) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();

  const origin = req.get('origin');
  if (!origin) return next();   // non-browser client (curl, the healthcheck)

  let host;
  try { host = new URL(origin).host; } catch { return next(forbidden('Bad origin')); }

  const expected = new URL(process.env.HD_ORIGIN).host;
  if (host !== expected) return next(forbidden('Cross-origin request refused'));
  next();
}

export function clientIp(req) {
  // Traefik sets this; it is the only proxy in front of the app, and Express is
  // configured with `trust proxy` so req.ip already reflects it.
  return (req.ip || '').replace(/^::ffff:/, '').slice(0, 45);
}

// ---------------------------------------------------------------------------
// Bootstrap
// ---------------------------------------------------------------------------

/**
 * Create the first admin, but only into an empty users table.
 *
 * This is the account used to sign in and configure OAuth and mail, which cannot be
 * configured before someone can sign in. Once a real admin exists via Google or
 * Microsoft, disable it from the admin console — the console warns while it is enabled.
 *
 * Guarded on the table being EMPTY rather than on the address being absent, so deleting
 * the account does not cause the next restart to recreate it.
 */
export async function ensureBootstrapAdmin() {
  const email = (process.env.HD_BOOTSTRAP_ADMIN_EMAIL || '').trim().toLowerCase();
  const password = process.env.HD_BOOTSTRAP_ADMIN_PASSWORD || '';
  if (!email || !password) return;

  const { rows } = await query('SELECT count(*)::int AS n FROM users');
  if (rows[0].n > 0) return;

  await query(
    `INSERT INTO users (email, name, password_hash, is_tech, is_admin, is_active)
     VALUES ($1, $2, $3, true, true, true)
     ON CONFLICT (email) DO NOTHING`,
    [email, 'Administrator', hashPassword(password)],
  );
  console.log(`[auth] bootstrap admin created: ${email} — disable it once real admins exist`);
}

/** Delete expired sessions. Called on a timer from server.mjs. */
export async function pruneSessions() {
  const { rowCount } = await query('DELETE FROM sessions WHERE expires_at < now()');
  if (rowCount) console.log(`[auth] pruned ${rowCount} expired session(s)`);
}
