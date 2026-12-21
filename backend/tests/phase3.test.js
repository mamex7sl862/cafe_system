import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { closePool, query } from '../src/config/db.js';
import { env } from '../src/config/env.js';
import { runMigrations } from '../src/db/migrate.js';
import { runSeed, SEED_USERS } from '../src/db/seed.js';

const app = createApp();
const TEST_USER_PREFIX = 'p3test_';
const escalateUsername = `${TEST_USER_PREFIX}escalate`;

async function loginAs(username, pin) {
  const res = await request(app).post('/api/auth/login').send({ username, pin });
  expect(res.status).toBe(200);
  return res.body.token;
}

describe('Phase 3: Two-Stage Lockout, Cashier Queue & Payment Confirmation', () => {
  const tokens = {};
  let menuItems = [];

  beforeAll(async () => {
    await runMigrations();
    await runSeed();

    // Clean any previous test-only users in cafe_system_test
    await query(`DELETE FROM users WHERE username LIKE $1`, [`${TEST_USER_PREFIX}%`]);

    // Ensure seeded accounts start unlocked
    await query(
      `UPDATE users
       SET failed_pin_attempts = 0, lockout_count = 0, locked_until = NULL, permanently_locked = FALSE
       WHERE username = ANY($1::text[])`,
      [SEED_USERS.map((u) => u.username)]
    );

    for (const u of SEED_USERS) {
      tokens[u.role] = await loginAs(u.username, u.pin);
    }

    const menuRes = await request(app)
      .get('/api/menu?available=true')
      .set('Authorization', `Bearer ${tokens.waiter}`);
    expect(menuRes.status).toBe(200);
    menuItems = menuRes.body.items;
    expect(menuItems.length).toBeGreaterThanOrEqual(2);
  });

  afterAll(async () => {
    await query(`DELETE FROM users WHERE username LIKE $1`, [`${TEST_USER_PREFIX}%`]);
    await closePool();
  });

  it('escalates from 15-min temp lock to permanent lock until owner unlocks', async () => {
    const createRes = await request(app)
      .post('/api/users')
      .set('Authorization', `Bearer ${tokens.owner}`)
      .send({
        name: 'Escalation Test User',
        username: escalateUsername,
        role: 'waiter',
        pin: '654321',
      });
    expect(createRes.status).toBe(201);
    const userId = createRes.body.user.id;

    // 1st cycle: MAX_PIN_ATTEMPTS wrong tries -> temporary 15-min lock
    for (let i = 1; i < env.MAX_PIN_ATTEMPTS; i++) {
      const r = await request(app)
        .post('/api/auth/login')
        .send({ username: escalateUsername, pin: '111111' });
      expect(r.status).toBe(401);
    }
    const firstLock = await request(app)
      .post('/api/auth/login')
      .send({ username: escalateUsername, pin: '111111' });
    expect(firstLock.status).toBe(423);
    expect(firstLock.body.permanently_locked).toBe(false);
    expect(firstLock.body.locked_until).toBeTruthy();

    // Simulate the 15-minute temporary lock expiring
    await query(
      `UPDATE users SET locked_until = NOW() - INTERVAL '1 minute' WHERE id = $1`,
      [userId]
    );

    // 2nd cycle: MAX_PIN_ATTEMPTS more wrong tries -> PERMANENT lock (owner only!)
    for (let i = 1; i < env.MAX_PIN_ATTEMPTS; i++) {
      const r = await request(app)
        .post('/api/auth/login')
        .send({ username: escalateUsername, pin: '222222' });
      expect(r.status).toBe(401);
    }
    const permLock = await request(app)
      .post('/api/auth/login')
      .send({ username: escalateUsername, pin: '222222' });
    expect(permLock.status).toBe(423);
    expect(permLock.body.permanently_locked).toBe(true);
    expect(permLock.body.locked_until).toBeUndefined();

    // Even the CORRECT PIN stays blocked while permanently locked
    const blockedCorrect = await request(app)
      .post('/api/auth/login')
      .send({ username: escalateUsername, pin: '654321' });
    expect(blockedCorrect.status).toBe(423);
    expect(blockedCorrect.body.permanently_locked).toBe(true);

    // Non-owner cannot unlock
    const denied = await request(app)
      .patch(`/api/users/${userId}/unlock`)
      .set('Authorization', `Bearer ${tokens.cashier}`);
    expect(denied.status).toBe(403);

    // Owner unlocks -> clears permanent lock and resets lockout_count
    const unlocked = await request(app)
      .patch(`/api/users/${userId}/unlock`)
      .set('Authorization', `Bearer ${tokens.owner}`);
    expect(unlocked.status).toBe(200);
    expect(unlocked.body.user.permanently_locked).toBe(false);
    expect(unlocked.body.user.lockout_count).toBe(0);
    expect(unlocked.body.user.failed_pin_attempts).toBe(0);

    // Original PIN works again
    const loginOk = await request(app)
      .post('/api/auth/login')
      .send({ username: escalateUsername, pin: '654321' });
    expect(loginOk.status).toBe(200);
  });

  it('restricts GET /api/orders queue access and sorts pending_payment oldest-first (FIFO)', async () => {
    // Waiter & delivery cannot list global queue
    for (const role of ['waiter', 'delivery']) {
      const denied = await request(app)
        .get('/api/orders?status=pending_payment')
        .set('Authorization', `Bearer ${tokens[role]}`);
      expect(denied.status).toBe(403);
    }

    // Invalid status filter rejected
    const badFilter = await request(app)
      .get('/api/orders?status=invalid_status')
      .set('Authorization', `Bearer ${tokens.cashier}`);
    expect(badFilter.status).toBe(400);

    // Create two pending orders sequentially
    const o1 = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${tokens.waiter}`)
      .send({ items: [{ menu_item_id: menuItems[0].id, quantity: 1 }], note: 'First FIFO' });
    expect(o1.status).toBe(201);

    const o2 = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${tokens.delivery}`)
      .send({ items: [{ menu_item_id: menuItems[1].id, quantity: 2 }], note: 'Second FIFO' });
    expect(o2.status).toBe(201);

    const queueRes = await request(app)
      .get('/api/orders?status=pending_payment')
      .set('Authorization', `Bearer ${tokens.cashier}`);
    expect(queueRes.status).toBe(200);

    const ids = queueRes.body.orders.map((o) => o.id);
    expect(ids.indexOf(o1.body.order.id)).toBeLessThan(ids.indexOf(o2.body.order.id));
  });

  it('confirms cash payment only by cashier, ignores tampered amount, and prevents double payment', async () => {
    const item = menuItems[0];
    const orderRes = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${tokens.waiter}`)
      .send({ items: [{ menu_item_id: item.id, quantity: 3 }] });
    expect(orderRes.status).toBe(201);
    const order = orderRes.body.order;
    const expectedTotal = Number((item.price * 3).toFixed(2));
    expect(order.total_amount).toBe(expectedTotal);

    // Unauthenticated rejected
    const unauth = await request(app).post(`/api/orders/${order.id}/confirm-payment`);
    expect(unauth.status).toBe(401);

    // Non-cashier roles rejected
    for (const role of ['waiter', 'delivery', 'order_taker', 'owner']) {
      const deny = await request(app)
        .post(`/api/orders/${order.id}/confirm-payment`)
        .set('Authorization', `Bearer ${tokens[role]}`);
      expect(deny.status).toBe(403);
    }

    // Cashier confirms with tampered amount & note — server MUST use order.total_amount
    const confirmRes = await request(app)
      .post(`/api/orders/${order.id}/confirm-payment`)
      .set('Authorization', `Bearer ${tokens.cashier}`)
      .send({ amount: 0.01, total_amount: 0.01, status: 'delivered', note: 'Exact cash' });

    expect(confirmRes.status).toBe(200);
    expect(confirmRes.body.order.status).toBe('in_progress');
    expect(confirmRes.body.order.paid_at).toBeTruthy();
    expect(confirmRes.body.order.paid_total).toBe(expectedTotal);
    expect(confirmRes.body.payment.amount).toBe(expectedTotal);
    expect(confirmRes.body.payment.note).toBe('Exact cash');
    expect(confirmRes.body.order.payments).toHaveLength(1);

    // Second confirmation attempt returns 409 Conflict
    const doubleRes = await request(app)
      .post(`/api/orders/${order.id}/confirm-payment`)
      .set('Authorization', `Bearer ${tokens.cashier}`);
    expect(doubleRes.status).toBe(409);

    // Payment record itself is immutable
    await expect(
      query(`UPDATE payments SET amount = 1.00 WHERE id = $1`, [confirmRes.body.payment.id])
    ).rejects.toThrow(/immutable/i);
    await expect(
      query(`DELETE FROM payments WHERE id = $1`, [confirmRes.body.payment.id])
    ).rejects.toThrow(/immutable/i);
  });

  it('handles concurrent payment confirmation safely (only one payment row created)', async () => {
    const orderRes = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${tokens.waiter}`)
      .send({ items: [{ menu_item_id: menuItems[1].id, quantity: 1 }] });
    expect(orderRes.status).toBe(201);
    const orderId = orderRes.body.order.id;

    const [r1, r2] = await Promise.all([
      request(app)
        .post(`/api/orders/${orderId}/confirm-payment`)
        .set('Authorization', `Bearer ${tokens.cashier}`),
      request(app)
        .post(`/api/orders/${orderId}/confirm-payment`)
        .set('Authorization', `Bearer ${tokens.cashier}`),
    ]);

    const statuses = [r1.status, r2.status].sort();
    expect(statuses).toEqual([200, 409]);

    const { rows: paymentRows } = await query(
      `SELECT id FROM payments WHERE order_id = $1`,
      [orderId]
    );
    expect(paymentRows).toHaveLength(1);
  });

  it('returns 400/404 for invalid or missing order IDs on confirm-payment', async () => {
    const bad = await request(app)
      .post('/api/orders/notanid/confirm-payment')
      .set('Authorization', `Bearer ${tokens.cashier}`);
    expect(bad.status).toBe(400);

    const missing = await request(app)
      .post('/api/orders/999999/confirm-payment')
      .set('Authorization', `Bearer ${tokens.cashier}`);
    expect(missing.status).toBe(404);
  });
});
