// Per-ticket chat. Mounted at /api/chat.
//
// The presence endpoint here is what makes the email rule in lib/notify.mjs work: the
// browser heartbeats while a thread is open, and that heartbeat both records presence and
// cancels any alert still waiting to be sent.

import { asyncRouter, badRequest, notFound } from '../lib/async-router.mjs';
import { requireUser } from '../lib/auth.mjs';
import { many, one, query } from '../lib/db.mjs';
import { publish } from '../lib/events.mjs';
import { cancelChatAlerts, queueChatAlerts, ticketParticipants } from '../lib/notify.mjs';

const router = asyncRouter();

const MAX_MESSAGE = 4000;

/**
 * Load a ticket and confirm this person may see its chat.
 *
 * Same rule as the ticket itself: the requester, or any staff member. A tech who is not
 * assigned still gets in — they may be covering, and the chat is where the question they
 * need to answer lives.
 */
async function loadForChat(ticketId, user) {
  const ticket = await one(
    `SELECT t.id, t.number, t.subject, t.status, t.requester_id, t.assigned_to,
            t.solution, t.room,
            s.name AS site_name, p.name AS priority_name
       FROM tickets t
       LEFT JOIN sites s ON s.id = t.site_id
       LEFT JOIN priorities p ON p.id = t.priority_id
      WHERE t.id = $1`,
    [ticketId],
  );
  if (!ticket) throw notFound('Ticket not found');
  if (!user.staff && Number(ticket.requester_id) !== Number(user.id)) {
    throw notFound('Ticket not found');
  }
  return ticket;
}

function shapeMessage(row, user) {
  return {
    id: Number(row.id),
    ticket_id: Number(row.ticket_id),
    body: row.body,
    created_at: row.created_at,
    sender_id: row.sender_id ? Number(row.sender_id) : null,
    sender_name: row.sender_name || 'Removed user',
    sender_avatar: row.sender_avatar ? `/uploads/${row.sender_avatar}` : null,
    // Drives which side of the thread the bubble sits on.
    mine: Number(row.sender_id) === Number(user.id),
    // Lets the user-facing UI label a bubble "Support" without exposing who is staff
    // beyond what the ticket already shows.
    from_staff: Boolean(row.sender_is_staff),
  };
}

// ---------------------------------------------------------------------------
// Messages
// ---------------------------------------------------------------------------

router.get('/:ticketId/messages', requireUser, async (req, res) => {
  const ticketId = Number(req.params.ticketId);
  if (!Number.isFinite(ticketId)) throw badRequest('Bad ticket id');
  await loadForChat(ticketId, req.user);

  // `after` lets the client top up an open thread with only what it has not seen. The
  // SSE stream carries new messages, so this is the reconnect path rather than a poll.
  const after = Number(req.query.after || 0) || 0;
  const limit = Math.min(Math.max(Number(req.query.limit) || 200, 1), 500);

  const rows = await many(
    `SELECT m.id, m.ticket_id, m.body, m.created_at, m.sender_id,
            u.name AS sender_name, u.avatar_path AS sender_avatar,
            (u.is_tech OR u.is_admin) AS sender_is_staff
       FROM chat_messages m
       LEFT JOIN users u ON u.id = m.sender_id
      WHERE m.ticket_id = $1 AND m.id > $2
      ORDER BY m.id
      LIMIT ${limit}`,
    [ticketId, after],
  );

  res.setHeader('Cache-Control', 'no-store');
  res.json({ messages: rows.map((r) => shapeMessage(r, req.user)) });
});

router.post('/:ticketId/messages', requireUser, async (req, res) => {
  const ticketId = Number(req.params.ticketId);
  const body = String(req.body?.body ?? '').trim();

  if (!body) throw badRequest('Message is empty');
  if (body.length > MAX_MESSAGE) throw badRequest(`Message must be ${MAX_MESSAGE} characters or fewer`);

  const ticket = await loadForChat(ticketId, req.user);

  const inserted = await one(
    `INSERT INTO chat_messages (ticket_id, sender_id, body) VALUES ($1,$2,$3)
     RETURNING id, ticket_id, body, created_at, sender_id`,
    [ticketId, req.user.id, body],
  );

  // Sending is reading: without this the sender's own message counts as unread to them.
  await query(
    `INSERT INTO chat_reads (ticket_id, user_id, last_read_message_id, updated_at)
     VALUES ($1,$2,$3,now())
     ON CONFLICT (ticket_id, user_id)
       DO UPDATE SET last_read_message_id = GREATEST(chat_reads.last_read_message_id, EXCLUDED.last_read_message_id),
                     updated_at = now()`,
    [ticketId, req.user.id, inserted.id],
  );

  // Chat activity is activity on the ticket; without this a busy thread never moves the
  // ticket up a queue sorted by "recently updated".
  await query('UPDATE tickets SET updated_at = now() WHERE id = $1', [ticketId]);

  const message = shapeMessage({
    ...inserted,
    sender_name: req.user.name || req.user.email,
    sender_avatar: req.user.avatar_path,
    sender_is_staff: req.user.staff,
  }, req.user);

  // Push to everyone's open tabs. `mine` is recomputed per recipient — the sender's own
  // tabs get mine:true, everyone else gets false, which is what places the bubble.
  const participants = await ticketParticipants(ticketId);
  for (const person of participants) {
    publish([person.id], 'chat:message', {
      ticket_id: ticketId,
      ticket_number: ticket.number,
      ticket_subject: ticket.subject,
      message: { ...message, mine: Number(person.id) === Number(req.user.id) },
    });
  }

  // Queue email alerts for anyone not currently reading. All three suppression rules
  // live in lib/notify.mjs; this call is deliberately after the SSE push so a live
  // reader's presence is as fresh as possible when it is checked.
  await queueChatAlerts({
    ticket,
    message: { body },
    sender: { id: req.user.id, name: req.user.name, email: req.user.email },
  });

  res.status(201).json({ message });
});

// ---------------------------------------------------------------------------
// Presence and read state
// ---------------------------------------------------------------------------

/**
 * "I have this thread open." Called every 20s by an open chat window.
 *
 * Cancels any pending alert as a side effect — the moment we know they are looking at the
 * thread, the queued "you have a message" email is pointless and is dropped.
 */
router.post('/:ticketId/presence', requireUser, async (req, res) => {
  const ticketId = Number(req.params.ticketId);
  if (!Number.isFinite(ticketId)) throw badRequest('Bad ticket id');
  await loadForChat(ticketId, req.user);

  await query(
    `INSERT INTO chat_presence (ticket_id, user_id, last_seen_at) VALUES ($1,$2,now())
     ON CONFLICT (ticket_id, user_id) DO UPDATE SET last_seen_at = now()`,
    [ticketId, req.user.id],
  );
  await cancelChatAlerts(ticketId, req.user.id);

  res.json({ ok: true });
});

/** "I have closed the thread." Clearing presence immediately re-enables alerts. */
router.delete('/:ticketId/presence', requireUser, async (req, res) => {
  await query('DELETE FROM chat_presence WHERE ticket_id = $1 AND user_id = $2',
    [Number(req.params.ticketId), req.user.id]);
  res.json({ ok: true });
});

router.post('/:ticketId/read', requireUser, async (req, res) => {
  const ticketId = Number(req.params.ticketId);
  await loadForChat(ticketId, req.user);

  const upTo = Number(req.body?.up_to || 0) || null;

  await query(
    `INSERT INTO chat_reads (ticket_id, user_id, last_read_message_id, updated_at)
     VALUES ($1, $2, COALESCE($3, (SELECT COALESCE(max(id),0) FROM chat_messages WHERE ticket_id = $1)), now())
     ON CONFLICT (ticket_id, user_id)
       DO UPDATE SET last_read_message_id = GREATEST(chat_reads.last_read_message_id, EXCLUDED.last_read_message_id),
                     updated_at = now()`,
    [ticketId, req.user.id, upTo],
  );
  await cancelChatAlerts(ticketId, req.user.id);

  // Refresh this person's own badges in every other tab they have open.
  publish([req.user.id], 'chat:read', { ticket_id: ticketId });

  res.json({ ok: true });
});

// ---------------------------------------------------------------------------
// Thread list — the corner chat dock
// ---------------------------------------------------------------------------

/**
 * Every thread this person is part of that has actually been used, newest first.
 *
 * "Part of" means: they raised the ticket, it is assigned to them, or they have spoken in
 * it. A tech therefore sees the conversations they are involved in rather than every
 * thread on the system, which is what makes the dock usable.
 */
export async function unreadSummary(user) {
  const threads = await many(
    `SELECT t.id AS ticket_id, t.number, t.subject, t.status,
            max(m.id)  AS last_message_id,
            max(m.created_at) AS last_message_at,
            count(*) FILTER (
              WHERE m.id > COALESCE(cr.last_read_message_id, 0)
                AND m.sender_id IS DISTINCT FROM $1
            )::int AS unread
       FROM tickets t
       JOIN chat_messages m ON m.ticket_id = t.id
       LEFT JOIN chat_reads cr ON cr.ticket_id = t.id AND cr.user_id = $1
      WHERE t.requester_id = $1
         OR t.assigned_to = $1
         OR EXISTS (SELECT 1 FROM chat_messages m2 WHERE m2.ticket_id = t.id AND m2.sender_id = $1)
      GROUP BY t.id, t.number, t.subject, t.status, cr.last_read_message_id
      ORDER BY max(m.created_at) DESC
      LIMIT 50`,
    [user.id],
  );

  // Fetch the last line of each thread for the dock preview, in one query rather than N.
  const ids = threads.map((t) => t.last_message_id).filter(Boolean);
  const previews = ids.length
    ? await many(
      `SELECT m.id, m.body, u.name AS sender_name
         FROM chat_messages m LEFT JOIN users u ON u.id = m.sender_id
        WHERE m.id = ANY($1)`, [ids],
    )
    : [];
  const byId = new Map(previews.map((p) => [String(p.id), p]));

  return {
    total: threads.reduce((sum, t) => sum + t.unread, 0),
    threads: threads.map((t) => {
      const preview = byId.get(String(t.last_message_id));
      return {
        ticket_id: Number(t.ticket_id),
        number: t.number,
        subject: t.subject,
        status: t.status,
        unread: t.unread,
        last_message_at: t.last_message_at,
        last_sender: preview?.sender_name || '',
        preview: (preview?.body || '').slice(0, 120),
      };
    }),
  };
}

router.get('/threads', requireUser, async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json(await unreadSummary(req.user));
});

export default router;
