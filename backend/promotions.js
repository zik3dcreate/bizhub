import fs from 'node:fs/promises';
import path from 'node:path';

const PROMOTIONS_PATH = path.join(process.cwd(), 'data', 'promotions.json');
const DISCOUNT_TYPES = ['percent', 'fixed_amount'];

const roundCents = (amount) => Math.round(amount * 100) / 100;

// The only way promotions are loaded. Inactive promotions (anything without
// "active": true) are dropped here, before any code or Claude can see them.
export async function readActivePromotions() {
  const { promotions } = JSON.parse(await fs.readFile(PROMOTIONS_PATH, 'utf8'));
  return promotions.filter(
    (promotion) => promotion.active === true && DISCOUNT_TYPES.includes(promotion.discount?.type),
  );
}

// Checks one promotion against the order. productsById maps catalog ids to products
// (for categories). Returns { eligible, amount, reason }.
export function evaluatePromotion(promotion, order, productsById) {
  const { categories, productIds, minQuantity, minOrderTotal } = promotion.eligibility;
  const appliesToAll = categories.length === 0 && productIds.length === 0;
  const qualifying = order.items.filter(
    (item) =>
      appliesToAll ||
      productIds.includes(item.productId) ||
      categories.includes(productsById.get(item.productId)?.category),
  );

  const qualifyingQuantity = qualifying.reduce((sum, item) => sum + item.quantity, 0);
  const qualifyingSubtotal = qualifying.reduce((sum, item) => sum + item.unitPrice * item.quantity, 0);
  const orderSubtotal = order.items.reduce((sum, item) => sum + item.unitPrice * item.quantity, 0);

  if (qualifyingQuantity === 0 || qualifyingQuantity < (minQuantity ?? 1)) {
    return { eligible: false, amount: 0, reason: `Needs at least ${minQuantity ?? 1} qualifying item(s); the cart has ${qualifyingQuantity}.` };
  }
  if (minOrderTotal !== null && orderSubtotal < minOrderTotal) {
    return { eligible: false, amount: 0, reason: `Needs an order total of at least ${minOrderTotal}; the cart is ${roundCents(orderSubtotal)}.` };
  }

  const { type, value } = promotion.discount;
  const raw = type === 'percent' ? (qualifyingSubtotal * value) / 100 : value;
  // Never discount more than the qualifying items cost.
  return { eligible: true, amount: roundCents(Math.min(raw, qualifyingSubtotal)), reason: null };
}
