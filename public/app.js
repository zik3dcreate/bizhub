// Chat widget. Replies are a fixed mock message: no API is called.
const MOCK_REPLY = 'Hi! I’m BizAgent. My AI brain isn’t connected yet.';
const REPLY_DELAY_MS = 500;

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

function addMessage(text, sender) {
  const bubble = document.createElement('p');
  bubble.className = `chat-message chat-message-${sender}`;
  bubble.textContent = text;
  messageList.append(bubble);
  messageList.scrollTop = messageList.scrollHeight;
}

function updateSendButton() {
  sendButton.disabled = input.value.trim() === '';
}

function handleSubmit(event) {
  event.preventDefault();
  const text = input.value.trim();
  if (text === '') {
    return;
  }
  addMessage(text, 'user');
  input.value = '';
  updateSendButton();
  setTimeout(() => addMessage(MOCK_REPLY, 'bot'), REPLY_DELAY_MS);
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
