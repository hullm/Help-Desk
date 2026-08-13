// Session bootstrap, lookup lists, and the SSE stream. Mounted at /api.

import { asyncRouter } from '../lib/async-router.mjs';
import { requireUser, requireStaff } from '../lib/auth.mjs';
import { many } from '../lib/db.mjs';
import { getSettings, siteName } from '../lib/settings.mjs';
import { enabledProviders } from '../lib/oauth.mjs';
import { subscribe, connectionCount } from '../lib/events.mjs';
import { unreadSummary } from './chat.mjs';

const router = asyncRouter();

/**
 * Everything the shell needs on first paint: who you are, what the site is called, and —
 * when signed out — which sign-in methods exist.
 *
 * Deliberately answers 200 with `user: null` rather than 401 when anonymous. The login
 * page calls this too, and a 401 there would be noise in the browser console on every
 * visit as well as forcing a second endpoint for the provider list.
 */
router.get('/session', async (req, res) => {
  const general = await getSettings('general');

  const body = {
    site_name: await siteName(),
    user: null,
    providers: [],
    allow_local_login: general.allow_local_login,
  };

  if (req.user) {
    body.user = {
      id: req.user.id,
      email: req.user.email,
      name: req.user.name,
      is_tech: req.user.is_tech,
      is_admin: req.user.is_admin,
      staff: req.user.staff,
      theme: req.user.theme,
      avatar_url: req.user.avatar_path ? `/uploads/${req.user.avatar_path}` : null,
      has_password: req.user.has_password,
      defaults: {
        site_id: req.user.last_site_id,
        room: req.user.last_room || '',
        phone: req.user.last_phone || '',
      },
    };
  } else {
    body.providers = await enabledProviders();
  }

  // Never cached: it carries identity, and a proxy holding it would hand one person's
  // session details to the next.
  res.setHeader('Cache-Control', 'no-store');
  res.json(body);
});

/**
 * The dropdown contents for the ticket form and the tech filters.
 *
 * Inactive rows are included only for staff, and flagged. A tech filtering the queue
 * needs to select a retired site to find last year's tickets; a user filing a new one
 * must not be offered it. The frontend filters on is_active for the create form.
 */
router.get('/lookups', requireUser, async (req, res) => {
  const staff = req.user.staff;
  const activeOnly = staff ? '' : 'WHERE is_active';

  const [sites, categories, priorities] = await Promise.all([
    many(`SELECT id, name, address, sort_order, is_active FROM sites ${activeOnly}
           ORDER BY sort_order, name`),
    many(`SELECT id, name, sort_order, is_active FROM categories ${activeOnly}
           ORDER BY sort_order, name`),
    many(`SELECT id, name, color, sort_order, is_active, is_default FROM priorities ${activeOnly}
           ORDER BY sort_order, name`),
  ]);

  const body = { sites, categories, priorities, techs: [] };

  if (staff) {
    body.techs = await many(
      `SELECT id, name, email FROM users
        WHERE is_active AND (is_tech OR is_admin)
        ORDER BY COALESCE(NULLIF(name,''), email)`,
    );
  }

  res.json(body);
});

/**
 * Live updates: new chat messages, unread counts, ticket changes.
 *
 * One stream per browser tab, keyed by user. See lib/events.mjs for why SSE.
 */
router.get('/stream', requireUser, (req, res) => {
  // Long-lived: Node's default 2-minute socket timeout would otherwise cut the stream and
  // make the browser reconnect every two minutes for no reason.
  req.socket.setTimeout(0);
  req.socket.setNoDelay(true);
  req.socket.setKeepAlive(true);
  subscribe(req, res, req.user.id);
});

/** Unread chat badge state for every thread this person is part of. */
router.get('/unread', requireUser, async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json(await unreadSummary(req.user));
});

/** Operational counters, for a tech checking whether live updates are working. */
router.get('/diag', requireStaff, (_req, res) => {
  res.json({ sse_connections: connectionCount(), uptime_s: Math.round(process.uptime()) });
});

export default router;
