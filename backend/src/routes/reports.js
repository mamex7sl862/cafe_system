import { Router } from 'express';
import { z } from 'zod';
import { query } from '../config/db.js';
import { ROLES } from '../constants.js';
import { requireAuth, requireRole } from '../middleware/auth.js';
import { fetchOrdersWithItems } from './orders.js';

const router = Router();

router.use(requireAuth, requireRole(ROLES.OWNER));

const DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;
const ETHIOPIA_TZ = 'Africa/Addis_Ababa';

const dailyQuerySchema = z.object({
  date: z.string().regex(DATE_REGEX, 'Date must be YYYY-MM-DD').optional(),
});

const waiterDrillSchema = z.object({
  date: z.string().regex(DATE_REGEX, 'Date must be YYYY-MM-DD').optional(),
});

const waiterIdSchema = z.coerce.number().int().positive();

function toSantim(amount) {
  return Math.round(Number(amount || 0) * 100);
}

function fromSantim(santim) {
  return Number((santim / 100).toFixed(2));
}

// GET /api/reports/daily?date=YYYY-MM-DD - Owner daily report per waiter & cafe totals
// Date defaults to today in Ethiopia time (Africa/Addis_Ababa, UTC+3).
router.get('/daily', async (req, res, next) => {
  const parsed = dailyQuerySchema.safeParse(req.query);
  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid date' });
  }

  try {
    const { rows: [dateRow] } = await query(
      `SELECT COALESCE($1::date, (NOW() AT TIME ZONE $2)::date)::text AS report_date`,
      [parsed.data.date || null, ETHIOPIA_TZ]
    );
    const reportDate = dateRow.report_date;

    const [
      { rows: waiterUsers },
      { rows: orderAggRows },
      { rows: paymentAggRows },
      { rows: floatAggRows },
      { rows: paymentLogRows },
    ] = await Promise.all([
      query(
        `SELECT id, name, username, role, is_active
         FROM users
         WHERE role IN ($1, $2)
         ORDER BY role ASC, name ASC`,
        [ROLES.WAITER, ROLES.DELIVERY]
      ),
      query(
        `SELECT
           waiter_id,
           COUNT(*)::int AS total_orders,
           COUNT(*) FILTER (WHERE status = 'pending_payment')::int AS pending_payment_count,
           COUNT(*) FILTER (WHERE status = 'in_progress')::int AS in_progress_count,
           COUNT(*) FILTER (WHERE status = 'ready')::int AS ready_count,
           COUNT(*) FILTER (WHERE status = 'delivered')::int AS delivered_count,
           COUNT(*) FILTER (WHERE status = 'cancelled')::int AS cancelled_count
         FROM orders
         WHERE (created_at AT TIME ZONE $2)::date = $1::date
         GROUP BY waiter_id`,
        [reportDate, ETHIOPIA_TZ]
      ),
      query(
        `SELECT
           o.waiter_id,
           COALESCE(SUM(CASE WHEN p.amount > 0 THEN p.amount ELSE 0 END), 0) AS gross_collected,
           COALESCE(SUM(CASE WHEN p.amount < 0 THEN ABS(p.amount) ELSE 0 END), 0) AS refunds_total,
           COALESCE(SUM(p.amount), 0) AS net_cash_received,
           COUNT(p.id)::int AS payment_count
         FROM payments p
         JOIN orders o ON o.id = p.order_id
         WHERE (p.created_at AT TIME ZONE $2)::date = $1::date
         GROUP BY o.waiter_id`,
        [reportDate, ETHIOPIA_TZ]
      ),
      query(
        `SELECT
           waiter_id,
           COALESCE(SUM(CASE WHEN entry_type = 'starting_float' THEN amount ELSE 0 END), 0) AS starting_float,
           COALESCE(SUM(CASE WHEN entry_type = 'top_up' THEN amount ELSE 0 END), 0) AS top_ups,
           COALESCE(SUM(amount), 0) AS total_float_given,
           COUNT(*)::int AS float_entries_count
         FROM waiter_cash_entries
         WHERE business_date = $1::date
         GROUP BY waiter_id`,
        [reportDate]
      ),
      query(
        `SELECT
           p.id, p.order_id, p.amount, p.note, p.created_at,
           o.waiter_id, w.name AS waiter_name, w.role AS waiter_role,
           c.name AS recorded_by_name
         FROM payments p
         JOIN orders o ON o.id = p.order_id
         JOIN users w ON w.id = o.waiter_id
         JOIN users c ON c.id = p.recorded_by
         WHERE (p.created_at AT TIME ZONE $2)::date = $1::date
         ORDER BY p.created_at DESC, p.id DESC
         LIMIT 200`,
        [reportDate, ETHIOPIA_TZ]
      ),
    ]);

    const orderMap = new Map(orderAggRows.map((r) => [r.waiter_id, r]));
    const paymentMap = new Map(paymentAggRows.map((r) => [r.waiter_id, r]));
    const floatMap = new Map(floatAggRows.map((r) => [r.waiter_id, r]));

    const totals = {
      total_orders: 0,
      pending_payment_count: 0,
      in_progress_count: 0,
      ready_count: 0,
      delivered_count: 0,
      cancelled_count: 0,
      gross_collected_santim: 0,
      refunds_total_santim: 0,
      net_cash_received_santim: 0,
      starting_float_santim: 0,
      top_ups_santim: 0,
      total_float_given_santim: 0,
      expected_total_santim: 0,
    };

    const waiters = waiterUsers.map((w) => {
      const ord = orderMap.get(w.id) || {};
      const pay = paymentMap.get(w.id) || {};
      const flt = floatMap.get(w.id) || {};

      const grossSantim = toSantim(pay.gross_collected);
      const refundsSantim = toSantim(pay.refunds_total);
      const netCashSantim = toSantim(pay.net_cash_received);
      const startFloatSantim = toSantim(flt.starting_float);
      const topUpsSantim = toSantim(flt.top_ups);
      const totalFloatSantim = toSantim(flt.total_float_given);
      const expectedTotalSantim = netCashSantim + totalFloatSantim;

      const row = {
        waiter_id: w.id,
        name: w.name,
        username: w.username,
        role: w.role,
        is_active: w.is_active,
        total_orders: ord.total_orders || 0,
        pending_payment_count: ord.pending_payment_count || 0,
        in_progress_count: ord.in_progress_count || 0,
        ready_count: ord.ready_count || 0,
        delivered_count: ord.delivered_count || 0,
        cancelled_count: ord.cancelled_count || 0,
        payment_count: pay.payment_count || 0,
        gross_collected: fromSantim(grossSantim),
        refunds_total: fromSantim(refundsSantim),
        net_cash_received: fromSantim(netCashSantim),
        starting_float: fromSantim(startFloatSantim),
        top_ups: fromSantim(topUpsSantim),
        total_float_given: fromSantim(totalFloatSantim),
        float_entries_count: flt.float_entries_count || 0,
        expected_cash_with_float: fromSantim(expectedTotalSantim),
      };

      totals.total_orders += row.total_orders;
      totals.pending_payment_count += row.pending_payment_count;
      totals.in_progress_count += row.in_progress_count;
      totals.ready_count += row.ready_count;
      totals.delivered_count += row.delivered_count;
      totals.cancelled_count += row.cancelled_count;
      totals.gross_collected_santim += grossSantim;
      totals.refunds_total_santim += refundsSantim;
      totals.net_cash_received_santim += netCashSantim;
      totals.starting_float_santim += startFloatSantim;
      totals.top_ups_santim += topUpsSantim;
      totals.total_float_given_santim += totalFloatSantim;
      totals.expected_total_santim += expectedTotalSantim;

      return row;
    });

    return res.json({
      date: reportDate,
      summary: {
        total_orders: totals.total_orders,
        pending_payment_count: totals.pending_payment_count,
        in_progress_count: totals.in_progress_count,
        ready_count: totals.ready_count,
        delivered_count: totals.delivered_count,
        cancelled_count: totals.cancelled_count,
        // Orders created that day that have not yet been delivered or cancelled
        undelivered_count:
          totals.pending_payment_count +
          totals.in_progress_count +
          totals.ready_count,
        gross_collected: fromSantim(totals.gross_collected_santim),
        refunds_total: fromSantim(totals.refunds_total_santim),
        net_cash_received: fromSantim(totals.net_cash_received_santim),
        starting_float: fromSantim(totals.starting_float_santim),
        top_ups: fromSantim(totals.top_ups_santim),
        total_float_given: fromSantim(totals.total_float_given_santim),
        expected_cash_with_float: fromSantim(totals.expected_total_santim),
      },
      waiters,
      payments: paymentLogRows.map((p) => ({
        ...p,
        amount: Number(p.amount),
      })),
    });
  } catch (err) {
    return next(err);
  }
});

// GET /api/reports/daily/waiter/:waiterId?date=YYYY-MM-DD
// Returns full orders (with items, payments, changes) for one waiter on the given date.
// Owner only. Useful for the drill-down panel in the daily report UI.
router.get('/daily/waiter/:waiterId', async (req, res, next) => {
  const idParsed = waiterIdSchema.safeParse(req.params.waiterId);
  if (!idParsed.success) {
    return res.status(400).json({ error: 'Invalid waiter ID' });
  }

  const qParsed = waiterDrillSchema.safeParse(req.query);
  if (!qParsed.success) {
    return res.status(400).json({ error: qParsed.error.issues[0]?.message || 'Invalid date' });
  }

  try {
    const { rows: [dateRow] } = await query(
      `SELECT COALESCE($1::date, (NOW() AT TIME ZONE $2)::date)::text AS report_date`,
      [qParsed.data.date || null, ETHIOPIA_TZ]
    );
    const reportDate = dateRow.report_date;

    const orders = await fetchOrdersWithItems(
      `WHERE o.waiter_id = $1
         AND (o.created_at AT TIME ZONE $3)::date = $2::date`,
      [idParsed.data, reportDate, ETHIOPIA_TZ],
      { limit: 200, orderBy: 'o.created_at ASC, o.id ASC' }
    );

    return res.json({ date: reportDate, waiter_id: idParsed.data, orders });
  } catch (err) {
    return next(err);
  }
});

export default router;
