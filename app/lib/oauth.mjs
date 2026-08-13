// Google and Microsoft sign-in: OpenID Connect authorization code flow with PKCE.
//
// Hand-rolled against global fetch rather than pulling in passport and two strategies.
// The flow is about a hundred lines and the dependency surface of the alternative is
// enormous for what amounts to two HTTP calls and a base64 decode.
//
// ON NOT VERIFYING THE id_token SIGNATURE. The token is fetched by this server directly
// from the provider's token endpoint over TLS, with the client secret, in response to a
// code we just issued. OpenID Connect Core 3.1.3.7 clause 6 explicitly permits skipping
// signature validation in exactly that case — the TLS channel plus client authentication
// is the assurance. The claims that matter are still checked below (iss, aud, exp, nonce).
// This would NOT be safe for an implicit-flow token arriving via the browser.

import crypto from 'node:crypto';
import { one, query } from './db.mjs';
import { getSettings } from './settings.mjs';
import { badRequest, HttpError } from './async-router.mjs';
import { signValue, unsignValue } from './auth.mjs';

const STATE_COOKIE = 'hd_oauth';
const STATE_TTL_MS = 10 * 60 * 1000;

export const PROVIDERS = {
  google: {
    label: 'Google',
    settingsKey: 'oauth_google',
    scope: 'openid email profile',
    issuers: ['https://accounts.google.com', 'accounts.google.com'],
    authorizeUrl: () => 'https://accounts.google.com/o/oauth2/v2/auth',
    tokenUrl: () => 'https://oauth2.googleapis.com/token',
    // Ask for a refresh-free, always-prompt-account-choice experience. Without
    // prompt=select_account a second person on a shared machine is silently signed in as
    // whoever the browser last used.
    extraAuthParams: () => ({ prompt: 'select_account' }),
    subColumn: 'google_sub',
  },
  microsoft: {
    label: 'Microsoft',
    settingsKey: 'oauth_microsoft',
    scope: 'openid email profile',
    // Entra stamps the tenant GUID into the issuer, so it cannot be compared to a fixed
    // string. Validated by shape instead; see verifyClaims().
    issuers: null,
    authorizeUrl: (cfg) =>
      `https://login.microsoftonline.com/${encodeURIComponent(cfg.tenant || 'common')}/oauth2/v2.0/authorize`,
    tokenUrl: (cfg) =>
      `https://login.microsoftonline.com/${encodeURIComponent(cfg.tenant || 'common')}/oauth2/v2.0/token`,
    extraAuthParams: () => ({ prompt: 'select_account' }),
    subColumn: 'microsoft_sub',
  },
};

export function redirectUri(provider) {
  return `${process.env.HD_ORIGIN.replace(/\/$/, '')}/auth/${provider}/callback`;
}

/** Which providers an admin has configured, for the sign-in page. */
export async function enabledProviders() {
  const out = [];
  for (const [name, spec] of Object.entries(PROVIDERS)) {
    const cfg = await getSettings(spec.settingsKey);
    if (cfg.enabled && cfg.client_id && cfg.client_secret) {
      out.push({ name, label: spec.label });
    }
  }
  return out;
}

async function providerConfig(provider) {
  const spec = PROVIDERS[provider];
  if (!spec) throw badRequest('Unknown sign-in provider');

  const cfg = await getSettings(spec.settingsKey);
  if (!cfg.enabled || !cfg.client_id || !cfg.client_secret) {
    throw new HttpError(400, `${spec.label} sign-in is not configured`);
  }
  return { spec, cfg };
}

// ---------------------------------------------------------------------------
// Step 1 — send the browser to the provider
// ---------------------------------------------------------------------------

export async function beginAuth(provider, req, res, nextPath = '/') {
  const { spec, cfg } = await providerConfig(provider);

  const nonce = crypto.randomBytes(16).toString('base64url');
  const verifier = crypto.randomBytes(32).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');

  // The state travels through the provider; the cookie stays with the browser. Requiring
  // both to agree is what makes a forged callback useless — an attacker can replay a
  // state string but cannot set a cookie on the victim's browser for this origin.
  const payload = JSON.stringify({ provider, nonce, verifier, next: safeNext(nextPath), t: Date.now() });
  const state = signValue(Buffer.from(payload).toString('base64url'));

  res.cookie(STATE_COOKIE, state, {
    httpOnly: true,
    secure: true,
    // 'lax' would work for the top-level GET redirect back from the provider, but the
    // callback is a cross-site navigation and Lax is exactly the boundary case browsers
    // have changed their minds about. 'none' with Secure is unambiguous and the cookie
    // carries no authority of its own — it is one half of a nonce pair.
    sameSite: 'none',
    path: '/auth',
    maxAge: STATE_TTL_MS,
  });

  const params = new URLSearchParams({
    client_id: cfg.client_id,
    response_type: 'code',
    redirect_uri: redirectUri(provider),
    scope: spec.scope,
    state,
    nonce,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    ...spec.extraAuthParams(cfg),
  });

  res.redirect(`${spec.authorizeUrl(cfg)}?${params}`);
}

// ---------------------------------------------------------------------------
// Step 2 — the provider sends the browser back
// ---------------------------------------------------------------------------

/** Returns { user, next }. Throws HttpError with a message fit to show the user. */
export async function completeAuth(provider, req, res) {
  const { spec, cfg } = await providerConfig(provider);

  if (req.query.error) {
    throw new HttpError(400, describeProviderError(String(req.query.error)));
  }
  const code = String(req.query.code || '');
  if (!code) throw badRequest('Sign-in did not return an authorization code');

  // --- state: must match the cookie, byte for byte ---
  const cookieState = req.cookies?.[STATE_COOKIE];
  const queryState = String(req.query.state || '');
  res.clearCookie(STATE_COOKIE, { httpOnly: true, secure: true, sameSite: 'none', path: '/auth' });

  if (!cookieState || !queryState || cookieState !== queryState) {
    throw badRequest('Sign-in expired or was interrupted. Please try again.');
  }

  const raw = unsignValue(queryState);
  if (!raw) throw badRequest('Sign-in state failed verification. Please try again.');

  let st;
  try {
    st = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
  } catch {
    throw badRequest('Sign-in state was malformed. Please try again.');
  }
  if (st.provider !== provider) throw badRequest('Sign-in provider mismatch.');
  if (Date.now() - st.t > STATE_TTL_MS) {
    throw badRequest('Sign-in took too long and expired. Please try again.');
  }

  // --- exchange the code ---
  const body = new URLSearchParams({
    grant_type: 'authorization_code',
    code,
    redirect_uri: redirectUri(provider),
    client_id: cfg.client_id,
    client_secret: cfg.client_secret,
    code_verifier: st.verifier,
  });

  const resp = await fetch(spec.tokenUrl(cfg), {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body,
    signal: AbortSignal.timeout(15_000),
  });

  const text = await resp.text();
  if (!resp.ok) {
    // The provider's error body names the actual misconfiguration (a redirect URI that
    // does not match, usually). Log it in full; show the user something short.
    console.error(`[oauth] ${provider} token exchange failed ${resp.status}: ${text.slice(0, 500)}`);
    throw new HttpError(502, `${spec.label} rejected the sign-in. Check the client ID, secret and redirect URI in Admin → Sign-in.`);
  }

  let tokens;
  try { tokens = JSON.parse(text); } catch {
    throw new HttpError(502, `${spec.label} returned an unreadable token response.`);
  }
  if (!tokens.id_token) throw new HttpError(502, `${spec.label} returned no id_token.`);

  const claims = decodeJwtPayload(tokens.id_token);
  verifyClaims(provider, spec, cfg, claims, st.nonce);

  const email = String(claims.email || claims.preferred_username || '').trim().toLowerCase();
  if (!email || !email.includes('@')) {
    throw new HttpError(400, `${spec.label} did not release an email address for this account.`);
  }
  // Google states explicitly whether the address is verified. An unverified one can be
  // anything the account holder typed, so it must not match an existing account by email.
  if (claims.email_verified === false) {
    throw new HttpError(403, 'That account has an unverified email address.');
  }

  const domain = email.split('@').pop();
  const allowed = Array.isArray(cfg.allowed_domains) ? cfg.allowed_domains.filter(Boolean) : [];
  if (allowed.length && !allowed.map((d) => d.toLowerCase().replace(/^@/, '')).includes(domain)) {
    throw new HttpError(403, `Accounts at ${domain} are not permitted to sign in here.`);
  }

  const name = String(claims.name || claims.given_name || email.split('@')[0]).slice(0, 200);
  const user = await linkOrCreateUser(spec.subColumn, String(claims.sub), email, name);

  return { user, next: safeNext(st.next) };
}

/**
 * Match an incoming federated identity to a local account.
 *
 * Order matters. The provider's subject claim is checked first because it is the stable
 * identifier — an address can be reassigned to a different person, the subject cannot.
 * Only when no account carries this subject do we fall back to matching on the verified
 * email address, which is what links a Google login to an account an admin pre-created.
 */
async function linkOrCreateUser(subColumn, sub, email, name) {
  const bySub = await one(
    `SELECT id, is_active FROM users WHERE ${subColumn} = $1`, [sub],
  );
  if (bySub) {
    if (!bySub.is_active) throw new HttpError(403, 'That account has been disabled.');
    // Keep the display name fresh, but never overwrite a name with an empty one.
    await query(
      `UPDATE users SET email = $2, name = COALESCE(NULLIF($3,''), name) WHERE id = $1`,
      [bySub.id, email, name],
    );
    return Number(bySub.id);
  }

  const byEmail = await one('SELECT id, is_active FROM users WHERE email = $1', [email]);
  if (byEmail) {
    if (!byEmail.is_active) throw new HttpError(403, 'That account has been disabled.');
    await query(
      `UPDATE users SET ${subColumn} = $2, name = COALESCE(NULLIF(NULLIF($3,''), name), name)
        WHERE id = $1`,
      [byEmail.id, sub, name],
    );
    return Number(byEmail.id);
  }

  const general = await getSettings('general');
  if (!general.auto_create_users) {
    throw new HttpError(403, 'No help desk account exists for that address. Ask an administrator to add you.');
  }

  const created = await one(
    `INSERT INTO users (email, name, ${subColumn}, is_active) VALUES ($1, $2, $3, true)
     RETURNING id`,
    [email, name, sub],
  );
  return Number(created.id);
}

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

function decodeJwtPayload(token) {
  const parts = String(token).split('.');
  if (parts.length !== 3) throw new HttpError(502, 'Malformed id_token');
  try {
    return JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  } catch {
    throw new HttpError(502, 'Unreadable id_token payload');
  }
}

function verifyClaims(provider, spec, cfg, claims, nonce) {
  // aud must be this client. Without it, an id_token minted for a DIFFERENT application
  // by the same provider would be accepted here — the classic confused-deputy on OIDC.
  const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!aud.includes(cfg.client_id)) {
    throw new HttpError(403, 'Sign-in token was issued for a different application.');
  }

  if (typeof claims.exp === 'number' && claims.exp * 1000 < Date.now() - 60_000) {
    throw new HttpError(403, 'Sign-in token has expired.');
  }

  // nonce ties this token to the authorize request we just made, defeating replay of a
  // token captured from another session.
  if (claims.nonce && claims.nonce !== nonce) {
    throw new HttpError(403, 'Sign-in token did not match this request.');
  }

  const iss = String(claims.iss || '');
  if (spec.issuers) {
    if (!spec.issuers.includes(iss)) {
      throw new HttpError(403, `Unexpected token issuer: ${iss}`);
    }
  } else if (provider === 'microsoft') {
    // Tenant-specific: https://login.microsoftonline.com/<guid>/v2.0
    // Matched by shape because the GUID varies per organisation, and when tenant is
    // 'common' it is the signing-in user's home tenant rather than anything we configured.
    if (!/^https:\/\/login\.microsoftonline\.com\/[0-9a-f-]{36}\/v2\.0$/i.test(iss)
        && iss !== 'https://login.microsoftonline.com/common/v2.0') {
      throw new HttpError(403, `Unexpected token issuer: ${iss}`);
    }
    // A specific tenant was configured, so the token must come from that tenant.
    if (cfg.tenant && cfg.tenant !== 'common' && claims.tid && claims.tid !== cfg.tenant) {
      throw new HttpError(403, 'That account belongs to a different Microsoft organisation.');
    }
  }
}

/** Only ever redirect to a path on this site — never to an absolute URL a caller supplied. */
function safeNext(value) {
  const s = String(value || '/');
  // Reject anything that is not a single-slash-rooted path: '//evil.com' is a
  // protocol-relative URL that browsers follow off-site.
  if (!s.startsWith('/') || s.startsWith('//')) return '/';
  return s;
}

function describeProviderError(code) {
  switch (code) {
    case 'access_denied':
      return 'Sign-in was cancelled.';
    case 'consent_required':
    case 'interaction_required':
      return 'That account needs additional consent before it can sign in.';
    default:
      return `Sign-in failed (${code}).`;
  }
}
