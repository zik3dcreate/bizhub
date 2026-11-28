import { timingSafeEqual } from 'node:crypto';
import express from 'express';
import { ORDER_STATUS_FLOW, OrderUpdateError, advanceOrderStatus, readSavedOrders } from './checkout.js';

// Staff-only routes for the order dashboard. Orders contain customer names, phones and
// addresses, so every route requires the STAFF_TOKEN from the environment.

const MIN_TOKEN_LENGTH = 24;
const ORDER_ID_PATTERN = /^BA-\d{8}-[0-9A-F]{6}$/;

export const staffRouter = express.Router();

// Constant-time comparison, so response timing doesn't reveal how much of a guess matched.
function tokensMatch(given, expected) {
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

// Fails closed: with no proper token configured, staff routes are switched off.
function requireStaffToken(req, res, next) {
  const expected = process.env.STAFF_TOKEN ?? '';
  if (expected.length < MIN_TOKEN_LENGTH) {
    return res.status(503).json({ error: 'Staff access is not set up on this server.' });
  }
  const header = req.get('Authorization') ?? '';
  const given = header.startsWith('Bearer ') ? header.slice('Bearer '.length) : '';
  if (!given || !tokensMatch(given, expected)) {
    return res.status(401).json({ error: 'Staff access code is missing or incorrect.' });
  }
  res.set('Cache-Control', 'no-store');
  return next();
}

staffRouter.use(requireStaffToken);

staffRouter.get('/orders', async (req, res) => {
  try {
    const orders = await readSavedOrders();
    res.json({ statuses: ORDER_STATUS_FLOW, orders });
  } catch (error) {
    console.error(`Staff order list failed: ${error.constructor.name}`);
    res.status(500).json({ error: 'Could not load orders.' });
  }
});

staffRouter.post('/orders/:orderId/status', async (req, res) => {
  const { orderId } = req.params;
  const status = req.body?.status;
  if (!ORDER_ID_PATTERN.test(orderId)) {
    return res.status(400).json({ error: 'Invalid order ID.' });
  }
  if (typeof status !== 'string' || !ORDER_STATUS_FLOW.includes(status)) {
    return res.status(400).json({ error: `Status must be one of ${ORDER_STATUS_FLOW.join(', ')}.` });
  }
  try {
    const order = await advanceOrderStatus(orderId, status);
    return res.json({ order });
  } catch (error) {
    if (error instanceof OrderUpdateError) {
      return res.status(error.code).json({ error: error.message });
    }
    console.error(`Staff status update failed: ${error.constructor.name}`);
    return res.status(500).json({ error: 'Could not update the order.' });
  }
});
