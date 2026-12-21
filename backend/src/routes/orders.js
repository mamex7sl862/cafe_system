import { Router } from 'express';
import { z } from 'zod';
import { pool, query } from '../config/db.js';
import { ORDER_STATUSES, ORDER_TYPES, PIN_REGEX, ROLES } from '../constants.js';
import { requireAuth, requireRole } from '../middleware/auth.js';
import { verifyUserPinWithLockout } from '../utils/pinAuth.js';

const router = Router();

router.use(requireAuth);

const createOrderSchema = z.object({
  items: z
    .array(
      z.object({
        menu_item_id: z.number().int().positive(),
        quantity: z.number().int().min(1, 'Quantity must be at least 1').max(99, 'Quantity cannot exceed 99'),
      })
    )
    .min(1, 'Order must contain at least one item')
    .max(50, 'Order cannot contain more than 50 item lines'),
  note: z.string().trim().max(300, 'Note cannot exceed 300 characters').optional().nullable(),
});

const orderIdSchema = z.coerce.number().int().positive();

const VALID_ORDER_STATUSES = Object.values(ORDER_STATUSES);

const listOrdersQuerySchema = z.object({
  status: z.string().optional(),
  order_type: z.enum([ORDER_TYPES.DINE_IN, ORDER_TYPES.DELIVERY]).optional(),
});

const confirmPaymentSchema = z.object({
  note: z.string().trim().max(300, 'Note cannot exceed 300 characters').optional().nullable(),
});

const deliverOrderSchema = z.object({
  pin: z.string().regex(PIN_REGEX, 'Waiter PIN must be exactly 6 digits'),
});

function toSantim(amount) {
  return Math.round(Number(amount) * 100);
}

function fromSantim(santim) {
  return (santim / 100).toFixed(2);
}

export async function fetchOrdersWithItems(
  whereClause,
  params,
  { limit = 50, orderBy = 'o.created_at DESC, o.id DESC' } = {}
) {
  const { rows: orderRows } = await query(
    `SELECT o.id, o.waiter_id, u.name AS waiter_name, u.username AS waiter_username,
            u.role AS waiter_role, o.order_type, o.status, o.total_amount, o.note,
            o.created_at, o.paid_at, o.ready_at, o.delivered_at, o.cancelled_at
     FROM orders o
     JOIN users u ON u.id = o.waiter_id
     ${whereClause}
     ORDER BY ${orderBy}
     LIMIT $${params.length + 1}`,
    [...params, limit]
  );

  if (orderRows.length === 0) {
    return [];
  }

  const orderIds = orderRows.map((o) => o.id);

  const [{ rows: itemRows }, { rows: paymentRows }, { rows: changeRows }] = await Promise.all([
    query(
      `SELECT id, order_id, menu_item_id, item_name, quantity, unit_price
       FROM order_items
       WHERE order_id = ANY($1::int[])
       ORDER BY id ASC`,
      [orderIds]
    ),
    query(
      `SELECT p.id, p.order_id, p.amount, p.recorded_by, u.name AS recorded_by_name,
              p.note, p.created_at
       FROM payments p
       JOIN users u ON u.id = p.recorded_by
       WHERE p.order_id = ANY($1::int[])
       ORDER BY p.created_at ASC, p.id ASC`,
      [orderIds]
    ),
    query(
      `SELECT c.id, c.order_id, c.status, c.changes, c.amount_diff,
              c.note, c.review_note, c.confirm_note,
              c.requested_by, req_u.name AS requested_by_name,
              c.reviewed_by, rev_u.name AS reviewed_by_name,
              c.confirmed_by, con_u.name AS confirmed_by_name,
              c.seen_by, seen_u.name AS seen_by_name,
              c.created_at, c.reviewed_at, c.confirmed_at, c.seen_at
       FROM order_changes c
       JOIN users req_u ON req_u.id = c.requested_by
       LEFT JOIN users rev_u ON rev_u.id = c.reviewed_by
       LEFT JOIN users con_u ON con_u.id = c.confirmed_by
       LEFT JOIN users seen_u ON seen_u.id = c.seen_by
       WHERE c.order_id = ANY($1::int[])
       ORDER BY c.created_at ASC, c.id ASC`,
      [orderIds]
    ),
  ]);

  const itemsByOrder = new Map();
  for (const row of itemRows) {
    if (!itemsByOrder.has(row.order_id)) {
      itemsByOrder.set(row.order_id, []);
    }
    const unitPriceSantim = toSantim(row.unit_price);
    itemsByOrder.get(row.order_id).push({
      id: row.id,
      menu_item_id: row.menu_item_id,
      item_name: row.item_name,
      quantity: row.quantity,
      unit_price: Number(row.unit_price),
      line_total: Number(fromSantim(unitPriceSantim * row.quantity)),
    });
  }

  const paymentsByOrder = new Map();
  const paidTotalSantimByOrder = new Map();
  for (const row of paymentRows) {
    if (!paymentsByOrder.has(row.order_id)) {
      paymentsByOrder.set(row.order_id, []);
      paidTotalSantimByOrder.set(row.order_id, 0);
    }
    paymentsByOrder.get(row.order_id).push({
      id: row.id,
      amount: Number(row.amount),
      recorded_by: row.recorded_by,
      recorded_by_name: row.recorded_by_name,
      note: row.note,
      created_at: row.created_at,
    });
    paidTotalSantimByOrder.set(
      row.order_id,
      paidTotalSantimByOrder.get(row.order_id) + toSantim(row.amount)
    );
  }

  const changesByOrder = new Map();
  for (const row of changeRows) {
    if (!changesByOrder.has(row.order_id)) {
      changesByOrder.set(row.order_id, []);
    }
    changesByOrder.get(row.order_id).push({
      id: row.id,
      order_id: row.order_id,
      status: row.status,
      changes: row.changes || {},
      amount_diff: Number(row.amount_diff),
      note: row.note,
      review_note: row.review_note,
      confirm_note: row.confirm_note,
      requested_by: row.requested_by,
      requested_by_name: row.requested_by_name,
      reviewed_by: row.reviewed_by,
      reviewed_by_name: row.reviewed_by_name,
      confirmed_by: row.confirmed_by,
      confirmed_by_name: row.confirmed_by_name,
      seen_by: row.seen_by,
      seen_by_name: row.seen_by_name,
      created_at: row.created_at,
      reviewed_at: row.reviewed_at,
      confirmed_at: row.confirmed_at,
      seen_at: row.seen_at,
    });
  }

  return orderRows.map((o) => ({
    id: o.id,
    waiter_id: o.waiter_id,
    waiter_name: o.waiter_name,
    waiter_username: o.waiter_username,
    waiter_role: o.waiter_role,
    order_type: o.order_type,
    status: o.status,
    total_amount: Number(o.total_amount),
    paid_total: Number(fromSantim(paidTotalSantimByOrder.get(o.id) || 0)),
    note: o.note,
    created_at: o.created_at,
    paid_at: o.paid_at,
    ready_at: o.ready_at,
    delivered_at: o.delivered_at,
    cancelled_at: o.cancelled_at,
    items: itemsByOrder.get(o.id) || [],
    payments: paymentsByOrder.get(o.id) || [],
    changes: changesByOrder.get(o.id) || [],
  }));
}

// POST /api/orders - Waiter or delivery creates a pending_payment order.
// Totals, prices, status, order_type, and waiter_id are strictly derived server-side.
router.post('/', requireRole(ROLES.WAITER, ROLES.DELIVERY), async (req, res, next) => {
  const parsed = createOrderSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({
      error: parsed.error.issues[0]?.message || 'Invalid order details',
    });
  }

  // Merge duplicate menu_item_id entries so each menu item appears once per order
  const qtyByItemId = new Map();
  for (const line of parsed.data.items) {
    const nextQty = (qtyByItemId.get(line.menu_item_id) || 0) + line.quantity;
    if (nextQty > 99) {
      return res.status(400).json({ error: 'Combined quantity for a single item cannot exceed 99' });
    }
    qtyByItemId.set(line.menu_item_id, nextQty);
  }

  const itemIds = Array.from(qtyByItemId.keys());
  const orderType = req.user.role === ROLES.DELIVERY ? ORDER_TYPES.DELIVERY : ORDER_TYPES.DINE_IN;
  const note = parsed.data.note ? parsed.data.note : null;

  const client = await pool.connect();
  let createdOrderId;

  try {
    await client.query('BEGIN');

    const { rows: menuRows } = await client.query(
      `SELECT id, name, price, available
       FROM menu_items
       WHERE id = ANY($1::int[])`,
      [itemIds]
    );

    const menuMap = new Map(menuRows.map((m) => [m.id, m]));

    for (const id of itemIds) {
      const item = menuMap.get(id);
      if (!item) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: `Menu item #${id} does not exist` });
      }
      if (!item.available) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: `"${item.name}" is currently unavailable` });
      }
    }

    let totalSantim = 0;
    const preparedLines = [];

    for (const id of itemIds) {
      const item = menuMap.get(id);
      const quantity = qtyByItemId.get(id);
      const unitSantim = toSantim(item.price);
      totalSantim += unitSantim * quantity;
      preparedLines.push({
        menu_item_id: item.id,
        item_name: item.name,
        quantity,
        unit_price: item.price,
      });
    }

    const totalAmountStr = fromSantim(totalSantim);

    const { rows: [orderRow] } = await client.query(
      `INSERT INTO orders (waiter_id, order_type, status, total_amount, note)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id`,
      [req.user.id, orderType, ORDER_STATUSES.PENDING_PAYMENT, totalAmountStr, note]
    );

    createdOrderId = orderRow.id;

    for (const line of preparedLines) {
      await client.query(
        `INSERT INTO order_items (order_id, menu_item_id, item_name, quantity, unit_price)
         VALUES ($1, $2, $3, $4, $5)`,
        [createdOrderId, line.menu_item_id, line.item_name, line.quantity, line.unit_price]
      );
    }

    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    return next(err);
  } finally {
    client.release();
  }

  try {
    const [order] = await fetchOrdersWithItems('WHERE o.id = $1', [createdOrderId], { limit: 1 });

    const io = req.app.get('io');
    if (io && order) {
      io.emit('order:created', {
        id: order.id,
        status: order.status,
        order_type: order.order_type,
        total_amount: order.total_amount,
        waiter_id: order.waiter_id,
        waiter_name: order.waiter_name,
        created_at: order.created_at,
      });
    }

    return res.status(201).json({ order });
  } catch (err) {
    return next(err);
  }
});

// GET /api/orders - Cashier, order_taker, and owner queue/history view
router.get('/', requireRole(ROLES.CASHIER, ROLES.ORDER_TAKER, ROLES.OWNER), async (req, res, next) => {
  const parsed = listOrdersQuerySchema.safeParse(req.query);
  if (!parsed.success) {
    return res.status(400).json({ error: 'Invalid order filter parameter' });
  }

  const conditions = [];
  const params = [];
  let statuses = [];

  if (parsed.data.status) {
    statuses = parsed.data.status
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);

    if (statuses.length === 0 || statuses.some((s) => !VALID_ORDER_STATUSES.includes(s))) {
      return res.status(400).json({ error: 'Invalid order status filter' });
    }

    if (
      req.user.role === ROLES.ORDER_TAKER &&
      statuses.includes(ORDER_STATUSES.PENDING_PAYMENT)
    ) {
      return res.status(403).json({
        error: 'Unpaid orders are not visible to the order taker until the cashier confirms payment',
      });
    }

    params.push(statuses);
    conditions.push(`o.status = ANY($${params.length}::text[])`);
  } else if (req.user.role === ROLES.ORDER_TAKER) {
    // Unpaid orders never appear in the order taker's kitchen queue
    params.push(ORDER_STATUSES.PENDING_PAYMENT);
    conditions.push(`o.status <> $${params.length}`);
  }

  if (parsed.data.order_type) {
    params.push(parsed.data.order_type);
    conditions.push(`o.order_type = $${params.length}`);
  }

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  let orderBy = 'o.created_at DESC, o.id DESC';
  if (statuses.length === 1 && statuses[0] === ORDER_STATUSES.PENDING_PAYMENT) {
    orderBy = 'o.created_at ASC, o.id ASC';
  } else if (statuses.length === 1 && statuses[0] === ORDER_STATUSES.IN_PROGRESS) {
    orderBy = 'o.paid_at ASC NULLS LAST, o.id ASC';
  } else if (statuses.length === 1 && statuses[0] === ORDER_STATUSES.READY) {
    orderBy = 'o.ready_at ASC NULLS LAST, o.id ASC';
  }

  try {
    const orders = await fetchOrdersWithItems(whereClause, params, { limit: 100, orderBy });
    return res.json({ orders });
  } catch (err) {
    return next(err);
  }
});

// GET /api/orders/mine - Waiter/delivery lists their own orders
router.get('/mine', requireRole(ROLES.WAITER, ROLES.DELIVERY), async (req, res, next) => {
  try {
    const orders = await fetchOrdersWithItems('WHERE o.waiter_id = $1', [req.user.id], { limit: 50 });
    return res.json({ orders });
  } catch (err) {
    return next(err);
  }
});

// POST /api/orders/:id/confirm-payment - Cashier confirms full cash payment atomically.
// Client cannot supply amount, status, paid_at, or recorded_by.
router.post('/:id/confirm-payment', requireRole(ROLES.CASHIER), async (req, res, next) => {
  const idParsed = orderIdSchema.safeParse(req.params.id);
  if (!idParsed.success) {
    return res.status(400).json({ error: 'Invalid order ID' });
  }

  const bodyParsed = confirmPaymentSchema.safeParse(req.body || {});
  if (!bodyParsed.success) {
    return res.status(400).json({
      error: bodyParsed.error.issues[0]?.message || 'Invalid payment note',
    });
  }

  const orderId = idParsed.data;
  const paymentNote = bodyParsed.data.note ? bodyParsed.data.note : 'Initial cash payment';

  const client = await pool.connect();
  let createdPayment;

  try {
    await client.query('BEGIN');

    // Row-level lock prevents double confirmation under concurrent requests
    const { rows: [orderRow] } = await client.query(
      `SELECT id, status, total_amount, waiter_id
       FROM orders
       WHERE id = $1
       FOR UPDATE`,
      [orderId]
    );

    if (!orderRow) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Order not found' });
    }

    if (orderRow.status !== ORDER_STATUSES.PENDING_PAYMENT) {
      await client.query('ROLLBACK');
      return res.status(409).json({
        error: `Order #${orderId} cannot be confirmed for payment (current status: ${orderRow.status})`,
      });
    }

    if (toSantim(orderRow.total_amount) <= 0) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Order total must be greater than zero' });
    }

    const { rows: [paymentRow] } = await client.query(
      `INSERT INTO payments (order_id, amount, recorded_by, note)
       VALUES ($1, $2, $3, $4)
       RETURNING id, order_id, amount, recorded_by, note, created_at`,
      [orderId, orderRow.total_amount, req.user.id, paymentNote]
    );

    await client.query(
      `UPDATE orders
       SET status = $1,
           paid_at = NOW()
       WHERE id = $2`,
      [ORDER_STATUSES.IN_PROGRESS, orderId]
    );

    await client.query('COMMIT');
    createdPayment = {
      ...paymentRow,
      amount: Number(paymentRow.amount),
      recorded_by_name: req.user.name,
    };
  } catch (err) {
    await client.query('ROLLBACK');
    return next(err);
  } finally {
    client.release();
  }

  try {
    const [order] = await fetchOrdersWithItems('WHERE o.id = $1', [orderId], { limit: 1 });

    const io = req.app.get('io');
    if (io && order) {
      io.emit('order:paid', {
        id: order.id,
        status: order.status,
        order_type: order.order_type,
        total_amount: order.total_amount,
        paid_total: order.paid_total,
        waiter_id: order.waiter_id,
        waiter_name: order.waiter_name,
        paid_at: order.paid_at,
      });
    }

    return res.json({ order, payment: createdPayment });
  } catch (err) {
    return next(err);
  }
});

// POST /api/orders/:id/ready - Order taker marks an in_progress order ready for pickup.
// Blocked if any order change is pending_approval or approved (awaiting cashier confirmation).
router.post('/:id/ready', requireRole(ROLES.ORDER_TAKER), async (req, res, next) => {
  const idParsed = orderIdSchema.safeParse(req.params.id);
  if (!idParsed.success) {
    return res.status(400).json({ error: 'Invalid order ID' });
  }

  const orderId = idParsed.data;
  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    const { rows: [orderRow] } = await client.query(
      `SELECT id, status, waiter_id
       FROM orders
       WHERE id = $1
       FOR UPDATE`,
      [orderId]
    );

    if (!orderRow) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Order not found' });
    }

    if (orderRow.status === ORDER_STATUSES.DELIVERED) {
      await client.query('ROLLBACK');
      return res.status(409).json({
        error: `Order #${orderId} is already delivered and cannot be reopened`,
      });
    }

    if (orderRow.status !== ORDER_STATUSES.IN_PROGRESS) {
      await client.query('ROLLBACK');
      return res.status(409).json({
        error: `Order #${orderId} cannot be marked ready (current status: ${orderRow.status})`,
      });
    }

    const { rows: pendingChanges } = await client.query(
      `SELECT id, status, seen_at
       FROM order_changes
       WHERE order_id = $1
         AND (
           status IN ('pending_approval', 'approved')
           OR (
             status = 'confirmed'
             AND seen_at IS NULL
             AND COALESCE((changes->>'cancel_order')::boolean, false) = false
           )
         )
       LIMIT 1`,
      [orderId]
    );

    if (pendingChanges.length > 0) {
      await client.query('ROLLBACK');
      const reason =
        pendingChanges[0].status === 'confirmed'
          ? `Order #${orderId} has an unacknowledged change. Tap "Seen" first before marking ready.`
          : `Order #${orderId} cannot be marked ready while an order change is pending`;
      return res.status(409).json({ error: reason });
    }

    await client.query(
      `UPDATE orders
       SET status = $1,
           ready_at = NOW()
       WHERE id = $2`,
      [ORDER_STATUSES.READY, orderId]
    );

    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    return next(err);
  } finally {
    client.release();
  }

  try {
    const [order] = await fetchOrdersWithItems('WHERE o.id = $1', [orderId], { limit: 1 });

    const io = req.app.get('io');
    if (io && order) {
      io.emit('order:ready', {
        id: order.id,
        status: order.status,
        order_type: order.order_type,
        total_amount: order.total_amount,
        waiter_id: order.waiter_id,
        waiter_name: order.waiter_name,
        ready_at: order.ready_at,
      });
    }

    return res.json({ order });
  } catch (err) {
    return next(err);
  }
});

// POST /api/orders/:id/deliver - Order taker confirms handover using the CREATING waiter's 6-digit PIN.
// Enforces the exact same two-stage PIN lockout rule on the creating waiter's account.
router.post('/:id/deliver', requireRole(ROLES.ORDER_TAKER), async (req, res, next) => {
  const idParsed = orderIdSchema.safeParse(req.params.id);
  if (!idParsed.success) {
    return res.status(400).json({ error: 'Invalid order ID' });
  }

  const bodyParsed = deliverOrderSchema.safeParse(req.body || {});
  if (!bodyParsed.success) {
    return res.status(400).json({
      error: bodyParsed.error.issues[0]?.message || 'Waiter PIN must be exactly 6 digits',
    });
  }

  const orderId = idParsed.data;
  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    const { rows: [orderRow] } = await client.query(
      `SELECT id, status, waiter_id
       FROM orders
       WHERE id = $1
       FOR UPDATE`,
      [orderId]
    );

    if (!orderRow) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Order not found' });
    }

    if (orderRow.status === ORDER_STATUSES.DELIVERED) {
      await client.query('ROLLBACK');
      return res.status(409).json({
        error: `Order #${orderId} has already been delivered and cannot be reopened`,
      });
    }

    if (orderRow.status !== ORDER_STATUSES.READY) {
      await client.query('ROLLBACK');
      return res.status(409).json({
        error: `Order #${orderId} must be marked ready before handover (current status: ${orderRow.status})`,
      });
    }

    const { rows: [waiterRow] } = await client.query(
      `SELECT id, name, username, pin_hash, is_active,
              failed_pin_attempts, lockout_count, locked_until, permanently_locked
       FROM users
       WHERE id = $1
       FOR UPDATE`,
      [orderRow.waiter_id]
    );

    if (!waiterRow || !waiterRow.is_active) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'Waiter account for this order is inactive' });
    }

    const pinResult = await verifyUserPinWithLockout(client, waiterRow, bodyParsed.data.pin);
    if (!pinResult.ok) {
      // Commit so failed PIN attempts and lockouts persist!
      await client.query('COMMIT');
      const payload = {
        error:
          pinResult.status === 401
            ? `Incorrect PIN for ${waiterRow.name}. Only the waiter who created this order can confirm handover.`
            : pinResult.error,
      };
      if (pinResult.permanently_locked !== undefined) {
        payload.permanently_locked = pinResult.permanently_locked;
      }
      if (pinResult.locked_until) {
        payload.locked_until = pinResult.locked_until;
      }
      return res.status(pinResult.status).json(payload);
    }

    await client.query(
      `UPDATE orders
       SET status = $1,
           delivered_at = NOW()
       WHERE id = $2`,
      [ORDER_STATUSES.DELIVERED, orderId]
    );

    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    return next(err);
  } finally {
    client.release();
  }

  try {
    const [order] = await fetchOrdersWithItems('WHERE o.id = $1', [orderId], { limit: 1 });

    const io = req.app.get('io');
    if (io && order) {
      io.emit('order:delivered', {
        id: order.id,
        status: order.status,
        order_type: order.order_type,
        waiter_id: order.waiter_id,
        waiter_name: order.waiter_name,
        delivered_at: order.delivered_at,
      });
    }

    return res.json({ order });
  } catch (err) {
    return next(err);
  }
});

// GET /api/orders/:id - Creator waiter/delivery, cashier, order_taker, or owner
router.get('/:id', async (req, res, next) => {
  const idParsed = orderIdSchema.safeParse(req.params.id);
  if (!idParsed.success) {
    return res.status(400).json({ error: 'Invalid order ID' });
  }

  try {
    const [order] = await fetchOrdersWithItems('WHERE o.id = $1', [idParsed.data], { limit: 1 });
    if (!order) {
      return res.status(404).json({ error: 'Order not found' });
    }

    const isWaiterLike = req.user.role === ROLES.WAITER || req.user.role === ROLES.DELIVERY;
    if (isWaiterLike && order.waiter_id !== req.user.id) {
      return res.status(403).json({ error: 'You can only view your own orders' });
    }

    return res.json({ order });
  } catch (err) {
    return next(err);
  }
});

export default router;
