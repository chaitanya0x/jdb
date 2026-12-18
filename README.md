# JDB Bakery and Food Stall

React + Vite storefront with an Express API (`server.ts`), Drizzle ORM / PostgreSQL and Firebase auth.

## Run locally
1. `npm install` (or `bun install`)
2. Copy `.env.example` to `.env.local` and fill it in (at minimum `DATABASE_URL`)
3. `npm run dev`  → http://localhost:3000
4. Check the API: http://localhost:3000/api/health

## Deploy to Vercel
1. Push to GitHub (commit `bun.lock`; `api/index.ts` must be included).
2. Import the repo in Vercel (framework: Vite — `vercel.json` already sets everything).
3. Add the env vars from `.env.example` in Project → Settings → Environment Variables, then redeploy.
4. Open `https://<your-site>/api/health` — expect `"db":"connected"`.
   Then `https://<your-site>/api/bootstrap` — must return JSON.
5. Add your Vercel domain under Firebase → Authentication → Settings → Authorized domains.

## Self-hosting (Cloud Run / VPS)
`npm run build && npm start` (serves `dist/` and the API on `$PORT`, default 3000).
