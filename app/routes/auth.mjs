// Sign-in and sign-out. Mounted at /auth.
//
// The OAuth endpoints are browser redirects rather than API calls, which is why they live
// outside the /api prefix — the provider redirects the browser back here directly.

import { asyncRouter, badRequest, HttpError } from '../lib/async-router.mjs';
import {
  clearSessionCookie, clientIp, createSession, destroySession,
  setSessionCookie, verifyPassword,
} from '../lib/auth.mjs';
import { beginAuth, completeAuth, PROVIDERS } from '../lib/oauth.mjs';
import { getSettings } from '../lib/settings.mjs';
import { one, query } from '../lib/db.mjs';

const router = asyncRouter();

// ---------------------------------------------------------------------------
// Local password login throttle.
//
// In-memory, per IP+address. It resets when the container restarts, which is an
// acceptable trade for having no dependency and no table: the purpose is to make online
// guessing impractical, and scrypt already makes each attempt cost ~80ms. Anything
// stronger belongs in front of the app, not inside it.
// ---------------------------------------------------------------------------
const attempts = new Map();   // key -> { count, until }
const MAX_ATTEMPTS = 8;
const LOCKOUT_MS = 15 * 60 * 1000;

function throttleKey(req, email) {
  return `${clientIp(req)}|${email}`;
}

function checkThrottle(key) {
  const entry = attempts.get(key);
  if (!entry) return;
  if (entry.until > Date.now() && entry.count >= MAX_ATTEMPTS) {
    const mins = Math.ceil((entry.until - Date.now()) / 60000);
    throw new HttpError(429, `Too many failed attempts. Try again in ${mins} minute${mins === 1 ? '' : 's'}.`);
  }
  if (entry.until <= Date.now()) attempts.delete(key);
}

function recordFailure(key) {
  const entry = attempts.get(key) ?? { count: 0, until: 0 };
  entry.count += 1;
  entry.until = Date.now() + LOCKOUT_MS;
  attempts.set(key, entry);

  // Unbounded growth is a slow memory leak under a distributed attack. Clearing expired
  // entries whenever the map gets large keeps it bounded without a second timer.
  if (attempts.size > 5000) {
    const now = Date.now();
    for (const [k, v] of attempts) if (v.until <= now) attempts.delete(k);
  }
}

// ---------------------------------------------------------------------------
// Local password sign-in
// ---------------------------------------------------------------------------
router.post('/login', async (req, res) => {
  const general = await getSettings('general');
  if (!general.allow_local_login) {
    throw new HttpError(403, 'Password sign-in is disabled. Use Google or Microsoft.');
  }

  const email = String(req.body?.email || '').trim().toLowerCase();
  const password = String(req.body?.password || '');
  if (!email || !password) throw badRequest('Email and password are required');

  const key = throttleKey(req, email);
  checkThrottle(key);

  const user = await one(
    'SELECT id, password_hash, is_active FROM users WHERE email = $1', [email],
  );

  // One message for every failure mode — unknown address, wrong password, federated-only
  // account. Distinguishing them tells an attacker which addresses have accounts.
  const ok = user && user.is_active && verifyPassword(password, user.password_hash);
  if (!ok) {
    recordFailure(key);
    await new Promise((r) => setTimeout(r, 250));   // blunt the timing signal
    throw new HttpError(401, 'That email address and password do not match.');
  }

  attempts.delete(key);
  const session = await createSession(user.id, req);
  setSessionCookie(res, session);

  await query(
    `INSERT INTO audit_log (actor_id, action, entity, entity_id, ip)
     VALUES ($1, 'sign_in', 'user', $2, $3)`,
    [user.id, String(user.id), clientIp(req)],
  );

  res.json({ ok: true });
});

router.post('/logout', async (req, res) => {
  if (req.sessionId) await destroySession(req.sessionId);
  clearSessionCookie(res);
  res.json({ ok: true });
});

// ---------------------------------------------------------------------------
// OAuth
// ---------------------------------------------------------------------------
router.get('/:provider', async (req, res) => {
  const provider = String(req.params.provider);
  if (!PROVIDERS[provider]) throw badRequest('Unknown sign-in provider');
  await beginAuth(provider, req, res, String(req.query.next || '/'));
});

router.get('/:provider/callback', async (req, res) => {
  const provider = String(req.params.provider);
  if (!PROVIDERS[provider]) throw badRequest('Unknown sign-in provider');

  let result;
  try {
    result = await completeAuth(provider, req, res);
  } catch (err) {
    // This is a browser navigation, not a fetch. Returning JSON here would show the user
    // a wall of it, so send them back to the sign-in page with the reason to display.
    const message = err.status && err.status < 500 ? err.message : 'Sign-in failed. Please try again.';
    if (!err.status || err.status >= 500) console.error(`[auth] ${provider} callback:`, err);
    return res.redirect(`/login.html?error=${encodeURIComponent(message)}`);
  }

  const session = await createSession(result.user, req);
  setSessionCookie(res, session);

  await query(
    `INSERT INTO audit_log (actor_id, action, entity, entity_id, detail, ip)
     VALUES ($1, 'sign_in', 'user', $2, $3, $4)`,
    [result.user, String(result.user), JSON.stringify({ provider }), clientIp(req)],
  );

  res.redirect(result.next || '/');
});

export default router;
