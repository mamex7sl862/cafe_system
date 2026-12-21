import { Router } from 'express';
import { query } from '../config/db.js';
import { env } from '../config/env.js';

const router = Router();

router.get('/', async (req, res) => {
  try {
    await query('SELECT 1');
    return res.json({
      status: 'ok',
      database: 'connected',
      currency: env.CURRENCY,
    });
  } catch {
    return res.status(503).json({
      status: 'error',
      database: 'disconnected',
    });
  }
});

export default router;
