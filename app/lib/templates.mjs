// Email template rendering.
//
// Placeholders are {{name}}. Values are HTML-escaped on the way into body_html and left
// raw in body_text — so a ticket subject containing "<script>" or a user called
// O'Brien & Sons renders correctly in both parts and cannot inject markup into the HTML.
//
// Substitution is single-pass over the template. A value that itself contains "{{x}}" is
// therefore inert: the replacement output is never rescanned, which is what stops a user
// putting a placeholder in a ticket subject and having it expand to something else.

import { one } from './db.mjs';

export function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function substitute(template, vars, escape) {
  return String(template).replace(/\{\{\s*([a-z0-9_]+)\s*\}\}/gi, (match, key) => {
    const value = vars[key];
    // Leave an unknown placeholder visible rather than blanking it. An admin who typos a
    // variable name in the template editor sees {{tickte_number}} in the test send, which
    // is a far better clue than a mysterious empty gap.
    if (value === undefined) return match;
    return escape ? escapeHtml(value) : String(value ?? '');
  });
}

/**
 * Render a template by key.
 *
 * Returns null when the template row is missing or an admin has disabled it — callers
 * treat that as "this notification is switched off" and queue nothing, which is how the
 * enable toggle in the template editor actually takes effect.
 */
export async function render(key, vars) {
  const tpl = await one(
    `SELECT subject, body_html, body_text, is_enabled FROM email_templates WHERE key = $1`,
    [key],
  );
  if (!tpl) {
    console.warn(`[templates] no template '${key}' — nothing sent`);
    return null;
  }
  if (!tpl.is_enabled) return null;

  return {
    // The subject is a header, not markup: escaping it here would put &amp; in the
    // subject line of the delivered message.
    subject: substitute(tpl.subject, vars, false),
    html: substitute(tpl.body_html, vars, true),
    text: substitute(tpl.body_text, vars, false),
  };
}

/**
 * Variables shared by every ticket-related template.
 *
 * `ticket` is a row carrying the joined lookup names (site_name, category_name,
 * priority_name), as returned by ticketVars' callers in routes/tickets.mjs.
 */
export function ticketVars(ticket, extra = {}) {
  const origin = process.env.HD_ORIGIN.replace(/\/$/, '');
  return {
    site_url: origin,
    ticket_number: ticket.number,
    ticket_subject: ticket.subject,
    ticket_url: `${origin}/ticket.html?id=${ticket.id}`,
    status: statusLabel(ticket.status),
    priority: ticket.priority_name || 'Normal',
    category: ticket.category_name || 'Uncategorised',
    site: ticket.site_name || 'Unspecified',
    room: ticket.room || '-',
    solution: ticket.solution || '',
    ...extra,
  };
}

export function statusLabel(status) {
  return {
    open: 'Open',
    in_progress: 'In progress',
    waiting: 'Waiting on requester',
    resolved: 'Resolved',
    closed: 'Closed',
  }[status] || status;
}
