# Poker Ledger

Buy-in tracker for home poker games, backed by Postgres (Supabase). Tracks who
bought in for what, who won, and — the point of the whole thing — **who owes whom
across sessions**, netting old debts against new ones automatically.

## Running it

```bash
npm install
npm run migrate         # creates the `poker` schema and its tables
npm start               # http://localhost:3000

npm test                # 26 unit tests for the ledger math (no DB needed)
npm run smoke           # 56 end-to-end assertions against a running server
npm run reset -- --yes  # wipe all data, keep the schema
```

`npm run smoke` is safe to run against a database with real data in it: every
player it creates is prefixed `ZZ `, it only deletes records it created itself,
and it refuses to run while a game is in progress. It also throws randomised
history at the ledger and recomputes the answer independently, to catch the SQL
balance query drifting from the JS math.

Configuration lives in `.env` (see `.env.example`). Note that special characters in
the database password must be percent-encoded — `@` becomes `%40`.

## How the ledger works

Debts are never stored as "A owes B". Every player carries a single **net balance**
across all history, and the payment plan is recomputed from scratch whenever it's
asked for:

| balance | meaning |
| --- | --- |
| `> 0` | the group owes them that much |
| `< 0` | they owe the group that much |
| `0`   | settled up |

Balances always sum to exactly zero.

Because the plan is derived rather than stored, debts carry across nights for free.
If Amit owes you ₹500 from last week and you lose ₹500 to Sana tonight, your net
returns to zero and the plan simply reads *Amit pays Sana ₹500* — you drop out of
the chain entirely, and nobody makes two payments that cancel out.

`settle()` in [src/ledger.js](src/ledger.js) does greedy minimum-cash-flow matching:
biggest debtor against biggest creditor, repeatedly. That produces at most `n-1`
transfers for `n` players.

## API

Base URL `/api`. All bodies and responses are JSON. Money is in rupees.

### Health & aggregate

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/health` | liveness + database reachability |
| GET | `/state` | players+balances, settlement, games, payments, active game, settings — one round trip to hydrate the UI |
| GET | `/settings` | current settings |
| PUT | `/settings` | `{ defaultBuyIn }` |
| GET | `/export` | full backup as JSON |
| POST | `/import` | restore a backup — **wipes existing data first** |

### Players

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/players` | roster with `balance` and `gamesPlayed`; `?includeArchived=false` to hide archived |
| POST | `/players` | `{ name }` → 201. Duplicate name → 409; an archived namesake is revived instead |
| PATCH | `/players/:id` | `{ name?, archived? }` |
| DELETE | `/players/:id` | 409 while they have an unsettled balance. Players with history are archived rather than deleted, so past games stay intact |

### Games

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/games` | newest first, entries embedded; `?limit=` |
| GET | `/games/:id` | one game |
| POST | `/games` | `{ entries:[{playerId, buyIn, cashOut}], playedAt?, note?, allowUnbalanced? }` |
| PATCH | `/games/:id` | correct a mis-typed result; replaces the entry list |
| DELETE | `/games/:id` | balances recompute automatically |

A game whose cash-outs don't match its buy-ins is rejected with **422** and a
`details.difference` saying how far off it is, because saving it would leave money
floating in the ledger forever. Send `allowUnbalanced: true` to override.

### Active game

The game currently being played, held as a single row so every phone at the table
sees the same buy-ins. Nothing here affects balances until it's finished.

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/active-game` | `null` when no game is running |
| POST | `/active-game` | `{ entries:[{playerId, buyIn}] }` — 409 if one is already running |
| PATCH | `/active-game` | `{ action, playerId, amount }` where action is `rebuy`, `setBuyIn`, `addPlayer` or `removePlayer`; or `{ entries }` to replace the lot |
| DELETE | `/active-game` | abandon it, recording nothing |
| POST | `/active-game/finish` | `{ results:[{playerId, cashOut}] }` — or use `net` instead of `cashOut` for straight win/loss entry. Writes the game and clears the table in one transaction |

### Payments

Cash actually changing hands, which settles part of the ledger.

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/payments` | newest first |
| POST | `/payments` | `{ fromPlayerId, toPlayerId, amount, note?, paidAt? }` |
| DELETE | `/payments/:id` | undo one logged by mistake |

### Adjustments — backfilled history

Debts recorded by hand rather than played through the app: a night you missed, a
game someone else hosted, an old IOU. An adjustment is the mirror image of a
payment — it says the debtor owes the creditor. Once recorded it feeds the same
net balances as everything else, so a backfilled debt gets netted and redirected
exactly like a fresh one.

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/adjustments` | most recent first |
| POST | `/adjustments` | `{ debtorId, creditorId, amount, note?, occurredAt? }` — reads as "debtor owes creditor" |
| DELETE | `/adjustments/:id` | balances revert |

To backfill a whole past game instead, `POST /games` with a `playedAt` date.
Both are reachable from **History → Add past history** in the UI.

### Ledger

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/balances` | every player's net position + a `totals.sum` sanity check (always 0) |
| GET | `/settlement` | the minimum set of payments that clears every debt |

### Errors

`{ "error": "...", "details": { ... } }` with a meaningful status: 400 bad input,
404 unknown record, 409 conflict (duplicate name, unsettled balance, game already
running), 422 numbers that don't reconcile.

## Layout

```
src/
  index.js            server bootstrap
  app.js              express wiring + central error handler
  db.js               pg pool, schema search_path, tx() helper
  ledger.js           balance + settlement math (the interesting part)
  gameStore.js        shared game persistence
  migrate.js          applies schema.sql
  reset.js            wipes data, keeps schema
  schema.sql          idempotent DDL
  routes/             players, games, activeGame, payments, adjustments, ledger, state
public/index.html     the app
scripts/ledger.test.js unit tests for the math
scripts/smoke.js      end-to-end tests
poker.html            earlier standalone version — localStorage only, no server
```

`poker.html` is kept only as an offline fallback; it has its own separate data and
does not talk to this API.

## Database

Everything lives in the `poker` schema, away from `public`, so it can't collide
with anything else in the project. In the Supabase table editor, switch the schema
dropdown from `public` to `poker` to browse it.

Money is `numeric(12,2)`. `game_entries` cascade-delete with their game; players are
`on delete restrict` so history can't be orphaned.
