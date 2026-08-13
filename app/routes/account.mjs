// The signed-in person's own settings: display name, theme, avatar, password.
// Mounted at /api/account.

import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { asyncRouter, badRequest } from '../lib/async-router.mjs';
import { requireUser, hashPassword, verifyPassword } from '../lib/auth.mjs';
import { one, query } from '../lib/db.mjs';

const router = asyncRouter();

const UPLOAD_ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'uploads');
const AVATAR_DIR = path.join(UPLOAD_ROOT, 'avatars');

// Themes the stylesheet actually implements. Anything else is rejected rather than stored
// and silently ignored, so a bad value cannot make the UI unstyled.
export const THEMES = ['system', 'light', 'dark', 'ocean', 'forest', 'high-contrast'];

// The browser downsizes to a 256px square JPEG before upload (see public/settings.js), so
// a legitimate avatar is 15-40kB. 300kB is generous headroom and still small enough that
// a malicious one cannot fill the volume.
const MAX_AVATAR_BYTES = 300 * 1024;

// Magic bytes, checked against the decoded image rather than trusting the data: URL's
// declared media type — which is attacker-supplied and means nothing.
const SIGNATURES = [
  { ext: 'jpg',  bytes: [0xff, 0xd8, 0xff] },
  { ext: 'png',  bytes: [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] },
  // WebP is 'RIFF' .... 'WEBP'; the size field between them is skipped.
  { ext: 'webp', bytes: [0x52, 0x49, 0x46, 0x46], at8: [0x57, 0x45, 0x42, 0x50] },
];

function detectImage(buffer) {
  for (const sig of SIGNATURES) {
    const headOk = sig.bytes.every((b, i) => buffer[i] === b);
    const tailOk = !sig.at8 || sig.at8.every((b, i) => buffer[8 + i] === b);
    if (headOk && tailOk) return sig.ext;
  }
  return null;
}

router.get('/', requireUser, async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json({
    id: req.user.id,
    email: req.user.email,
    name: req.user.name,
    theme: req.user.theme,
    avatar_url: req.user.avatar_path ? `/uploads/${req.user.avatar_path}` : null,
    has_password: req.user.has_password,
    themes: THEMES,
  });
});

router.patch('/', requireUser, async (req, res) => {
  const sets = [];
  const params = [];
  const set = (sql, value) => { params.push(value); sets.push(sql.replace('?', `$${params.length}`)); };

  if (req.body?.name !== undefined) {
    const name = String(req.body.name).trim().slice(0, 200);
    if (!name) throw badRequest('Name cannot be empty');
    set('name = ?', name);
  }

  if (req.body?.theme !== undefined) {
    const theme = String(req.body.theme);
    if (!THEMES.includes(theme)) throw badRequest('Unknown theme');
    set('theme = ?', theme);
  }

  if (!sets.length) throw badRequest('Nothing to change');

  params.push(req.user.id);
  await query(`UPDATE users SET ${sets.join(', ')} WHERE id = $${params.length}`, params);
  res.json({ ok: true });
});

/**
 * Replace the avatar.
 *
 * Accepts a base64 data URL rather than multipart. The browser has already resized and
 * re-encoded the image on a canvas, which both bounds the upload and strips EXIF — so
 * no multipart parser dependency, and no location metadata from a phone photo lands on
 * the server.
 */
router.post('/avatar', requireUser, async (req, res) => {
  const dataUrl = String(req.body?.data || '');
  const match = /^data:image\/(png|jpe?g|webp);base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl);
  if (!match) throw badRequest('Send a PNG, JPEG or WebP image');

  const buffer = Buffer.from(match[2], 'base64');
  if (buffer.length === 0) throw badRequest('That image is empty');
  if (buffer.length > MAX_AVATAR_BYTES) {
    throw badRequest(`Image must be under ${Math.round(MAX_AVATAR_BYTES / 1024)}kB`);
  }

  const ext = detectImage(buffer);
  if (!ext) throw badRequest('That file is not a valid image');

  await fs.mkdir(AVATAR_DIR, { recursive: true });

  // The random suffix is what makes the long cache header on /uploads safe: a replaced
  // avatar gets a new URL, so no browser or edge cache serves the previous one.
  const filename = `${req.user.id}-${crypto.randomBytes(8).toString('hex')}.${ext}`;
  await fs.writeFile(path.join(AVATAR_DIR, filename), buffer, { mode: 0o644 });

  const previous = await one('SELECT avatar_path FROM users WHERE id = $1', [req.user.id]);
  await query('UPDATE users SET avatar_path = $2 WHERE id = $1',
    [req.user.id, `avatars/${filename}`]);

  // Best-effort cleanup of the file it replaced. A failure here leaks one small file and
  // must not fail the request the user just made.
  if (previous?.avatar_path) {
    const old = path.join(UPLOAD_ROOT, previous.avatar_path);
    // Confirm the stored path really is inside the uploads tree before unlinking it.
    if (old.startsWith(`${AVATAR_DIR}${path.sep}`)) {
      await fs.unlink(old).catch(() => {});
    }
  }

  res.json({ avatar_url: `/uploads/avatars/${filename}` });
});

router.delete('/avatar', requireUser, async (req, res) => {
  const current = await one('SELECT avatar_path FROM users WHERE id = $1', [req.user.id]);
  await query('UPDATE users SET avatar_path = NULL WHERE id = $1', [req.user.id]);

  if (current?.avatar_path) {
    const file = path.join(UPLOAD_ROOT, current.avatar_path);
    if (file.startsWith(`${AVATAR_DIR}${path.sep}`)) await fs.unlink(file).catch(() => {});
  }
  res.json({ ok: true });
});

/**
 * Change or set a password.
 *
 * An account created through Google or Microsoft has no password; setting one is allowed
 * and gives a fallback if the provider is unreachable. Changing an existing one requires
 * the current password, so a borrowed unlocked browser cannot lock the owner out.
 */
router.post('/password', requireUser, async (req, res) => {
  const current = String(req.body?.current || '');
  const next = String(req.body?.next || '');

  if (next.length < 12) throw badRequest('New password must be at least 12 characters');
  if (next.length > 200) throw badRequest('New password is too long');

  const row = await one('SELECT password_hash FROM users WHERE id = $1', [req.user.id]);

  if (row?.password_hash) {
    if (!verifyPassword(current, row.password_hash)) {
      throw badRequest('Current password is incorrect');
    }
  }

  await query('UPDATE users SET password_hash = $2 WHERE id = $1',
    [req.user.id, hashPassword(next)]);

  // Every other session is ended: if the old password had leaked, this is what evicts
  // whoever was using it. The current session is kept so the user is not signed out of
  // the tab they just used.
  await query('DELETE FROM sessions WHERE user_id = $1 AND id <> $2',
    [req.user.id, req.sessionId]);

  res.json({ ok: true });
});

export default router;
