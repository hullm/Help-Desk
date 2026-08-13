// Administration: mail and sign-in settings, people, the lookup lists, email templates.
// Mounted at /api/admin. Every route is behind requireAdmin.

import { asyncRouter, badRequest, HttpError, notFound } from '../lib/async-router.mjs';
import { requireAdmin, hashPassword, clientIp } from '../lib/auth.mjs';
import { many, one, query } from '../lib/db.mjs';
import { getSettings, saveSettings, maskSecrets, SCHEMA, siteName } from '../lib/settings.mjs';
import { resetTransport, sendMail, verifyConnection } from '../lib/mail.mjs';
import { redirectUri } from '../lib/oauth.mjs';
import { render } from '../lib/templates.mjs';

const router = asyncRouter();
router.use(requireAdmin);

async function audit(req, action, entity, entityId, detail = {}) {
  await query(
    `INSERT INTO audit_log (actor_id, action, entity, entity_id, detail, ip)
     VALUES ($1,$2,$3,$4,$5,$6)`,
    [req.user.id, action, entity, String(entityId ?? ''), JSON.stringify(detail), clientIp(req)],
  );
}

/**
 * Postgres 23503 is a foreign key violation — something still references this row.
 *
 * That is the expected outcome of deleting a site or category that tickets point at, and
 * the schema uses ON DELETE RESTRICT precisely so it happens. Turn it into an explanation
 * rather than a 500.
 */
function rethrowInUse(err, what) {
  if (err.code === '23503') {
    throw new HttpError(409,
      `That ${what} is used by existing tickets and cannot be deleted. Disable it instead — it will stop appearing on new tickets but old ones keep working.`);
  }
  if (err.code === '23505') {
    throw new HttpError(409, `A ${what} with that name already exists.`);
  }
  throw err;
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

router.get('/settings', async (_req, res) => {
  const out = {};
  for (const group of Object.keys(SCHEMA)) {
    out[group] = maskSecrets(group, await getSettings(group));
  }
  // The exact strings that must be pasted into the Google and Microsoft consoles. Getting
  // one character wrong here is the single most common reason OAuth setup fails, so the
  // UI shows them rather than asking anyone to construct them by hand.
  out.redirect_uris = {
    google: redirectUri('google'),
    microsoft: redirectUri('microsoft'),
  };
  out.origin = process.env.HD_ORIGIN;
  res.setHeader('Cache-Control', 'no-store');
  res.json(out);
});

router.put('/settings/:group', async (req, res) => {
  const group = String(req.params.group);
  if (!SCHEMA[group]) throw notFound('Unknown settings group');

  const patch = { ...req.body };

  // Normalise the fields where a plausible-looking mistake silently breaks things later.
  if (group === 'smtp') {
    if (patch.port !== undefined) {
      const port = Number(patch.port);
      if (!Number.isInteger(port) || port < 1 || port > 65535) throw badRequest('Invalid SMTP port');
      patch.port = port;
    }
    for (const field of ['host', 'user', 'from_email', 'from_name', 'reply_to']) {
      if (patch[field] !== undefined) patch[field] = String(patch[field]).trim();
    }
  }

  if (group.startsWith('oauth_')) {
    if (patch.allowed_domains !== undefined) {
      // Accept either a comma-separated string from the form or a real array.
      const raw = Array.isArray(patch.allowed_domains)
        ? patch.allowed_domains
        : String(patch.allowed_domains).split(',');
      patch.allowed_domains = raw
        .map((d) => String(d).trim().toLowerCase().replace(/^@/, ''))
        .filter(Boolean);
    }
    for (const field of ['client_id', 'client_secret', 'tenant']) {
      if (patch[field] !== undefined) patch[field] = String(patch[field]).trim();
    }
  }

  if (group === 'chat') {
    for (const [field, min, max] of [
      ['alert_delay_seconds', 0, 3600],
      ['alert_cooldown_minutes', 0, 1440],
      ['presence_grace_seconds', 30, 3600],
    ]) {
      if (patch[field] === undefined) continue;
      const value = Number(patch[field]);
      if (!Number.isFinite(value) || value < min || value > max) {
        throw badRequest(`${field.replace(/_/g, ' ')} must be between ${min} and ${max}`);
      }
      patch[field] = Math.round(value);
    }
  }

  if (group === 'general' && patch.allow_local_login === false) {
    // Refuse to remove the last way in. Turning off password sign-in with no working
    // OAuth provider locks every administrator out permanently.
    const google = await getSettings('oauth_google');
    const microsoft = await getSettings('oauth_microsoft');
    const hasOauth = (google.enabled && google.client_id && google.client_secret)
      || (microsoft.enabled && microsoft.client_id && microsoft.client_secret);
    if (!hasOauth) {
      throw badRequest('Configure and enable Google or Microsoft sign-in before turning off password sign-in — otherwise nobody can sign in.');
    }
  }

  const saved = await saveSettings(group, patch);
  if (group === 'smtp') resetTransport();

  await audit(req, 'settings_update', 'settings', group,
    { fields: Object.keys(patch).filter((k) => !SCHEMA[group].secret.includes(k)) });

  res.json({ settings: maskSecrets(group, saved) });
});

/** Prove SMTP works, end to end, to a real inbox. */
router.post('/settings/smtp/test', async (req, res) => {
  const to = String(req.body?.to || req.user.email).trim();
  if (!to.includes('@')) throw badRequest('Enter a valid address to test with');

  try {
    await verifyConnection();
  } catch (err) {
    throw new HttpError(400, `Could not connect: ${err.message}`);
  }

  const name = await siteName();
  try {
    await sendMail({
      to,
      subject: `${name} — test message`,
      text: `This is a test from ${name}. If you are reading this, outgoing mail is working.`,
      html: `<p>This is a test from <strong>${name}</strong>.</p><p>If you are reading this, outgoing mail is working.</p>`,
    });
  } catch (err) {
    throw new HttpError(400, `Connected, but sending failed: ${err.message}`);
  }

  await audit(req, 'smtp_test', 'settings', 'smtp', { to });
  res.json({ ok: true, sent_to: to });
});

// ---------------------------------------------------------------------------
// People
// ---------------------------------------------------------------------------

router.get('/users', async (req, res) => {
  const search = String(req.query.q || '').trim();
  const params = [];
  let where = '';
  if (search) {
    params.push(`%${search}%`);
    where = 'WHERE u.email ILIKE $1 OR u.name ILIKE $1';
  }

  const users = await many(
    `SELECT u.id, u.email, u.name, u.is_tech, u.is_admin, u.is_active,
            u.created_at, u.last_login_at,
            (u.password_hash IS NOT NULL) AS has_password,
            (u.google_sub IS NOT NULL) AS has_google,
            (u.microsoft_sub IS NOT NULL) AS has_microsoft,
            COALESCE(
              (SELECT json_agg(json_build_object('id', s.id, 'name', s.name) ORDER BY s.sort_order, s.name)
                 FROM tech_sites ts JOIN sites s ON s.id = ts.site_id
                WHERE ts.tech_id = u.id), '[]'::json) AS sites,
            (SELECT count(*)::int FROM tickets t
              WHERE t.assigned_to = u.id AND t.status IN ('open','in_progress','waiting')) AS open_tickets
       FROM users u ${where}
      ORDER BY u.is_admin DESC, u.is_tech DESC, COALESCE(NULLIF(u.name,''), u.email)
      LIMIT 500`,
    params,
  );

  res.setHeader('Cache-Control', 'no-store');
  res.json({ users });
});

router.post('/users', async (req, res) => {
  const email = String(req.body?.email || '').trim().toLowerCase();
  const name = String(req.body?.name || '').trim();
  const password = String(req.body?.password || '');

  if (!email.includes('@')) throw badRequest('Enter a valid email address');
  if (password && password.length < 12) throw badRequest('Password must be at least 12 characters');

  const existing = await one('SELECT id FROM users WHERE email = $1', [email]);
  if (existing) throw new HttpError(409, 'An account with that address already exists');

  const user = await one(
    `INSERT INTO users (email, name, password_hash, is_tech, is_admin, is_active)
     VALUES ($1,$2,$3,$4,$5,true) RETURNING id, email, name, is_tech, is_admin, is_active`,
    [email, name || email.split('@')[0], password ? hashPassword(password) : null,
      Boolean(req.body?.is_tech), Boolean(req.body?.is_admin)],
  );

  await audit(req, 'user_create', 'user', user.id, { email, is_tech: user.is_tech, is_admin: user.is_admin });
  res.status(201).json({ user });
});

router.patch('/users/:id', async (req, res) => {
  const id = Number(req.params.id);
  const target = await one('SELECT id, email, is_admin, is_active FROM users WHERE id = $1', [id]);
  if (!target) throw notFound('User not found');

  const sets = [];
  const params = [];
  const set = (sql, value) => { params.push(value); sets.push(sql.replace('?', `$${params.length}`)); };

  if (req.body?.name !== undefined) set('name = ?', String(req.body.name).trim().slice(0, 200));
  if (req.body?.is_tech !== undefined) set('is_tech = ?', Boolean(req.body.is_tech));

  // Two guards against locking the system open-loop. Both are checked against the
  // database rather than the request, because the UI disabling a checkbox proves nothing.
  if (req.body?.is_admin !== undefined) {
    const nextAdmin = Boolean(req.body.is_admin);
    if (!nextAdmin && target.is_admin) {
      const { rows } = await query(
        'SELECT count(*)::int AS n FROM users WHERE is_admin AND is_active AND id <> $1', [id],
      );
      if (rows[0].n === 0) throw badRequest('This is the last administrator — promote someone else first.');
    }
    set('is_admin = ?', nextAdmin);
  }

  if (req.body?.is_active !== undefined) {
    const nextActive = Boolean(req.body.is_active);
    if (!nextActive) {
      if (Number(id) === Number(req.user.id)) throw badRequest('You cannot disable your own account.');
      const { rows } = await query(
        'SELECT count(*)::int AS n FROM users WHERE is_admin AND is_active AND id <> $1', [id],
      );
      if (target.is_admin && rows[0].n === 0) {
        throw badRequest('This is the last active administrator — promote someone else first.');
      }
    }
    set('is_active = ?', nextActive);
  }

  if (req.body?.password !== undefined) {
    const password = String(req.body.password);
    if (password.length < 12) throw badRequest('Password must be at least 12 characters');
    set('password_hash = ?', hashPassword(password));
  }

  if (!sets.length) throw badRequest('Nothing to change');

  params.push(id);
  await query(`UPDATE users SET ${sets.join(', ')} WHERE id = $${params.length}`, params);

  // Disabling somebody must take effect now, not when their cookie happens to expire.
  if (req.body?.is_active === false) {
    await query('DELETE FROM sessions WHERE user_id = $1', [id]);
  }

  await audit(req, 'user_update', 'user', id, { fields: Object.keys(req.body || {}) });
  res.json({ ok: true });
});

/** Which sites a tech covers — and therefore which tickets land on them automatically. */
router.put('/users/:id/sites', async (req, res) => {
  const id = Number(req.params.id);
  const siteIds = Array.isArray(req.body?.site_ids) ? req.body.site_ids.map(Number).filter(Number.isFinite) : [];

  const target = await one('SELECT id, is_tech, is_admin FROM users WHERE id = $1', [id]);
  if (!target) throw notFound('User not found');
  if (!target.is_tech && !target.is_admin) {
    throw badRequest('Make this person a technician before assigning them to sites.');
  }

  await query('DELETE FROM tech_sites WHERE tech_id = $1', [id]);
  if (siteIds.length) {
    await query(
      `INSERT INTO tech_sites (tech_id, site_id)
       SELECT $1, unnest($2::bigint[]) ON CONFLICT DO NOTHING`,
      [id, siteIds],
    );
  }

  await audit(req, 'user_sites', 'user', id, { site_ids: siteIds });
  res.json({ ok: true });
});

router.delete('/users/:id', async (req, res) => {
  const id = Number(req.params.id);
  if (Number(id) === Number(req.user.id)) throw badRequest('You cannot delete your own account.');

  const target = await one('SELECT id, email, is_admin FROM users WHERE id = $1', [id]);
  if (!target) throw notFound('User not found');

  if (target.is_admin) {
    const { rows } = await query(
      'SELECT count(*)::int AS n FROM users WHERE is_admin AND is_active AND id <> $1', [id],
    );
    if (rows[0].n === 0) throw badRequest('This is the last administrator.');
  }

  try {
    await query('DELETE FROM users WHERE id = $1', [id]);
  } catch (err) {
    if (err.code === '23503') {
      // tickets.requester_id is ON DELETE RESTRICT: deleting the person would take their
      // ticket history with them, or orphan it. Disabling keeps the record intact.
      throw new HttpError(409,
        'That person has raised tickets, so their account cannot be deleted without losing that history. Disable it instead — they will no longer be able to sign in.');
    }
    throw err;
  }

  await audit(req, 'user_delete', 'user', id, { email: target.email });
  res.json({ ok: true });
});

// ---------------------------------------------------------------------------
// Lookups: sites, categories, priorities
//
// One set of handlers over a small table-description map. The three differ only in which
// extra columns they carry, and three near-identical copies of this would drift.
// ---------------------------------------------------------------------------

const LOOKUPS = {
  sites:      { table: 'sites',      label: 'site',     extra: ['address'] },
  categories: { table: 'categories', label: 'category', extra: [] },
  priorities: { table: 'priorities', label: 'priority', extra: ['color'] },
};

function lookupSpec(kind) {
  const spec = LOOKUPS[kind];
  if (!spec) throw notFound('Unknown list');
  return spec;
}

router.get('/lookups/:kind', async (req, res) => {
  const spec = lookupSpec(req.params.kind);
  const extra = spec.extra.length ? `, ${spec.extra.join(', ')}` : '';
  const isDefault = spec.table === 'priorities' ? ', is_default' : '';
  const rows = await many(
    `SELECT id, name, sort_order, is_active${extra}${isDefault},
            (SELECT count(*)::int FROM tickets t WHERE t.${spec.table === 'sites' ? 'site_id' : spec.table === 'categories' ? 'category_id' : 'priority_id'} = x.id) AS ticket_count
       FROM ${spec.table} x ORDER BY sort_order, name`,
  );
  res.setHeader('Cache-Control', 'no-store');
  res.json({ items: rows });
});

router.post('/lookups/:kind', async (req, res) => {
  const spec = lookupSpec(req.params.kind);
  const name = String(req.body?.name || '').trim();
  if (!name) throw badRequest('Name is required');
  if (name.length > 100) throw badRequest('Name is too long');

  const columns = ['name', 'sort_order'];
  const values = [name, Number(req.body?.sort_order) || 0];

  if (spec.extra.includes('address')) {
    columns.push('address');
    values.push(String(req.body?.address || '').trim().slice(0, 300));
  }
  if (spec.extra.includes('color')) {
    const color = String(req.body?.color || '#6b7280');
    if (!/^#[0-9a-f]{6}$/i.test(color)) throw badRequest('Colour must be a hex value like #2563eb');
    columns.push('color');
    values.push(color);
  }

  const placeholders = values.map((_, i) => `$${i + 1}`).join(',');
  let item;
  try {
    item = await one(
      `INSERT INTO ${spec.table} (${columns.join(',')}) VALUES (${placeholders}) RETURNING *`,
      values,
    );
  } catch (err) { rethrowInUse(err, spec.label); }

  await audit(req, 'lookup_create', spec.table, item.id, { name });
  res.status(201).json({ item });
});

router.patch('/lookups/:kind/:id', async (req, res) => {
  const spec = lookupSpec(req.params.kind);
  const id = Number(req.params.id);

  const sets = [];
  const params = [];
  const set = (sql, value) => { params.push(value); sets.push(sql.replace('?', `$${params.length}`)); };

  if (req.body?.name !== undefined) {
    const name = String(req.body.name).trim();
    if (!name) throw badRequest('Name cannot be empty');
    set('name = ?', name.slice(0, 100));
  }
  if (req.body?.is_active !== undefined) set('is_active = ?', Boolean(req.body.is_active));
  if (req.body?.sort_order !== undefined) set('sort_order = ?', Number(req.body.sort_order) || 0);

  if (spec.extra.includes('address') && req.body?.address !== undefined) {
    set('address = ?', String(req.body.address).trim().slice(0, 300));
  }
  if (spec.extra.includes('color') && req.body?.color !== undefined) {
    const color = String(req.body.color);
    if (!/^#[0-9a-f]{6}$/i.test(color)) throw badRequest('Colour must be a hex value like #2563eb');
    set('color = ?', color);
  }

  if (spec.table === 'priorities' && req.body?.is_default !== undefined) {
    if (req.body.is_default) {
      // The partial unique index permits one default; clear the old one first or the
      // update below violates it.
      await query('UPDATE priorities SET is_default = false WHERE is_default AND id <> $1', [id]);
      set('is_default = ?', true);
    } else {
      set('is_default = ?', false);
    }
  }

  if (!sets.length) throw badRequest('Nothing to change');

  params.push(id);
  try {
    const { rowCount } = await query(
      `UPDATE ${spec.table} SET ${sets.join(', ')} WHERE id = $${params.length}`, params,
    );
    if (!rowCount) throw notFound(`${spec.label} not found`);
  } catch (err) { rethrowInUse(err, spec.label); }

  await audit(req, 'lookup_update', spec.table, id, { fields: Object.keys(req.body || {}) });
  res.json({ ok: true });
});

/** Persist a drag-and-drop reorder in one statement. */
router.put('/lookups/:kind/order', async (req, res) => {
  const spec = lookupSpec(req.params.kind);
  const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(Number).filter(Number.isFinite) : [];
  if (!ids.length) throw badRequest('No order supplied');

  // WITH ORDINALITY turns the array position into the sort_order, so the whole reorder is
  // a single round trip rather than one UPDATE per row.
  await query(
    `UPDATE ${spec.table} AS x
        SET sort_order = o.position * 10
       FROM unnest($1::bigint[]) WITH ORDINALITY AS o(id, position)
      WHERE x.id = o.id`,
    [ids],
  );

  await audit(req, 'lookup_reorder', spec.table, '', { count: ids.length });
  res.json({ ok: true });
});

router.delete('/lookups/:kind/:id', async (req, res) => {
  const spec = lookupSpec(req.params.kind);
  const id = Number(req.params.id);

  if (spec.table === 'priorities') {
    const row = await one('SELECT is_default FROM priorities WHERE id = $1', [id]);
    if (row?.is_default) throw badRequest('Make another priority the default before deleting this one.');
  }

  try {
    const { rowCount } = await query(`DELETE FROM ${spec.table} WHERE id = $1`, [id]);
    if (!rowCount) throw notFound(`${spec.label} not found`);
  } catch (err) { rethrowInUse(err, spec.label); }

  await audit(req, 'lookup_delete', spec.table, id);
  res.json({ ok: true });
});

// ---------------------------------------------------------------------------
// Email templates
// ---------------------------------------------------------------------------

router.get('/templates', async (_req, res) => {
  const templates = await many(
    `SELECT key, name, description, subject, variables, is_enabled, updated_at
       FROM email_templates ORDER BY name`,
  );
  res.json({ templates });
});

router.get('/templates/:key', async (req, res) => {
  const tpl = await one('SELECT * FROM email_templates WHERE key = $1', [String(req.params.key)]);
  if (!tpl) throw notFound('Template not found');
  res.json({ template: tpl });
});

router.put('/templates/:key', async (req, res) => {
  const key = String(req.params.key);
  const sets = [];
  const params = [];
  const set = (sql, value) => { params.push(value); sets.push(sql.replace('?', `$${params.length}`)); };

  if (req.body?.subject !== undefined) {
    const subject = String(req.body.subject).trim();
    if (!subject) throw badRequest('Subject cannot be empty');
    set('subject = ?', subject.slice(0, 500));
  }
  if (req.body?.body_html !== undefined) set('body_html = ?', String(req.body.body_html).slice(0, 100_000));
  if (req.body?.body_text !== undefined) set('body_text = ?', String(req.body.body_text).slice(0, 100_000));
  if (req.body?.is_enabled !== undefined) set('is_enabled = ?', Boolean(req.body.is_enabled));

  if (!sets.length) throw badRequest('Nothing to change');

  sets.push('updated_at = now()');
  params.push(key);
  const { rowCount } = await query(
    `UPDATE email_templates SET ${sets.join(', ')} WHERE key = $${params.length}`, params,
  );
  if (!rowCount) throw notFound('Template not found');

  await audit(req, 'template_update', 'email_template', key);
  res.json({ ok: true });
});

/** Render a template with placeholder values and send it, to check how it looks. */
router.post('/templates/:key/test', async (req, res) => {
  const key = String(req.params.key);
  const to = String(req.body?.to || req.user.email).trim();
  if (!to.includes('@')) throw badRequest('Enter a valid address to test with');

  const origin = process.env.HD_ORIGIN.replace(/\/$/, '');
  const sample = {
    site_name: await siteName(),
    site_url: origin,
    ticket_number: 1042,
    ticket_subject: 'Projector in Room 12 will not power on',
    ticket_url: `${origin}/ticket.html?id=1`,
    requester_name: 'Sample Requester',
    recipient_name: req.user.name || 'Sample Recipient',
    tech_name: req.user.name || 'Sample Technician',
    sender_name: 'Sample Technician',
    status: 'In progress',
    priority: 'Normal',
    category: 'Audio / Visual',
    site: 'Main Office',
    room: '12',
    solution: 'Replaced the power supply and confirmed the projector boots.',
    message_preview: 'Is the projector still doing this after the power cycle?',
  };

  const rendered = await render(key, sample);
  if (!rendered) throw badRequest('That template is disabled or missing — enable it to send a test.');

  try {
    await sendMail({ to, subject: `[TEST] ${rendered.subject}`, html: rendered.html, text: rendered.text });
  } catch (err) {
    throw new HttpError(400, `Sending failed: ${err.message}`);
  }

  await audit(req, 'template_test', 'email_template', key, { to });
  res.json({ ok: true, sent_to: to });
});

// ---------------------------------------------------------------------------
// Diagnostics
// ---------------------------------------------------------------------------

router.get('/audit', async (req, res) => {
  const limit = Math.min(Math.max(Number(req.query.limit) || 100, 1), 500);
  const rows = await many(
    `SELECT a.id, a.action, a.entity, a.entity_id, a.detail, a.ip, a.created_at,
            COALESCE(u.name, u.email, 'system') AS actor
       FROM audit_log a LEFT JOIN users u ON u.id = a.actor_id
      ORDER BY a.created_at DESC LIMIT ${limit}`,
  );
  res.json({ entries: rows });
});

/** The mail queue, so a failing relay is visible without opening a shell. */
router.get('/outbox', async (_req, res) => {
  const rows = await many(
    `SELECT id, to_email, template_key, subject, send_after, sent_at, cancelled_at,
            attempts, last_error, created_at
       FROM email_outbox ORDER BY created_at DESC LIMIT 100`,
  );
  const stats = await one(
    `SELECT count(*) FILTER (WHERE sent_at IS NULL AND cancelled_at IS NULL)::int AS pending,
            count(*) FILTER (WHERE sent_at IS NOT NULL)::int AS sent,
            count(*) FILTER (WHERE cancelled_at IS NOT NULL)::int AS cancelled
       FROM email_outbox`,
  );
  res.json({ messages: rows, stats });
});

export default router;
