import { Router } from 'express';
import { ROLES } from '../constants.js';
import { requireAuth, requireRole } from '../middleware/auth.js';

const router = Router();

router.use(requireAuth);

router.get('/waiter', requireRole(ROLES.WAITER), (req, res) => {
  res.json({ ok: true, area: 'waiter', user: req.user.name });
});

router.get('/delivery', requireRole(ROLES.DELIVERY), (req, res) => {
  res.json({ ok: true, area: 'delivery', user: req.user.name });
});

router.get('/cashier', requireRole(ROLES.CASHIER), (req, res) => {
  res.json({ ok: true, area: 'cashier', user: req.user.name });
});

router.get('/order-taker', requireRole(ROLES.ORDER_TAKER), (req, res) => {
  res.json({ ok: true, area: 'order_taker', user: req.user.name });
});

router.get('/owner', requireRole(ROLES.OWNER), (req, res) => {
  res.json({ ok: true, area: 'owner', user: req.user.name });
});

export default router;
