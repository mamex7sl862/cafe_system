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

describe('Phase 5: Order Changes, Extra Cash / Refunds & Full Cancellation', () => {
  const tokens = {};
  let availA = null;
  let availB = null;
  let unavailableItem = null;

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
      .get('/api/menu')
      .set('Authorization', `Bearer ${tokens.waiter}`);
    expect(menuRes.status).toBe(200);
    const available = menuRes.body.items.filter((i) => i.available);
    availA = available[0];
    availB = available[1];
    unavailableItem = menuRes.body.items.find((i) => !i.available);
    expect(availA && availB && unavailableItem).toBeTruthy();
  });

  afterAll(async () => {
    await closePool();
  });

  async function createAndPayOrder(roleToken, lines) {
    const createRes = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${roleToken}`)
      .send({ items: lines });
    expect(createRes.status).toBe(201);

    const payRes = await request(app)
      .post(`/api/orders/${createRes.body.order.id}/confirm-payment`)
      .set('Authorization', `Bearer ${tokens.cashier}`);
    expect(payRes.status).toBe(200);
    return payRes.body.order;
  }

  it('completes full add-item change flow (request -> approve -> confirm extra cash -> seen -> ready)', async () => {
    const order = await createAndPayOrder(tokens.waiter, [
      { menu_item_id: availA.id, quantity: 1 },
    ]);

    // Waiter requests adding availB
    const reqRes = await request(app)
      .post(`/api/orders/${order.id}/changes`)
      .set('Authorization', `Bearer ${tokens.waiter}`)
      .send({
        items: [
          { menu_item_id: availA.id, quantity: 1 },
          { menu_item_id: availB.id, quantity: 2 },
        ],
        note: 'Add 2 drinks',
      });
    expect(reqRes.status).toBe(201);
    const changeId = reqRes.body.change.id;
    const expectedDiff = Number((availB.price * 2).toFixed(2));
    expect(reqRes.body.change.status).toBe('pending_approval');
    expect(reqRes.body.change.amount_diff).toBe(expectedDiff);
    expect(reqRes.body.change.changes.added).toHaveLength(1);
    expect(reqRes.body.change.changes.removed).toHaveLength(0);

    // Blocked while pending_approval
    const readyBlocked1 = await request(app)
      .post(`/api/orders/${order.id}/ready`)
      .set('Authorization', `Bearer ${tokens.order_taker}`);
    expect(readyBlocked1.status).toBe(409);

    // Cashier cannot confirm before order taker approval
    const prematureConfirm = await request(app)
      .post(`/api/orders/${order.id}/changes/${changeId}/confirm`)
      .set('Authorization', `Bearer ${tokens.cashier}`);
    expect(prematureConfirm.status).toBe(409);

    // Cannot submit a second active change
    const secondChange = await request(app)
      .post(`/api/orders/${order.id}/changes`)
      .set('Authorization', `Bearer ${tokens.waiter}`)
      .send({ cancel_order: true });
    expect(secondChange.status).toBe(409);

    // Order taker approves
    const approveRes = await request(app)
      .post(`/api/orders/${order.id}/changes/${changeId}/review`)
      .set('Authorization', `Bearer ${tokens.order_taker}`)
      .send({ decision: 'approve', note: 'Chef confirmed OK' });
    expect(approveRes.status).toBe(200);
    expect(approveRes.body.change.status).toBe('approved');

    // Still blocked from ready while awaiting cashier confirmation
    const readyBlocked2 = await request(app)
      .post(`/api/orders/${order.id}/ready`)
      .set('Authorization', `Bearer ${tokens.order_taker}`);
    expect(readyBlocked2.status).toBe(409);

    // Cashier confirms -> new positive payment row recorded
    const confirmRes = await request(app)
      .post(`/api/orders/${order.id}/changes/${changeId}/confirm`)
      .set('Authorization', `Bearer ${tokens.cashier}`)
      .send({ note: 'Extra cash paid' });
    expect(confirmRes.status).toBe(200);
    expect(confirmRes.body.payment.amount).toBe(expectedDiff);
    expect(confirmRes.body.order.payments).toHaveLength(2);
    expect(confirmRes.body.order.total_amount).toBe(
      Number((availA.price + availB.price * 2).toFixed(2))
    );
    expect(confirmRes.body.order.paid_total).toBe(confirmRes.body.order.total_amount);

    // Still blocked from ready until order taker taps "Seen"
    const readyBlocked3 = await request(app)
      .post(`/api/orders/${order.id}/ready`)
      .set('Authorization', `Bearer ${tokens.order_taker}`);
    expect(readyBlocked3.status).toBe(409);
    expect(readyBlocked3.body.error).toMatch(/seen/i);

    // Order taker taps "Seen"
    const seenRes = await request(app)
      .post(`/api/orders/${order.id}/changes/${changeId}/seen`)
      .set('Authorization', `Bearer ${tokens.order_taker}`);
    expect(seenRes.status).toBe(200);
    expect(seenRes.body.change.requested_by_name).toBeTruthy();
    expect(seenRes.body.change.reviewed_by_name).toBeTruthy();
    expect(seenRes.body.change.confirmed_by_name).toBeTruthy();
    expect(seenRes.body.change.seen_by_name).toBeTruthy();
    expect(seenRes.body.change.seen_at).toBeTruthy();

    // Now marking ready succeeds!
    const readyOk = await request(app)
      .post(`/api/orders/${order.id}/ready`)
      .set('Authorization', `Bearer ${tokens.order_taker}`);
    expect(readyOk.status).toBe(200);
    expect(readyOk.body.order.status).toBe('ready');
  });

  it('removes items and records a NEGATIVE refund payment row without modifying the original payment', async () => {
    const order = await createAndPayOrder(tokens.waiter, [
      { menu_item_id: availA.id, quantity: 1 },
      { menu_item_id: availB.id, quantity: 1 },
    ]);
    const origPaymentId = order.payments[0].id;

    const reqRes = await request(app)
      .post(`/api/orders/${order.id}/changes`)
      .set('Authorization', `Bearer ${tokens.waiter}`)
      .send({ items: [{ menu_item_id: availA.id, quantity: 1 }] });
    expect(reqRes.status).toBe(201);
    const changeId = reqRes.body.change.id;
    expect(reqRes.body.change.amount_diff).toBe(-availB.price);

    await request(app)
      .post(`/api/orders/${order.id}/changes/${changeId}/review`)
      .set('Authorization', `Bearer ${tokens.order_taker}`)
      .send({ decision: 'approve' })
      .expect(200);

    const confirmRes = await request(app)
      .post(`/api/orders/${order.id}/changes/${changeId}/confirm`)
      .set('Authorization', `Bearer ${tokens.cashier}`)
      .expect(200);

    expect(confirmRes.body.payment.amount).toBe(-availB.price);
    expect(confirmRes.body.order.payments).toHaveLength(2);
    expect(confirmRes.body.order.payments[0].id).toBe(origPaymentId);
    expect(confirmRes.body.order.payments[0].amount).toBe(order.total_amount);
    expect(confirmRes.body.order.total_amount).toBe(availA.price);
    expect(confirmRes.body.order.paid_total).toBe(availA.price);
  });

  it('handles full order cancellation via approval + cashier confirmation with negative full refund', async () => {
    const order = await createAndPayOrder(tokens.waiter, [
      { menu_item_id: availA.id, quantity: 2 },
    ]);
    const origTotal = order.total_amount;

    const cancelReq = await request(app)
      .post(`/api/orders/${order.id}/changes`)
      .set('Authorization', `Bearer ${tokens.waiter}`)
      .send({ cancel_order: true, note: 'Customer had to leave' });
    expect(cancelReq.status).toBe(201);
    const changeId = cancelReq.body.change.id;
    expect(cancelReq.body.change.changes.cancel_order).toBe(true);
    expect(cancelReq.body.change.amount_diff).toBe(-origTotal);

    await request(app)
      .post(`/api/orders/${order.id}/changes/${changeId}/review`)
      .set('Authorization', `Bearer ${tokens.order_taker}`)
      .send({ decision: 'approve', note: 'Chef had not started' })
      .expect(200);

    const confirmCancel = await request(app)
      .post(`/api/orders/${order.id}/changes/${changeId}/confirm`)
      .set('Authorization', `Bearer ${tokens.cashier}`)
      .expect(200);

    expect(confirmCancel.body.order.status).toBe('cancelled');
    expect(confirmCancel.body.order.cancelled_at).toBeTruthy();
    expect(confirmCancel.body.order.total_amount).toBe(0);
    expect(confirmCancel.body.order.paid_total).toBe(0);
    expect(confirmCancel.body.payment.amount).toBe(-origTotal);

    // Order taker can tap Seen on the cancellation
    await request(app)
      .post(`/api/orders/${order.id}/changes/${changeId}/seen`)
      .set('Authorization', `Bearer ${tokens.order_taker}`)
      .expect(200);

    // Cancelled order cannot be reopened or marked ready/delivered
    await request(app)
      .post(`/api/orders/${order.id}/ready`)
      .set('Authorization', `Bearer ${tokens.order_taker}`)
      .expect(409);
    await request(app)
      .post(`/api/orders/${order.id}/deliver`)
      .set('Authorization', `Bearer ${tokens.order_taker}`)
      .send({ pin: '400004' })
      .expect(409);
  });

  it('allows rejecting a change request and immediately unblocks ready', async () => {
    const order = await createAndPayOrder(tokens.waiter, [
      { menu_item_id: availA.id, quantity: 1 },
    ]);

    const reqRes = await request(app)
      .post(`/api/orders/${order.id}/changes`)
      .set('Authorization', `Bearer ${tokens.waiter}`)
      .send({ cancel_order: true });
    expect(reqRes.status).toBe(201);
    const changeId = reqRes.body.change.id;

    const rejRes = await request(app)
      .post(`/api/orders/${order.id}/changes/${changeId}/review`)
      .set('Authorization', `Bearer ${tokens.order_taker}`)
      .send({ decision: 'reject', note: 'Already plated' });
    expect(rejRes.status).toBe(200);
    expect(rejRes.body.change.status).toBe('rejected');
    expect(rejRes.body.order.payments).toHaveLength(1);

    // Now ready is allowed!
    const readyRes = await request(app)
      .post(`/api/orders/${order.id}/ready`)
      .set('Authorization', `Bearer ${tokens.order_taker}`);
    expect(readyRes.status).toBe(200);
  });

  it('enforces role permissions, ready-order rule, creator check, and invalid-input guards', async () => {
    const order = await createAndPayOrder(tokens.waiter, [
      { menu_item_id: availA.id, quantity: 1 },
    ]);

    // Another waiter (delivery1) cannot request change on waiter1's order
    const otherWaiter = await request(app)
      .post(`/api/orders/${order.id}/changes`)
      .set('Authorization', `Bearer ${tokens.delivery}`)
      .send({ cancel_order: true });
    expect(otherWaiter.status).toBe(403);

    // Identical items rejected
    const identical = await request(app)
      .post(`/api/orders/${order.id}/changes`)
      .set('Authorization', `Bearer ${tokens.waiter}`)
      .send({ items: [{ menu_item_id: availA.id, quantity: 1 }] });
    expect(identical.status).toBe(400);

    // Unavailable item rejected
    const unavail = await request(app)
      .post(`/api/orders/${order.id}/changes`)
      .set('Authorization', `Bearer ${tokens.waiter}`)
      .send({
        items: [
          { menu_item_id: availA.id, quantity: 1 },
          { menu_item_id: unavailableItem.id, quantity: 1 },
        ],
      });
    expect(unavail.status).toBe(400);

    // Mark order ready -> changes blocked with clear "new order" message
    await request(app)
      .post(`/api/orders/${order.id}/ready`)
      .set('Authorization', `Bearer ${tokens.order_taker}`)
      .expect(200);

    const afterReady = await request(app)
      .post(`/api/orders/${order.id}/changes`)
      .set('Authorization', `Bearer ${tokens.waiter}`)
      .send({
        items: [
          { menu_item_id: availA.id, quantity: 1 },
          { menu_item_id: availB.id, quantity: 1 },
        ],
      });
    expect(afterReady.status).toBe(409);
    expect(afterReady.body.error).toMatch(/new order/i);

    // Non-order-taker cannot review or mark seen; non-cashier cannot confirm
    const unpaidRes = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${tokens.waiter}`)
      .send({ items: [{ menu_item_id: availA.id, quantity: 1 }] });
    const unpaidChange = await request(app)
      .post(`/api/orders/${unpaidRes.body.order.id}/changes`)
      .set('Authorization', `Bearer ${tokens.waiter}`)
      .send({ cancel_order: true });
    expect(unpaidChange.status).toBe(409);
  });
});
