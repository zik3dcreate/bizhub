// Chat widget. Sends messages to our own /api/chat route.
const CHAT_ENDPOINT = '/api/chat';
// Limits match the server's validation in server.js.
const MAX_HISTORY_ITEMS = 20;
const MAX_HISTORY_CONTENT_LENGTH = 2000;
// The server may retry a slow Claude request once, so allow for two attempts.
const REQUEST_TIMEOUT_MS = 65_000;
const NETWORK_ERROR_MESSAGE = 'I couldn’t reach BizAgent. Please check your connection and try again.';
const TIMEOUT_MESSAGE = 'That took too long to answer. Please try again.';
const GENERIC_ERROR_MESSAGE = 'Something went wrong. Please try again in a moment.';

// Completed exchanges only, as { role: 'user' | 'assistant', content }.
const conversationHistory = [];
let isWaiting = false;

const chat = document.getElementById('chat');
const chatWindow = document.getElementById('chat-window');
const toggleButton = document.getElementById('chat-toggle');
const closeButton = document.getElementById('chat-close');
const messageList = document.getElementById('chat-messages');
const form = document.getElementById('chat-form');
const input = document.getElementById('chat-input');
const sendButton = document.getElementById('chat-send');
const pageRegions = document.querySelectorAll('body > :not(.chat)');
// Same breakpoint as the full-screen chat in styles.css.
const fullScreenQuery = window.matchMedia('(max-width: 33.99rem)');

function isOpen() {
  return chatWindow.classList.contains('is-open');
}

// While the chat covers the screen, keep focus out of the hidden page.
function syncPageAccess() {
  const isCovered = isOpen() && fullScreenQuery.matches;
  pageRegions.forEach((region) => {
    region.inert = isCovered;
  });
}

function openChat() {
  chatWindow.classList.add('is-open');
  toggleButton.setAttribute('aria-expanded', 'true');
  syncPageAccess();
  // On touch screens, don't open the keyboard until the input is tapped.
  const hasMouse = window.matchMedia('(pointer: fine)').matches;
  (hasMouse ? input : closeButton).focus();
}

function closeChat() {
  chatWindow.classList.remove('is-open');
  toggleButton.setAttribute('aria-expanded', 'false');
  syncPageAccess();
  toggleButton.focus();
}

function scrollToLatest() {
  messageList.scrollTop = messageList.scrollHeight;
}

// Text is always set with textContent, never innerHTML.
function addMessage(text, sender) {
  const bubble = document.createElement('p');
  bubble.className = `chat-message chat-message-${sender}`;
  bubble.textContent = text;
  messageList.append(bubble);
  // A reply taller than the chat area (such as the order summary) opens at its first
  // line, so the customer reads it from the top instead of landing on the end.
  if (sender === 'bot' && bubble.offsetHeight > messageList.clientHeight) {
    messageList.scrollTop = bubble.offsetTop - messageList.offsetTop - 8;
  } else {
    scrollToLatest();
  }
}

function showTypingIndicator() {
  const indicator = document.createElement('p');
  indicator.className = 'chat-message chat-message-bot chat-typing';
  const label = document.createElement('span');
  label.className = 'visually-hidden';
  label.textContent = 'BizAgent is typing';
  indicator.append(label);
  for (let i = 0; i < 3; i += 1) {
    const dot = document.createElement('span');
    dot.className = 'chat-typing-dot';
    dot.setAttribute('aria-hidden', 'true');
    indicator.append(dot);
  }
  messageList.append(indicator);
  scrollToLatest();
  return indicator;
}

function updateSendButton() {
  sendButton.disabled = isWaiting || input.value.trim() === '';
}

function setWaiting(waiting) {
  isWaiting = waiting;
  messageList.setAttribute('aria-busy', String(waiting));
  updateSendButton();
}

function recentHistory() {
  return conversationHistory.slice(-MAX_HISTORY_ITEMS).map(({ role, content }) => ({
    role,
    content: content.slice(0, MAX_HISTORY_CONTENT_LENGTH),
  }));
}

// Returns { reply } on success or { error } with a message to show the user.
async function requestReply(message) {
  try {
    const response = await fetch(CHAT_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message, conversationHistory: recentHistory() }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const data = await response.json().catch(() => ({}));
    if (response.ok && typeof data.reply === 'string' && data.reply.trim() !== '') {
      return { reply: data.reply };
    }
    return { error: typeof data.error === 'string' ? data.error : GENERIC_ERROR_MESSAGE };
  } catch (error) {
    return { error: error.name === 'TimeoutError' ? TIMEOUT_MESSAGE : NETWORK_ERROR_MESSAGE };
  }
}

async function handleSubmit(event) {
  event.preventDefault();
  const text = input.value.trim();
  if (text === '' || isWaiting) {
    return;
  }
  addMessage(text, 'user');
  input.value = '';
  setWaiting(true);
  const indicator = showTypingIndicator();

  const { reply, error } = await requestReply(text);

  indicator.remove();
  if (reply) {
    addMessage(reply, 'bot');
    conversationHistory.push({ role: 'user', content: text }, { role: 'assistant', content: reply });
  } else {
    addMessage(error, 'bot');
  }
  setWaiting(false);
}

toggleButton.addEventListener('click', () => (isOpen() ? closeChat() : openChat()));
closeButton.addEventListener('click', closeChat);
input.addEventListener('input', updateSendButton);
form.addEventListener('submit', handleSubmit);
fullScreenQuery.addEventListener('change', syncPageAccess);
chat.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && isOpen()) {
    closeChat();
  }
});

chat.hidden = false;
