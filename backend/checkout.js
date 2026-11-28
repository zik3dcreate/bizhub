import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

// The confirmation gate. An order is only saved when, all checked in code:
// 1. the order has every required detail,
// 2. the customer was shown the final summary in their previous chat turn,
// 3. nothing in the order changed since that summary was shown, and
// 4. the customer's own latest message, as received by the server, is an explicit "yes".
// Claude's opinion of the reply is never enough on its own.

const ORDERS_PATH = path.join(process.cwd(), 'data', 'orders.json');

// Whole-message patterns that count as explicit confirmation. Anything else, including
// "ok", "sure", "sounds good", questions, or a yes with extra conditions, is ambiguous.
const CONFIRM_CORE = [
  'yes', 'yeah', 'yep',
  'confirm', 'confirmed', 'i confirm',
  'confirm order', 'confirm the order', 'confirm my order',
  'place order', 'place the order', 'place my order',
  'go ahead', 'go ahead and place the order', 'go ahead and place my order',
  'yes confirm', 'yes i confirm', 'yes confirm the order', 'yes confirm my order',
  'yes place the order', 'yes place my order', 'yes go ahead',
  'yes thats correct', 'yes that is correct', 'yes thats right', 'yes that is right',
  'yes everything is correct', 'yes everything looks correct',
  'yes please place the order', 'yes please place my order', 'yes please confirm',
];
const CONFIRM_PATTERN = new RegExp(
  `^(?:${CONFIRM_CORE.join('|')})(?: please)?(?: thanks| thank you)?$`,
);

// Lowercases, turns curly apostrophes and punctuation into spaces, and drops apostrophes,
// so "Yes, place my order!" becomes "yes place my order".
function normalize(text) {
  return String(text)
    .toLowerCase()
    .replace(/[’']/g, '')
    .replace(/[.,!]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// True only for a short, unconditional yes. Questions are never confirmations.
export function isExplicitConfirmation(message) {
  if (typeof message !== 'string' || message.length > 80 || message.includes('?')) return false;
  return CONFIRM_PATTERN.test(normalize(message));
}

// Everything the customer agrees to, as one comparable string. If any of it changes,
// the summary must be shown and confirmed again.
export function summaryFingerprint(summary) {
  const { items, fulfillment, promotion, totals } = summary;
  return JSON.stringify({ items, fulfillment, promotion, totals });
}

// Order statuses in the only order staff can move through them, one step at a time.
export const ORDER_STATUS_FLOW = ['NEW', 'PREPARING', 'READY', 'COMPLETED'];
// Status given to every newly saved order.
export const SAVED_ORDER_STATUS = ORDER_STATUS_FLOW[0];

// e.g. "BA-20261128-3F9A1C", using the shop's local date.
export function newOrderId(now = new Date()) {
  const pad = (value) => String(value).padStart(2, '0');
  const date = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`;
  return `BA-${date}-${randomUUID().slice(0, 6).toUpperCase()}`;
}

// Last line of defence: refuses anything that isn't a complete, confirmed order, even if
// a future caller skips the confirmation gate in tools.js.
function assertConfirmedOrder({ summary, confirmation }) {
  const problems = [];
  if (!summary?.readyForCheckout) problems.push('required details are missing');
  if (!summary?.items?.length) problems.push('there are no items');
  if (!summary?.fulfillment?.type) problems.push('pickup or delivery was not chosen');
  if (!Number.isFinite(summary?.totals?.total)) problems.push('there is no calculated total');
  if (!isExplicitConfirmation(confirmation?.message)) problems.push('there is no explicit customer confirmation');
  if (problems.length > 0) {
    throw new Error(`Refusing to save an unconfirmed or incomplete order: ${problems.join(', ')}.`);
  }
}

// Appends a confirmed order to data/orders.json (development-only storage) and returns
// the saved record. The order ID is checked against saved orders so it is unique.
// Writes are queued so two orders saved at once can't overwrite each other.
let writeQueue = Promise.resolve();
export function saveConfirmedOrder({ summary, summaryText, confirmation }) {
  assertConfirmedOrder({ summary, confirmation });

  const write = writeQueue.then(async () => {
    const orders = JSON.parse(await fs.readFile(ORDERS_PATH, 'utf8'));
    const usedIds = new Set(orders.map((saved) => saved.orderId));
    let orderId = newOrderId();
    while (usedIds.has(orderId)) orderId = newOrderId();

    const { items, fulfillment, promotion, totals } = summary;
    const record = {
      orderId,
      timestamp: new Date().toISOString(),
      status: SAVED_ORDER_STATUS,
      items,
      fulfillment,
      promotion,
      totals,
      summaryText,
      confirmation, // the customer's own confirming message and when it was received
    };
    orders.push(record);
    await fs.writeFile(ORDERS_PATH, `${JSON.stringify(orders, null, 2)}\n`);
    return record;
  });
  writeQueue = write.catch(() => {});
  return write;
}

// All saved orders, newest first.
export async function readSavedOrders() {
  const orders = JSON.parse(await fs.readFile(ORDERS_PATH, 'utf8'));
  return orders.sort((a, b) => b.timestamp.localeCompare(a.timestamp));
}

// Thrown when a status change isn't allowed; code is the HTTP status to send.
export class OrderUpdateError extends Error {
  constructor(message, code) {
    super(message);
    this.code = code;
  }
}

// Moves an order to the next status. Only the very next step in ORDER_STATUS_FLOW is
// allowed, so orders can't skip steps or go backwards. Uses the same write queue as saving.
export function advanceOrderStatus(orderId, newStatus) {
  const update = writeQueue.then(async () => {
    const orders = JSON.parse(await fs.readFile(ORDERS_PATH, 'utf8'));
    const order = orders.find((entry) => entry.orderId === orderId);
    if (!order) {
      throw new OrderUpdateError('Order not found.', 404);
    }
    const next = ORDER_STATUS_FLOW[ORDER_STATUS_FLOW.indexOf(order.status) + 1];
    if (!next) {
      throw new OrderUpdateError(`Order is already ${order.status}.`, 409);
    }
    if (newStatus !== next) {
      throw new OrderUpdateError(`Order is ${order.status}; it can only move to ${next}.`, 409);
    }
    order.status = next;
    order.statusUpdatedAt = new Date().toISOString();
    await fs.writeFile(ORDERS_PATH, `${JSON.stringify(orders, null, 2)}\n`);
    return order;
  });
  writeQueue = update.catch(() => {});
  return update;
}
