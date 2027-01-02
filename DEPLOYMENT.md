# Deployment

VayuOps runs as three small services plus one Postgres database:

```text
browser
  -> Vercel (apps/web, Next.js)
  -> Render free web service (apps/gateway, Node/Express)
  -> Render free web service (apps/ai-service, FastAPI)
  -> hosted Postgres with pgvector (Neon in the current deployment)
  -> Gemini embeddings and chat (optional OpenAI fallback)
```

Only the gateway and AI service see `DATABASE_URL`, `JWT_SECRET`,
`WEBHOOK_SIGNING_MASTER_KEY`, or provider API keys. The web bundle gets one public
variable, `NEXT_PUBLIC_GATEWAY_URL`, baked in at build time.

Current production URLs:

| Piece | URL |
| --- | --- |
| Web console (Vercel) | https://vayuops-web.vercel.app |
| Gateway (Render) | https://vayuops-gateway.onrender.com |
| AI service (Render) | https://vayuops-ai-service.onrender.com |

## 1. Database

Create a Postgres database with `pgvector` and `pgcrypto` available. The hosted
demo uses Neon (Postgres 18.7 with both extensions). Apply the schema once with
`psql`:

```bash
psql "$DATABASE_URL" -f infra/sql/001_init.sql
psql "$DATABASE_URL" -f infra/sql/003_gateway_phase3.sql
```

`002_rag_workspace_dedupe.sql` is only for databases created before workspace-scoped
SOP dedupe. Fresh databases do not need it.

## 2. Backend on Render

`render.yaml` at the repo root is a Render Blueprint with two `plan: free` web
services in Singapore: `vayuops-ai-service` (Docker) and `vayuops-gateway` (Node).
Both fit in Render's free 512 MB instance. The AI service runs NumPy risk inference
and calls Gemini for embeddings, so it does not import torch or download model
weights at boot. Free instances sleep after inactivity; the first request after a
sleep takes roughly 30-60 seconds to wake.

Render Blueprint values marked `sync: false` to fill in:

| Service | Variable | Value |
| --- | --- | --- |
| both | `DATABASE_URL` | Postgres URL from step 1 (Neon works) |
| ai-service | `GEMINI_API_KEY` | Gemini API key (embeddings and primary LLM) |
| ai-service | `OPENAI_API_KEY` | optional fallback key |
| gateway | `AI_SERVICE_URL` | `https://<ai-service-host>.onrender.com` |
| gateway | `WEB_ORIGIN` | `https://<vercel-domain>` |
| gateway | `JWT_SECRET` | `openssl rand -hex 32` |
| gateway | `WEBHOOK_SIGNING_MASTER_KEY` | `openssl rand -base64 32` |
| gateway | `DEV_SEED_PASSWORD` | optional; needed if you run the seed script |

The blueprint sets `RAG_EMBEDDING_PROVIDER=gemini`,
`RAG_EMBEDDING_MODEL=gemini-embedding-001`,
`AGENT_ABSTENTION_MIN_DENSE_SCORE=0.69`,
`AGENT_ABSTENTION_MIN_LEXICAL_COVERAGE=0.30`, and
`LANGGRAPH_STRICT_MSGPACK=true` on the AI service.
The gateway build uses `corepack pnpm install --frozen-lockfile && corepack pnpm
--filter @vayuops/gateway build`; plain `corepack enable` failed on Render's
read-only Node image during setup.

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
on that service. On Render, verify the env vars landed on the service and redeploy
after adding them. The gateway should be created after the AI service so its URL is
known when you fill the env vars.

## 3. Seed the demo workspace

The gateway stores users in Postgres. With `DEV_SEED_PASSWORD` set on the gateway
service, open a Render shell and run:

```bash
node apps/gateway/dist/scripts/seed.js
```

The seed script creates the `default` workspace and three accounts:
`admin@vayuops.local`, `operator@vayuops.local`, and `viewer@vayuops.local`. It
prints the generated password once if `DEV_SEED_PASSWORD` is not set; `DEV_SEED_PASSWORD`
must be at least 12 characters. If your gateway plan does not expose a shell, run
the same seed locally with the hosted `DATABASE_URL` and `DEV_SEED_PASSWORD`
exported, using `pnpm --filter @vayuops/gateway seed`.

For the public demo, the gateway `DEV_SEED_PASSWORD` and the Vercel
`NEXT_PUBLIC_DEMO_PASSWORD` are both set to the same intentionally public value
(`vayuops-demo-2027` on the hosted demo). The login page shows that password and
adds one-click sign-in buttons when `NEXT_PUBLIC_DEMO_PASSWORD` is present at
build time; leave it empty for self-hosted deployments. To rotate or reset the
seeded accounts against the hosted database:

```bash
DATABASE_URL="$HOSTED_DATABASE_URL" DEV_SEED_PASSWORD="<public-demo-password>" \
  pnpm --filter @vayuops/gateway seed -- --reset-passwords
```

`--reset-passwords` rehashes the existing three seed accounts with
`DEV_SEED_PASSWORD`; plain `seed` still leaves existing hashes untouched.

Re-ingest the sample SOPs after configuring Gemini embeddings so the stored
384-dim vectors match the active model:

```bash
python3 sample_data/seed_sops.py --api-url https://<ai-service-host>.onrender.com --workspace default
```

## 4. Frontend on Vercel

The project is linked as `vayuops-web` under `itz-dev-tasavvufs-projects` with Root
Directory `apps/web`. `NEXT_PUBLIC_GATEWAY_URL` is set to
`https://vayuops-gateway.onrender.com` for Production, and
`NEXT_PUBLIC_DEMO_PASSWORD` is set to the public demo password for the login
panel. Because Next.js inlines `NEXT_PUBLIC_*` values during `next build`,
changing either value needs a new deployment.

Update the variables and deploy from the repo root (deploying from `apps/web`
fails when the project Root Directory is also `apps/web`):

```bash
vercel env update NEXT_PUBLIC_GATEWAY_URL --environment production \
  --value https://<gateway-host>.onrender.com -y
vercel env add NEXT_PUBLIC_DEMO_PASSWORD --environment production \
  --value <public-demo-password>
vercel deploy --prod
```

After Vercel gives you the production domain, set the gateway's `WEB_ORIGIN` to that
exact origin (no trailing slash) and restart the gateway service so CORS allows the
frontend. The login page is `/login`; after login the console sends you to
`/console`.

## 5. Docker Compose for local or self-hosting

```bash
cp .env.example .env
# fill in GEMINI_API_KEY, JWT_SECRET, WEBHOOK_SIGNING_MASTER_KEY
docker compose --profile full up --build
```

- Postgres uses `pgvector/pgvector:pg16` and applies `001_init.sql` and
  `003_gateway_phase3.sql` on first boot.
- `web` is built with `NEXT_PUBLIC_GATEWAY_URL=http://localhost:8080` passed as a
  build arg.
- Memory limits are `512m` for Postgres, `512m` for the AI service, `256m` for the
  gateway, and `512m` for the web image. The AI service image installs runtime
  dependencies only: no torch, no local transformer weights. Set
  `RAG_EMBEDDING_PROVIDER=minilm` and build with the train extra only if you want
  the legacy offline embedder.

## Checks after a deploy

- `GET /health` on both backend services returns 200.
- `curl -fsS https://<gateway>/` shows `"version":"1.0.0"`.
- `https://<web>/login` loads, shows the demo password when configured, and the
  one-click operator sign-in succeeds.
- `OPTIONS /api/auth/login` with `Origin: https://<web>` returns 204 with the matching
  `access-control-allow-origin`.
- The console map loads and `/observability` shows a run after triggering one from
  `/queue`.
- If the map tiles do not load, the default basemap is bundled from `world-atlas`
  and does not require external tile hosts. OpenFreeMap tiles are optional and
  configured in the web app, not through a secret.

## Known limits

- The AI service needs `GEMINI_API_KEY` for SOP ingestion, dense/hybrid search, and
  triage. Without it, risk prediction and lexical-only retrieval still work. There
  are no local embedding weights in the runtime image, so nothing is downloaded to
  an ephemeral disk.
- Render free instances sleep after inactivity and cold-start in roughly 30-60
  seconds. The free plan has no persistent disk; Postgres state lives in Neon.
- Gemini free-tier limits can slow batch ingestion or eval runs with 429 responses;
  the embedder retries with backoff and eval runs can be paced with `--pace-seconds`.
- No service commits secrets. Keep `.env` local; Vercel and Render store production
  values in their own dashboards.
