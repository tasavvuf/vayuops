# Deployment

VayuOps runs as three small services plus one Postgres database:

```text
browser
  -> Vercel (apps/web, Next.js)
  -> Render (apps/gateway, Node/Express)
  -> Render (apps/ai-service, FastAPI)
  -> hosted Postgres 16 + pgvector (Neon, Supabase, or any Postgres with vector)
  -> Gemini / optional OpenAI
```

Only the gateway and AI service see `DATABASE_URL`, `JWT_SECRET`,
`WEBHOOK_SIGNING_MASTER_KEY`, or provider API keys. The web bundle gets one public
variable, `NEXT_PUBLIC_GATEWAY_URL`, baked in at build time.

## 1. Database

Create a Postgres 16 database with `pgvector` and `pgcrypto` available. Apply the
schema once with `psql`:

```bash
psql "$DATABASE_URL" -f infra/sql/001_init.sql
psql "$DATABASE_URL" -f infra/sql/003_gateway_phase3.sql
```

`002_rag_workspace_dedupe.sql` is only for databases created before workspace-scoped
SOP dedupe. Fresh databases do not need it.

## 2. Backend on Render

`render.yaml` at the repo root is a Render Blueprint with two web services:
`vayuops-ai-service` (Docker, Standard plan) and `vayuops-gateway` (Node, Starter
plan). The AI service uses CPU PyTorch and the MiniLM embedder; it needs roughly
0.8 to 1 GB resident memory, so the blueprint asks for 2 GB. Do not downgrade to a
512 MB instance unless you measure it and it fits.

In the Render dashboard choose **New -> Blueprint**, pick the repository, and fill
in the values marked `sync: false`:

| Service | Variable | Value |
| --- | --- | --- |
| both | `DATABASE_URL` | Postgres URL from step 1 |
| ai-service | `GEMINI_API_KEY` | Gemini API key |
| ai-service | `OPENAI_API_KEY` | optional fallback key |
| gateway | `AI_SERVICE_URL` | `https://<ai-service-host>.onrender.com` |
| gateway | `WEB_ORIGIN` | `https://<vercel-domain>` |
| gateway | `JWT_SECRET` | `openssl rand -hex 32` |
| gateway | `WEBHOOK_SIGNING_MASTER_KEY` | `openssl rand -base64 32` |
| gateway | `DEV_SEED_PASSWORD` | optional; needed if you run the seed script |

Leave `NODE_ENV=production` on the gateway. It refuses to boot with placeholder or
missing `JWT_SECRET` and `WEBHOOK_SIGNING_MASTER_KEY` values.

Check both health endpoints before touching the frontend:

```bash
curl -fsS https://<ai-service-host>.onrender.com/health
# {"status":"ok","service":"vayuops-ai-service","version":"1.0.0","store":"postgres","model_loaded":true}

curl -fsS https://<gateway-host>.onrender.com/health
# {"status":"ok","service":"vayuops-gateway","ai_service_url":"https://..."}
```

If the AI service reports `"store":"sqlite"`, `DATABASE_URL` is missing or malformed
on that service. The gateway should be created after the AI service so its URL is
known when you fill the env vars.

## 3. Seed the demo workspace

The gateway stores users in Postgres. With `DEV_SEED_PASSWORD` set on the gateway
service, open a Render shell and run:

```bash
node apps/gateway/dist/scripts/seed.js
```

The seed script creates the `default` workspace and the admin, operator, and viewer
accounts (default addresses are in `.env.example`). It prints the generated password
once if `DEV_SEED_PASSWORD` is not set. If your gateway plan does not expose a
shell, run the same seed locally with the hosted `DATABASE_URL` and
`DEV_SEED_PASSWORD` exported, using `pnpm --filter @vayuops/gateway seed`.

## 4. Frontend on Vercel

Link the app from `apps/web` and set the gateway URL in the project settings for
Production and Preview:

```bash
cd apps/web
vercel link
vercel env add NEXT_PUBLIC_GATEWAY_URL production
# paste https://<gateway-host>.onrender.com
vercel deploy --prod
```

`NEXT_PUBLIC_GATEWAY_URL` is inlined during `next build`. Changing it later needs a
new deployment. If the gateway is not live yet, the console falls back to
`http://localhost:8080` and login will fail in the browser; deploy the backend first.

The project is linked as `vayuops-web` under `itz-dev-tasavvufs-projects` with Root
Directory `apps/web`. The current production deployment is
`https://vayuops-web.vercel.app`. It was built with
`NEXT_PUBLIC_GATEWAY_URL=http://localhost:8080` (recorded honestly in the Vercel
project env) because no backend is hosted yet. Once the gateway is up, update that
variable and redeploy:

```bash
cd apps/web
vercel env update NEXT_PUBLIC_GATEWAY_URL production --value https://<gateway-host>.onrender.com
vercel deploy --prod
```

After Vercel gives you the production domain, set the gateway's `WEB_ORIGIN` to that
exact origin (no trailing slash) and restart the gateway service so CORS allows the
frontend. The login page is `/login`; after login the console sends you to
`/console`.

## 5. Docker Compose for local or self-hosting

```bash
cp .env.example .env
# fill in JWT_SECRET, WEBHOOK_SIGNING_MASTER_KEY, and optionally GEMINI_API_KEY
docker compose --profile full up --build
```

- Postgres uses `pgvector/pgvector:pg16` and applies `001_init.sql` and
  `003_gateway_phase3.sql` on first boot.
- `web` is built with `NEXT_PUBLIC_GATEWAY_URL=http://localhost:8080` passed as a
  build arg.
- Memory limits are `512m` for Postgres, `1280m` for the AI service, `256m` for the
  gateway, and `512m` for the web image. The AI service is sized for CPU PyTorch
  plus MiniLM; the cross-encoder reranker is off unless requested.

## Checks after a deploy

- `GET /health` on both backend services returns 200.
- `curl -fsS https://<gateway>/` shows `"version":"1.0.0"`.
- `https://<web>/login` loads and can sign in with the seeded operator account.
- The console map loads and `/observability` shows a run after triggering one from
  `/queue`.
- If the map tiles do not load, the default basemap is bundled from `world-atlas`
  and does not require external tile hosts. OpenFreeMap tiles are optional and
  configured in the web app, not through a secret.

## Known limits

- The AI service downloads `sentence-transformers/all-MiniLM-L6-v2` to
  `RAG_EMBEDDING_CACHE_DIR` on first use. On Render that filesystem is ephemeral, so
  a restart downloads roughly 90 MB again unless you attach a disk.
- Render's free tier and Starter instances can sleep or restart. Use a paid
  instance for a demo that needs to stay warm.
- No service commits secrets. Keep `.env` local; Vercel and Render store production
  values in their own dashboards.
