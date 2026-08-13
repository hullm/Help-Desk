-- Default email templates.
--
-- Kept in its own migration because it is content, not structure: an admin edits these
-- from the console and their edits must survive a re-run. Every INSERT is
-- ON CONFLICT (key) DO NOTHING for exactly that reason — changing a default here will
-- NOT overwrite a template an admin has already customised. To push a new default to an
-- existing deployment, add a new migration that explicitly UPDATEs the row.
--
-- Bodies are dollar-quoted ($h$ / $t$) so the HTML can contain apostrophes and quotes
-- without escaping. Placeholders are {{name}} and are substituted by lib/templates.mjs,
-- which HTML-escapes every value before it reaches body_html.
--
-- Inline styles only, and a plain-text alternative for every message: Gmail and Outlook
-- both strip <style> blocks, and a message with no text/plain part scores materially
-- worse in spam filtering.

BEGIN;

INSERT INTO email_templates (key, name, description, subject, variables, body_html, body_text) VALUES
(
  'ticket_created_user',
  'Ticket received (to requester)',
  'Confirmation sent to the person who filed the ticket.',
  '[{{site_name}}] Ticket #{{ticket_number}} received: {{ticket_subject}}',
  ARRAY['site_name','site_url','ticket_number','ticket_subject','ticket_url','requester_name','priority','category','site','room','status'],
$h$<div style="font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;font-size:15px;line-height:1.6;color:#111827;max-width:560px">
  <p>Hi {{requester_name}},</p>
  <p>We have received your request and it is now in the queue.</p>
  <table style="border-collapse:collapse;margin:18px 0;font-size:14px">
    <tr><td style="padding:4px 14px 4px 0;color:#6b7280">Ticket</td><td style="padding:4px 0"><strong>#{{ticket_number}}</strong></td></tr>
    <tr><td style="padding:4px 14px 4px 0;color:#6b7280">Summary</td><td style="padding:4px 0">{{ticket_subject}}</td></tr>
    <tr><td style="padding:4px 14px 4px 0;color:#6b7280">Location</td><td style="padding:4px 0">{{site}} &middot; {{room}}</td></tr>
    <tr><td style="padding:4px 14px 4px 0;color:#6b7280">Priority</td><td style="padding:4px 0">{{priority}}</td></tr>
  </table>
  <p><a href="{{ticket_url}}" style="display:inline-block;background:#2563eb;color:#fff;text-decoration:none;padding:10px 18px;border-radius:6px">View your ticket</a></p>
  <p style="color:#6b7280;font-size:13px;margin-top:26px">You can reply to a technician at any time using the chat on your ticket.</p>
</div>$h$,
$t$Hi {{requester_name}},

We have received your request and it is now in the queue.

  Ticket:   #{{ticket_number}}
  Summary:  {{ticket_subject}}
  Location: {{site}} - {{room}}
  Priority: {{priority}}

View your ticket: {{ticket_url}}

You can reply to a technician at any time using the chat on your ticket.$t$
),
(
  'ticket_assigned_tech',
  'Ticket assigned (to technician)',
  'Sent to a technician when a ticket is assigned to them, automatically or by hand.',
  '[{{site_name}}] Ticket #{{ticket_number}} assigned to you: {{ticket_subject}}',
  ARRAY['site_name','site_url','ticket_number','ticket_subject','ticket_url','requester_name','tech_name','priority','category','site','room','status'],
$h$<div style="font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;font-size:15px;line-height:1.6;color:#111827;max-width:560px">
  <p>Hi {{tech_name}},</p>
  <p>Ticket <strong>#{{ticket_number}}</strong> has been assigned to you.</p>
  <table style="border-collapse:collapse;margin:18px 0;font-size:14px">
    <tr><td style="padding:4px 14px 4px 0;color:#6b7280">Summary</td><td style="padding:4px 0">{{ticket_subject}}</td></tr>
    <tr><td style="padding:4px 14px 4px 0;color:#6b7280">Requester</td><td style="padding:4px 0">{{requester_name}}</td></tr>
    <tr><td style="padding:4px 14px 4px 0;color:#6b7280">Location</td><td style="padding:4px 0">{{site}} &middot; {{room}}</td></tr>
    <tr><td style="padding:4px 14px 4px 0;color:#6b7280">Priority</td><td style="padding:4px 0">{{priority}}</td></tr>
    <tr><td style="padding:4px 14px 4px 0;color:#6b7280">Category</td><td style="padding:4px 0">{{category}}</td></tr>
  </table>
  <p><a href="{{ticket_url}}" style="display:inline-block;background:#2563eb;color:#fff;text-decoration:none;padding:10px 18px;border-radius:6px">Open ticket</a></p>
</div>$h$,
$t$Hi {{tech_name}},

Ticket #{{ticket_number}} has been assigned to you.

  Summary:   {{ticket_subject}}
  Requester: {{requester_name}}
  Location:  {{site}} - {{room}}
  Priority:  {{priority}}
  Category:  {{category}}

Open ticket: {{ticket_url}}$t$
),
(
  'ticket_status_changed',
  'Status changed (to requester)',
  'Sent to the requester when the status of their ticket changes.',
  '[{{site_name}}] Ticket #{{ticket_number}} is now {{status}}',
  ARRAY['site_name','site_url','ticket_number','ticket_subject','ticket_url','requester_name','tech_name','status','priority','category','site','room'],
$h$<div style="font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;font-size:15px;line-height:1.6;color:#111827;max-width:560px">
  <p>Hi {{requester_name}},</p>
  <p>Ticket <strong>#{{ticket_number}}</strong> &mdash; {{ticket_subject}} &mdash; is now <strong>{{status}}</strong>.</p>
  <p><a href="{{ticket_url}}" style="display:inline-block;background:#2563eb;color:#fff;text-decoration:none;padding:10px 18px;border-radius:6px">View your ticket</a></p>
</div>$h$,
$t$Hi {{requester_name}},

Ticket #{{ticket_number}} - {{ticket_subject}} - is now {{status}}.

View your ticket: {{ticket_url}}$t$
),
(
  'ticket_resolved',
  'Ticket resolved (to requester)',
  'Sent to the requester when a technician marks the ticket resolved. Includes the solution text.',
  '[{{site_name}}] Ticket #{{ticket_number}} resolved: {{ticket_subject}}',
  ARRAY['site_name','site_url','ticket_number','ticket_subject','ticket_url','requester_name','tech_name','solution','status','site','room'],
$h$<div style="font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;font-size:15px;line-height:1.6;color:#111827;max-width:560px">
  <p>Hi {{requester_name}},</p>
  <p>Ticket <strong>#{{ticket_number}}</strong> &mdash; {{ticket_subject}} &mdash; has been marked resolved by {{tech_name}}.</p>
  <div style="border-left:3px solid #16a34a;background:#f0fdf4;padding:12px 16px;margin:18px 0">
    <div style="color:#6b7280;font-size:12px;text-transform:uppercase;letter-spacing:.04em;margin-bottom:6px">Solution</div>
    <div style="white-space:pre-wrap">{{solution}}</div>
  </div>
  <p>If this is not resolved, open the ticket and send a chat message and we will pick it back up.</p>
  <p><a href="{{ticket_url}}" style="display:inline-block;background:#2563eb;color:#fff;text-decoration:none;padding:10px 18px;border-radius:6px">View your ticket</a></p>
</div>$h$,
$t$Hi {{requester_name}},

Ticket #{{ticket_number}} - {{ticket_subject}} - has been marked resolved by {{tech_name}}.

SOLUTION
{{solution}}

If this is not resolved, open the ticket and send a chat message and we will pick it back up.

View your ticket: {{ticket_url}}$t$
),
(
  'chat_message_alert',
  'New chat message waiting',
  'Alert that a chat message is waiting. Sent ONLY when the recipient does not have the chat open, and at most once per thread per cooldown window — see the chat settings in Admin.',
  '[{{site_name}}] New message on ticket #{{ticket_number}}',
  ARRAY['site_name','site_url','ticket_number','ticket_subject','ticket_url','recipient_name','sender_name','message_preview'],
$h$<div style="font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;font-size:15px;line-height:1.6;color:#111827;max-width:560px">
  <p>Hi {{recipient_name}},</p>
  <p><strong>{{sender_name}}</strong> sent you a message about ticket <strong>#{{ticket_number}}</strong> &mdash; {{ticket_subject}}.</p>
  <div style="border-left:3px solid #2563eb;background:#f8fafc;padding:12px 16px;margin:18px 0;white-space:pre-wrap">{{message_preview}}</div>
  <p><a href="{{ticket_url}}" style="display:inline-block;background:#2563eb;color:#fff;text-decoration:none;padding:10px 18px;border-radius:6px">Open the chat to reply</a></p>
  <p style="color:#6b7280;font-size:13px;margin-top:26px">Replying to this email does nothing &mdash; open the chat to respond.</p>
</div>$h$,
$t$Hi {{recipient_name}},

{{sender_name}} sent you a message about ticket #{{ticket_number}} - {{ticket_subject}}.

  {{message_preview}}

Open the chat to reply: {{ticket_url}}

Replying to this email does nothing - open the chat to respond.$t$
)
ON CONFLICT (key) DO NOTHING;

COMMIT;
