import 'dotenv/config';
import path from 'node:path';
import express from 'express';
import { Anthropic, getChatReply } from './backend/claude.js';
import { orderSession } from './backend/orderState.js';
import { staffRouter } from './backend/staff.js';

const DEFAULT_PORT = 3000;
const port = Number(process.env.PORT) || DEFAULT_PORT;
const publicDir = path.join(process.cwd(), 'public');

const MAX_MESSAGE_LENGTH = 500;
const MAX_HISTORY_ITEMS = 20;
const MAX_HISTORY_CONTENT_LENGTH = 2000;
const HISTORY_ROLES = ['user', 'assistant'];
const FALLBACK_MESSAGE = 'Sorry, I can’t answer right now. Please try again in a moment, or visit us during opening hours.';
const BUSY_MESSAGE = 'I’m getting a lot of questions right now. Please try again in a minute.';
const REFUSAL_REPLY = 'Sorry, I can’t help with that. Is there anything about our shop or products I can help with?';

const app = express();

// Serves the frontend locally. On Vercel, public/ is served by the CDN instead.
app.use(express.static(publicDir));
app.use('/api', express.json({ limit: '32kb' }));
// Staff dashboard routes (token-protected). Mounted before the customer session so staff
// requests don't create customer sessions.
app.use('/api/staff', staffRouter);
// Gives each visitor an in-memory order (req.order), tracked by a session cookie.
app.use('/api', orderSession);

function isValidHistoryItem(item) {
  return (
    item !== null &&
    typeof item === 'object' &&
    HISTORY_ROLES.includes(item.role) &&
    typeof item.content === 'string' &&
    item.content.length <= MAX_HISTORY_CONTENT_LENGTH
  );
}

// Returns an error message, or null when the body is valid.
function validateChatBody(body) {
  const { message, conversationHistory = [] } = body ?? {};

  if (typeof message !== 'string' || message.trim() === '') {
    return 'Message is required.';
  }
  if (message.length > MAX_MESSAGE_LENGTH) {
    return `Message must be ${MAX_MESSAGE_LENGTH} characters or fewer.`;
  }
  if (!Array.isArray(conversationHistory) || conversationHistory.length > MAX_HISTORY_ITEMS) {
    return `Conversation history must be a list of up to ${MAX_HISTORY_ITEMS} messages.`;
  }
  if (!conversationHistory.every(isValidHistoryItem)) {
    return 'Conversation history contains an invalid message.';
  }
  return null;
}

// Logs only the error type and status, never message content or keys.
// For file errors, adds the code and file name (e.g. "ENOENT catalog.json"), never contents.
function logClaudeError(error) {
  const status = error instanceof Anthropic.APIError ? ` (status ${error.status ?? 'none'})` : '';
  const code = typeof error.code === 'string' ? ` ${error.code}` : '';
  const file = typeof error.path === 'string' ? ` ${path.basename(error.path)}` : '';
  console.error(`Claude request failed: ${error.constructor.name}${status}${code}${file}`);
}

function errorResponseFor(error) {
  if (error instanceof Anthropic.RateLimitError) {
    return { status: 429, message: BUSY_MESSAGE };
  }
  if (error instanceof Anthropic.APIConnectionError) {
    return { status: 504, message: FALLBACK_MESSAGE };
  }
  return { status: 502, message: FALLBACK_MESSAGE };
}

app.post('/api/chat', async (req, res) => {
  const error = validateChatBody(req.body);
  if (error) {
    return res.status(400).json({ error });
  }

  const { message, conversationHistory = [] } = req.body;
  try {
    const result = await getChatReply(message.trim(), conversationHistory, req.order);
    if (result.status === 'refusal') {
      return res.json({ reply: REFUSAL_REPLY });
    }
    if (result.status === 'empty') {
      return res.status(502).json({ error: FALLBACK_MESSAGE });
    }
    return res.json({ reply: result.text });
  } catch (claudeError) {
    logClaudeError(claudeError);
    const { status, message: friendlyMessage } = errorResponseFor(claudeError);
    return res.status(status).json({ error: friendlyMessage });
  }
});

// Malformed or oversized JSON bodies, and any other unexpected error.
app.use('/api', (error, req, res, next) => {
  if (error.type === 'entity.parse.failed') {
    return res.status(400).json({ error: 'Request body must be valid JSON.' });
  }
  if (error.type === 'entity.too.large') {
    return res.status(413).json({ error: 'Request is too large.' });
  }
  console.error('Unexpected API error:', error.message);
  return res.status(500).json({ error: 'Something went wrong. Please try again.' });
});

// Vercel imports the app; locally we start a server.
if (!process.env.VERCEL) {
  const server = app.listen(port, () => {
    console.log(`BizAgent running at http://localhost:${port}`);
  });

  server.on('error', (error) => {
    const reason = error.code === 'EADDRINUSE' ? `port ${port} is already in use` : error.message;
    console.error(`Server failed to start: ${reason}`);
    process.exit(1);
  });
}

export default app;
