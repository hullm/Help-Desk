// Help desk — application entry point.

import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { waitForDatabase, query } from './lib/db.mjs';
import { attachUser, ensureBootstrapAdmin, pruneSessions, sameOrigin } from './lib/auth.mjs';
import { startOutboxWorker, pruneOutbox } from './lib/notify.mjs';
import { HttpError } from './lib/async-router.mjs';

import authRoutes from './routes/auth.mjs';
import metaRoutes from './routes/meta.mjs';
import accountRoutes from './routes/account.mjs';
import ticketRoutes from './routes/tickets.mjs';
import chatRoutes from './routes/chat.mjs';
import adminRoutes from './routes/admin.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 8080);

for (const key of ['HD_AUTH_SECRET', 'HD_ORIGIN']) {
  if (!process.env[key]) {
    console.error(`fatal: ${key} is not set`);
    process.exit(1);
  }
}

const app = express();

// Traefik is the only thing in front of this container, so exactly one hop is trusted.
// `true` would let any client spoof its address by sending X-Forwarded-For itself.
app.set('trust proxy', 1);
app.disable('x-powered-by');

// 256kb: the largest legitimate body is an avatar as a base64 data URL, which the browser
// downsizes to a 256px JPEG before sending (see public/settings.js). Anything larger is a
// mistake or an attack, and rejecting it early keeps it out of memory.
app.use(express.json({ limit: '256kb' }));

// Cookie parsing, rather than a dependency for fifteen lines. res.cookie() is already
// built into Express; only the read side is missing.
app.use((req, _res, next) => {
  req.cookies = {};
  const header = req.headers.cookie;
  if (header) {
    for (const part of header.split(';')) {
      const idx = part.indexOf('=');
      if (idx < 1) continue;
      const name = part.slice(0, idx).trim();
      const value = part.slice(idx + 1).trim();
      if (!(name in req.cookies)) {
        try { req.cookies[name] = decodeURIComponent(value); } catch { req.cookies[name] = value; }
      }
    }
  }
  next();
});

app.use((req, res, next) => {
  // This app is same-origin only and embeds nothing, so the restrictive settings cost
  // nothing. frame-ancestors 'none' is the header that actually stops clickjacking;
  // X-Frame-Options is kept for browsers that predate CSP level 2.
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader(
    'Content-Security-Policy',
    [
      "default-src 'self'",
      // No CDN, no inline script: every asset is served from this origin, so the strict
      // policy needs no unsafe-inline escape hatch.
      "script-src 'self'",
      // Avatars are stored locally but are rendered from a data: URL during the crop
      // preview, before upload.
      "img-src 'self' data:",
      "style-src 'self' 'unsafe-inline'",
      "connect-src 'self'",
      "form-action 'self'",
      "frame-ancestors 'none'",
      "base-uri 'none'",
    ].join('; '),
  );
  next();
});

app.use(attachUser);
app.use(sameOrigin);

// Outside the API prefix on purpose: a routing mistake in the API then still shows up as
// an unhealthy container rather than a healthy one serving errors.
app.get('/healthz', async (_req, res) => {
  try {
    await query('SELECT 1');
    res.type('text/plain').send('ok');
  } catch (err) {
    res.status(503).type('text/plain').send(`db: ${err.message}`);
  }
});

app.use('/auth', authRoutes);
app.use('/api', metaRoutes);
app.use('/api/account', accountRoutes);
app.use('/api/tickets', ticketRoutes);
app.use('/api/chat', chatRoutes);
app.use('/api/admin', adminRoutes);

// Uploaded avatars. Served from the bind-mounted volume rather than from public/, so a
// deploy never overwrites them and the container's read-only source tree stays read-only.
app.use('/uploads', express.static(path.join(HERE, 'uploads'), {
  maxAge: '7d',
  // Filenames embed a random token and change whenever an avatar is replaced, so a long
  // cache is safe. Nothing here is executable and index listings stay off.
  index: false,
  dotfiles: 'deny',
  fallthrough: true,
}));

app.use(express.static(path.join(HERE, 'public'), {
  index: 'index.html',
  extensions: ['html'],
  // The HTML carries hashed asset URLs (see the Dockerfile), so the documents themselves
  // must revalidate or a cached index.html would keep pointing at the previous build.
  setHeaders(res, filePath) {
    if (filePath.endsWith('.html')) {
      res.setHeader('Cache-Control', 'no-cache');
    } else {
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    }
  },
}));

// 404
app.use((req, res, next) => {
  if (req.path.startsWith('/api/')) {
    return res.status(404).json({ error: 'Not found' });
  }
  next(new HttpError(404, 'Not found'));
});

// Error handler. Four arguments — Express identifies it by arity.
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, _next) => {
  const status = err.status || 500;

  if (status >= 500) {
    console.error(`[error] ${req.method} ${req.originalUrl}:`, err.stack || err.message);
  }

  // Answer in the shape the caller asked in. /auth/login is a fetch that posts JSON but
  // does NOT sit under /api/, so keying only on the path made a failed sign-in answer
  // with a redirect to the very page doing the asking. The content-type test is what
  // catches it; the OAuth callback carries no JSON and still gets the HTML branch below,
  // which is correct because it is a browser navigation.
  const wantsJson = req.path.startsWith('/api/')
    || req.is('application/json')
    || req.get('accept')?.includes('application/json');

  if (wantsJson) {
    return res.status(status).json({
      // A 500 message can name a table or a column, so it is logged above and replaced
      // here. Deliberate 4xx messages are written to be shown and are passed through.
      error: status >= 500 ? 'Something went wrong on our end.' : err.message,
      ...(err.detail ? { detail: err.detail } : {}),
    });
  }

  if (status === 401) return res.redirect('/login.html');

  res.status(status).type('text/html').send(
    `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
     <title>${status}</title>
     <div style="font:16px/1.6 system-ui,sans-serif;max-width:32rem;margin:18vh auto;padding:0 1.5rem;color:#111">
       <h1 style="font-size:1.4rem;margin:0 0 .5rem">${status === 404 ? 'Page not found' : 'Something went wrong'}</h1>
       <p style="color:#555;margin:0 0 1.5rem">${status >= 500 ? 'Please try again in a moment.' : escapeText(err.message)}</p>
       <a href="/" style="color:#2563eb">Back to the help desk</a>
     </div>`,
  );
});

function escapeText(s) {
  return String(s).replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));
}

async function main() {
  await waitForDatabase();
  await ensureBootstrapAdmin();
  startOutboxWorker();

  // Housekeeping, hourly. unref so neither timer holds the process open during shutdown.
  const housekeeping = setInterval(() => {
    pruneSessions().catch((e) => console.error('[cron] pruneSessions:', e.message));
    pruneOutbox().catch((e) => console.error('[cron] pruneOutbox:', e.message));
    query(`DELETE FROM chat_presence WHERE last_seen_at < now() - interval '1 day'`)
      .catch((e) => console.error('[cron] prunePresence:', e.message));
  }, 3600_000);
  housekeeping.unref();

  const server = app.listen(PORT, () => {
    console.log(`[http] listening on :${PORT} — origin ${process.env.HD_ORIGIN}`);
  });

  // Docker sends SIGTERM on `stop` and `restart`. Closing the listener lets in-flight
  // requests finish; without it they are cut off mid-response after the 10s grace period.
  for (const signal of ['SIGTERM', 'SIGINT']) {
    process.on(signal, () => {
      console.log(`[http] ${signal} — shutting down`);
      server.close(() => process.exit(0));
      setTimeout(() => process.exit(0), 8_000).unref();
    });
  }
}

main().catch((err) => {
  console.error('fatal:', err);
  process.exit(1);
});
