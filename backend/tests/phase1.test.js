import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { closePool, query } from '../src/config/db.js';
import { env } from '../src/config/env.js';
import { runMigrations } from '../src/db/migrate.js';
import { runSeed, SEED_USERS } from '../src/db/seed.js';

const app = createApp();

const TEST_USER_PREFIX = 'p1test_';
const lockoutUsername = `${TEST_USER_PREFIX}lockout`;
const createdUsername = `${TEST_USER_PREFIX}created`;

async function cleanupTestUsers() {
  await query(`DELETE FROM payments WHERE recorded_by IN (SELECT id FROM users WHERE username LIKE $1)`, [
    `${TEST_USER_PREFIX}%`,
  ]).catch(() => {});
  await query(`DELETE FROM users WHERE username LIKE $1`, [`${TEST_USER_PREFIX}%`]);
}

async function loginAs(username, pin) {
  const res = await request(app).post('/api/auth/login').send({ username, pin });
  return res;
}

describe('Phase 1: Database, Seed, PIN Auth & Role Restrictions', () => {
  beforeAll(async () => {
    await runMigrations();
    await runSeed();
    await cleanupTestUsers();
  });

  afterAll(async () => {
    // Restore clean attempt counts for seeded users
    await query(
      `UPDATE users SET failed_pin_attempts = 0, locked_until = NULL WHERE username = ANY($1::text[])`,
      [SEED_USERS.map((u) => u.username)]
    );
    await cleanupTestUsers();
    await closePool();
  });

  it('GET /api/health confirms database connection and ETB currency', async () => {
    const res = await request(app).get('/api/health');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      status: 'ok',
      database: 'connected',
      currency: 'ETB',
    });
  });

  it('creates all required database tables', async () => {
    const { rows } = await query(`
      SELECT tablename
      FROM pg_tables
      WHERE schemaname = 'public'
    `);
    const names = rows.map((r) => r.tablename);
    for (const required of ['users', 'menu_items', 'orders', 'order_items', 'payments', 'order_changes']) {
      expect(names).toContain(required);
    }
  });

  it('seeds all roles and categories idempotently with hashed 6-digit PINs', async () => {
    const secondRun = await runSeed();
    expect(secondRun.usersInserted).toBe(0);
    expect(secondRun.menuInserted).toBe(0);

    const { rows: users } = await query(`SELECT username, role, pin_hash FROM users WHERE username = ANY($1::text[])`, [
      SEED_USERS.map((u) => u.username),
    ]);
    expect(users.length).toBe(SEED_USERS.length);
    for (const u of users) {
      const seeded = SEED_USERS.find((s) => s.username === u.username);
      expect(u.pin_hash).not.toBe(seeded.pin);
      expect(u.pin_hash.startsWith('$2')).toBe(true);
    }

    const { rows: categories } = await query(`SELECT DISTINCT category FROM menu_items`);
    expect(categories.map((c) => c.category).sort()).toEqual([
      'breakfast',
      'hot_drinks',
      'lunch',
      'snacks',
    ]);

    const { rows: unavailable } = await query(`SELECT name FROM menu_items WHERE available = false`);
    expect(unavailable.length).toBeGreaterThan(0);
  });

  it('blocks UPDATE and DELETE on payments via database trigger (rolled back)', async () => {
    const { pool } = await import('../src/config/db.js');
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const { rows: [waiter] } = await client.query(`SELECT id FROM users WHERE username = 'waiter1'`);
      const { rows: [cashier] } = await client.query(`SELECT id FROM users WHERE username = 'cashier'`);
      const { rows: [order] } = await client.query(
        `INSERT INTO orders (waiter_id, order_type, status, total_amount)
         VALUES ($1, 'dine_in', 'in_progress', 50.00) RETURNING id`,
        [waiter.id]
      );
      const { rows: [payment] } = await client.query(
        `INSERT INTO payments (order_id, amount, recorded_by, note)
         VALUES ($1, 50.00, $2, 'phase1 trigger test') RETURNING id`,
        [order.id, cashier.id]
      );

      await client.query('SAVEPOINT before_update');
      await expect(
        client.query(`UPDATE payments SET amount = 10.00 WHERE id = $1`, [payment.id])
      ).rejects.toThrow(/immutable/i);
      await client.query('ROLLBACK TO SAVEPOINT before_update');

      await client.query('SAVEPOINT before_delete');
      await expect(
        client.query(`DELETE FROM payments WHERE id = $1`, [payment.id])
      ).rejects.toThrow(/immutable/i);
      await client.query('ROLLBACK TO SAVEPOINT before_delete');

      await client.query('ROLLBACK');
    } finally {
      client.release();
    }
  });

  it('rejects non-6-digit PINs with 400', async () => {
    const resShort = await loginAs('waiter1', '1234');
    expect(resShort.status).toBe(400);

    const resAlpha = await loginAs('waiter1', '12345a');
    expect(resAlpha.status).toBe(400);
  });

  it('logs in with valid 6-digit PIN, hides pin_hash, and rejects invalid PIN', async () => {
    const bad = await loginAs('waiter1', '999999');
    expect(bad.status).toBe(401);

    const ok = await loginAs('WAITER1', '400004');
    expect(ok.status).toBe(200);
    expect(ok.body.token).toBeTruthy();
    expect(ok.body.user.role).toBe('waiter');
    expect(ok.body.user.pin_hash).toBeUndefined();
    expect(ok.body.user.failed_pin_attempts).toBe(0);
    expect(ok.headers['set-cookie']?.some((c) => c.startsWith('cafe_token='))).toBe(true);
  });

  it('enforces wrong-PIN lockout and lets owner unlock via PIN reset', async () => {
    const ownerRes = await loginAs('owner', '100001');
    const ownerToken = ownerRes.body.token;

    const createRes = await request(app)
      .post('/api/users')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        name: 'Lockout Test User',
        username: lockoutUsername,
        role: 'waiter',
        pin: '654321',
      });
    expect(createRes.status).toBe(201);
    const createdId = createRes.body.user.id;

    // Trigger MAX_PIN_ATTEMPTS wrong tries
    for (let i = 1; i < env.MAX_PIN_ATTEMPTS; i++) {
      const r = await loginAs(lockoutUsername, '111111');
      expect(r.status).toBe(401);
    }

    const lockingAttempt = await loginAs(lockoutUsername, '111111');
    expect(lockingAttempt.status).toBe(423);
    expect(lockingAttempt.body.locked_until).toBeTruthy();

    // Even the CORRECT PIN must be blocked while locked
    const blockedCorrect = await loginAs(lockoutUsername, '654321');
    expect(blockedCorrect.status).toBe(423);

    // Owner resets PIN and unlocks
    const resetRes = await request(app)
      .patch(`/api/users/${createdId}/pin`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ pin: '123456' });
    expect(resetRes.status).toBe(200);
    expect(resetRes.body.user.locked_until).toBeNull();
    expect(resetRes.body.user.failed_pin_attempts).toBe(0);

    // Now login works with the new PIN
    const afterReset = await loginAs(lockoutUsername, '123456');
    expect(afterReset.status).toBe(200);
  });

  it('enforces authentication (401) and strict role restrictions (403) across all 5 roles', async () => {
    const endpoints = {
      waiter: '/api/role-check/waiter',
      delivery: '/api/role-check/delivery',
      cashier: '/api/role-check/cashier',
      order_taker: '/api/role-check/order-taker',
      owner: '/api/role-check/owner',
    };

    // Unauthenticated
    const unauth = await request(app).get('/api/auth/me');
    expect(unauth.status).toBe(401);

    const badToken = await request(app)
      .get('/api/auth/me')
      .set('Authorization', 'Bearer not-a-real-token');
    expect(badToken.status).toBe(401);

    for (const url of Object.values(endpoints)) {
      const r = await request(app).get(url);
      expect(r.status).toBe(401);
    }

    // Matrix check: each role succeeds ONLY on its own endpoint
    const tokens = {};
    for (const u of SEED_USERS) {
      const res = await loginAs(u.username, u.pin);
      expect(res.status).toBe(200);
      tokens[u.role] = res.body.token;
    }

    for (const [role, token] of Object.entries(tokens)) {
      for (const [targetRole, url] of Object.entries(endpoints)) {
        const res = await request(app)
          .get(url)
          .set('Authorization', `Bearer ${token}`);
        if (role === targetRole) {
          expect(res.status).toBe(200);
        } else {
          expect(res.status).toBe(403);
        }
      }
    }

    // Only owner can manage staff users and PINs
    for (const [role, token] of Object.entries(tokens)) {
      const res = await request(app)
        .get('/api/users')
        .set('Authorization', `Bearer ${token}`);
      if (role === 'owner') {
        expect(res.status).toBe(200);
        expect(res.body.users.every((u) => u.pin_hash === undefined)).toBe(true);
      } else {
        expect(res.status).toBe(403);
      }
    }

    // Owner creates a delivery user and that user logs in with role 'delivery'
    const createDelivery = await request(app)
      .post('/api/users')
      .set('Authorization', `Bearer ${tokens.owner}`)
      .send({
        name: 'New Delivery',
        username: createdUsername,
        role: 'delivery',
        pin: '789012',
      });
    expect(createDelivery.status).toBe(201);
    const deliveryLogin = await loginAs(createdUsername, '789012');
    expect(deliveryLogin.status).toBe(200);
    expect(deliveryLogin.body.user.role).toBe('delivery');
  });
});
