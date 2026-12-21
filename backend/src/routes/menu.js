import { Router } from 'express';
import { z } from 'zod';
import { query } from '../config/db.js';
import { MENU_CATEGORIES } from '../constants.js';
import { requireAuth } from '../middleware/auth.js';

const router = Router();

router.use(requireAuth);

const menuQuerySchema = z.object({
  category: z.enum(MENU_CATEGORIES).optional(),
  available: z.enum(['true', 'false']).optional(),
});

router.get('/', async (req, res, next) => {
  const parsed = menuQuerySchema.safeParse(req.query);
  if (!parsed.success) {
    return res.status(400).json({
      error: 'Invalid menu filter parameter',
    });
  }

  const conditions = [];
  const params = [];

  if (parsed.data.category) {
    params.push(parsed.data.category);
    conditions.push(`category = $${params.length}`);
  }

  if (parsed.data.available !== undefined) {
    params.push(parsed.data.available === 'true');
    conditions.push(`available = $${params.length}`);
  }

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

  try {
    const { rows } = await query(
      `SELECT id, name, category, price, available
       FROM menu_items
       ${whereClause}
       ORDER BY
         CASE category
           WHEN 'breakfast' THEN 1
           WHEN 'lunch' THEN 2
           WHEN 'hot_drinks' THEN 3
           WHEN 'snacks' THEN 4
           ELSE 5
         END,
         name ASC`,
      params
    );

    const items = rows.map((row) => ({
      id: row.id,
      name: row.name,
      category: row.category,
      price: Number(row.price),
      available: row.available,
    }));

    return res.json({ items });
  } catch (err) {
    return next(err);
  }
});

export default router;
