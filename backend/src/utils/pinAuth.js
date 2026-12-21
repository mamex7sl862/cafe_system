import bcrypt from 'bcryptjs';
import { env } from '../config/env.js';

/**
 * Verifies a 6-digit PIN against a user row and enforces the two-stage lockout rule:
 *   1st lockout (MAX_PIN_ATTEMPTS wrong tries) -> temporary PIN_LOCKOUT_MINUTES lock
 *   2nd lockout (MAX_PIN_ATTEMPTS more wrong tries after expiry) -> permanent lock until owner unlocks
 *
 * Returns:
 *   { ok: true }
 *   { ok: false, status: 401|423, error: string, locked_until?: Date|string, permanently_locked?: boolean }
 *
 * Uses the provided pg client/pool (`db.query`) so callers can run inside or outside a transaction.
 */
export async function verifyUserPinWithLockout(db, user, pin) {
  if (user.permanently_locked) {
    return {
      ok: false,
      status: 423,
      error: 'Account is blocked. Only the owner can unlock this account.',
      permanently_locked: true,
    };
  }

  if (user.locked_until && new Date(user.locked_until) > new Date()) {
    return {
      ok: false,
      status: 423,
      error: `Account is temporarily locked for ${env.PIN_LOCKOUT_MINUTES} minutes due to too many failed PIN attempts. Wait until it expires or ask the owner to unlock it.`,
      locked_until: user.locked_until,
      permanently_locked: false,
    };
  }

  const pinValid = await bcrypt.compare(pin, user.pin_hash);

  if (!pinValid) {
    const { rows: updatedRows } = await db.query(
      `WITH calc AS (
         SELECT
           CASE
             WHEN locked_until IS NOT NULL AND locked_until <= NOW() THEN 1
             ELSE failed_pin_attempts + 1
           END AS next_attempts,
           lockout_count AS prev_lockouts
         FROM users
         WHERE id = $1
       )
       UPDATE users u
       SET failed_pin_attempts = calc.next_attempts,
           lockout_count = CASE
             WHEN calc.next_attempts >= $2 THEN calc.prev_lockouts + 1
             ELSE u.lockout_count
           END,
           locked_until = CASE
             WHEN calc.next_attempts >= $2 AND calc.prev_lockouts = 0
               THEN NOW() + ($3 * INTERVAL '1 minute')
             WHEN calc.next_attempts >= $2 AND calc.prev_lockouts >= 1
               THEN NULL
             ELSE NULL
           END,
           permanently_locked = CASE
             WHEN calc.next_attempts >= $2 AND calc.prev_lockouts >= 1
               THEN TRUE
             ELSE u.permanently_locked
           END,
           updated_at = NOW()
       FROM calc
       WHERE u.id = $1
       RETURNING u.failed_pin_attempts, u.lockout_count, u.locked_until, u.permanently_locked`,
      [user.id, env.MAX_PIN_ATTEMPTS, env.PIN_LOCKOUT_MINUTES]
    );

    const updated = updatedRows[0];
    if (updated?.permanently_locked) {
      return {
        ok: false,
        status: 423,
        error: 'Account is blocked after repeated failed PIN attempts. Only the owner can unlock this account.',
        permanently_locked: true,
      };
    }

    if (updated?.locked_until) {
      return {
        ok: false,
        status: 423,
        error: `Account locked for ${env.PIN_LOCKOUT_MINUTES} minutes after too many failed PIN attempts. After this, another lockout will require the owner to unlock it.`,
        locked_until: updated.locked_until,
        permanently_locked: false,
      };
    }

    return {
      ok: false,
      status: 401,
      error: 'Incorrect PIN',
    };
  }

  await db.query(
    `UPDATE users
     SET failed_pin_attempts = 0,
         lockout_count = 0,
         locked_until = NULL,
         permanently_locked = FALSE,
         updated_at = NOW()
     WHERE id = $1`,
    [user.id]
  );

  return { ok: true };
}
