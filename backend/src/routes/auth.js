import { Router } from 'express';
import jwt from 'jsonwebtoken';
import { z } from 'zod';
import { pool, query } from '../config/db.js';
import { env } from '../config/env.js';
import { PIN_REGEX, toPublicUser } from '../constants.js';
import { AUTH_COOKIE_NAME, requireAuth } from '../middleware/auth.js';
import { verifyUserPinWithLockout } from '../utils/pinAuth.js';

const router = Router();

const loginSchema = z.object({
  username: z.string().trim().min(1, 'Username is required').max(100),
  pin: z.string().regex(PIN_REGEX, 'PIN must be exactly 6 digits'),
});

router.post('/login', async (req, res, next) => {
  const parsed = loginSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({
      error: parsed.error.issues[0]?.message || 'Invalid login details',
    });
  }

  const { username, pin } = parsed.data;

  try {
    const { rows } = await query(
      `SELECT id, name, username, role, pin_hash, is_active,
              failed_pin_attempts, lockout_count, locked_until, permanently_locked, created_at
       FROM users
       WHERE LOWER(username) = LOWER($1)`,
      [username]
    );

    const user = rows[0];
    if (!user || !user.is_active) {
      return res.status(401).json({ error: 'Invalid username or PIN' });
    }

    const result = await verifyUserPinWithLockout(pool, user, pin);
    if (!result.ok) {
      const payload = {
        error: result.status === 401 ? 'Invalid username or PIN' : result.error,
      };
      if (result.permanently_locked !== undefined) {
        payload.permanently_locked = result.permanently_locked;
      }
      if (result.locked_until) {
        payload.locked_until = result.locked_until;
      }
      return res.status(result.status).json(payload);
    }

    const { rows: resetRows } = await query(
      `SELECT id, name, username, role, is_active,
              failed_pin_attempts, lockout_count, locked_until, permanently_locked, created_at
       FROM users
       WHERE id = $1`,
      [user.id]
    );

    const safeUser = toPublicUser(resetRows[0]);
    const token = jwt.sign(
      { sub: safeUser.id, role: safeUser.role },
      env.JWT_SECRET,
      { expiresIn: env.JWT_EXPIRES_IN }
    );

    res.cookie(AUTH_COOKIE_NAME, token, {
      httpOnly: true,
      sameSite: 'lax',
      secure: env.NODE_ENV === 'production',
      path: '/',
    });

    return res.json({
      token,
      user: safeUser,
    });
  } catch (err) {
    return next(err);
  }
});

router.post('/logout', (req, res) => {
  res.clearCookie(AUTH_COOKIE_NAME, {
    httpOnly: true,
    sameSite: 'lax',
    secure: env.NODE_ENV === 'production',
    path: '/',
  });
  return res.json({ message: 'Logged out' });
});

router.get('/me', requireAuth, (req, res) => {
  return res.json({ user: req.user });
});

export default router;
