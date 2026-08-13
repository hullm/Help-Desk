// SMTP delivery.
//
// The transport is built from the settings row, not from the environment, so an admin can
// change the mail server without a redeploy. It is cached and torn down whenever those
// settings change — nodemailer holds a pooled TCP connection, and a stale one would keep
// talking to the old server after a change.

import nodemailer from 'nodemailer';
import { getSettings } from './settings.mjs';

let cached = null;      // { transport, fingerprint }

// Everything that, if changed, means the existing connection is talking to the wrong
// place or with the wrong credentials. The password is included via its length only —
// enough to notice a rotation without putting the secret in a comparison key that could
// end up logged.
function fingerprint(cfg) {
  return JSON.stringify([
    cfg.host, cfg.port, cfg.secure, cfg.user, (cfg.pass || '').length, cfg.allow_self_signed,
  ]);
}

async function getTransport() {
  const cfg = await getSettings('smtp');
  if (!cfg.enabled) return { transport: null, cfg };
  if (!cfg.host) return { transport: null, cfg };

  const fp = fingerprint(cfg);
  if (cached && cached.fingerprint === fp) return { transport: cached.transport, cfg };

  if (cached?.transport) cached.transport.close();

  const transport = nodemailer.createTransport({
    host: cfg.host,
    port: Number(cfg.port) || 587,
    // true = implicit TLS (465). false = plain connect then STARTTLS (587), which
    // nodemailer negotiates automatically when the server advertises it.
    secure: Boolean(cfg.secure),
    auth: cfg.user ? { user: cfg.user, pass: cfg.pass } : undefined,
    tls: {
      // Only ever relaxed by explicit admin choice, for an internal relay with a
      // self-signed certificate. It makes the session interceptable.
      rejectUnauthorized: !cfg.allow_self_signed,
    },
    // Reuse one connection for a burst of queued mail instead of reconnecting per message.
    pool: true,
    maxConnections: 2,
    maxMessages: 50,
    connectionTimeout: 15_000,
    greetingTimeout: 10_000,
    socketTimeout: 20_000,
  });

  cached = { transport, fingerprint: fp };
  return { transport, cfg };
}

function fromAddress(cfg) {
  const email = cfg.from_email || cfg.user;
  if (!email) return null;
  return cfg.from_name ? `"${cfg.from_name.replace(/"/g, '')}" <${email}>` : email;
}

/**
 * Send one message.
 *
 * Throws on failure so the outbox worker can record the error and retry. Callers that
 * must not fail because of mail (creating a ticket, for instance) queue into email_outbox
 * instead of calling this directly — see lib/notify.mjs.
 */
export async function sendMail({ to, subject, html, text }) {
  const { transport, cfg } = await getTransport();
  if (!transport) throw new Error('SMTP is not configured or not enabled');

  const from = fromAddress(cfg);
  if (!from) throw new Error('SMTP has no From address configured');

  const info = await transport.sendMail({
    from,
    to,
    subject,
    text,
    html,
    replyTo: cfg.reply_to || undefined,
  });
  return info.messageId;
}

/** Prove the settings work, for the "Send test email" button in the admin console. */
export async function verifyConnection() {
  const { transport } = await getTransport();
  if (!transport) throw new Error('SMTP is not configured or not enabled');
  await transport.verify();
  return true;
}

/** Drop the pooled connection. Called after the admin saves new SMTP settings. */
export function resetTransport() {
  if (cached?.transport) cached.transport.close();
  cached = null;
}
