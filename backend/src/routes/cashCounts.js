import { Router } from 'express';
import { z } from 'zod';
import { pool, query } from '../config/db.js';
import { ROLES } from '../constants.js';
import { requireAuth, requireRole } from '../middleware/auth.js';

const router = Router();
router.use(requireAuth);

const DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;
const ETHIOPIA_TZ = 'Africa/Addis_Ababa';

const submitSchema = z.object({
  counted_amount: z.coerce
    .number()
    .min(0, 'Counted amount cannot be negative')
    .max(10_000_000, 'Amount too large'),
  note: z.string().trim().max(300).optional().nullable(),
  // Optional override for the business date (for testing / late submissions)
  business_date: z.string().regex(DATE_REGEX, 'Date must be YYYY-MM-DD').optional(),
});

const listQuerySchema = z.object({
  date: z.string().regex(DATE_REGEX, 'Date must be YYYY-MM-DD').optional(),
});

function toSantim(v) { return Math.round(Number(v || 0) * 100); }
function fromSantim(s) { return Number((s / 100).toFixed(2)); }

// POST /api/cash-counts
// Cashier submits their counted cash. The server computes the expected amount from
// all payments recorded today (Ethiopia time). The expected amount is NOT returned
// before submission — only included in the response after the row is saved.
router.post('/', requireRole(ROLES.CASHIER), async (req, res, next) => {
  const parsed = submitSchema.safeParse(req.body || {});
  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid data' });
  }

  const { counted_amount, note, business_date: bodyDate } = parsed.data;

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // Resolve business date — default to today in Ethiopia time
    const { rows: [dateRow] } = await client.query(
      `SELECT COALESCE($1::date, (NOW() AT TIME ZONE $2)::date)::text AS bdate`,
      [bodyDate || null, ETHIOPIA_TZ]
    );
    const businessDate = dateRow.bdate;

    // Block re-submission for the same cashier + date
    const { rows: existing } = await client.query(
      `SELECT id FROM shift_cash_counts WHERE cashier_id = $1 AND business_date = $2::date LIMIT 1`,
      [req.user.id, businessDate]
    );
    if (existing.length > 0) {
      await client.query('ROLLBACK');
      return res.status(409).json({
        error: `You have already submitted a cash count for ${businessDate}. Contact the owner if a correction is needed.`,
      });
    }

    // Compute expected: sum of all payments recorded on this business date.
    // This covers initial payments + change confirmations (extra cash & refunds).
    const { rows: [payRow] } = await client.query(
      `SELECT COALESCE(SUM(p.amount), 0) AS expected
       FROM payments p
       WHERE (p.created_at AT TIME ZONE $1)::date = $2::date`,
      [ETHIOPIA_TZ, businessDate]
    );

    const expectedSantim = toSantim(payRow.expected);
    const countedSantim  = toSantim(counted_amount);
    const diffSantim     = countedSantim - expectedSantim;

    const expectedAmount = fromSantim(expectedSantim);
    const difference     = fromSantim(diffSantim);
    const countedRounded = fromSantim(countedSantim);

    const { rows: [row] } = await client.query(
      `INSERT INTO shift_cash_counts
         (cashier_id, business_date, counted_amount, expected_amount, difference, note)
       VALUES ($1, $2::date, $3, $4, $5, $6)
       RETURNING id, cashier_id, business_date::text AS business_date,
                 counted_amount, expected_amount, difference, note, submitted_at`,
      [req.user.id, businessDate, countedRounded, expectedAmount, difference, note || null]
    );

    await client.query('COMMIT');

    return res.status(201).json({
      count: {
        ...row,
        counted_amount:  Number(row.counted_amount),
        expected_amount: Number(row.expected_amount),
        difference:      Number(row.difference),
        cashier_name:    req.user.name,
      },
    });
  } catch (err) {
    await client.query('ROLLBACK');
    // Unique constraint race condition
    if (err.code === '23505') {
      return res.status(409).json({
        error: 'A cash count for this date was already submitted.',
      });
    }
    return next(err);
  } finally {
    client.release();
  }
});

// GET /api/cash-counts?date=YYYY-MM-DD
// Cashier: sees only their own submission for the given date.
// Owner: sees all submissions for the given date.
router.get('/', async (req, res, next) => {
  const parsed = listQuerySchema.safeParse(req.query);
  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid date' });
  }

  try {
    const { rows: [dateRow] } = await query(
      `SELECT COALESCE($1::date, (NOW() AT TIME ZONE $2)::date)::text AS bdate`,
      [parsed.data.date || null, ETHIOPIA_TZ]
    );
    const businessDate = dateRow.bdate;

    const isOwner   = req.user.role === ROLES.OWNER;
    const isCashier = req.user.role === ROLES.CASHIER;

    if (!isOwner && !isCashier) {
      return res.status(403).json({ error: 'You do not have permission to view cash counts' });
    }

    const params = [businessDate];
    let whereExtra = '';
    if (isCashier) {
      params.push(req.user.id);
      whereExtra = `AND sc.cashier_id = $${params.length}`;
    }

    const { rows } = await query(
      `SELECT sc.id, sc.cashier_id, u.name AS cashier_name, u.username AS cashier_username,
              sc.business_date::text AS business_date,
              sc.counted_amount, sc.expected_amount, sc.difference,
              sc.note, sc.submitted_at
       FROM shift_cash_counts sc
       JOIN users u ON u.id = sc.cashier_id
       WHERE sc.business_date = $1::date ${whereExtra}
       ORDER BY sc.submitted_at ASC`,
      params
    );

    return res.json({
      date: businessDate,
      counts: rows.map((r) => ({
        ...r,
        counted_amount:  Number(r.counted_amount),
        expected_amount: Number(r.expected_amount),
        difference:      Number(r.difference),
      })),
    });
  } catch (err) {
    return next(err);
  }
});

export default router;
