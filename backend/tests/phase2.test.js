import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { closePool, query } from '../src/config/db.js';
import { env } from '../src/config/env.js';
import { runMigrations } from '../src/db/migrate.js';
import { runSeed, SEED_USERS } from '../src/db/seed.js';

const app = createApp();
const TEST_USER_PREFIX = 'p2test_';
const unlockUsername = `${TEST_USER_PREFIX}unlock`;

const createdOrderIds = [];

async function loginAs(username, pin) {
  const res = await request(app).post('/api/auth/login').send({ username, pin });
  expect(res.status).toBe(200);
  return res.body.token;
}

describe('Phase 2: Owner Unlock, Menu, Cart & Order Creation', () => {
  const tokens = {};
  let availableItems = [];
  let unavailableItem = null;

  beforeAll(async () => {
    await runMigrations();
    await runSeed();

    await query(`DELETE FROM users WHERE username LIKE $1`, [`${TEST_USER_PREFIX}%`]);

    for (const u of SEED_USERS) {
      tokens[u.role] = await loginAs(u.username, u.pin);
    }

    const menuRes = await request(app)
      .get('/api/menu')
      .set('Authorization', `Bearer ${tokens.waiter}`);
    expect(menuRes.status).toBe(200);
    availableItems = menuRes.body.items.filter((i) => i.available);
    unavailableItem = menuRes.body.items.find((i) => !i.available);
    expect(availableItems.length).toBeGreaterThanOrEqual(2);
    expect(unavailableItem).toBeTruthy();
  });

  afterAll(async () => {
    if (createdOrderIds.length > 0) {
      await query(`DELETE FROM orders WHERE id = ANY($1::int[])`, [createdOrderIds]);
    }
    await query(`DELETE FROM users WHERE username LIKE $1`, [`${TEST_USER_PREFIX}%`]);
    await query(
      `UPDATE users SET failed_pin_attempts = 0, locked_until = NULL WHERE username = ANY($1::text[])`,
      [SEED_USERS.map((u) => u.username)]
    );
    await closePool();
  });

  it('lets ONLY the owner unlock a blocked account without changing the PIN', async () => {
    const createRes = await request(app)
      .post('/api/users')
      .set('Authorization', `Bearer ${tokens.owner}`)
      .send({
        name: 'Unlock Test Staff',
        username: unlockUsername,
        role: 'waiter',
        pin: '654321',
      });
    expect(createRes.status).toBe(201);
    const userId = createRes.body.user.id;

    // Lock the account with wrong PIN attempts
    for (let i = 1; i < env.MAX_PIN_ATTEMPTS; i++) {
      const r = await request(app)
        .post('/api/auth/login')
        .send({ username: unlockUsername, pin: '000000' });
      expect(r.status).toBe(401);
    }
    const lockedRes = await request(app)
      .post('/api/auth/login')
      .send({ username: unlockUsername, pin: '000000' });
    expect(lockedRes.status).toBe(423);

    // Non-owner roles cannot unlock
    for (const role of ['waiter', 'delivery', 'cashier', 'order_taker']) {
      const deny = await request(app)
        .patch(`/api/users/${userId}/unlock`)
        .set('Authorization', `Bearer ${tokens[role]}`);
      expect(deny.status).toBe(403);
    }

    // Owner unlocks without providing a new PIN
    const unlockRes = await request(app)
      .patch(`/api/users/${userId}/unlock`)
      .set('Authorization', `Bearer ${tokens.owner}`);
    expect(unlockRes.status).toBe(200);
    expect(unlockRes.body.user.locked_until).toBeNull();
    expect(unlockRes.body.user.failed_pin_attempts).toBe(0);

    // Original PIN works again immediately
    const loginAgain = await request(app)
      .post('/api/auth/login')
      .send({ username: unlockUsername, pin: '654321' });
    expect(loginAgain.status).toBe(200);
  });

  it('returns menu items and filters by category and availability', async () => {
    const unauth = await request(app).get('/api/menu');
    expect(unauth.status).toBe(401);

    const badCat = await request(app)
      .get('/api/menu?category=desserts')
      .set('Authorization', `Bearer ${tokens.waiter}`);
    expect(badCat.status).toBe(400);

    const drinks = await request(app)
      .get('/api/menu?category=hot_drinks')
      .set('Authorization', `Bearer ${tokens.waiter}`);
    expect(drinks.status).toBe(200);
    expect(drinks.body.items.length).toBeGreaterThan(0);
    expect(drinks.body.items.every((i) => i.category === 'hot_drinks')).toBe(true);

    const avail = await request(app)
      .get('/api/menu?available=true')
      .set('Authorization', `Bearer ${tokens.waiter}`);
    expect(avail.status).toBe(200);
    expect(avail.body.items.every((i) => i.available === true)).toBe(true);
  });

  it('restricts order creation to waiter and delivery roles only', async () => {
    const payload = { items: [{ menu_item_id: availableItems[0].id, quantity: 1 }] };

    const unauth = await request(app).post('/api/orders').send(payload);
    expect(unauth.status).toBe(401);

    for (const role of ['cashier', 'order_taker', 'owner']) {
      const res = await request(app)
        .post('/api/orders')
        .set('Authorization', `Bearer ${tokens[role]}`)
        .send(payload);
      expect(res.status).toBe(403);
    }
  });

  it('calculates totals server-side and ignores tampered client fields', async () => {
    const itemA = availableItems[0];
    const itemB = availableItems[1];
    const expectedTotal = Number((itemA.price * 2 + itemB.price * 1).toFixed(2));

    const res = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${tokens.waiter}`)
      .send({
        items: [
          { menu_item_id: itemA.id, quantity: 1, unit_price: 0.01 },
          { menu_item_id: itemA.id, quantity: 1, price: 0.01 }, // duplicate merged to qty 2
          { menu_item_id: itemB.id, quantity: 1 },
        ],
        total_amount: 0.01,
        status: 'in_progress',
        order_type: 'delivery',
        note: 'Table 5',
      });

    expect(res.status).toBe(201);
    const order = res.body.order;
    createdOrderIds.push(order.id);

    expect(order.status).toBe('pending_payment');
    expect(order.order_type).toBe('dine_in');
    expect(order.total_amount).toBe(expectedTotal);
    expect(order.delivered_at).toBeNull();
    expect(order.paid_at).toBeNull();
    expect(order.note).toBe('Table 5');
    expect(order.items).toHaveLength(2);

    const lineA = order.items.find((i) => i.menu_item_id === itemA.id);
    expect(lineA.quantity).toBe(2);
    expect(lineA.unit_price).toBe(itemA.price);
    expect(lineA.line_total).toBe(Number((itemA.price * 2).toFixed(2)));
  });

  it('creates delivery orders with server-derived order_type = delivery', async () => {
    const item = availableItems[0];
    const res = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${tokens.delivery}`)
      .send({
        items: [{ menu_item_id: item.id, quantity: 2 }],
        order_type: 'dine_in',
        note: 'Gate 2',
      });

    expect(res.status).toBe(201);
    createdOrderIds.push(res.body.order.id);
    expect(res.body.order.order_type).toBe('delivery');
    expect(res.body.order.status).toBe('pending_payment');
  });

  it('rejects empty cart, invalid quantity, nonexistent item, and unavailable item', async () => {
    const empty = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${tokens.waiter}`)
      .send({ items: [] });
    expect(empty.status).toBe(400);

    const badQty = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${tokens.waiter}`)
      .send({ items: [{ menu_item_id: availableItems[0].id, quantity: 0 }] });
    expect(badQty.status).toBe(400);

    const missing = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${tokens.waiter}`)
      .send({ items: [{ menu_item_id: 999999, quantity: 1 }] });
    expect(missing.status).toBe(400);

    const unavail = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${tokens.waiter}`)
      .send({ items: [{ menu_item_id: unavailableItem.id, quantity: 1 }] });
    expect(unavail.status).toBe(400);
    expect(unavail.body.error).toMatch(/unavailable/i);
  });

  it('scopes order visibility properly across roles', async () => {
    const waiterOrderId = createdOrderIds[0];
    const deliveryOrderId = createdOrderIds[1];

    const waiterMine = await request(app)
      .get('/api/orders/mine')
      .set('Authorization', `Bearer ${tokens.waiter}`);
    expect(waiterMine.status).toBe(200);
    expect(waiterMine.body.orders.some((o) => o.id === waiterOrderId)).toBe(true);
    expect(waiterMine.body.orders.some((o) => o.id === deliveryOrderId)).toBe(false);

    // Delivery cannot view waiter's order
    const forbidden = await request(app)
      .get(`/api/orders/${waiterOrderId}`)
      .set('Authorization', `Bearer ${tokens.delivery}`);
    expect(forbidden.status).toBe(403);

    // Cashier, order_taker, owner can view it
    for (const role of ['cashier', 'order_taker', 'owner', 'waiter']) {
      const ok = await request(app)
        .get(`/api/orders/${waiterOrderId}`)
        .set('Authorization', `Bearer ${tokens[role]}`);
      expect(ok.status).toBe(200);
    }

    const notFound = await request(app)
      .get('/api/orders/999999')
      .set('Authorization', `Bearer ${tokens.cashier}`);
    expect(notFound.status).toBe(404);
  });
});
