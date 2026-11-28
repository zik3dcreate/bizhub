// Staff dashboard: lists saved orders and moves them through the status steps.
// All order data is rendered with textContent, never innerHTML.

const TOKEN_KEY = 'bizagent-staff-token';
const REFRESH_INTERVAL_MS = 30_000;
const STATUS_LABELS = { NEW: 'New', PREPARING: 'Preparing', READY: 'Ready', COMPLETED: 'Completed' };

const loginForm = document.getElementById('staff-login');
const tokenInput = document.getElementById('staff-token');
const loginError = document.getElementById('login-error');
const ordersSection = document.getElementById('staff-orders');
const orderList = document.getElementById('order-list');
const emptyMessage = document.getElementById('orders-empty');
const statusLine = document.getElementById('orders-status');
const refreshButton = document.getElementById('refresh');
const signOutButton = document.getElementById('sign-out');

let statusFlow = Object.keys(STATUS_LABELS);
let refreshTimer = null;

// sessionStorage keeps the code for this tab only. It may be unavailable (private mode).
function readToken() {
  try { return sessionStorage.getItem(TOKEN_KEY) ?? ''; } catch { return ''; }
}
function storeToken(token) {
  try { sessionStorage.setItem(TOKEN_KEY, token); } catch { /* keep it in memory only */ }
}
function clearToken() {
  try { sessionStorage.removeItem(TOKEN_KEY); } catch { /* nothing stored */ }
}
let token = readToken();

function money(amount, currency) {
  return new Intl.NumberFormat('en-US', { style: 'currency', currency }).format(amount);
}

function formatTime(iso) {
  return new Date(iso).toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short' });
}

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

// Calls a staff route. Throws an Error with a message suitable to show staff.
async function staffFetch(path, options = {}) {
  let response;
  try {
    response = await fetch(path, {
      ...options,
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, ...options.headers },
    });
  } catch {
    throw new Error('Could not reach the server. Check the connection and try again.');
  }
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(data.error || 'Something went wrong.');
    error.status = response.status;
    throw error;
  }
  return data;
}

function showLogin(message = '') {
  stopAutoRefresh();
  ordersSection.hidden = true;
  loginForm.hidden = false;
  loginError.textContent = message;
  tokenInput.value = '';
  tokenInput.focus();
}

function showOrders() {
  loginForm.hidden = true;
  ordersSection.hidden = false;
}

function addDetail(list, label, value) {
  if (value === null || value === undefined || value === '') return;
  list.append(element('dt', null, label), element('dd', null, value));
}

function renderOrder(order) {
  const { currency } = order.totals;
  const card = element('article', 'card order-card');

  const header = element('header', 'order-card-header');
  const titleGroup = element('div');
  titleGroup.append(element('h3', 'order-id', order.orderId), element('p', 'order-time', formatTime(order.timestamp)));
  const badge = element('span', 'status-badge', STATUS_LABELS[order.status] ?? order.status);
  badge.dataset.status = order.status;
  header.append(titleGroup, badge);

  const f = order.fulfillment;
  const details = element('dl', 'order-details');
  addDetail(details, 'Fulfillment', f.type === 'delivery' ? 'Delivery' : 'Pickup');
  addDetail(details, 'Customer', f.customerName);
  addDetail(details, 'Phone', f.phone);
  addDetail(details, 'Address', f.address);
  addDetail(details, 'Instructions', f.instructions);
  addDetail(details, 'Pickup time', f.pickupTime);
  addDetail(details, 'Promotion', order.promotion?.name);

  const items = element('ul', 'order-items');
  for (const item of order.items) {
    const custom = item.customizations ? ` (${item.customizations})` : '';
    items.append(element('li', null, `${item.quantity} x ${item.name}${custom}: ${money(item.lineTotal, currency)}`));
  }

  const footer = element('footer', 'order-card-footer');
  footer.append(element('p', 'order-total', `Total ${money(order.totals.total, currency)}`));
  const next = statusFlow[statusFlow.indexOf(order.status) + 1];
  if (next) {
    const button = element('button', 'button button-small', `Move to ${STATUS_LABELS[next]}`);
    button.type = 'button';
    button.addEventListener('click', () => advanceOrder(order.orderId, next, button));
    footer.append(button);
  } else {
    footer.append(element('p', 'order-done', 'Done'));
  }

  card.append(header, details, element('h4', 'order-items-title', 'Items'), items, footer);
  const listItem = element('li');
  listItem.append(card);
  return listItem;
}

function renderOrders(orders) {
  orderList.replaceChildren(...orders.map(renderOrder));
  emptyMessage.hidden = orders.length > 0;
}

function handleError(error) {
  if (error.status === 401 || error.status === 503) {
    clearToken();
    token = '';
    showLogin(error.message);
  } else {
    statusLine.textContent = error.message;
  }
}

async function loadOrders() {
  try {
    const data = await staffFetch('/api/staff/orders');
    statusFlow = data.statuses;
    renderOrders(data.orders);
    showOrders();
    statusLine.textContent = `${data.orders.length} order${data.orders.length === 1 ? '' : 's'}, updated ${new Date().toLocaleTimeString('en-US', { timeStyle: 'short' })}.`;
    return true;
  } catch (error) {
    handleError(error);
    return false;
  }
}

async function advanceOrder(orderId, nextStatus, button) {
  button.disabled = true;
  try {
    await staffFetch(`/api/staff/orders/${encodeURIComponent(orderId)}/status`, {
      method: 'POST',
      body: JSON.stringify({ status: nextStatus }),
    });
    await loadOrders();
    statusLine.textContent = `${orderId} moved to ${STATUS_LABELS[nextStatus]}.`;
  } catch (error) {
    button.disabled = false;
    handleError(error);
    // The order may have changed elsewhere, so show the latest list.
    if (error.status === 409) await loadOrders();
  }
}

function startAutoRefresh() {
  stopAutoRefresh();
  refreshTimer = setInterval(() => {
    if (document.visibilityState === 'visible') loadOrders();
  }, REFRESH_INTERVAL_MS);
}

function stopAutoRefresh() {
  clearInterval(refreshTimer);
  refreshTimer = null;
}

loginForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  token = tokenInput.value.trim();
  if (!token) return;
  loginError.textContent = '';
  if (await loadOrders()) {
    storeToken(token);
    startAutoRefresh();
  }
});

refreshButton.addEventListener('click', loadOrders);

signOutButton.addEventListener('click', () => {
  clearToken();
  token = '';
  orderList.replaceChildren();
  showLogin();
});

if (token) {
  loadOrders().then((ok) => { if (ok) startAutoRefresh(); });
} else {
  showLogin();
}
