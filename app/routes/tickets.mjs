// Tickets: creation, the filterable queue, and everything a tech records against one.
// Mounted at /api/tickets.

import { asyncRouter, badRequest, forbidden, notFound } from '../lib/async-router.mjs';
import { requireStaff, requireUser } from '../lib/auth.mjs';
import { many, one, query, tx } from '../lib/db.mjs';
import { queueEmail, ticketParticipants } from '../lib/notify.mjs';
import { ticketVars, statusLabel } from '../lib/templates.mjs';
import { publish } from '../lib/events.mjs';

const router = asyncRouter();

export const STATUSES = ['open', 'in_progress', 'waiting', 'resolved', 'closed'];
// The statuses that mean "still needs someone". Used for the open-ticket counts and for
// the auto-assignment load balance.
const ACTIVE_STATUSES = ['open', 'in_progress', 'waiting'];

// Shared projection. Every route that returns a ticket uses this, so the joined lookup
// names are always present and templates can rely on them.
const TICKET_SELECT = `
  SELECT t.id, t.number, t.subject, t.body, t.status, t.room, t.phone,
         t.solution, t.created_at, t.updated_at, t.resolved_at, t.closed_at,
         t.requester_id, t.site_id, t.category_id, t.priority_id, t.assigned_to,
         r.name  AS requester_name,  r.email AS requester_email, r.avatar_path AS requester_avatar,
         a.name  AS assignee_name,   a.email AS assignee_email,  a.avatar_path AS assignee_avatar,
         s.name  AS site_name,
         c.name  AS category_name,
         p.name  AS priority_name,   p.color AS priority_color,  p.sort_order AS priority_rank
    FROM tickets t
    JOIN users r      ON r.id = t.requester_id
    LEFT JOIN users a ON a.id = t.assigned_to
    LEFT JOIN sites s      ON s.id = t.site_id
    LEFT JOIN categories c ON c.id = t.category_id
    LEFT JOIN priorities p ON p.id = t.priority_id`;

async function loadTicket(id) {
  return one(`${TICKET_SELECT} WHERE t.id = $1`, [id]);
}

/** Requesters see their own tickets; staff see everything. */
function assertCanView(ticket, user) {
  if (!ticket) throw notFound('Ticket not found');
  if (user.staff) return;
  if (Number(ticket.requester_id) !== Number(user.id)) throw notFound('Ticket not found');
}

/**
 * Strip the internal fields for a requester.
 *
 * Applied on the way out of every requester-facing response. Notes, costs and per-tech
 * time never reach a non-staff client at all — they are not merely hidden in the UI.
 */
function publicView(ticket) {
  return {
    ...ticket,
    // The requester sees who is helping them, but not the assignment machinery.
    assignee_email: undefined,
    requester_email: undefined,
  };
}

// ---------------------------------------------------------------------------
// Automatic assignment
// ---------------------------------------------------------------------------

/**
 * Pick the tech for a new ticket: whoever covers the site and currently holds the fewest
 * active tickets.
 *
 * Least-loaded rather than round-robin because round-robin keeps handing tickets to
 * someone already buried, and the count is a single indexed query. Ties break on user id
 * so the choice is deterministic and testable.
 *
 * Returns null when no tech covers the site — the ticket then lands unassigned in the
 * queue, which is the honest outcome and visible in the "Unassigned" filter.
 */
async function pickAssignee(siteId, client) {
  if (!siteId) return null;
  const run = client ? client.query.bind(client) : query;

  const { rows } = await run(
    `SELECT u.id
       FROM tech_sites ts
       JOIN users u ON u.id = ts.tech_id
      WHERE ts.site_id = $1 AND u.is_active AND (u.is_tech OR u.is_admin)
      ORDER BY (
        SELECT count(*) FROM tickets t
         WHERE t.assigned_to = u.id AND t.status = ANY($2)
      ) ASC, u.id ASC
      LIMIT 1`,
    [siteId, ACTIVE_STATUSES],
  );
  return rows[0] ? Number(rows[0].id) : null;
}

// ---------------------------------------------------------------------------
// Create
// ---------------------------------------------------------------------------

router.post('/', requireUser, async (req, res) => {
  const b = req.body ?? {};

  const subject = String(b.subject || '').trim();
  const body = String(b.body || '').trim();
  const room = String(b.room || '').trim();
  const phone = String(b.phone || '').trim();
  const siteId = b.site_id ? Number(b.site_id) : null;
  const categoryId = b.category_id ? Number(b.category_id) : null;
  let priorityId = b.priority_id ? Number(b.priority_id) : null;

  if (!subject) throw badRequest('A short summary is required');
  if (subject.length > 200) throw badRequest('Summary must be 200 characters or fewer');
  if (!body) throw badRequest('Please describe the problem');
  if (body.length > 20_000) throw badRequest('Description is too long');
  if (!siteId) throw badRequest('Please choose a site');
  if (!room) throw badRequest('Room is required');
  if (!phone) throw badRequest('Phone number is required');

  // A site or category that is disabled must not be selectable, even by a hand-made
  // request — otherwise a ticket lands against a lookup the queue filters cannot reach.
  const site = await one('SELECT id FROM sites WHERE id = $1 AND is_active', [siteId]);
  if (!site) throw badRequest('That site is not available');

  if (categoryId) {
    const category = await one('SELECT id FROM categories WHERE id = $1 AND is_active', [categoryId]);
    if (!category) throw badRequest('That category is not available');
  }

  if (priorityId) {
    const priority = await one('SELECT id FROM priorities WHERE id = $1 AND is_active', [priorityId]);
    if (!priority) throw badRequest('That priority is not available');
  } else {
    // Priority defaults to whatever the admin marked as default — "Normal" out of the box.
    const fallback = await one(
      `SELECT id FROM priorities WHERE is_active ORDER BY is_default DESC, sort_order LIMIT 1`,
    );
    priorityId = fallback ? Number(fallback.id) : null;
  }

  const ticketId = await tx(async (client) => {
    const assignee = await pickAssignee(siteId, client);

    const { rows } = await client.query(
      `INSERT INTO tickets
         (requester_id, site_id, room, phone, category_id, priority_id, subject, body, assigned_to)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
       RETURNING id`,
      [req.user.id, siteId, room, phone, categoryId, priorityId, subject, body, assignee],
    );
    const id = Number(rows[0].id);

    await client.query(
      `INSERT INTO ticket_events (ticket_id, actor_id, kind, detail, is_public)
       VALUES ($1, $2, 'created', '{}'::jsonb, true)`,
      [id, req.user.id],
    );
    if (assignee) {
      await client.query(
        `INSERT INTO ticket_events (ticket_id, actor_id, kind, detail, is_public)
         VALUES ($1, NULL, 'assigned', $2, false)`,
        [id, JSON.stringify({ to: assignee, automatic: true })],
      );
    }

    // Remember the location for the next ticket this person files.
    await client.query(
      'UPDATE users SET last_site_id = $2, last_room = $3, last_phone = $4 WHERE id = $1',
      [req.user.id, siteId, room, phone],
    );

    return id;
  });

  const ticket = await loadTicket(ticketId);

  await queueEmail({
    templateKey: 'ticket_created_user',
    toEmail: req.user.email,
    toUserId: req.user.id,
    ticketId,
    vars: ticketVars(ticket, { requester_name: ticket.requester_name || req.user.email }),
  });

  if (ticket.assigned_to) {
    await queueEmail({
      templateKey: 'ticket_assigned_tech',
      toEmail: ticket.assignee_email,
      toUserId: Number(ticket.assigned_to),
      ticketId,
      vars: ticketVars(ticket, {
        tech_name: ticket.assignee_name || ticket.assignee_email,
        requester_name: ticket.requester_name,
      }),
    });
  }

  // Nudge every open tech queue so a new ticket appears without a refresh.
  const staff = await many('SELECT id FROM users WHERE is_active AND (is_tech OR is_admin)');
  publish(staff.map((s) => s.id), 'ticket:new', { id: ticketId, number: ticket.number });

  res.status(201).json({ ticket: publicView(ticket) });
});

// ---------------------------------------------------------------------------
// List — the tech queue and the requester's own history
// ---------------------------------------------------------------------------

const SORTS = {
  number:   't.number',
  created:  't.created_at',
  updated:  't.updated_at',
  status:   't.status',
  site:     's.name',
  // Priority sorts by rank, not name, so Critical comes before High rather than before Low.
  priority: 'p.sort_order',
  assignee: 'a.name',
};

router.get('/', requireUser, async (req, res) => {
  const q = req.query;
  const where = [];
  const params = [];
  const add = (sql, value) => { params.push(value); where.push(sql.replace('?', `$${params.length}`)); };

  // A requester is pinned to their own tickets no matter what they put in the query
  // string. Staff get the whole board and opt in to narrowing it.
  if (!req.user.staff) {
    add('t.requester_id = ?', req.user.id);
  } else if (q.mine === 'requested') {
    add('t.requester_id = ?', req.user.id);
  }

  if (req.user.staff) {
    if (q.assigned === 'me') add('t.assigned_to = ?', req.user.id);
    else if (q.assigned === 'unassigned') where.push('t.assigned_to IS NULL');
    else if (q.assigned) add('t.assigned_to = ?', Number(q.assigned));
  }

  // Repeatable query params arrive as an array from Express; a single one as a string.
  const list = (value) => (value == null ? [] : [].concat(value).flatMap((v) => String(v).split(',')).filter(Boolean));

  const statuses = list(q.status).filter((s) => STATUSES.includes(s));
  if (statuses.length) add('t.status = ANY(?)', statuses);
  // 'active' is the default view: everything not finished. Without it the queue opens
  // full of last year's closed tickets.
  else if (q.status === undefined && q.all !== '1') add('t.status = ANY(?)', ACTIVE_STATUSES);

  const siteIds = list(q.site_id).map(Number).filter(Number.isFinite);
  if (siteIds.length) add('t.site_id = ANY(?)', siteIds);

  const categoryIds = list(q.category_id).map(Number).filter(Number.isFinite);
  if (categoryIds.length) add('t.category_id = ANY(?)', categoryIds);

  const priorityIds = list(q.priority_id).map(Number).filter(Number.isFinite);
  if (priorityIds.length) add('t.priority_id = ANY(?)', priorityIds);

  const search = String(q.q || '').trim();
  if (search) {
    // A bare number is almost always someone pasting a ticket number, so match that
    // exactly as well as running the full-text search.
    const asNumber = /^#?\d+$/.test(search) ? Number(search.replace('#', '')) : null;
    params.push(search);
    const tsParam = `$${params.length}`;
    if (asNumber !== null) {
      params.push(asNumber);
      where.push(`(to_tsvector('english', t.subject || ' ' || t.body || ' ' || t.room)
                   @@ plainto_tsquery('english', ${tsParam}) OR t.number = $${params.length})`);
    } else {
      where.push(`to_tsvector('english', t.subject || ' ' || t.body || ' ' || t.room)
                  @@ plainto_tsquery('english', ${tsParam})`);
    }
  }

  const sortKey = SORTS[String(q.sort || 'created')] ? String(q.sort || 'created') : 'created';
  const dir = String(q.dir || 'desc').toLowerCase() === 'asc' ? 'ASC' : 'DESC';
  // Column names come from the SORTS map, never from the query string, so this cannot be
  // injected into even though it is interpolated.
  const orderBy = `${SORTS[sortKey]} ${dir} NULLS LAST, t.id DESC`;

  const limit = Math.min(Math.max(Number(q.limit) || 50, 1), 200);
  const offset = Math.max(Number(q.offset) || 0, 0);

  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';

  const rows = await many(
    `${TICKET_SELECT} ${whereSql} ORDER BY ${orderBy} LIMIT ${limit} OFFSET ${offset}`,
    params,
  );

  const totalRow = await one(
    `SELECT count(*)::int AS n
       FROM tickets t
       JOIN users r ON r.id = t.requester_id
       LEFT JOIN users a ON a.id = t.assigned_to
       LEFT JOIN sites s ON s.id = t.site_id
       LEFT JOIN priorities p ON p.id = t.priority_id
       ${whereSql}`,
    params,
  );

  res.setHeader('Cache-Control', 'no-store');
  res.json({
    tickets: req.user.staff ? rows : rows.map(publicView),
    total: totalRow.n,
    limit,
    offset,
  });
});

/** Counts behind the filter chips at the top of the queue. */
router.get('/stats', requireStaff, async (req, res) => {
  const [byStatus, mine, unassigned, bySite] = await Promise.all([
    many(`SELECT status, count(*)::int AS n FROM tickets GROUP BY status`),
    one(`SELECT count(*)::int AS n FROM tickets WHERE assigned_to = $1 AND status = ANY($2)`,
      [req.user.id, ACTIVE_STATUSES]),
    one(`SELECT count(*)::int AS n FROM tickets WHERE assigned_to IS NULL AND status = ANY($1)`,
      [ACTIVE_STATUSES]),
    many(`SELECT s.id, s.name, count(t.id)::int AS n
            FROM sites s
            LEFT JOIN tickets t ON t.site_id = s.id AND t.status = ANY($1)
           WHERE s.is_active
           GROUP BY s.id, s.name, s.sort_order
           ORDER BY s.sort_order, s.name`, [ACTIVE_STATUSES]),
  ]);

  res.setHeader('Cache-Control', 'no-store');
  res.json({
    by_status: Object.fromEntries(byStatus.map((r) => [r.status, r.n])),
    mine: mine.n,
    unassigned: unassigned.n,
    by_site: bySite,
  });
});

// ---------------------------------------------------------------------------
// Detail
// ---------------------------------------------------------------------------

router.get('/:id', requireUser, async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) throw badRequest('Bad ticket id');

  const ticket = await loadTicket(id);
  assertCanView(ticket, req.user);

  const body = { ticket: req.user.staff ? ticket : publicView(ticket) };

  // Timeline. A requester sees only the public entries — never the internal handoffs.
  body.events = await many(
    `SELECT e.id, e.kind, e.detail, e.created_at, e.is_public,
            u.name AS actor_name
       FROM ticket_events e
       LEFT JOIN users u ON u.id = e.actor_id
      WHERE e.ticket_id = $1 ${req.user.staff ? '' : 'AND e.is_public'}
      ORDER BY e.created_at, e.id`,
    [id],
  );

  if (req.user.staff) {
    const [notes, time, costs, timeByTech] = await Promise.all([
      many(`SELECT n.id, n.body, n.created_at, u.name AS author_name, u.avatar_path AS author_avatar
              FROM ticket_notes n LEFT JOIN users u ON u.id = n.author_id
             WHERE n.ticket_id = $1 ORDER BY n.created_at`, [id]),
      many(`SELECT tt.id, tt.minutes, tt.note, tt.worked_on, tt.created_at,
                   tt.tech_id, u.name AS tech_name
              FROM ticket_time tt LEFT JOIN users u ON u.id = tt.tech_id
             WHERE tt.ticket_id = $1 ORDER BY tt.worked_on DESC, tt.id DESC`, [id]),
      many(`SELECT id, description, quantity, unit_amount, line_total, created_at
              FROM ticket_costs WHERE ticket_id = $1 ORDER BY id`, [id]),
      // Per-tech totals, which is the point of recording tech_id on each entry: a
      // reassigned ticket keeps every tech's contribution separate.
      many(`SELECT tt.tech_id, COALESCE(u.name, 'Unknown') AS tech_name,
                   sum(tt.minutes)::int AS minutes
              FROM ticket_time tt LEFT JOIN users u ON u.id = tt.tech_id
             WHERE tt.ticket_id = $1
             GROUP BY tt.tech_id, u.name
             ORDER BY minutes DESC`, [id]),
    ]);

    body.notes = notes;
    body.time = time;
    body.costs = costs;
    body.totals = {
      minutes: timeByTech.reduce((sum, r) => sum + r.minutes, 0),
      by_tech: timeByTech,
      // Money is numeric-as-string out of pg; sum in cents to avoid a float rounding step.
      cost: (costs.reduce((sum, c) => sum + Math.round(Number(c.line_total) * 100), 0) / 100).toFixed(2),
    };
  }

  res.setHeader('Cache-Control', 'no-store');
  res.json(body);
});

// ---------------------------------------------------------------------------
// Update — staff only
//
// NOTE what is absent: `subject` and `body`. The requester's original words are not
// accepted as input on this route at all, so a tech cannot alter them. That is a
// requirement, and enforcing it by omission rather than by a UI attribute means a
// hand-made request cannot get around it either.
// ---------------------------------------------------------------------------

router.patch('/:id', requireStaff, async (req, res) => {
  const id = Number(req.params.id);
  const before = await loadTicket(id);
  if (!before) throw notFound('Ticket not found');

  const b = req.body ?? {};
  const sets = [];
  const params = [];
  const set = (sql, value) => { params.push(value); sets.push(sql.replace('?', `$${params.length}`)); };

  const events = [];       // recorded after the update succeeds
  let statusChanged = null;
  let assigneeChanged = null;

  if (b.status !== undefined) {
    const status = String(b.status);
    if (!STATUSES.includes(status)) throw badRequest('Unknown status');
    if (status !== before.status) {
      set('status = ?', status);
      // Stamp the lifecycle timestamps here rather than in a trigger, so the whole
      // transition lives in one place.
      if (status === 'resolved') sets.push('resolved_at = now()');
      if (status === 'closed') sets.push('closed_at = now()');
      if (status !== 'resolved' && status !== 'closed') {
        sets.push('resolved_at = NULL', 'closed_at = NULL');
      }
      statusChanged = status;
      events.push(['status', { from: before.status, to: status }, true]);
    }
  }

  if (b.assigned_to !== undefined) {
    const next = b.assigned_to === null || b.assigned_to === '' ? null : Number(b.assigned_to);
    if (next !== null) {
      const tech = await one(
        'SELECT id FROM users WHERE id = $1 AND is_active AND (is_tech OR is_admin)', [next],
      );
      if (!tech) throw badRequest('That person is not a technician');
    }
    if (Number(before.assigned_to) !== next) {
      set('assigned_to = ?', next);
      assigneeChanged = next;
      events.push(['assigned', { from: before.assigned_to ? Number(before.assigned_to) : null, to: next }, false]);
    }
  }

  if (b.solution !== undefined) {
    const solution = String(b.solution).slice(0, 20_000);
    if (solution !== before.solution) {
      set('solution = ?', solution);
      events.push(['solution', {}, false]);
    }
  }

  for (const [field, table] of [['priority_id', 'priorities'], ['category_id', 'categories'], ['site_id', 'sites']]) {
    if (b[field] === undefined) continue;
    const value = b[field] === null || b[field] === '' ? null : Number(b[field]);
    if (value !== null) {
      // Staff may set an inactive lookup here (unlike ticket creation): correcting an old
      // ticket onto a retired site is legitimate.
      const row = await one(`SELECT id FROM ${table} WHERE id = $1`, [value]);
      if (!row) throw badRequest(`Unknown ${field.replace('_id', '')}`);
    }
    if (Number(before[field]) !== value) set(`${field} = ?`, value);
  }

  for (const field of ['room', 'phone']) {
    if (b[field] === undefined) continue;
    const value = String(b[field]).slice(0, 100);
    if (value !== before[field]) set(`${field} = ?`, value);
  }

  if (!sets.length) return res.json({ ticket: before, changed: false });

  sets.push('updated_at = now()');
  params.push(id);
  await query(`UPDATE tickets SET ${sets.join(', ')} WHERE id = $${params.length}`, params);

  for (const [kind, detail, isPublic] of events) {
    await query(
      `INSERT INTO ticket_events (ticket_id, actor_id, kind, detail, is_public)
       VALUES ($1,$2,$3,$4,$5)`,
      [id, req.user.id, kind, JSON.stringify(detail), isPublic],
    );
  }

  const after = await loadTicket(id);

  // --- notifications ---
  if (assigneeChanged) {
    await queueEmail({
      templateKey: 'ticket_assigned_tech',
      toEmail: after.assignee_email,
      toUserId: assigneeChanged,
      ticketId: id,
      vars: ticketVars(after, {
        tech_name: after.assignee_name || after.assignee_email,
        requester_name: after.requester_name,
      }),
    });
  }

  if (statusChanged) {
    // Resolved gets its own template because it carries the solution text; every other
    // transition gets the generic one.
    const isResolved = statusChanged === 'resolved';
    await queueEmail({
      templateKey: isResolved ? 'ticket_resolved' : 'ticket_status_changed',
      toEmail: after.requester_email,
      toUserId: Number(after.requester_id),
      ticketId: id,
      vars: ticketVars(after, {
        requester_name: after.requester_name,
        tech_name: req.user.name || req.user.email,
        status: statusLabel(statusChanged),
      }),
    });
  }

  const participants = await ticketParticipants(id);
  publish(participants.map((p) => p.id), 'ticket:update', { id, number: after.number });

  res.json({ ticket: after, changed: true });
});

// ---------------------------------------------------------------------------
// Internal notes — staff only, never returned on a requester-facing route
// ---------------------------------------------------------------------------

router.post('/:id/notes', requireStaff, async (req, res) => {
  const id = Number(req.params.id);
  const body = String(req.body?.body || '').trim();
  if (!body) throw badRequest('Note is empty');
  if (body.length > 20_000) throw badRequest('Note is too long');

  const ticket = await one('SELECT id FROM tickets WHERE id = $1', [id]);
  if (!ticket) throw notFound('Ticket not found');

  const note = await one(
    `INSERT INTO ticket_notes (ticket_id, author_id, body) VALUES ($1,$2,$3)
     RETURNING id, body, created_at`,
    [id, req.user.id, body],
  );
  await query('UPDATE tickets SET updated_at = now() WHERE id = $1', [id]);

  res.status(201).json({ note: { ...note, author_name: req.user.name || req.user.email } });
});

router.delete('/:id/notes/:noteId', requireStaff, async (req, res) => {
  const { rowCount } = await query(
    // A tech may retract their own note; an admin may remove any.
    `DELETE FROM ticket_notes WHERE id = $1 AND ticket_id = $2 ${req.user.is_admin ? '' : 'AND author_id = $3'}`,
    req.user.is_admin
      ? [Number(req.params.noteId), Number(req.params.id)]
      : [Number(req.params.noteId), Number(req.params.id), req.user.id],
  );
  if (!rowCount) throw forbidden('That note cannot be removed');
  res.json({ ok: true });
});

// ---------------------------------------------------------------------------
// Worked time
// ---------------------------------------------------------------------------

router.post('/:id/time', requireStaff, async (req, res) => {
  const id = Number(req.params.id);
  const minutes = Number(req.body?.minutes);
  const note = String(req.body?.note || '').slice(0, 500);
  const workedOn = String(req.body?.worked_on || '').trim();

  if (!Number.isFinite(minutes) || minutes <= 0) throw badRequest('Enter the time worked in minutes');
  if (minutes > 60 * 24 * 7) throw badRequest('That is more than a week — check the value');

  const ticket = await one('SELECT id FROM tickets WHERE id = $1', [id]);
  if (!ticket) throw notFound('Ticket not found');

  // An admin may log time on someone else's behalf; a tech may only log their own, so
  // the per-tech totals cannot be quietly padded.
  let techId = req.user.id;
  if (req.body?.tech_id && req.user.is_admin) techId = Number(req.body.tech_id);

  const entry = await one(
    `INSERT INTO ticket_time (ticket_id, tech_id, minutes, note, worked_on)
     VALUES ($1,$2,$3,$4, COALESCE(NULLIF($5,'')::date, CURRENT_DATE))
     RETURNING id, minutes, note, worked_on, created_at`,
    [id, techId, Math.round(minutes), note, workedOn],
  );

  await query(
    `INSERT INTO ticket_events (ticket_id, actor_id, kind, detail, is_public)
     VALUES ($1,$2,'time',$3,false)`,
    [id, req.user.id, JSON.stringify({ minutes: Math.round(minutes) })],
  );
  await query('UPDATE tickets SET updated_at = now() WHERE id = $1', [id]);

  res.status(201).json({ entry: { ...entry, tech_id: techId, tech_name: req.user.name } });
});

router.delete('/:id/time/:entryId', requireStaff, async (req, res) => {
  const { rowCount } = await query(
    `DELETE FROM ticket_time WHERE id = $1 AND ticket_id = $2 ${req.user.is_admin ? '' : 'AND tech_id = $3'}`,
    req.user.is_admin
      ? [Number(req.params.entryId), Number(req.params.id)]
      : [Number(req.params.entryId), Number(req.params.id), req.user.id],
  );
  if (!rowCount) throw forbidden('That time entry cannot be removed');
  res.json({ ok: true });
});

// ---------------------------------------------------------------------------
// Costs — optional line items, totalled for the ticket
// ---------------------------------------------------------------------------

router.post('/:id/costs', requireStaff, async (req, res) => {
  const id = Number(req.params.id);
  const description = String(req.body?.description || '').trim();
  const quantity = req.body?.quantity === undefined ? 1 : Number(req.body.quantity);
  const unitAmount = Number(req.body?.unit_amount);

  if (!description) throw badRequest('Describe the item');
  if (!Number.isFinite(quantity) || quantity <= 0) throw badRequest('Quantity must be greater than zero');
  if (!Number.isFinite(unitAmount) || unitAmount < 0) throw badRequest('Enter a valid cost');

  const ticket = await one('SELECT id FROM tickets WHERE id = $1', [id]);
  if (!ticket) throw notFound('Ticket not found');

  const cost = await one(
    `INSERT INTO ticket_costs (ticket_id, description, quantity, unit_amount, created_by)
     VALUES ($1,$2,$3,$4,$5)
     RETURNING id, description, quantity, unit_amount, line_total, created_at`,
    [id, description.slice(0, 300), quantity, unitAmount.toFixed(2), req.user.id],
  );

  await query(
    `INSERT INTO ticket_events (ticket_id, actor_id, kind, detail, is_public)
     VALUES ($1,$2,'cost',$3,false)`,
    [id, req.user.id, JSON.stringify({ description: description.slice(0, 100), amount: cost.line_total })],
  );
  await query('UPDATE tickets SET updated_at = now() WHERE id = $1', [id]);

  res.status(201).json({ cost });
});

router.delete('/:id/costs/:costId', requireStaff, async (req, res) => {
  const { rowCount } = await query(
    'DELETE FROM ticket_costs WHERE id = $1 AND ticket_id = $2',
    [Number(req.params.costId), Number(req.params.id)],
  );
  if (!rowCount) throw notFound('Cost line not found');
  res.json({ ok: true });
});

export default router;
export { loadTicket, assertCanView };
