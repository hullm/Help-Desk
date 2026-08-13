// Server-Sent Events hub — live chat messages and unread badges.
//
// SSE rather than WebSockets: the traffic is entirely server-to-client (messages are
// POSTed over ordinary HTTP), it is plain HTTP so Traefik and the Cloudflare tunnel need
// no protocol-upgrade configuration, and the browser's EventSource reconnects on its own.
// A WebSocket would mean writing that reconnection logic by hand for no gain here.
//
// The hub is per-process. That is correct for a single container and would need Postgres
// LISTEN/NOTIFY to become correct across replicas — noted in CLAUDE.md as the one thing
// that must change before this scales out.

const clients = new Map(); // userId -> Set<res>

// Comment frames keep the connection warm. Cloudflare closes an idle proxied connection
// at 100 seconds; a 25-second heartbeat sits comfortably inside that and also gives the
// browser a prompt signal when the container restarts.
const HEARTBEAT_MS = 25_000;

export function subscribe(req, res, userId) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    // nginx and some proxies buffer a response body until it is complete, which for a
    // stream is never. This is the header that tells them not to.
    'X-Accel-Buffering': 'no',
  });
  res.flushHeaders?.();

  // Tell the browser to wait 3s before reconnecting after a drop, and prove the stream
  // is live immediately so the client can mark itself connected.
  res.write('retry: 3000\n\n');
  res.write(`event: ready\ndata: {"ok":true}\n\n`);

  if (!clients.has(userId)) clients.set(userId, new Set());
  clients.get(userId).add(res);

  const heartbeat = setInterval(() => {
    // A write to a half-open socket throws rather than returning false; the connection
    // is already being cleaned up by the close handler, so swallow it.
    try { res.write(': ping\n\n'); } catch { /* closing */ }
  }, HEARTBEAT_MS);

  const cleanup = () => {
    clearInterval(heartbeat);
    const set = clients.get(userId);
    if (set) {
      set.delete(res);
      if (set.size === 0) clients.delete(userId);
    }
  };

  req.on('close', cleanup);
  res.on('error', cleanup);
}

/** Push an event to every open tab belonging to these users. */
export function publish(userIds, event, data) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const userId of new Set(userIds.map(Number))) {
    const set = clients.get(userId);
    if (!set) continue;
    for (const res of set) {
      try { res.write(payload); } catch { /* dropped; close handler will clean up */ }
    }
  }
}

/** Is this person holding at least one live stream? Used only for diagnostics. */
export function isConnected(userId) {
  return clients.has(Number(userId));
}

export function connectionCount() {
  let n = 0;
  for (const set of clients.values()) n += set.size;
  return n;
}
