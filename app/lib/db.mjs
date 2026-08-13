// Postgres access. One pool for the process; pg queues beyond `max` rather than opening
// more connections, which is what we want behind a small container.
//
// Connection details come from the standard PG* environment variables, so nothing here
// names them and there is no connection string to leak into a log line.

import pg from 'pg';

// Return DATE columns as plain 'YYYY-MM-DD' strings instead of JS Date objects. Without
// this, a `worked_on` date is parsed into midnight *local* time and then serialised to
// JSON as the previous day for anyone west of UTC — an off-by-one that only shows up in
// production timezones.
pg.types.setTypeParser(1082, (v) => v);

// numeric/decimal arrives as a string so 12.10 does not become 12.1 through a float.
// Money columns are formatted for display, and summed with an explicit Number() at the
// point of use, where the precision question is visible.
pg.types.setTypeParser(1700, (v) => v);

export const pool = new pg.Pool({
  max: 10,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 5_000,
});

// An idle client that errors (database restarted, network blip) must not take the process
// down. pg emits this on the pool; without a handler it is an unhandled 'error' event.
pool.on('error', (err) => {
  console.error('[db] idle client error:', err.message);
});

export function query(text, params) {
  return pool.query(text, params);
}

/** First row, or null. */
export async function one(text, params) {
  const { rows } = await pool.query(text, params);
  return rows[0] ?? null;
}

/** All rows. */
export async function many(text, params) {
  const { rows } = await pool.query(text, params);
  return rows;
}

/**
 * Run fn inside a transaction on a dedicated client.
 *
 * Used wherever a write spans more than one table and a partial result would be wrong —
 * creating a ticket writes tickets + ticket_events + email_outbox, and a ticket that
 * exists with no confirmation queued is worse than no ticket at all.
 */
export async function tx(fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    // Rollback can itself fail if the connection died mid-transaction. Swallow that one
    // so the original error — the useful one — is what propagates.
    try { await client.query('ROLLBACK'); } catch { /* connection already gone */ }
    throw err;
  } finally {
    client.release();
  }
}

/** Block until the database answers, so the app does not serve 500s during startup. */
export async function waitForDatabase({ attempts = 30, delayMs = 1000 } = {}) {
  for (let i = 1; i <= attempts; i++) {
    try {
      await pool.query('SELECT 1');
      return;
    } catch (err) {
      if (i === attempts) throw err;
      console.log(`[db] not ready (${err.code || err.message}), retry ${i}/${attempts}`);
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }
}
