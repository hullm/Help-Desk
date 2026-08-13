// Outbound notifications: queueing, the chat-alert suppression rules, and the worker
// that actually sends.
//
// NOTHING sends mail inline. Every notification is written to email_outbox inside the
// same transaction as the thing that caused it, and a worker drains the queue. Two
// reasons: a slow or dead SMTP server must never make "create ticket" hang or fail, and
// a queued row is what makes the chat rule below expressible at all.
//
// ---------------------------------------------------------------------------
// THE CHAT ALERT RULE
//
// The requirement: email someone that a chat message is waiting, but NOT while they are
// sat in the chat window — a live back-and-forth must not generate an email per message.
//
// Three mechanisms, in order:
//
//   1. PRESENCE. The browser heartbeats into chat_presence every 20s while the thread is
//      open and visible. A recipient seen within `presence_grace_seconds` is reading the
//      thread right now, so nothing is queued at all.
//
//   2. A DELAY. When they are not present, the alert is queued with send_after set
//      `alert_delay_seconds` in the future. If they open the thread inside that window,
//      cancelChatAlerts() deletes the pending row and no mail is ever sent. This is what
//      covers the person who was looking at another tab and comes back ten seconds later.
//
//   3. A COOLDOWN. Once an alert HAS been sent for a thread, no further alert goes to
//      that person for `alert_cooldown_minutes`. Someone who is genuinely away gets one
//      email saying there is a message, not one per message — the email is a nudge to go
//      and look, which is exactly how the spec describes it.
//
// The unique partial index on email_outbox(dedupe_key) does the deduplication in the
// database, so two techs replying simultaneously cannot both queue an alert.
// ---------------------------------------------------------------------------

import { many, one, query } from './db.mjs';
import { getSettings, siteName } from './settings.mjs';
import { render, ticketVars } from './templates.mjs';
import { sendMail } from './mail.mjs';

const WORKER_INTERVAL_MS = 10_000;
const MAX_ATTEMPTS = 5;

// ---------------------------------------------------------------------------
// Queueing
// ---------------------------------------------------------------------------

/**
 * Render a template and put it in the outbox.
 *
 * `client` may be a transaction client so the mail is queued atomically with the change
 * that caused it; it defaults to the pool.
 *
 * Never throws for an ordinary "cannot send" reason — a disabled template, a user with no
 * address, mail switched off. Those are all normal states and the caller is in the middle
 * of a ticket write it should not be made to abort.
 */
export async function queueEmail({
  templateKey, toEmail, toUserId = null, ticketId = null,
  vars = {}, dedupeKey = null, delaySeconds = 0, client = null,
}) {
  try {
    if (!toEmail) return false;

    const smtp = await getSettings('smtp');
    if (!smtp.enabled) return false;      // mail not configured yet; queue nothing

    const rendered = await render(templateKey, {
      site_name: await siteName(),
      ...vars,
    });
    if (!rendered) return false;          // template missing or disabled by an admin

    const run = client ? client.query.bind(client) : query;
    const sendAfter = new Date(Date.now() + delaySeconds * 1000);

    await run(
      `INSERT INTO email_outbox
         (to_email, to_user_id, ticket_id, template_key, subject, body_html, body_text,
          dedupe_key, send_after)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
       -- The partial unique index covers only rows that are still pending, so this
       -- collapses a repeat alert into the one already waiting instead of stacking.
       ON CONFLICT DO NOTHING`,
      [toEmail, toUserId, ticketId, templateKey, rendered.subject,
        rendered.html, rendered.text, dedupeKey, sendAfter],
    );
    return true;
  } catch (err) {
    console.error(`[notify] queueing '${templateKey}' failed:`, err.message);
    return false;
  }
}

/**
 * Everyone who should hear about activity on a ticket: the requester, the assigned tech,
 * and anyone who has spoken in the thread. Deliberately NOT every tech — a help desk that
 * emails the whole team about one chat message gets muted within a week.
 */
export async function ticketParticipants(ticketId) {
  return many(
    `SELECT DISTINCT u.id, u.email, u.name, u.is_tech, u.is_admin
       FROM users u
      WHERE u.is_active
        AND u.id IN (
              SELECT requester_id FROM tickets WHERE id = $1
              UNION
              SELECT assigned_to  FROM tickets WHERE id = $1 AND assigned_to IS NOT NULL
              UNION
              SELECT sender_id    FROM chat_messages WHERE ticket_id = $1 AND sender_id IS NOT NULL
            )`,
    [ticketId],
  );
}

/** Is this person currently sitting in this ticket's chat window? */
export async function isPresent(ticketId, userId, graceSeconds) {
  const row = await one(
    `SELECT 1 FROM chat_presence
      WHERE ticket_id = $1 AND user_id = $2
        AND last_seen_at > now() - make_interval(secs => $3)`,
    [ticketId, userId, graceSeconds],
  );
  return Boolean(row);
}

/**
 * Queue chat alerts for everyone on a ticket except the sender.
 *
 * Implements the three-part rule documented at the top of this file.
 */
export async function queueChatAlerts({ ticket, message, sender }) {
  const chat = await getSettings('chat');
  const participants = await ticketParticipants(ticket.id);

  const preview = message.body.length > 300
    ? `${message.body.slice(0, 300)}…`
    : message.body;

  for (const person of participants) {
    if (Number(person.id) === Number(sender.id)) continue;      // never alert the sender

    // (1) present — they are reading it right now
    if (await isPresent(ticket.id, person.id, chat.presence_grace_seconds)) continue;

    const dedupeKey = `chat:${ticket.id}:${person.id}`;

    // (3) cooldown — an alert for this thread already reached them recently
    const recent = await one(
      `SELECT 1 FROM email_outbox
        WHERE dedupe_key = $1 AND sent_at IS NOT NULL
          AND sent_at > now() - make_interval(mins => $2)
        LIMIT 1`,
      [dedupeKey, chat.alert_cooldown_minutes],
    );
    if (recent) continue;

    // (2) delayed — cancelled if they open the thread before it comes due
    await queueEmail({
      templateKey: 'chat_message_alert',
      toEmail: person.email,
      toUserId: person.id,
      ticketId: ticket.id,
      dedupeKey,
      delaySeconds: chat.alert_delay_seconds,
      vars: ticketVars(ticket, {
        recipient_name: person.name || person.email,
        sender_name: sender.name || sender.email,
        message_preview: preview,
      }),
    });
  }
}

/**
 * Cancel any chat alert still waiting for this person on this ticket.
 *
 * Called from the presence heartbeat and from marking the thread read — i.e. the moment
 * we learn they are looking at it. This is mechanism (2) above, and it is the difference
 * between "you have a message" arriving after they already read it and not arriving.
 */
export async function cancelChatAlerts(ticketId, userId) {
  await query(
    `UPDATE email_outbox SET cancelled_at = now()
      WHERE dedupe_key = $1 AND sent_at IS NULL AND cancelled_at IS NULL`,
    [`chat:${ticketId}:${userId}`],
  );
}

// ---------------------------------------------------------------------------
// The worker
// ---------------------------------------------------------------------------

async function drainOnce() {
  const smtp = await getSettings('smtp');
  if (!smtp.enabled) return;

  const due = await many(
    `SELECT id, to_email, to_user_id, ticket_id, template_key, subject,
            body_html, body_text, attempts
       FROM email_outbox
      WHERE sent_at IS NULL AND cancelled_at IS NULL AND send_after <= now()
      ORDER BY send_after
      LIMIT 25`,
  );

  const chat = await getSettings('chat');

  for (const row of due) {
    // Last-moment presence re-check. cancelChatAlerts covers the normal case, but between
    // selecting this row and sending it the recipient may have opened the thread. Sending
    // an email to someone demonstrably reading the conversation is the exact failure the
    // spec calls out, so it is worth one extra query to avoid.
    if (row.template_key === 'chat_message_alert' && row.ticket_id && row.to_user_id) {
      if (await isPresent(row.ticket_id, row.to_user_id, chat.presence_grace_seconds)) {
        await query('UPDATE email_outbox SET cancelled_at = now() WHERE id = $1', [row.id]);
        continue;
      }
    }

    try {
      await sendMail({
        to: row.to_email,
        subject: row.subject,
        html: row.body_html,
        text: row.body_text,
      });
      await query('UPDATE email_outbox SET sent_at = now() WHERE id = $1', [row.id]);
    } catch (err) {
      const attempts = row.attempts + 1;
      if (attempts >= MAX_ATTEMPTS) {
        // Give up by cancelling rather than leaving it due forever, which would retry it
        // on every tick for the life of the deployment. last_error keeps the diagnosis.
        await query(
          `UPDATE email_outbox
              SET attempts = $2, last_error = $3, cancelled_at = now()
            WHERE id = $1`,
          [row.id, attempts, String(err.message).slice(0, 500)],
        );
        console.error(`[notify] giving up on outbox #${row.id} after ${attempts}: ${err.message}`);
      } else {
        // Back off 1, 2, 4, 8 minutes. A relay that is refusing connections needs time,
        // and hammering it every 10 seconds is how an IP gets rate-limited.
        const backoffMins = 2 ** (attempts - 1);
        await query(
          `UPDATE email_outbox
              SET attempts = $2, last_error = $3,
                  send_after = now() + make_interval(mins => $4)
            WHERE id = $1`,
          [row.id, attempts, String(err.message).slice(0, 500), backoffMins],
        );
        console.warn(`[notify] outbox #${row.id} attempt ${attempts} failed, retry in ${backoffMins}m: ${err.message}`);
      }
    }
  }
}

export function startOutboxWorker() {
  let running = false;
  const tick = async () => {
    // A slow SMTP server can make one drain outlast the interval. Without this guard the
    // next tick starts sending the same rows again.
    if (running) return;
    running = true;
    try {
      await drainOnce();
    } catch (err) {
      console.error('[notify] outbox worker error:', err.message);
    } finally {
      running = false;
    }
  };

  const timer = setInterval(tick, WORKER_INTERVAL_MS);
  timer.unref?.();
  setTimeout(tick, 3_000).unref?.();
  console.log(`[notify] outbox worker started (every ${WORKER_INTERVAL_MS / 1000}s)`);
  return timer;
}

/** Housekeeping: drop delivered and abandoned mail after a month. */
export async function pruneOutbox() {
  const { rowCount } = await query(
    `DELETE FROM email_outbox
      WHERE (sent_at IS NOT NULL OR cancelled_at IS NOT NULL)
        AND created_at < now() - interval '30 days'`,
  );
  if (rowCount) console.log(`[notify] pruned ${rowCount} old outbox row(s)`);
}
