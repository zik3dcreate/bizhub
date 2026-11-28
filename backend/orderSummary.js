import { formatDeliveryAddress, missingCheckoutDetails } from './orderState.js';
import { readActivePromotions } from './promotions.js';

// Builds the pre-checkout order summary from the session order. Everything comes from
// saved order state and the totals calculated in backend/pricing.js (call
// refreshOrderTotals first); nothing is worked out by the language model.

const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function money(amount, currency) {
  return new Intl.NumberFormat('en-US', { style: 'currency', currency }).format(amount);
}

// '2026-11-28T14:30' -> 'Saturday 28 Nov 2026, 2:30 PM'
function formatPickupTime(stamp) {
  const [date, time] = stamp.split('T');
  const [year, month, day] = date.split('-').map(Number);
  const [hours, minutes] = time.split(':').map(Number);
  const weekday = DAY_NAMES[new Date(year, month - 1, day).getDay()];
  const clock = `${hours % 12 || 12}:${String(minutes).padStart(2, '0')} ${hours < 12 ? 'AM' : 'PM'}`;
  return `${weekday} ${day} ${MONTH_NAMES[month - 1]} ${year}, ${clock}`;
}

function describeOptions(options) {
  const entries = Object.entries(options);
  return entries.length ? entries.map(([name, value]) => `${name} ${value}`).join(', ') : null;
}

function buildFulfillment(order) {
  if (order.orderType === 'pickup') {
    return {
      type: 'pickup',
      customerName: order.customer.name,
      pickupTime: order.pickup.time ? formatPickupTime(order.pickup.time) : order.pickup.timeAnswered ? 'Any time during opening hours' : null,
    };
  }
  if (order.orderType === 'delivery') {
    const { delivery } = order;
    return {
      type: 'delivery',
      customerName: order.customer.name,
      phone: order.customer.phone,
      address: formatDeliveryAddress(delivery),
      addressConfirmed: delivery.addressConfirmed,
      instructions: delivery.instructions ?? (delivery.instructionsAnswered ? 'None' : null),
    };
  }
  return { type: null };
}

function summaryText(summary) {
  const { currency } = summary.totals;
  const lines = ['ORDER SUMMARY', '', 'Items:'];
  if (summary.items.length === 0) lines.push('- (no items)');
  for (const item of summary.items) {
    const custom = item.customizations ? ` (${item.customizations})` : '';
    lines.push(`- ${item.quantity} x ${item.name}${custom}: ${money(item.lineTotal, currency)}`);
  }
  if (summary.unavailableItems.length > 0) {
    lines.push('', 'No longer available (must be removed before checkout):');
    for (const item of summary.unavailableItems) lines.push(`- ${item.quantity} x ${item.name}`);
  }

  const f = summary.fulfillment;
  const show = (value) => value ?? 'not provided yet';
  lines.push('');
  if (f.type === 'pickup') {
    lines.push('Fulfillment: In-store pickup', `Name: ${show(f.customerName)}`, `Pickup time: ${show(f.pickupTime)}`);
  } else if (f.type === 'delivery') {
    lines.push(
      'Fulfillment: Delivery',
      `Name: ${show(f.customerName)}`,
      `Phone: ${show(f.phone)}`,
      `Address: ${f.address ?? 'not complete yet'}${f.address ? (f.addressConfirmed ? ' (confirmed)' : ' (not yet confirmed)') : ''}`,
      `Instructions: ${show(f.instructions)}`,
    );
  } else {
    lines.push('Fulfillment: not chosen yet (pickup or delivery)');
  }

  lines.push('', `Promotion: ${summary.promotion ? `${summary.promotion.name} (${summary.promotion.rule})` : 'None'}`);

  const t = summary.totals;
  lines.push('', `Subtotal: ${money(t.subtotal, currency)}`);
  if (t.discount) lines.push(`Discount (${t.discount.name}): -${money(t.discount.amount, currency)}`);
  lines.push(`Tax (${t.taxRatePercent}%): ${money(t.tax, currency)}`);
  if (t.deliveryFee !== null) lines.push(`Delivery fee: ${t.deliveryFee === 0 ? `${money(0, currency)} (free)` : money(t.deliveryFee, currency)}`);
  lines.push(`TOTAL: ${money(t.total, currency)}`);
  return lines.join('\n');
}

// Returns { readyForCheckout, missing, items, fulfillment, promotion, totals, text }.
export async function buildOrderSummary(order) {
  const totals = order.totals;
  if (!totals) throw new Error('Totals have not been calculated; call refreshOrderTotals first.');

  // One row per cart line, priced from the calculated totals (whole cents, then dollars).
  // Lines whose product left the catalog are not in totals and are left out here too.
  const unitPrices = new Map(totals.lines.map((line) => [line.productId, line.unitPrice]));
  const rows = order.items
    .filter((item) => unitPrices.has(item.productId))
    .map((item) => {
      const unitPrice = unitPrices.get(item.productId);
      return {
        name: item.name,
        quantity: item.quantity,
        customizations: describeOptions(item.options),
        unitPrice,
        lineTotal: (Math.round(unitPrice * 100) * item.quantity) / 100,
      };
    });

  let promotion = null;
  if (totals.discount) {
    const active = await readActivePromotions();
    const match = active.find((entry) => entry.id === totals.discount.promotionId);
    if (match) promotion = { promotionId: match.id, name: match.name, rule: match.rule, amount: totals.discount.amount };
  }

  const missing = missingCheckoutDetails(order);
  const summary = {
    readyForCheckout: !missing.some((entry) => entry.required),
    missing,
    items: rows,
    unavailableItems: (totals.unavailableItems ?? []).map(({ name, quantity }) => ({ name, quantity })),
    fulfillment: buildFulfillment(order),
    promotion,
    totals: {
      currency: totals.currency,
      subtotal: totals.subtotal,
      discount: totals.discount,
      taxRatePercent: totals.taxRatePercent,
      tax: totals.tax,
      deliveryFee: totals.deliveryFee,
      total: totals.total,
    },
  };
  summary.text = summaryText(summary);
  return summary;
}
