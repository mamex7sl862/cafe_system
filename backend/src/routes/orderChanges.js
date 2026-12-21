import { Router } from 'express';
import { z } from 'zod';
import { pool } from '../config/db.js';
import { CHANGE_STATUSES, ORDER_STATUSES, ROLES } from '../constants.js';
import { requireAuth, requireRole } from '../middleware/auth.js';
import { fetchOrdersWithItems } from './orders.js';

const router = Router();

router.use(requireAuth);

const idSchema = z.coerce.number().int().positive();

const requestChangeSchema = z.object({
  cancel_order: z.boolean().optional().default(false),
  items: z
    .array(
      z.object({
        menu_item_id: z.number().int().positive(),
        quantity: z.number().int().min(1).max(99),
      })
    )
    .max(50)
    .optional()
    .default([]),
  note: z.string().trim().max(300, 'Note cannot exceed 300 characters').optional().nullable(),
});

const reviewChangeSchema = z.object({
  decision: z.enum(['approve', 'reject']),
  note: z.string().trim().max(300, 'Note cannot exceed 300 characters').optional().nullable(),
});

const optionalNoteSchema = z.object({
  note: z.string().trim().max(300, 'Note cannot exceed 300 characters').optional().nullable(),
});

function toSantim(amount) {
  return Math.round(Number(amount) * 100);
}

function fromSantim(santim) {
  return Number((santim / 100).toFixed(2));
}

function computeDiff(beforeLines, afterLines) {
  const beforeMap = new Map(beforeLines.map((l) => [l.menu_item_id, l]));
  const afterMap = new Map(afterLines.map((l) => [l.menu_item_id, l]));

  const added = [];
  const removed = [];

  for (const [menuItemId, afterLine] of afterMap.entries()) {
    const beforeLine = beforeMap.get(menuItemId);
    if (!beforeLine) {
      added.push({
        menu_item_id: menuItemId,
        item_name: afterLine.item_name,
        quantity: afterLine.quantity,
        unit_price: Number(afterLine.unit_price),
      });
    } else if (afterLine.quantity > beforeLine.quantity) {
      added.push({
        menu_item_id: menuItemId,
        item_name: afterLine.item_name,
        quantity: afterLine.quantity - beforeLine.quantity,
        unit_price: Number(afterLine.unit_price),
      });
    } else if (afterLine.quantity < beforeLine.quantity) {
      removed.push({
        menu_item_id: menuItemId,
        item_name: beforeLine.item_name,
        quantity: beforeLine.quantity - afterLine.quantity,
        unit_price: Number(beforeLine.unit_price),
      });
    }
  }

  for (const [menuItemId, beforeLine] of beforeMap.entries()) {
    if (!afterMap.has(menuItemId)) {
      removed.push({
        menu_item_id: menuItemId,
        item_name: beforeLine.item_name,
        quantity: beforeLine.quantity,
        unit_price: Number(beforeLine.unit_price),
      });
    }
  }

  return { added, removed };
}

// POST /api/orders/:id/changes - Creating waiter/delivery requests a change or full cancellation
// Only allowed while the order is in_progress.
router.post(
  '/:id/changes',
  requireRole(ROLES.WAITER, ROLES.DELIVERY),
  async (req, res, next) => {
    const orderIdParsed = idSchema.safeParse(req.params.id);
    if (!orderIdParsed.success) {
      return res.status(400).json({ error: 'Invalid order ID' });
    }

    const parsed = requestChangeSchema.safeParse(req.body || {});
    if (!parsed.success) {
      return res.status(400).json({
        error: parsed.error.issues[0]?.message || 'Invalid change request',
      });
    }

    const orderId = orderIdParsed.data;
    const isCancel = parsed.data.cancel_order;
    const note = parsed.data.note ? parsed.data.note : null;

    if (!isCancel && parsed.data.items.length === 0) {
      return res.status(400).json({
        error: 'Include at least one item, or explicitly request full cancellation.',
      });
    }

    const proposedQtyMap = new Map();
    if (!isCancel) {
      for (const line of parsed.data.items) {
        const nextQty = (proposedQtyMap.get(line.menu_item_id) || 0) + line.quantity;
        if (nextQty > 99) {
          return res.status(400).json({
            error: 'Combined quantity for a single item cannot exceed 99',
          });
        }
        proposedQtyMap.set(line.menu_item_id, nextQty);
      }
    }

    const client = await pool.connect();
    let createdChangeId;

    try {
      await client.query('BEGIN');

      const { rows: [orderRow] } = await client.query(
        `SELECT id, waiter_id, status, total_amount
         FROM orders
         WHERE id = $1
         FOR UPDATE`,
        [orderId]
      );

      if (!orderRow) {
        await client.query('ROLLBACK');
        return res.status(404).json({ error: 'Order not found' });
      }

      if (orderRow.waiter_id !== req.user.id) {
        await client.query('ROLLBACK');
        return res.status(403).json({
          error: 'Only the waiter who created this order can request changes to it',
        });
      }

      if (orderRow.status === ORDER_STATUSES.READY) {
        await client.query('ROLLBACK');
        return res.status(409).json({
          error: 'Order is already ready. Extra items must be placed as a new order.',
        });
      }

      if (orderRow.status !== ORDER_STATUSES.IN_PROGRESS) {
        await client.query('ROLLBACK');
        return res.status(409).json({
          error: `Order changes are only allowed while in_progress (current status: ${orderRow.status})`,
        });
      }

      const { rows: activeChanges } = await client.query(
        `SELECT id FROM order_changes
         WHERE order_id = $1 AND status IN ('pending_approval', 'approved')
         LIMIT 1`,
        [orderId]
      );
      if (activeChanges.length > 0) {
        await client.query('ROLLBACK');
        return res.status(409).json({
          error: 'This order already has a pending change waiting to be completed.',
        });
      }

      const { rows: currentItemRows } = await client.query(
        `SELECT menu_item_id, item_name, quantity, unit_price
         FROM order_items
         WHERE order_id = $1
         ORDER BY id ASC`,
        [orderId]
      );

      const beforeLines = currentItemRows.map((row) => ({
        menu_item_id: row.menu_item_id,
        item_name: row.item_name,
        quantity: row.quantity,
        unit_price: Number(row.unit_price),
      }));
      const beforeById = new Map(beforeLines.map((l) => [l.menu_item_id, l]));

      let afterLines = [];
      if (!isCancel) {
        const proposedIds = Array.from(proposedQtyMap.keys());
        const newIds = proposedIds.filter((id) => !beforeById.has(id));

        let newMenuMap = new Map();
        if (newIds.length > 0) {
          const { rows: menuRows } = await client.query(
            `SELECT id, name, price, available
             FROM menu_items
             WHERE id = ANY($1::int[])`,
            [newIds]
          );
          newMenuMap = new Map(menuRows.map((m) => [m.id, m]));

          for (const id of newIds) {
            const item = newMenuMap.get(id);
            if (!item) {
              await client.query('ROLLBACK');
              return res.status(400).json({ error: `Menu item #${id} does not exist` });
            }
            if (!item.available) {
              await client.query('ROLLBACK');
              return res.status(400).json({ error: `"${item.name}" is currently unavailable` });
            }
          }
        }

        // Preserve original snapshotted unit_price for existing items; use current DB price for newly added items
        for (const [id, quantity] of proposedQtyMap.entries()) {
          const existing = beforeById.get(id);
          if (existing) {
            afterLines.push({
              menu_item_id: existing.menu_item_id,
              item_name: existing.item_name,
              quantity,
              unit_price: existing.unit_price,
            });
          } else {
            const m = newMenuMap.get(id);
            afterLines.push({
              menu_item_id: m.id,
              item_name: m.name,
              quantity,
              unit_price: Number(m.price),
            });
          }
        }
      }

      const { added, removed } = computeDiff(beforeLines, afterLines);
      if (added.length === 0 && removed.length === 0) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Proposed items are identical to the current order' });
      }

      const oldTotalSantim = toSantim(orderRow.total_amount);
      const newTotalSantim = afterLines.reduce(
        (sum, line) => sum + toSantim(line.unit_price) * line.quantity,
        0
      );
      const amountDiff = fromSantim(newTotalSantim - oldTotalSantim);

      const changesPayload = {
        cancel_order: isCancel,
        before: beforeLines,
        after: afterLines,
        added,
        removed,
        old_total: fromSantim(oldTotalSantim),
        new_total: fromSantim(newTotalSantim),
      };

      const { rows: [inserted] } = await client.query(
        `INSERT INTO order_changes (order_id, requested_by, status, changes, amount_diff, note)
         VALUES ($1, $2, $3, $4::jsonb, $5, $6)
         RETURNING id`,
        [
          orderId,
          req.user.id,
          CHANGE_STATUSES.PENDING_APPROVAL,
          JSON.stringify(changesPayload),
          amountDiff.toFixed(2),
          note,
        ]
      );

      createdChangeId = inserted.id;
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      if (err.code === '23505') {
        return res.status(409).json({
          error: 'This order already has a pending change waiting to be completed.',
        });
      }
      return next(err);
    } finally {
      client.release();
    }

    try {
      const [order] = await fetchOrdersWithItems('WHERE o.id = $1', [orderId], { limit: 1 });
      const change = order.changes.find((c) => c.id === createdChangeId);

      const io = req.app.get('io');
      if (io && order) {
        io.emit('order:change_requested', {
          order_id: order.id,
          change_id: createdChangeId,
          waiter_id: order.waiter_id,
          cancel_order: change?.changes?.cancel_order || false,
          amount_diff: change?.amount_diff || 0,
        });
      }

      return res.status(201).json({ order, change });
    } catch (err) {
      return next(err);
    }
  }
);

// POST /api/orders/:id/changes/:changeId/review - Order taker approves or rejects after checking with chefs
router.post(
  '/:id/changes/:changeId/review',
  requireRole(ROLES.ORDER_TAKER),
  async (req, res, next) => {
    const orderIdParsed = idSchema.safeParse(req.params.id);
    const changeIdParsed = idSchema.safeParse(req.params.changeId);
    if (!orderIdParsed.success || !changeIdParsed.success) {
      return res.status(400).json({ error: 'Invalid order or change ID' });
    }

    const parsed = reviewChangeSchema.safeParse(req.body || {});
    if (!parsed.success) {
      return res.status(400).json({
        error: parsed.error.issues[0]?.message || 'Decision must be "approve" or "reject"',
      });
    }

    const orderId = orderIdParsed.data;
    const changeId = changeIdParsed.data;
    const nextStatus =
      parsed.data.decision === 'approve'
        ? CHANGE_STATUSES.APPROVED
        : CHANGE_STATUSES.REJECTED;
    const reviewNote = parsed.data.note ? parsed.data.note : null;

    const client = await pool.connect();

    try {
      await client.query('BEGIN');

      const { rows: [orderRow] } = await client.query(
        `SELECT id, status FROM orders WHERE id = $1 FOR UPDATE`,
        [orderId]
      );
      if (!orderRow) {
        await client.query('ROLLBACK');
        return res.status(404).json({ error: 'Order not found' });
      }
      if (orderRow.status !== ORDER_STATUSES.IN_PROGRESS) {
        await client.query('ROLLBACK');
        return res.status(409).json({
          error: `Cannot review change when order status is ${orderRow.status}`,
        });
      }

      const { rows: [changeRow] } = await client.query(
        `SELECT id, status FROM order_changes WHERE id = $1 AND order_id = $2 FOR UPDATE`,
        [changeId, orderId]
      );
      if (!changeRow) {
        await client.query('ROLLBACK');
        return res.status(404).json({ error: 'Order change request not found' });
      }
      if (changeRow.status !== CHANGE_STATUSES.PENDING_APPROVAL) {
        await client.query('ROLLBACK');
        return res.status(409).json({
          error: `Change request cannot be reviewed (current status: ${changeRow.status})`,
        });
      }

      await client.query(
        `UPDATE order_changes
         SET status = $1,
             reviewed_by = $2,
             reviewed_at = NOW(),
             review_note = $3
         WHERE id = $4`,
        [nextStatus, req.user.id, reviewNote, changeId]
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
      const change = order.changes.find((c) => c.id === changeId);

      const io = req.app.get('io');
      if (io && order) {
        io.emit('order:change_reviewed', {
          order_id: order.id,
          change_id: changeId,
          status: nextStatus,
          waiter_id: order.waiter_id,
        });
      }

      return res.json({ order, change });
    } catch (err) {
      return next(err);
    }
  }
);

// POST /api/orders/:id/changes/:changeId/confirm - Cashier settles extra cash/refund & applies the change
router.post(
  '/:id/changes/:changeId/confirm',
  requireRole(ROLES.CASHIER),
  async (req, res, next) => {
    const orderIdParsed = idSchema.safeParse(req.params.id);
    const changeIdParsed = idSchema.safeParse(req.params.changeId);
    if (!orderIdParsed.success || !changeIdParsed.success) {
      return res.status(400).json({ error: 'Invalid order or change ID' });
    }

    const parsed = optionalNoteSchema.safeParse(req.body || {});
    if (!parsed.success) {
      return res.status(400).json({
        error: parsed.error.issues[0]?.message || 'Invalid note',
      });
    }

    const orderId = orderIdParsed.data;
    const changeId = changeIdParsed.data;
    const confirmNote = parsed.data.note ? parsed.data.note : null;

    const client = await pool.connect();
    let createdPayment = null;

    try {
      await client.query('BEGIN');

      const { rows: [orderRow] } = await client.query(
        `SELECT id, status, total_amount FROM orders WHERE id = $1 FOR UPDATE`,
        [orderId]
      );
      if (!orderRow) {
        await client.query('ROLLBACK');
        return res.status(404).json({ error: 'Order not found' });
      }
      if (orderRow.status !== ORDER_STATUSES.IN_PROGRESS) {
        await client.query('ROLLBACK');
        return res.status(409).json({
          error: `Cannot confirm change when order status is ${orderRow.status}`,
        });
      }

      const { rows: [changeRow] } = await client.query(
        `SELECT id, status, changes, amount_diff
         FROM order_changes
         WHERE id = $1 AND order_id = $2
         FOR UPDATE`,
        [changeId, orderId]
      );
      if (!changeRow) {
        await client.query('ROLLBACK');
        return res.status(404).json({ error: 'Order change request not found' });
      }
      if (changeRow.status !== CHANGE_STATUSES.APPROVED) {
        await client.query('ROLLBACK');
        return res.status(409).json({
          error: `Order taker must approve this change before cashier confirmation (current status: ${changeRow.status})`,
        });
      }

      const changeData = changeRow.changes || {};
      const isCancel = Boolean(changeData.cancel_order);
      const afterLines = Array.isArray(changeData.after) ? changeData.after : [];

      const oldTotalSantim = toSantim(orderRow.total_amount);
      const newTotalSantim = isCancel
        ? 0
        : afterLines.reduce(
            (sum, line) => sum + toSantim(line.unit_price) * line.quantity,
            0
          );
      const diffSantim = newTotalSantim - oldTotalSantim;
      const diffAmountStr = (diffSantim / 100).toFixed(2);
      const newTotalStr = (newTotalSantim / 100).toFixed(2);

      // Extra money -> new positive payment row; refund -> new negative payment row.
      if (diffSantim !== 0) {
        const paymentNote =
          confirmNote ||
          (isCancel
            ? `Full cancellation refund (change #${changeId})`
            : diffSantim > 0
            ? `Extra cash for order change #${changeId}`
            : `Cash refund for order change #${changeId}`);

        const { rows: [paymentRow] } = await client.query(
          `INSERT INTO payments (order_id, amount, recorded_by, note)
           VALUES ($1, $2, $3, $4)
           RETURNING id, order_id, amount, recorded_by, note, created_at`,
          [orderId, diffAmountStr, req.user.id, paymentNote]
        );
        createdPayment = {
          ...paymentRow,
          amount: Number(paymentRow.amount),
          recorded_by_name: req.user.name,
        };
      }

      if (isCancel) {
        // Keep original order_items rows intact for audit trail; mark order cancelled & total 0.00
        await client.query(
          `UPDATE orders
           SET status = $1,
               total_amount = 0.00,
               cancelled_at = NOW()
           WHERE id = $2`,
          [ORDER_STATUSES.CANCELLED, orderId]
        );
      } else {
        await client.query(`DELETE FROM order_items WHERE order_id = $1`, [orderId]);
        for (const line of afterLines) {
          await client.query(
            `INSERT INTO order_items (order_id, menu_item_id, item_name, quantity, unit_price)
             VALUES ($1, $2, $3, $4, $5)`,
            [
              orderId,
              line.menu_item_id,
              line.item_name,
              line.quantity,
              Number(line.unit_price).toFixed(2),
            ]
          );
        }
        await client.query(
          `UPDATE orders
           SET total_amount = $1
           WHERE id = $2`,
          [newTotalStr, orderId]
        );
      }

      await client.query(
        `UPDATE order_changes
         SET status = $1,
             confirmed_by = $2,
             confirmed_at = NOW(),
             confirm_note = $3,
             amount_diff = $4
         WHERE id = $5`,
        [CHANGE_STATUSES.CONFIRMED, req.user.id, confirmNote, diffAmountStr, changeId]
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
      const change = order.changes.find((c) => c.id === changeId);

      const io = req.app.get('io');
      if (io && order) {
        io.emit('order:change_confirmed', {
          order_id: order.id,
          change_id: changeId,
          status: order.status,
          waiter_id: order.waiter_id,
          cancel_order: Boolean(change?.changes?.cancel_order),
          amount_diff: change?.amount_diff || 0,
        });
      }

      return res.json({ order, change, payment: createdPayment });
    } catch (err) {
      return next(err);
    }
  }
);

// POST /api/orders/:id/changes/:changeId/seen - Order taker acknowledges highlighted diff
router.post(
  '/:id/changes/:changeId/seen',
  requireRole(ROLES.ORDER_TAKER),
  async (req, res, next) => {
    const orderIdParsed = idSchema.safeParse(req.params.id);
    const changeIdParsed = idSchema.safeParse(req.params.changeId);
    if (!orderIdParsed.success || !changeIdParsed.success) {
      return res.status(400).json({ error: 'Invalid order or change ID' });
    }

    const orderId = orderIdParsed.data;
    const changeId = changeIdParsed.data;

    const client = await pool.connect();

    try {
      await client.query('BEGIN');

      const { rows: [changeRow] } = await client.query(
        `SELECT id, status, seen_at
         FROM order_changes
         WHERE id = $1 AND order_id = $2
         FOR UPDATE`,
        [changeId, orderId]
      );

      if (!changeRow) {
        await client.query('ROLLBACK');
        return res.status(404).json({ error: 'Order change request not found' });
      }

      if (changeRow.status !== CHANGE_STATUSES.CONFIRMED) {
        await client.query('ROLLBACK');
        return res.status(409).json({
          error: `Only confirmed changes can be marked seen (current status: ${changeRow.status})`,
        });
      }

      if (!changeRow.seen_at) {
        await client.query(
          `UPDATE order_changes
           SET seen_by = $1,
               seen_at = NOW()
           WHERE id = $2`,
          [req.user.id, changeId]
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
      const [order] = await fetchOrdersWithItems('WHERE o.id = $1', [orderId], { limit: 1 });
      const change = order.changes.find((c) => c.id === changeId);

      const io = req.app.get('io');
      if (io && order) {
        io.emit('order:change_seen', {
          order_id: order.id,
          change_id: changeId,
          waiter_id: order.waiter_id,
        });
      }

      return res.json({ order, change });
    } catch (err) {
      return next(err);
    }
  }
);

export default router;
