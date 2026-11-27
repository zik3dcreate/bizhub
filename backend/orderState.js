import { randomUUID } from 'node:crypto';

// In-memory, per-session order state for local development.
// Not shared between server instances and lost on restart: replace before production.

const SESSION_COOKIE = 'bizagent_session';
const SESSION_TTL_MS = 2 * 60 * 60 * 1000; // 2 hours without activity
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export const ORDER_STATUSES = ['draft', 'confirmed', 'cancelled'];

// sessionId -> { order, lastSeen }
const sessions = new Map();

export function createOrderState() {
  const now = new Date().toISOString();
  return {
    items: [], // { productId, name, unitPrice, quantity, options: { size: 'M', ... } }
    orderType: null, // 'pickup' once chosen; pickup is the only order type for now
    customer: { name: null, email: null, phone: null, address: null },
    // time: 'YYYY-MM-DDTHH:MM' in shop-local time, or null.
    // timeAnswered: true once the customer gave a time or said they don't need one.
    pickup: { time: null, timeAnswered: false },
    discount: { promotionId: null, amount: 0 },
    total: 0,
    confirmed: false,
    status: 'draft',
    suggestedProductIds: [], // recommended once already; never suggested again
    createdAt: now,
    updatedAt: now,
  };
}

// What is still needed before checkout. Required items block checkout; optional ones
// are asked once and then left alone.
export function missingCheckoutDetails(order) {
  const missing = [];
  if (order.items.length === 0) missing.push({ field: 'items', required: true });
  if (order.orderType !== 'pickup') missing.push({ field: 'orderType', required: true });
  if (!order.customer.name) missing.push({ field: 'customerName', required: true });
  if (!order.pickup.timeAnswered) missing.push({ field: 'pickupTime', required: false });
  return missing;
}

// Items total minus the discount, never below zero, rounded to cents.
export function recalculateTotal(order) {
  const itemsTotal = order.items.reduce((sum, item) => sum + item.unitPrice * item.quantity, 0);
  order.total = Math.max(0, Math.round((itemsTotal - order.discount.amount) * 100) / 100);
  order.updatedAt = new Date().toISOString();
  return order.total;
}

function readSessionCookie(cookieHeader = '') {
  const match = cookieHeader
    .split(';')
    .map((part) => part.trim())
    .find((part) => part.startsWith(`${SESSION_COOKIE}=`));
  const value = match?.slice(SESSION_COOKIE.length + 1);
  return value && UUID_PATTERN.test(value) ? value : null;
}

function removeExpiredSessions(now) {
  for (const [id, session] of sessions) {
    if (now - session.lastSeen > SESSION_TTL_MS) {
      sessions.delete(id);
    }
  }
}

function setSessionCookie(req, res, sessionId) {
  const secure = req.secure || process.env.NODE_ENV === 'production' ? '; Secure' : '';
  const maxAge = Math.floor(SESSION_TTL_MS / 1000);
  res.setHeader(
    'Set-Cookie',
    `${SESSION_COOKIE}=${sessionId}; Path=/api; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure}`,
  );
}

// Express middleware: attaches req.sessionId and req.order.
// Unknown or expired IDs get a new server-generated ID, never the one the client sent.
export function orderSession(req, res, next) {
  const now = Date.now();
  removeExpiredSessions(now);

  let sessionId = readSessionCookie(req.headers.cookie);
  let session = sessionId ? sessions.get(sessionId) : undefined;

  if (!session) {
    sessionId = randomUUID();
    session = { order: createOrderState(), lastSeen: now };
    sessions.set(sessionId, session);
  }

  session.lastSeen = now;
  setSessionCookie(req, res, sessionId);
  req.sessionId = sessionId;
  req.order = session.order;
  next();
}
