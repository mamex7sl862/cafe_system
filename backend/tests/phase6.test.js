import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { closePool, query } from '../src/config/db.js';
import { runMigrations } from '../src/db/migrate.js';
import { runSeed, SEED_USERS } from '../src/db/seed.js';

const app = createApp();

async function loginAs(username, pin) {
  const res = await request(app).post('/api/auth/login').send({ username, pin });
  expect(res.status).toBe(200);
  return res.body.token;
}

// Helpers that run the standard order lifecycle
async function createOrder(waiterToken, lines) {
  const res = await request(app)
    .post('/api/orders')
    .set('Authorization', `Bearer ${waiterToken}`)
    .send({ items: lines });
  expect(res.status).toBe(201);
  return res.body.order;
}

async function confirmPayment(cashierToken, orderId) {
  const res = await request(app)
    .post(`/api/orders/${orderId}/confirm-payment`)
    .set('Authorization', `Bearer ${cashierToken}`);
  expect(res.status).toBe(200);
  return res.body.order;
}

async function markReady(orderTakerToken, orderId) {
  const res = await request(app)
    .post(`/api/orders/${orderId}/ready`)
    .set('Authorization', `Bearer ${orderTakerToken}`);
  expect(res.status).toBe(200);
  return res.body.order;
}

async function deliver(orderTakerToken, orderId, waiterPin) {
  const res = await request(app)
    .post(`/api/orders/${orderId}/deliver`)
    .set('Authorization', `Bearer ${orderTakerToken}`)
    .send({ pin: waiterPin });
  expect(res.status).toBe(200);
  return res.body.order;
}

// Runs a full change → approve → confirm flow, returns the confirmed order
async function applyChange(tokens, order, changeBody) {
  const reqRes = await request(app)
    .post(`/api/orders/${order.id}/changes`)
    .set('Authorization', `Bearer ${tokens.waiter}`)
    .send(changeBody);
  expect(reqRes.status).toBe(201);
  const changeId = reqRes.body.change.id;

  await request(app)
    .post(`/api/orders/${order.id}/changes/${changeId}/review`)
    .set('Authorization', `Bearer ${tokens.order_taker}`)
    .send({ decision: 'approve' })
    .expect(200);

  const confirmRes = await request(app)
    .post(`/api/orders/${order.id}/changes/${changeId}/confirm`)
    .set('Authorization', `Bearer ${tokens.cashier}`)
    .expect(200);

  return { order: confirmRes.body.order, payment: confirmRes.body.payment };
}

describe('Phase 6: Owner Daily Report', () => {
  const tokens = {};
  let availA = null;
  let availB = null;
  // A fixed past date that will have no orders (reports must be empty)
  const pastDate = '2000-01-01';

  beforeAll(async () => {
    await runMigrations();
    await runSeed();

    // Reset lockout state for all seed users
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
      .get('/api/menu')
      .set('Authorization', `Bearer ${tokens.waiter}`);
    expect(menuRes.status).toBe(200);
    const available = menuRes.body.items.filter((i) => i.available);
    availA = available[0];
    availB = available[1];
    expect(availA && availB).toBeTruthy();
  });

  afterAll(async () => {
    await closePool();
  });

  // ─── Role guard ──────────────────────────────────────────────────────────

  it('rejects non-owner roles from daily report with 403', async () => {
    for (const role of ['waiter', 'cashier', 'order_taker', 'delivery']) {
      if (!tokens[role]) continue;
      const res = await request(app)
        .get('/api/reports/daily')
        .set('Authorization', `Bearer ${tokens[role]}`);
      expect(res.status).toBe(403);
    }
  });

  it('rejects non-owner roles from waiter drill-down with 403', async () => {
    for (const role of ['waiter', 'cashier', 'order_taker']) {
      const res = await request(app)
        .get('/api/reports/daily/waiter/1')
        .set('Authorization', `Bearer ${tokens[role]}`);
      expect(res.status).toBe(403);
    }
  });

  it('rejects unauthenticated requests with 401', async () => {
    const res = await request(app).get('/api/reports/daily');
    expect(res.status).toBe(401);
  });

  it('returns 400 for a malformed date', async () => {
    const res = await request(app)
      .get('/api/reports/daily?date=not-a-date')
      .set('Authorization', `Bearer ${tokens.owner}`);
    expect(res.status).toBe(400);
  });

  it('returns 400 for invalid waiter ID in drill-down', async () => {
    const res = await request(app)
      .get('/api/reports/daily/waiter/abc')
      .set('Authorization', `Bearer ${tokens.owner}`);
    expect(res.status).toBe(400);
  });

  // ─── Empty day ───────────────────────────────────────────────────────────

  it('returns zero totals for a past date with no activity', async () => {
    const res = await request(app)
      .get(`/api/reports/daily?date=${pastDate}`)
      .set('Authorization', `Bearer ${tokens.owner}`);
    expect(res.status).toBe(200);
    expect(res.body.date).toBe(pastDate);
    expect(res.body.summary.total_orders).toBe(0);
    expect(res.body.summary.net_cash_received).toBe(0);
    expect(res.body.summary.undelivered_count).toBe(0);
    expect(res.body.summary.refunds_total).toBe(0);
    expect(res.body.waiters.length).toBeGreaterThan(0); // staff still listed
    expect(res.body.waiters.every((w) => w.total_orders === 0)).toBe(true);
  });

  it('drill-down returns empty orders array for a past date', async () => {
    // Find the waiter's DB id
    const { rows: [waiterRow] } = await query(`SELECT id FROM users WHERE username = 'waiter1'`);
    const res = await request(app)
      .get(`/api/reports/daily/waiter/${waiterRow.id}?date=${pastDate}`)
      .set('Authorization', `Bearer ${tokens.owner}`);
    expect(res.status).toBe(200);
    expect(res.body.orders).toEqual([]);
  });

  // ─── Normal paid order ───────────────────────────────────────────────────

  it('shows a fully delivered order in the report with correct net amount', async () => {
    const order = await createOrder(tokens.waiter, [
      { menu_item_id: availA.id, quantity: 2 },
    ]);
    await confirmPayment(tokens.cashier, order.id);
    await markReady(tokens.order_taker, order.id);
    await deliver(tokens.order_taker, order.id, '400004'); // waiter1's PIN

    const res = await request(app)
      .get('/api/reports/daily')
      .set('Authorization', `Bearer ${tokens.owner}`);
    expect(res.status).toBe(200);

    const { rows: [waiterRow] } = await query(`SELECT id FROM users WHERE username = 'waiter1'`);
    const waiterSummary = res.body.waiters.find((w) => w.waiter_id === waiterRow.id);
    expect(waiterSummary).toBeTruthy();
    expect(waiterSummary.delivered_count).toBeGreaterThanOrEqual(1);
    expect(waiterSummary.net_cash_received).toBeGreaterThanOrEqual(
      Number((availA.price * 2).toFixed(2))
    );
    // Net received must equal gross (no refunds on this order)
    expect(waiterSummary.refunds_total).toBe(0);
  });

  // ─── Refund case ─────────────────────────────────────────────────────────

  it('correctly accounts for a negative refund in net cash received', async () => {
    const order = await createOrder(tokens.waiter, [
      { menu_item_id: availA.id, quantity: 1 },
      { menu_item_id: availB.id, quantity: 1 },
    ]);
    const paid = await confirmPayment(tokens.cashier, order.id);
    const originalTotal = paid.total_amount;

    // Remove availB → triggers a refund
    const { order: changed } = await applyChange(tokens, paid, {
      items: [{ menu_item_id: availA.id, quantity: 1 }],
    });

    expect(changed.paid_total).toBe(availA.price);

    const res = await request(app)
      .get('/api/reports/daily')
      .set('Authorization', `Bearer ${tokens.owner}`);
    expect(res.status).toBe(200);

    const { rows: [waiterRow] } = await query(`SELECT id FROM users WHERE username = 'waiter1'`);
    const waiterSummary = res.body.waiters.find((w) => w.waiter_id === waiterRow.id);
    expect(waiterSummary.refunds_total).toBeGreaterThanOrEqual(
      Number(availB.price.toFixed(2))
    );
    // Net = gross - refund
    const expectedNet = waiterSummary.gross_collected - waiterSummary.refunds_total;
    expect(Math.abs(waiterSummary.net_cash_received - expectedNet)).toBeLessThan(0.01);
  });

  // ─── Full cancellation ───────────────────────────────────────────────────

  it('records net = 0 after a full cancellation (payment + full refund)', async () => {
    const order = await createOrder(tokens.waiter, [
      { menu_item_id: availA.id, quantity: 1 },
    ]);
    const paid = await confirmPayment(tokens.cashier, order.id);
    const origTotal = paid.total_amount;

    const { order: cancelled } = await applyChange(tokens, paid, { cancel_order: true });
    expect(cancelled.status).toBe('cancelled');

    // The two payments (original + full refund) should sum to 0
    const sumPayments = cancelled.payments.reduce((s, p) => s + p.amount, 0);
    expect(Math.abs(sumPayments)).toBeLessThan(0.01);

    const res = await request(app)
      .get('/api/reports/daily')
      .set('Authorization', `Bearer ${tokens.owner}`);
    const { rows: [waiterRow] } = await query(`SELECT id FROM users WHERE username = 'waiter1'`);
    const waiterSummary = res.body.waiters.find((w) => w.waiter_id === waiterRow.id);
    // gross_collected counts the original payment; refunds_total must be >= origTotal
    expect(waiterSummary.refunds_total).toBeGreaterThanOrEqual(origTotal);
  });

  // ─── Undelivered orders count ────────────────────────────────────────────

  it('counts orders that are paid but not yet delivered as undelivered', async () => {
    // Create an order and pay it but do NOT mark ready or deliver
    const order = await createOrder(tokens.waiter, [
      { menu_item_id: availA.id, quantity: 1 },
    ]);
    await confirmPayment(tokens.cashier, order.id);
    // Order is now in_progress — counts as undelivered

    const res = await request(app)
      .get('/api/reports/daily')
      .set('Authorization', `Bearer ${tokens.owner}`);
    expect(res.status).toBe(200);
    expect(res.body.summary.undelivered_count).toBeGreaterThanOrEqual(1);
    expect(res.body.summary.in_progress_count).toBeGreaterThanOrEqual(1);
  });

  it('a pending_payment order also counts as undelivered', async () => {
    await createOrder(tokens.waiter, [{ menu_item_id: availA.id, quantity: 1 }]);

    const res = await request(app)
      .get('/api/reports/daily')
      .set('Authorization', `Bearer ${tokens.owner}`);
    expect(res.body.summary.undelivered_count).toBeGreaterThanOrEqual(1);
    expect(res.body.summary.pending_payment_count).toBeGreaterThanOrEqual(1);
  });

  // ─── Waiter drill-down ───────────────────────────────────────────────────

  it('drill-down returns full order detail for the waiter including items and changes', async () => {
    // Create a paid order with a confirmed item-change so the drill-down has rich data
    const order = await createOrder(tokens.waiter, [
      { menu_item_id: availA.id, quantity: 1 },
      { menu_item_id: availB.id, quantity: 1 },
    ]);
    const paid = await confirmPayment(tokens.cashier, order.id);

    await applyChange(tokens, paid, {
      items: [{ menu_item_id: availA.id, quantity: 2 }],
    });

    const { rows: [waiterRow] } = await query(`SELECT id FROM users WHERE username = 'waiter1'`);
    const res = await request(app)
      .get(`/api/reports/daily/waiter/${waiterRow.id}`)
      .set('Authorization', `Bearer ${tokens.owner}`);
    expect(res.status).toBe(200);
    expect(res.body.waiter_id).toBe(waiterRow.id);
    expect(Array.isArray(res.body.orders)).toBe(true);
    expect(res.body.orders.length).toBeGreaterThan(0);

    const drillOrder = res.body.orders.find((o) => o.id === order.id);
    expect(drillOrder).toBeTruthy();
    expect(drillOrder.items.length).toBeGreaterThan(0);
    expect(drillOrder.payments.length).toBeGreaterThan(0);
    expect(drillOrder.changes.length).toBeGreaterThan(0);
    // Items carry snapshot unit_price
    expect(typeof drillOrder.items[0].unit_price).toBe('number');
    // Change carries before/after diff
    expect(drillOrder.changes[0].changes.before).toBeTruthy();
    expect(drillOrder.changes[0].changes.after).toBeTruthy();
  });

  it('drill-down only returns orders belonging to the requested waiter', async () => {
    // The delivery role user is a different waiter
    const { rows: [waiterRow] } = await query(`SELECT id FROM users WHERE username = 'waiter1'`);
    const { rows: [deliveryRow] } = await query(`SELECT id FROM users WHERE username = 'delivery1'`);

    const res = await request(app)
      .get(`/api/reports/daily/waiter/${deliveryRow.id}`)
      .set('Authorization', `Bearer ${tokens.owner}`);
    expect(res.status).toBe(200);

    // All returned orders must belong to the delivery user, not the waiter
    for (const o of res.body.orders) {
      expect(o.waiter_id).toBe(deliveryRow.id);
      expect(o.waiter_id).not.toBe(waiterRow.id);
    }
  });

  // ─── Summary structure ───────────────────────────────────────────────────

  it('daily report response has all required summary fields', async () => {
    const res = await request(app)
      .get('/api/reports/daily')
      .set('Authorization', `Bearer ${tokens.owner}`);
    expect(res.status).toBe(200);
    const s = res.body.summary;
    for (const field of [
      'total_orders',
      'pending_payment_count',
      'in_progress_count',
      'ready_count',
      'delivered_count',
      'cancelled_count',
      'undelivered_count',
      'gross_collected',
      'refunds_total',
      'net_cash_received',
      'expected_cash_with_float',
    ]) {
      expect(s).toHaveProperty(field);
      expect(typeof s[field]).toBe('number');
    }
  });

  it('undelivered_count equals pending + in_progress + ready counts', async () => {
    const res = await request(app)
      .get('/api/reports/daily')
      .set('Authorization', `Bearer ${tokens.owner}`);
    const s = res.body.summary;
    expect(s.undelivered_count).toBe(
      s.pending_payment_count + s.in_progress_count + s.ready_count
    );
  });
});
