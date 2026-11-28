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
    orderType: null, // 'pickup' or 'delivery' once chosen
    customer: { name: null, email: null, phone: null, address: null },
    // time: 'YYYY-MM-DDTHH:MM' in shop-local time, or null.
    // timeAnswered: true once the customer gave a time or said they don't need one.
    pickup: { time: null, timeAnswered: false },
    // Delivery address parts, exactly as the customer gave them. The *Answered flags record
    // that the customer was asked and gave a value or said there isn't one.
    delivery: {
      street: null,
      unit: null,
      city: null,
      postalCode: null,
      instructions: null,
      unitAnswered: false,
      instructionsAnswered: false,
      // The customer must explicitly confirm the address after it is read back to them.
      // Any change to the address clears this. addressChangedAtTurn is the chat turn of the
      // last change; confirmation is only accepted in a later turn.
      addressConfirmed: false,
      addressChangedAtTurn: null,
    },
    chatTurns: 0, // number of customer messages handled in this session
    // The final summary the customer was shown: its fingerprint and the chat turns in which
    // that exact summary was shown. Reset whenever the summary changes.
    summaryReview: { fingerprint: null, shownAtTurns: [] },
    orderId: null, // set when the order is placed
    discount: { promotionId: null, amount: 0 },
    totals: null, // full breakdown from backend/pricing.js
    total: 0,
    confirmed: false,
    status: 'draft',
    suggestedProductIds: [], // recommended once already; never suggested again
    createdAt: now,
    updatedAt: now,
  };
}

// True when every part of the address has been given (the unit may be "none").
export function isDeliveryAddressComplete(delivery) {
  return Boolean(delivery.street && delivery.city && delivery.postalCode && delivery.unitAnswered);
}

// The address in one line, exactly as captured, for reading back to the customer.
export function formatDeliveryAddress(delivery) {
  if (!isDeliveryAddressComplete(delivery)) return null;
  const unit = delivery.unit ? `, ${delivery.unit}` : '';
  return `${delivery.street}${unit}, ${delivery.city}, ${delivery.postalCode}`;
}

// What is still needed before checkout. Required items block checkout; optional ones
// are asked once and then left alone.
export function missingCheckoutDetails(order) {
  const missing = [];
  const need = (field, required = true) => missing.push({ field, required });

  if (order.items.length === 0) need('items');
  // Set by backend/pricing.js when a cart item went out of stock or left the catalog.
  if (order.totals?.unavailableItems?.length) need('removeUnavailableItems');
  if (!['pickup', 'delivery'].includes(order.orderType)) need('orderType');
  if (!order.customer.name) need('customerName');

  if (order.orderType === 'pickup' && !order.pickup.timeAnswered) need('pickupTime', false);

  if (order.orderType === 'delivery') {
    const { delivery } = order;
    if (!order.customer.phone) need('phone');
    if (!delivery.street) need('street');
    if (!delivery.unitAnswered) need('apartmentOrUnit', false);
    if (!delivery.city) need('city');
    if (!delivery.postalCode) need('postalCode');
    if (!delivery.instructionsAnswered) need('deliveryInstructions', false);
    if (isDeliveryAddressComplete(delivery) && !delivery.addressConfirmed) need('deliveryAddressConfirmation');
  }
  return missing;
}
// Totals are calculated only in backend/pricing.js (refreshOrderTotals).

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
