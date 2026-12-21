import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { closePool, query } from '../src/config/db.js';
import { env } from '../src/config/env.js';
import { runMigrations } from '../src/db/migrate.js';
import { runSeed, SEED_USERS } from '../src/db/seed.js';

const app = createApp();
const TEST_USER_PREFIX = 'p4test_';

async function loginAs(username, pin) {
  const res = await request(app).post('/api/auth/login').send({ username, pin });
  expect(res.status).toBe(200);
  return res.body.token;
}

describe('Phase 4: Order Taker Queue, Ready Guard & PIN Handover', () => {
  const tokens = {};
  let menuItem = null;

  beforeAll(async () => {
    await runMigrations();
    await runSeed();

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
    menuItem = menuRes.body.items[0];
  });

  afterAll(async () => {
    await query(
      `UPDATE users
       SET failed_pin_attempts = 0, lockout_count = 0, locked_until = NULL, permanently_locked = FALSE
       WHERE username = ANY($1::text[])`,
      [SEED_USERS.map((u) => u.username)]
    );
    await closePool();
  });

  async function createOrderAs(roleToken, qty = 1) {
    const res = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${roleToken}`)
      .send({ items: [{ menu_item_id: menuItem.id, quantity: qty }] });
    expect(res.status).toBe(201);
    return res.body.order;
  }

  async function payOrder(orderId) {
    const res = await request(app)
      .post(`/api/orders/${orderId}/confirm-payment`)
      .set('Authorization', `Bearer ${tokens.cashier}`);
    expect(res.status).toBe(200);
    return res.body.order;
  }

  it('hides unpaid pending_payment orders from the order taker queue and blocks marking them ready/delivered', async () => {
    const unpaid = await createOrderAs(tokens.waiter);

    // Explicit filter for pending_payment denied for order_taker
    const deniedFilter = await request(app)
      .get('/api/orders?status=pending_payment')
      .set('Authorization', `Bearer ${tokens.order_taker}`);
    expect(deniedFilter.status).toBe(403);

    // Default order_taker list excludes pending_payment orders
    const defaultList = await request(app)
      .get('/api/orders')
      .set('Authorization', `Bearer ${tokens.order_taker}`);
    expect(defaultList.status).toBe(200);
    expect(defaultList.body.orders.some((o) => o.id === unpaid.id)).toBe(false);

    // Cannot mark unpaid order ready or delivered
    const readyRes = await request(app)
      .post(`/api/orders/${unpaid.id}/ready`)
      .set('Authorization', `Bearer ${tokens.order_taker}`);
    expect(readyRes.status).toBe(409);

    const deliverRes = await request(app)
      .post(`/api/orders/${unpaid.id}/deliver`)
      .set('Authorization', `Bearer ${tokens.order_taker}`)
      .send({ pin: '400004' });
    expect(deliverRes.status).toBe(409);
  });

  it('restricts ready and deliver actions to order_taker only', async () => {
    const order = await createOrderAs(tokens.waiter);
    await payOrder(order.id);

    const unauthReady = await request(app).post(`/api/orders/${order.id}/ready`);
    expect(unauthReady.status).toBe(401);

    const unauthDeliver = await request(app)
      .post(`/api/orders/${order.id}/deliver`)
      .send({ pin: '400004' });
    expect(unauthDeliver.status).toBe(401);

    for (const role of ['waiter', 'delivery', 'cashier', 'owner']) {
      const r1 = await request(app)
        .post(`/api/orders/${order.id}/ready`)
        .set('Authorization', `Bearer ${tokens[role]}`);
      expect(r1.status).toBe(403);

      const r2 = await request(app)
        .post(`/api/orders/${order.id}/deliver`)
        .set('Authorization', `Bearer ${tokens[role]}`)
        .send({ pin: '400004' });
      expect(r2.status).toBe(403);
    }
  });

  it('blocks marking an order ready while an order change is pending', async () => {
    const order = await createOrderAs(tokens.waiter);
    await payOrder(order.id);

    const { rows: [waiter] } = await query(`SELECT id FROM users WHERE username = 'waiter1'`);
    const { rows: [change] } = await query(
      `INSERT INTO order_changes (order_id, requested_by, status, note)
       VALUES ($1, $2, 'pending_approval', 'Add 1 macchiato')
       RETURNING id`,
      [order.id, waiter.id]
    );

    const blockedPending = await request(app)
      .post(`/api/orders/${order.id}/ready`)
      .set('Authorization', `Bearer ${tokens.order_taker}`);
    expect(blockedPending.status).toBe(409);
    expect(blockedPending.body.error).toMatch(/change is pending/i);

    await query(`UPDATE order_changes SET status = 'approved' WHERE id = $1`, [change.id]);
    const blockedApproved = await request(app)
      .post(`/api/orders/${order.id}/ready`)
      .set('Authorization', `Bearer ${tokens.order_taker}`);
    expect(blockedApproved.status).toBe(409);

    await query(`UPDATE order_changes SET status = 'rejected' WHERE id = $1`, [change.id]);
    const allowedAfterReject = await request(app)
      .post(`/api/orders/${order.id}/ready`)
      .set('Authorization', `Bearer ${tokens.order_taker}`);
    expect(allowedAfterReject.status).toBe(200);
    expect(allowedAfterReject.body.order.status).toBe('ready');
  });

  it('requires the CREATING waiter PIN for handover and prevents reopening a delivered order', async () => {
    const order = await createOrderAs(tokens.waiter);
    await payOrder(order.id);

    // Cannot deliver before marked ready
    const tooEarly = await request(app)
      .post(`/api/orders/${order.id}/deliver`)
      .set('Authorization', `Bearer ${tokens.order_taker}`)
      .send({ pin: '400004' });
    expect(tooEarly.status).toBe(409);

    // Mark ready
    const readyRes = await request(app)
      .post(`/api/orders/${order.id}/ready`)
      .set('Authorization', `Bearer ${tokens.order_taker}`);
    expect(readyRes.status).toBe(200);
    expect(readyRes.body.order.status).toBe('ready');
    expect(readyRes.body.order.ready_at).toBeTruthy();

    // Invalid PIN format rejected
    const badFormat = await request(app)
      .post(`/api/orders/${order.id}/deliver`)
      .set('Authorization', `Bearer ${tokens.order_taker}`)
      .send({ pin: '1234' });
    expect(badFormat.status).toBe(400);

    // Another waiter/delivery's PIN (delivery1 = 500005) MUST be rejected!
    const otherWaiterPin = await request(app)
      .post(`/api/orders/${order.id}/deliver`)
      .set('Authorization', `Bearer ${tokens.order_taker}`)
      .send({ pin: '500005' });
    expect(otherWaiterPin.status).toBe(401);

    // Creating waiter's PIN (waiter1 = 400004) succeeds!
    const deliverRes = await request(app)
      .post(`/api/orders/${order.id}/deliver`)
      .set('Authorization', `Bearer ${tokens.order_taker}`)
      .send({ pin: '400004' });
    expect(deliverRes.status).toBe(200);
    expect(deliverRes.body.order.status).toBe('delivered');
    expect(deliverRes.body.order.delivered_at).toBeTruthy();

    // Delivered order cannot be reopened or modified by any transition
    const retryDeliver = await request(app)
      .post(`/api/orders/${order.id}/deliver`)
      .set('Authorization', `Bearer ${tokens.order_taker}`)
      .send({ pin: '400004' });
    expect(retryDeliver.status).toBe(409);

    const retryReady = await request(app)
      .post(`/api/orders/${order.id}/ready`)
      .set('Authorization', `Bearer ${tokens.order_taker}`);
    expect(retryReady.status).toBe(409);

    const retryPay = await request(app)
      .post(`/api/orders/${order.id}/confirm-payment`)
      .set('Authorization', `Bearer ${tokens.cashier}`);
    expect(retryPay.status).toBe(409);
  });

  it('persists failed PIN attempts and locks the waiter account on handover brute force', async () => {
    const tempUsername = `${TEST_USER_PREFIX}${Date.now()}`;
    const created = await request(app)
      .post('/api/users')
      .set('Authorization', `Bearer ${tokens.owner}`)
      .send({
        name: 'Handover Lock Test',
        username: tempUsername,
        role: 'waiter',
        pin: '777888',
      });
    expect(created.status).toBe(201);
    const tempWaiterId = created.body.user.id;
    const tempToken = await loginAs(tempUsername, '777888');

    const order = await createOrderAs(tempToken);
    await payOrder(order.id);
    const readyRes = await request(app)
      .post(`/api/orders/${order.id}/ready`)
      .set('Authorization', `Bearer ${tokens.order_taker}`);
    expect(readyRes.status).toBe(200);

    for (let i = 1; i < env.MAX_PIN_ATTEMPTS; i++) {
      const r = await request(app)
        .post(`/api/orders/${order.id}/deliver`)
        .set('Authorization', `Bearer ${tokens.order_taker}`)
        .send({ pin: '000000' });
      expect(r.status).toBe(401);
    }

    const lockedRes = await request(app)
      .post(`/api/orders/${order.id}/deliver`)
      .set('Authorization', `Bearer ${tokens.order_taker}`)
      .send({ pin: '000000' });
    expect(lockedRes.status).toBe(423);

    // Even the correct PIN is blocked while locked
    const blockedCorrect = await request(app)
      .post(`/api/orders/${order.id}/deliver`)
      .set('Authorization', `Bearer ${tokens.order_taker}`)
      .send({ pin: '777888' });
    expect(blockedCorrect.status).toBe(423);

    // Owner unlocks -> handover succeeds immediately with original PIN
    const unlockRes = await request(app)
      .patch(`/api/users/${tempWaiterId}/unlock`)
      .set('Authorization', `Bearer ${tokens.owner}`);
    expect(unlockRes.status).toBe(200);

    const okAfterUnlock = await request(app)
      .post(`/api/orders/${order.id}/deliver`)
      .set('Authorization', `Bearer ${tokens.order_taker}`)
      .send({ pin: '777888' });
    expect(okAfterUnlock.status).toBe(200);
    expect(okAfterUnlock.body.order.status).toBe('delivered');
  });
});
