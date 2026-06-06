# شَبِّكها — Multiplayer Arabic Word Game

A real-time multiplayer Arabic word game where players race to fill categories (شخص، حيوان، نبات، جماد، بلاد) starting with a random Arabic letter — before time runs out.

## Run & Operate

- `pnpm --filter @workspace/api-server run dev` — run the API server (port 8080)
- `pnpm --filter @workspace/shabbikha run dev` — run the frontend (port 18461)
- `pnpm run typecheck` — full typecheck across all packages
- `pnpm run build` — typecheck + build all packages
- `pnpm --filter @workspace/api-spec run codegen` — regenerate API hooks and Zod schemas from the OpenAPI spec
- `pnpm --filter @workspace/db run push` — push DB schema changes (dev only)
- Required env: `DATABASE_URL` — Postgres connection string

## Stack

- pnpm workspaces, Node.js 24, TypeScript 5.9
- Frontend: React + Vite, Tailwind CSS, next-themes (dark/light), wouter routing
- Real-time: Socket.IO (server at `/ws/socket.io`, client via `socket.io-client`)
- API: Express 5, REST + Socket.IO
- DB: PostgreSQL + Drizzle ORM
- Validation: Zod (`zod/v4`), `drizzle-zod`
- API codegen: Orval (from OpenAPI spec)
- Build: esbuild (CJS bundle)

## Where things live

- `lib/api-spec/openapi.yaml` — API contract (source of truth)
- `lib/db/src/schema/` — DB tables: rooms, players, round_answers
- `artifacts/api-server/src/lib/game-engine.ts` — Socket.IO game logic
- `artifacts/api-server/src/routes/rooms.ts` — REST route handlers
- `artifacts/shabbikha/src/` — React frontend, fully in Arabic, RTL

## Architecture decisions

- REST API handles room creation, joining, and state queries (for page refreshes/reconnection)
- Socket.IO handles all real-time game events (round start/end, answer saving, scoring, reviews)
- Socket.IO server uses path `/ws/socket.io` so the proxy can route it separately from `/api`
- DB stores all game state — answers saved per keystroke, scores calculated server-side after review
- Scoring: unique correct = 2pts, shared correct = 1pt, wrong/empty = 0pts

## Game Flow

1. Host creates a room → gets a 6-char code (e.g. AB8XQ2)
2. Players join with the code → see lobby
3. Host clicks "بدء اللعبة" → random Arabic letter chosen, timer starts
4. Players fill the table (شخص، حيوان، نبات، جماد، بلاد) — auto-saved
5. Round ends when time runs out OR all players press "إنهاء الجولة"
6. Host reviews each answer (approve ✔ / reject ✖) — updates live for everyone
7. Scores calculated, next round starts or game ends when win condition met

## User preferences

_Populate as you build — explicit user instructions worth remembering across sessions._

## Gotchas

- Always run `pnpm --filter @workspace/api-spec run codegen` after spec changes
- The `/ws` path must be listed in the API server's `artifact.toml` for WebSocket routing to work
- `socket.io-client` and `canvas-confetti` are installed in `@workspace/shabbikha`
- `socket.io` is installed in `@workspace/api-server`

## Pointers

- See the `pnpm-workspace` skill for workspace structure, TypeScript setup, and package details
