# CLAUDE.md: BizAgent

## Purpose

BizAgent is a business web app that uses Claude through the Messages API. Specific features, users and workflows are not defined yet. Do not invent them: ask before building anything the task does not describe.

## Stack

- Frontend: plain HTML, CSS and JavaScript in `public/`. No framework, no build step.
- Backend: Node.js with Express.
- AI: Claude Messages API.
- Hosting: Vercel.

## Architecture

```
Browser (public/)  ->  Express API (server.js + backend/)  ->  Claude Messages API
                                |
                          prompts/, data/
```

| Path | Holds |
| --- | --- |
| `public/` | `index.html`, `styles.css`, `app.js`, static assets |
| `server.js` | Express entry point (not yet created) |
| `backend/` | Routes, input validation, Claude client |
| `prompts/` | System prompts as text or Markdown files |
| `data/` | Read-only app data |

- The browser calls only our own `/api/*` routes, never the Claude API.
- Vercel: `server.js` stays at the project root, imports `express`, and default-exports the app. Keep logic in `backend/`.
- Vercel serves `public/**` from its CDN and ignores `express.static()`. Use `vercel dev` locally.
- The deployed filesystem is read-only apart from temporary `/tmp`. Never persist data to `data/`. If the app needs writes, ask which storage service to use.
- Read `prompts/` and `data/` files with paths built from `process.cwd()`, and check on a preview deployment that they are bundled.

## Coding rules

- Keep it simple: the smallest change that solves the task.
- Use ES modules (`"type": "module"`), `const` by default, and `async`/`await`.
- Use clear names, small single-purpose functions, and 2-space indentation.
- Use semantic, accessible HTML: labels on inputs, keyboard support, visible focus.
- Layouts must work from 360px wide upward.
- Keep CSS in `public/styles.css` and JavaScript in `public/app.js`. No inline styles or scripts.
- Ask before adding a dependency.
- Handle errors explicitly. API errors return a correct status code and `{ "error": "message" }`.
- Verify changes by running them. Say what was not tested.

### Claude API

- Use the official `@anthropic-ai/sdk` package, from `backend/` only.
- Read the model ID from `CLAUDE_MODEL`; default `claude-sonnet-5-5`. Check the current models page before changing it.
- Always set a sensible `max_tokens`. Pass the system prompt in the `system` field.
- Read response text from blocks with `type: "text"`; do not assume the first block is text.
- Handle `stop_reason` (including `max_tokens` and `refusal`), rate limits, timeouts and API errors.

## Security rules

- `ANTHROPIC_API_KEY` lives only in environment variables: Vercel project settings, or a local `.env`.
- Never put secrets in `public/`, source code, prompts, `data/`, logs or commits. `.env*` must be in `.gitignore` before any secret is created; commit only a placeholder `.env.example`.
- Validate type and length of all input on the server, and limit request body size.
- The client must never control the model, system prompt, `max_tokens` or file paths.
- Treat user input and model output as untrusted. Render with `textContent`, never `innerHTML`. Never `eval` model output.
- Keep instructions in the system prompt and user content in messages. Do not give Claude access to actions or data the user is not allowed to use.
- Rate-limit routes that call Claude. In-memory counters are unreliable on Vercel; use Vercel Firewall or a shared store.
- Require authentication before exposing private data or actions.
- Same-origin only: no wildcard CORS. Set security headers, including a Content Security Policy that allows Google Fonts (`fonts.googleapis.com`, `fonts.gstatic.com`). Headers for static files go in `vercel.json`.
- Show users generic error messages. Do not log keys, personal data or full conversations.
- Do not commit real customer data.

## Token-saving rules

**While working on this repo**
- Read only the files the task needs. Search first, then open the relevant section.
- Do not re-read unchanged files or scan `node_modules/`.
- Make targeted edits instead of rewriting whole files.
- Keep replies short: what changed, how it was checked, what is open.

**In the app**
- Keep system prompts short and specific.
- Send only the history and data each request needs; trim or summarize old turns.
- Set `max_tokens` to fit the task.
- Use prompt caching for large, repeated prompt content.
- Do not call Claude for work plain code can do.

## Business rules

- **Promotions:** BizAgent must only ever apply or mention promotions from `data/promotions.json` that have `"active": true`. The backend filters out inactive promotions in code before anything reaches Claude; never rely on the prompt to skip them.

## Scope rule

**Only modify files needed for the current task.** No unrelated refactors, reformatting, renames or dependency updates. Report other problems instead of fixing them. Ask before deleting files or deploying to production.

## DESIGN SYSTEM

**Every page and widget must follow this section**, including forms, dialogs, chat panels, and loading, empty and error states.

### Colors

Define these as CSS custom properties in `public/styles.css` and use the properties everywhere.

| Use | Value |
| --- | --- |
| Page background | Light metallic grey: subtle silver gradient, `#E8EAED` to `#D3D6DB` |
| Hero banner | Metallic maroon: deep gradient, `#5E1224` to `#8C1D36`, with a soft shine |
| Text on maroon | White `#FFFFFF` (headings, body and buttons) |
| Headings | Black `#000000` (white on maroon) |
| Body text | Dark grey `#2E3238` (white on maroon) |

- The shine is a soft, translucent white diagonal highlight. It must not reduce text readability.
- Do not introduce new brand colors. If a state such as success or error needs one, ask first.

### Typography

- Load both fonts from Google Fonts.
- Headings and buttons: **Bricolage Grotesque**, fallback `sans-serif`.
- Paragraphs, inputs and other text: **Figtree**, fallback `sans-serif`.

### Components

- Pages use the silver background; the hero banner uses the maroon gradient.
- Primary buttons: maroon gradient, white Bricolage Grotesque text.
- Cards and widgets reuse the same colors, fonts, corner radius and spacing.
- Buttons and inputs have visible hover (buttons), focus and disabled states.
- Text must meet WCAG AA contrast.
