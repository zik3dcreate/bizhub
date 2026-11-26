# BizAgent

A business web app.

## Structure

```
BizAgent/
├── public/          Frontend
│   ├── index.html
│   ├── styles.css
│   └── app.js
├── backend/         Backend code
├── data/            App data
├── prompts/         Prompt files
└── README.md
```

## Status

Project structure only. The frontend files are empty, and no application logic has been written.

## Development-only storage

`data/orders.json` is temporary order storage for **local development only**. It starts as an empty JSON array (`[]`) and is not a database.

Revisit before production:

- Vercel's filesystem is read-only, so the app cannot write to this file once deployed.
- A plain file has no locking, so simultaneous writes can lose orders.
- Choose a real storage service and move order data there before launch.
- Do not store real customer data in this file or commit it.
