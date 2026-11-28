# BizAgent

A shop website with a Claude-powered chat assistant that answers product questions, builds a cart, collects pickup or delivery details, and places orders after the customer confirms. Staff manage orders on a separate dashboard.

## Structure

```
bizhub/
├── public/          Frontend, served as static files (on Vercel, from the CDN)
│   ├── index.html   Shop website and chat widget
│   ├── staff.html   Staff order dashboard
│   ├── styles.css
│   ├── app.js       Chat widget
│   ├── staff.js     Staff dashboard
│   └── images/
├── server.js        Express entry point (default-exports the app for Vercel)
├── backend/         Routes, Claude client, tools, pricing, orders
├── data/            Catalog, business details, promotions, pricing, orders
├── prompts/         Claude system prompt
└── .env.example     Environment variable names (no values)
```

## Run locally

Requires Node.js 22 or later (developed on Node.js 26).

1. Install dependencies:
   ```
   npm install
   ```
2. Copy `.env.example` to `.env` and fill in the values:
   - `ANTHROPIC_API_KEY`: your Anthropic API key.
   - `PORT`: local port, default `3000`.
   - `STAFF_TOKEN`: access code for the staff dashboard, a long random value of at least 24 characters. Without it the dashboard stays switched off.
   - Optional `CLAUDE_MODEL`: overrides the default model.
3. Start the server:
   ```
   npm start
   ```
4. Open http://localhost:3000 for the shop and http://localhost:3000/staff.html for the staff dashboard.

`.env` is ignored by Git. Never commit real keys; `.env.example` holds names only.

## Deploy to Vercel

1. Import the repository in Vercel. The Express app is detected from `server.js`; no build step is needed.
2. In Project Settings > Environment Variables, add `ANTHROPIC_API_KEY` and `STAFF_TOKEN` (and `CLAUDE_MODEL` if used).
3. Deploy to a preview first and check:
   - The shop and staff pages load (files in `public/` are served from Vercel's CDN; `express.static()` is not used there).
   - The chat answers product questions. If the server can't find files in `data/` or `prompts/`, add them to the function bundle with `includeFiles` in `vercel.json` (see Vercel's `functions` configuration docs).

### Production limits to resolve before launch

- **Orders are not stored permanently on Vercel.** See below.
- **Customer sessions are in memory.** Carts can be lost between requests, because Vercel may run several instances and restarts them.
- **Times use the server clock.** Vercel runs in UTC, so pickup times and opening hours need the shop's time zone set.
- **Still to add, per `CLAUDE.md`:** rate limiting for the chat and staff routes, and security headers including a Content Security Policy.
- **Sample settings:** `data/pricing.json` has sample tax and delivery values, and `data/business.json` a sample address.

## Development-only storage

`data/orders.json` is temporary order storage for **local development and demos only**. It starts as an empty JSON array (`[]`) and is not a database.

- On Vercel the project filesystem is read-only, so orders are saved to a temporary folder instead (`backend/checkout.js`). That folder belongs to a single function instance and is cleared when the instance stops, so orders saved there will be lost.
- A plain file has no locking across instances, so simultaneous writes can lose orders.
- Choose a real database or storage service and move order data there before launch.
- Do not store real customer data in this file or commit it.
