import { Router } from 'express';
import bcrypt from 'bcryptjs';
import { z } from 'zod';
import { query } from '../config/db.js';
import { ALL_ROLES, PIN_REGEX, ROLES, toPublicUser } from '../constants.js';
import { requireAuth, requireRole } from '../middleware/auth.js';

const router = Router();

// Admin/owner manages staff accounts and assigns 6-digit PINs
router.use(requireAuth, requireRole(ROLES.OWNER));

const createUserSchema = z.object({
  name: z.string().trim().min(2, 'Name is required').max(120),
  username: z
    .string()
    .trim()
    .min(3, 'Username must be at least 3 characters')
    .max(60)
    .regex(/^[a-zA-Z0-9._-]+$/, 'Username may only contain letters, numbers, dots, underscores, and hyphens'),
  role: z.enum(ALL_ROLES),
  pin: z.string().regex(PIN_REGEX, 'PIN must be exactly 6 digits'),
});

const resetPinSchema = z.object({
  pin: z.string().regex(PIN_REGEX, 'PIN must be exactly 6 digits'),
});

const userIdSchema = z.coerce.number().int().positive();

router.get('/', async (req, res, next) => {
  try {
    const { rows } = await query(
      `SELECT id, name, username, role, is_active,
              failed_pin_attempts, lockout_count, locked_until, permanently_locked, created_at
       FROM users
       ORDER BY role, name`
    );
    return res.json({ users: rows.map(toPublicUser) });
  } catch (err) {
    return next(err);
  }
});

router.post('/', async (req, res, next) => {
  const parsed = createUserSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({
      error: parsed.error.issues[0]?.message || 'Invalid user data',
    });
  }

  const { name, username, role, pin } = parsed.data;

  try {
    const pinHash = await bcrypt.hash(pin, 10);
    const { rows } = await query(
      `INSERT INTO users (name, username, role, pin_hash)
       VALUES ($1, $2, $3, $4)
       RETURNING id, name, username, role, is_active,
                 failed_pin_attempts, lockout_count, locked_until, permanently_locked, created_at`,
      [name, username, role, pinHash]
    );

    return res.status(201).json({ user: toPublicUser(rows[0]) });
  } catch (err) {
    if (err.code === '23505') {
      return res.status(409).json({ error: 'Username is already taken' });
    }
    return next(err);
  }
});

router.patch('/:id/unlock', async (req, res, next) => {
  const idParsed = userIdSchema.safeParse(req.params.id);
  if (!idParsed.success) {
    return res.status(400).json({ error: 'Invalid user ID' });
  }

  try {
    const { rows } = await query(
      `UPDATE users
       SET failed_pin_attempts = 0,
           lockout_count = 0,
           locked_until = NULL,
           permanently_locked = FALSE,
           updated_at = NOW()
       WHERE id = $1
       RETURNING id, name, username, role, is_active,
                 failed_pin_attempts, lockout_count, locked_until, permanently_locked, created_at`,
      [idParsed.data]
    );

    if (!rows[0]) {
      return res.status(404).json({ error: 'User not found' });
    }

    return res.json({ user: toPublicUser(rows[0]) });
  } catch (err) {
    return next(err);
  }
});

router.patch('/:id/pin', async (req, res, next) => {
  const idParsed = userIdSchema.safeParse(req.params.id);
  if (!idParsed.success) {
    return res.status(400).json({ error: 'Invalid user ID' });
  }

  const parsed = resetPinSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({
      error: parsed.error.issues[0]?.message || 'PIN must be exactly 6 digits',
    });
  }

  try {
    const pinHash = await bcrypt.hash(parsed.data.pin, 10);
    const { rows } = await query(
      `UPDATE users
       SET pin_hash = $1,
           failed_pin_attempts = 0,
           lockout_count = 0,
           locked_until = NULL,
           permanently_locked = FALSE,
           updated_at = NOW()
       WHERE id = $2
       RETURNING id, name, username, role, is_active,
                 failed_pin_attempts, lockout_count, locked_until, permanently_locked, created_at`,
      [pinHash, idParsed.data]
    );

    if (!rows[0]) {
      return res.status(404).json({ error: 'User not found' });
    }

    return res.json({ user: toPublicUser(rows[0]) });
  } catch (err) {
    return next(err);
  }
});

export default router;
