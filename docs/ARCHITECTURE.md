# Architecture

**How the platform works today.**

| Question                            | Document                                                         |
| ----------------------------------- | ---------------------------------------------------------------- |
| What is the system?                 | [README](../README.md)                                           |
| How does it work?                   | this document                                                    |
| How do we run and recover it?       | [OPERATIONS.md](OPERATIONS.md)                                   |
| How did we get here / what remains? | [PROJECT_REVIEW_GAP_ANALYSIS.md](PROJECT_REVIEW_GAP_ANALYSIS.md) |

---

## 1. Topology

Five independently deployable pieces: a React SPA, an Express backend, an
independent trading engine, PostgreSQL, and Redis.

```
┌───────────────┐  REST + Socket.IO  ┌────────────────────────┐
│   Frontend    │◀──────────────────▶│        Backend         │
│  React + Vite │                    │  Express · lifecycle   │
└───────────────┘                    │  auth · market · bots  │
                                     └───┬────────────┬───────┘
                                         │            │
                            PostgreSQL ◀─┘            └─▶ Redis
                        (lifecycle, audit,               (control plane,
                         credentials, wallet)             cache, dedup)
                                                            │
                                            Redis Streams   │
                                      commands ▼   ▲ events  │
                                     ┌──────────────────────┴─┐
                                     │         Engine         │
                                     │  BotManager            │
                                     │  StrategyRunner        │
                                     │  GridTradingStrategy   │
                                     │  OrderlyClient         │
                                     └───────────┬────────────┘
                                                 │ REST (signed)
                                                 ▼
                                      Exchange (Orderly/Kodiak)
```

| Component  | Responsibility                                                                                |
| ---------- | --------------------------------------------------------------------------------------------- |
| Frontend   | Dashboard, strategy/bot configuration, auth and wallet UX                                     |
| Backend    | REST API, auth/tiers, lifecycle state ownership, credential vault, engine supervision         |
| Engine     | Strategy execution, order placement/cancellation, per-bot grid slot state, event reporting    |
| PostgreSQL | Bot lifecycle + audit trail, command tracking, engine registry, credentials, wallet addresses |
| Redis      | Command/event streams, dedup markers, cache, engine registry liveness keys                    |

The backend is the **only** component that serves the frontend and the **only**
one that owns lifecycle state. The engine is deliberately exchange-agnostic: its
core (`application/`, `protocol/`, `domain/`, `strategies/`) never imports an
exchange SDK — exchange code lives behind the `ExchangeClient` interface.

Inside the backend, the same discipline is **lint-enforced**
(`backend/eslint.config.mjs`, `no-restricted-imports`): `src/core/**` must
never import `**/database/**` or `**/infrastructure/**`
— core depends on ports, infrastructure implements them — and
`src/interfaces/http/**` must not call PostgreSQL or repository adapters
directly (data access belongs in use cases wired in
`server/route-config.ts`).

Service composition follows the same arrow (Phase 6): the infrastructure
`DependencyInjectionContainer` builds every service once at startup;
`initializeCoreDependencies()` (`backend/src/index.ts`) hands the prebuilt
instances to the core via `setServiceFactoryDeps()` and then calls
`assertServiceFactoryWired()` **before** `listen()`, so an unwired factory
fails fast at boot instead of serving half-broken routes. The core
`ServiceFactory` (`backend/src/core/service-factory.ts`) is delegation-only
— each `getXService()` returns the injected instance (or `undefined` + a
log when unwired) — and HTTP routes resolve services lazily through the
`serviceProvider` boundary (`serviceProvider.getAuthService()`), never by
importing the container. Tests mirror this: unit/integration suites mock at
`core/service-provider` and reset the singleton via
`resetServiceFactoryDepsForTests()`.

---

## 2. Control plane (Backend ⇄ Engine)

Both processes coordinate over Redis Streams using consumer groups with manual
acknowledgement. The engine selects Redis logical database `1`.

| Direction        | Stream                     | Consumer group   | Consumer           | Producer                   |
| ---------------- | -------------------------- | ---------------- | ------------------ | -------------------------- |
| Backend → Engine | `tradebot:engine:commands` | `engine-workers` | `engine-consumer`  | backend command dispatcher |
| Engine → Backend | `tradebot:engine:events`   | `backend-group`  | `backend-consumer` | engine event publisher     |

**Commands:** `BOT_START`, `BOT_STOP` (plus engine-level control commands).
**Events:** `COMMAND_ACCEPTED`, `COMMAND_FAILED`, `STATE_CHANGED`,
`ENGINE_REGISTER`, `ENGINE_HEARTBEAT`, plus the durable financial-state
family `ORDER_INTENT` / `TRADE_EXECUTED` / `POSITION_UPDATED` /
`PERFORMANCE_SNAPSHOT` (Phase 4): the engine is the only trade-write path —
the backend persists them idempotently into the `bot_trade_fills` ledger
(unique `(bot_id, client_order_id, exchange_order_id, fill_id)`) behind the
same `engineId` + `engineEpoch` authority check, so a redelivered or replayed
fill collapses to one row (see `docs/PROJECT_REVIEW_GAP_ANALYSIS.md` §4).

Envelopes carry `messageId` (deduplication), `correlationId` (trace a command
through its lifecycle), `engineId` + `engineEpoch` (authority), and a timestamp.

### Delivery guarantees

| Property                 | Implementation                                                                                                                                                                                                                                                                                                               |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Delivery                 | At-least-once; stream entries are never deleted on read                                                                                                                                                                                                                                                                      |
| Acknowledgement          | Manual `XACK` only after the handler resolves                                                                                                                                                                                                                                                                                |
| Crash recovery           | `XAUTOCLAIM` for pending entries idle beyond `PENDING_RECOVERY_MIN_IDLE_MS` (default 60s)                                                                                                                                                                                                                                    |
| Older-Redis fallback     | When `XAUTOCLAIM` is unavailable (Redis < 6.2), falls back to `XPENDING` + `XCLAIM` with a client-side idle filter                                                                                                                                                                                                           |
| Deduplication            | Durable `SET NX EX` marker per `{scope}:{messageId}` (24h TTL) plus an in-memory cache. Marker writes **fail open** — double-processing beats dropping                                                                                                                                                                       |
| Poison-message detection | `XPENDING` scan counts redeliveries; entries at or over the threshold are logged for operators                                                                                                                                                                                                                               |
| Staleness rejection      | Events from a non-authoritative engine or a superseded epoch are dropped; `engine_registry.epoch` (`BIGINT`, i.e. a string from node-postgres) and the JSON number an event carries are normalised before comparison, and a rejection is logged at `error` with the event's command context — no authority ⇒ no state change |

**Failure semantics differ by cause on the engine side:** business failures are
published as `COMMAND_FAILED` and the message is acked; transient infrastructure
failures stay pending so the recovery pass retries them.

---

## 3. Bot lifecycle model

The backend separates what the system _wants_ from what the engine _reports_:

```
desired_state: what the user/system wants (RUNNING | STOPPED)
actual_state:  what the engine reports (STOPPED | STARTING | RUNNING | STOPPING | ERROR | UNKNOWN)
```

```
STOPPED  ──START──▶ STARTING ──confirm──▶ RUNNING ──STOP──▶ STOPPING ──confirm──▶ STOPPED
STARTING ──failure──▶ ERROR | STOPPED
RUNNING  ──failure──▶ ERROR | UNKNOWN
STOPPING ──failure──▶ ERROR
UNKNOWN  ──reconnect──▶ RUNNING | STOPPED | ERROR
ERROR    ──retry──▶ STARTING | STOPPED
```

Every transition is applied with compare-and-set semantics
(`WHERE ... AND actual_state = $expected`), so concurrent requests cannot corrupt
state; a lost race returns 409.

### Ownership rule

`BotLifecycleService` is the only writer of lifecycle state:

```
        API routes ─┐
  Reconciler ───────┼──▶ BotLifecycleService ──┬──▶ ILifecycleRepository port → BotLifecycleRepositoryAdapter (CAS + audit)
  Engine events ────┘                          ├──▶ BotCommandDispatcher   (command payloads + pending tracking)
                                               ├──▶ BotLifecycleNotifier   (Socket.IO bot.stateChanged)
                                               └──▶ BotEventProcessor      (engine events + supervision sweeps)
```

The reconciler repairs drift **through** the service; it never writes state
directly. Data-changing routes return `202 Accepted` rather than pretending the
transition already completed.

### Supervision mechanisms

| Mechanism                   | Behaviour                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Command tracking + timeouts | Every dispatched command is recorded `PENDING`; the engine's accept/failure resolves the row, so a command the engine answered is never timed out. A sweeper marks genuinely expired ones `TIMED_OUT` (`BOT_COMMAND_TIMEOUT_MS`, default 30s) and moves the bot to a terminal state — a timeout is backend bookkeeping only, so the same sweep also dispatches a bounded, audited `BOT_STOP` (`RECONCILE_STOP_REISSUED`) to tear the engine-side runner down |
| Engine registry             | Engines register with a persistent `engineId` and a per-restart `epoch`; the `EngineRegistryService` owns the claim-first OFFLINE sweep through the `IEngineRegistryRepository` port (`EngineRegistryRepositoryAdapter` implements it), and `RUNNING` bots are moved to `UNKNOWN` when the engine goes `OFFLINE`                                                                                                                                             |
| Stale-generation rejection  | Events from a superseded engine or epoch are dropped, so a reconnected old process cannot rewrite current state                                                                                                                                                                                                                                                                                                                                              |
| Reconciliation sweep        | Bounded, audited sweep (default every 60s, jittered): re-issues stop (max 3 per bot per hour, shared with the terminal-state repair), degrades stuck transitional states to `UNKNOWN`, and audits `desired=RUNNING` + `ERROR/UNKNOWN` as needing user action — never auto-starts                                                                                                                                                                             |
| Terminal-state stop repair  | A healthy engine still listing a bot the authority has declared terminal (`ERROR`/`STOPPED`/`UNKNOWN`) is drift, not a race: the timeout sweep and the heartbeat-inventory reconciler dispatch a bounded `BOT_STOP` for it. Mid-lifecycle states (`RUNNING`/`STARTING`/`STOPPING`) are never second-guessed                                                                                                                                                  |

---

## 4. Engine layering

`engine/src/index.ts` is a bootstrap: connect Redis → create the command consumer
group → load engine identity → construct `BotManager` → start the heartbeat →
enter the command loop. `SIGTERM`/`SIGINT` run a graceful shutdown that stops
every bot and publishes `STOPPED`.

```
engine/src/
├── index.ts                  # bootstrap: wiring, heartbeat, shutdown only
├── application/              # orchestration
│   ├── bot-manager.ts        # BOT_START/BOT_STOP: credential fetch, client, init, register
│   ├── strategy-runner.ts    # single-flight tick loop (skip, never queue)
│   └── lifecycle-coordinator.ts # ENGINE_REGISTER + ENGINE_HEARTBEAT, stopAll()
├── protocol/                 # Backend ⇄ Engine protocol
│   ├── command-consumer.ts   # read/claim/ack command loop
│   ├── event-publisher.ts    # event envelopes + bounded publish retry
│   └── credential-fetcher.ts # fetch decrypted credentials over the backend API
├── domain/                   # types + policies
│   ├── bot-runtime.ts        # runtime bot record (strategy, stopTick, client)
│   ├── engine-identity.ts    # persistent engineId + monotonic epoch
│   ├── exchange.ts           # ExchangeClient interface (extension point)
│   └── grid-snapshot.ts      # persisted grid slot state schema + version
├── exchanges/kodiak/client.ts # Orderly/Kodiak REST client (orders, queries)
├── strategies/grid.ts        # grid strategy: levels, ticks, order lifecycle,
│                             #   executed-price PnL + fee-inclusive accounting
└── infrastructure/
    ├── redis/streams.ts      # streams, consumer groups, XAUTOCLAIM, dedup markers
    └── state/grid-state.ts   # snapshot load/save on disk
```

### The single-flight tick loop

Each running bot owns a `StrategyRunner`: a self-replacing `setTimeout` loop. If a
tick is still in flight when the interval elapses, the tick is **skipped** (and
re-armed) rather than queued, so two exchange round-trips can never overlap for
the same bot. Tick errors are reported through `onError` and do not stop the
loop; `stop()` clears the timer and prevents re-arming.

---

## 5. Strategy execution and order identity

The only strategy implemented today is the grid (`strategies/grid.ts`):

| Concern            | Behaviour                                                                                                                                                                                               |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Config             | `symbol`, `gridSize`, `gridRangePercent`, `orderQuantity`, optional `takeProfitPercent` (resolved by `BotManager` from the strategy config)                                                             |
| Level construction | `gridSize + 1` prices evenly spaced across `±gridRangePercent/2` around a baseline price                                                                                                                |
| Baseline           | Restored from the snapshot when present, otherwise the current mark price                                                                                                                               |
| Slot state         | Per level: `price`, `buyOrderId`, `sellOrderId`, `filled`, `entryPrice` (executed entry of the open long)                                                                                               |
| Tick               | Fetch mark price → place buys below / an exit above the executed entry where no order exists → poll order status (5s per order) → persist the snapshot                                                  |
| Exit pricing       | A filled level's sell sits one grid step above its line (or `takeProfitPercent` above the executed entry); an exit that would price at or below the entry is never armed (N6)                           |
| PnL / fees         | Realised PnL = `(sellExec − entryExec) × qty − fee`, booked on the closing leg (the entry leg books its own fee); `unrealizedPnl` marks open inventory. Unknown venue rate ⇒ fee/PnL omitted, never `0` |
| Order identity     | Deterministic `clientOrderId` = `<botKey>-<level(base36)>-<B\|S>` (`utils/client-order-id.ts`), within the exchange's 36-char contract, so a redelivered command or a restart regenerates the same key  |
| Duplicate defence  | Get-before-create: list open orders for the symbol and adopt one matching the `clientOrderId`; on a create error, re-query before giving up                                                             |
| Wire payload       | `exchanges/kodiak/payload.ts` maps the camelCase request to the documented snake_case body before signing; the signed string is the exact body sent                                                     |

**Remediation status** (see `PROJECT_REVIEW_GAP_ANALYSIS.md` §3-4): the order
lifecycle is reconciled against the exchange (`OrderManager` +
`OrderReconciliationService`), every order/fill reaches the durable ledger, and
exits now price above the executed entry with fee-inclusive realised PnL (N6).
Exit legs are `reduce_only`, so a stale sell can no longer open a short, and the
grid cross-checks its position against `exchange.getPositions()`, reporting
venue truth on drift. Per-fill `PARTIALLY_FILLED` accounting **landed
2026-10-04** (Gate 4, 2026-10-03, established that a partial resting order
reports status `open` with a cumulative, monotonic `filled_base_amount` and no
per-trade id — the fill identity is therefore a cumulative-qty segment on
`client_order_index`): fill identity, `OrderManager` delta accounting, the
observation paths, grid wiring and the arming/lifecycle suites all shipped
(`6381110`, `efa6c5c`, `65911f3`, `3859f34` + Phase-5 tests/docs). **Still
open:** the live **restart** half of Gate-4 §9 _run 2_ — an engine-path partial
redelivered _and restarted_ must collapse to one ledger row per segment — plus
live confirmation of the below-minimum-remainder refusal text; neither is
granted by unit tests. The **delta-only** half is now proven live (2026-10-04,
`.git/gatelogs/live/gate4-run2-report.md`: engine-path partials booked one
ledger row per cumulative segment, distinct ids, proportional PnL, ledger ↔
position exact), and the restart/redelivery case is covered deterministically by
the new Phase-6 fault-injection harness
(`engine/src/application/__tests__/helpers/fake-exchange.ts` +
`failure-injection-matrix.test.ts`).

> **Update 2026-10-05 — the restart half is now proven live too** (Gate-4 §9
> run 3, `.git/gatelogs/live/gate4-run3-report.md`): the engine was SIGKILLed
> while holding a booked partial (`0.0052`), the venue completed the order
> _while the engine was down_, and after the restart the engine rehydrated from
> the snapshot and booked **only the `0.9948` delta** — two rows with distinct
> `fill_id`s summing to exactly 1.0, with no re-application of the `0.0052`
> segment. Remaining partial-fill item: the C2 refusal text. Operator note: a
> crashed bot is deliberately **not** auto-resumed (the lifecycle reconciler is
> "audit-only"); resume it by botId via the Gate-1 restart harness.

Model note: order identity, slot state and the snapshot are **run-scoped** — one
`<botId>/<runId>.json` per strategy inside an account session. The `019`–`026`
migrations implemented the D1–D4 sessions, the `022` strategy_id shim-drop, the
`023`/`024` ledger fixes, the `025` journal-integrity `problems[]` + `cleanup_incomplete`
flags, and the `026` venue-bound admission. The account-session model is now
production (not just planned): `SESSION_CAP_LEVERAGE` for Kodiak and
`LIGHTER_SESSION_AVAILABLE_FUNDS_PERCENT` for Lighter, plus
`PENDING_FILL_RETRY_INTERVAL_MS` roll out per account session, with
`reconcileSymbol()` + `requireSafeToInitialize()` as the restore guards.

Grid admission prices Lighter runs from an uncached `orderBookDetails`
`mark_price` read, matching the engine's start-time ticker source. Do not use
the chart candle close for admission: Lighter testnet can serve candle values
that lag or disagree with its mark price. The mark endpoint has no quote
timestamp, so admission freshness is bounded from the direct read time and
the venue client's request timeout; venue-side quote age cannot be independently
verified from that response.

---

## 6. Data ownership

| Store       | Authoritative for                                                                                          |
| ----------- | ---------------------------------------------------------------------------------------------------------- |
| PostgreSQL  | Lifecycle state + audit, command tracking, engine registry, credentials, wallet addresses, user identities |
| Engine disk | Per-bot grid slot snapshot (operational cache)                                                             |
| Redis       | Control-plane streams, dedup markers, engine liveness                                                      |
| Exchange    | Live orders, fills, positions, balances — the ultimate source of truth                                     |

There are therefore **three authorities** (backend database, engine snapshot,
exchange) and no single transaction spans them. Correctness depends on explicit
reconciliation rules; the rules that exist today, and the ones still missing, are
enumerated in `PROJECT_REVIEW_GAP_ANALYSIS.md` §3.

The **identity/accounts** side of this map (users, identities, wallets, exchange
accounts, and the bot → account binding) landed in C1–C3: a user holds many wallets
and many venue accounts, a bot binds to **one** ACTIVE account whose credential
envelope the engine fetches out-of-band, and positions/balances are stored per
account (`exchange_positions` / `exchange_balances`). What remains open is the
**unit of execution**: today a bot _is_ a running strategy, so an account running two
strategies runs two bots and performs two credential fetches. The planned
account-session model (bot = one account, N strategies, one fetch) is designed in
[DATA_MODEL.md](DATA_MODEL.md) §4.4 and plan §D; the agent layer that reads a session
is plan §E.

---

## 7. Cross-package contracts (`shared`)

`@trade-bot/shared` holds the protocol types (`protocol/`: `bot-state`,
`bot-command`, `bot-event`, `engine-lifecycle`), domain models, API DTOs, and
error classes used by backend, engine, and frontend.

**Rule:** `shared` is for **contracts**, not for implementation that more than one
package happens to import. Splitting the current package by domain is accepted
debt, deliberately deferred (P2).

---

## 8. Database migrations

| Migration                            | Adds                                                                                                                                                                                                                                                                          |
| ------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `001_base_schema.sql`                | `users`, `kodiak_credentials`, `strategies`, `bot_instances`, `trades`, Kodiak account/position/balance/statistics tables, `audit_logs`                                                                                                                                       |
| `002_initial_data.sql`               | Baseline indexes and reference data                                                                                                                                                                                                                                           |
| `002_user_roles.sql`                 | `user_roles`                                                                                                                                                                                                                                                                  |
| `003_safety_features.sql`            | Safety limits, audit + trade/position/statistics extensions                                                                                                                                                                                                                   |
| `004_encryption_versioning.sql`      | `encryption_keys` (credential key rotation)                                                                                                                                                                                                                                   |
| `005_performance_indexes.sql`        | Additional query indexes                                                                                                                                                                                                                                                      |
| `006_fix_user_level_constraint.sql`  | Aligns the user-level constraint with the access tiers                                                                                                                                                                                                                        |
| `007_bot_lifecycle.sql`              | `bot_lifecycle_events` (state-machine audit trail)                                                                                                                                                                                                                            |
| `008_bot_command_tracking.sql`       | `bot_commands` (pending / delivered / timeout tracking)                                                                                                                                                                                                                       |
| `009_engine_registry.sql`            | `engine_registry` (identity, epoch, heartbeat liveness)                                                                                                                                                                                                                       |
| `010_wallet_addresses.sql`           | `wallet_addresses` (wallet linking independent of exchange keys)                                                                                                                                                                                                              |
| `011_identity_core.sql`              | `users.username` (+ unique index on LOWER(username)), `display_name`, `avatar_url`; `user_identities` (one backfilled password identity per user)                                                                                                                             |
| `012_wallets_exchange_accounts.sql`  | `wallets` (many chain-aware wallets per user) and `exchange_accounts` (many venue/environment accounts, sealed credential envelope); backfills `wallet_addresses` / `kodiak_credentials`                                                                                      |
| `013_bot_account_binding.sql`        | `bot_instances.exchange_account_id` (nullable + backfill to the owner's earliest ACTIVE account, `ON DELETE RESTRICT`); creates the empty per-account `exchange_positions` / `exchange_balances` tables                                                                       |
| `014_drop_legacy_kodiak.sql`         | Re-runs the backfill, makes `bot_instances.exchange_account_id` `NOT NULL` (guard refuses while any bot is unbound), drops `kodiak_accounts` / `kodiak_positions` / `kodiak_balances` / `kodiak_statistics` (all empty — the C3b venue sync repopulates `exchange_*` instead) |
| `015_credentials_issued_unique.sql`  | One-issuer guard for `GET /api/bot/engine/credentials/:botId` — closes the credential-issuance race (gap doc §2 row 17 / L27; verification rows archived in the 2026-10-07 cycle)                                                                                             |
| `016_durable_trading_ledger.sql`     | The durable order/fill ledger behind the engine credential envelope; supersedes the spoofable `POST /report-trade` path (N7, ledger Phase 4)                                                                                                                                  |
| `017_accounting_pnl_split.sql`       | Accounting correctness: executed-price PnL, fee booking, exit pricing (N6, ledger Phase 5)                                                                                                                                                                                    |
| `018_bot_one_live_per_strategy.sql`  | DB-level create guard: one live bot per (user, strategy) — the crash-recovery P0                                                                                                                                                                                              |
| `019_bot_account_sessions.sql`       | D1 sessions: `strategy_runs`, one live session per account (`bot_instances_one_live_per_account`), run backfill; `strategy_id` kept for the single-run shim until a later grep-gated drop                                                                                     |
| `020_rename_engine_identity.sql`     | Exchange-agnostic rebrand: renames `kodiak-engine-*` → `trading-engine-*` in `engine_registry` + `bot_instances.engine_id` and resets the registry epoch (pairs with the engine identity loader's in-place state-file migration)                                              |
| `021_drop_kodiak_status.sql`         | Drops the unconsumed `kodiak_status` column from the `user_trading_summary` view (kept `002`/`012` as history)                                                                                                                                                                |
| `022_drop_bot_strategy_id_shim.sql`  | Drops the `bot_instances.strategy_id` shim column + `002` indexes; pre-D guard counted 0 offending rows; fixture cleanup (single-run model)                                                                                                                                   |
| `023_ledger_unknown_fee_pnl.sql`     | Ledger fix: unresolved venue fee → PnL booking path clarified; per-fill `fee_rate` and `fee_paid` columns explicitly derived from venue-tied `ExchangeClient.getFeeRates?()`                                                                                                  |
| `024_ledger_incomplete_pnl_docs.sql` | Ledger fix: `remaining_pnl` / `fee_paid` nullability and docs aligned with the D3 run-scoped snapshot model (026 venue admission below)                                                                                                                                       |
| `025_engine_journal_integrity.sql`   | Engine-side pending-fills journal + checksum; `problems[]` probe + `cleanup_incomplete` flag; journal redo at startup and on heartbeat loss; `reconcileSymbol()` guard on restore                                                                                             |
| `026_strategy_venue.sql`             | Venue-bound strategy admission (026 Phase A/B): engine routes strategies to their bound exchange account; `strategy_id` shim fully dropped; `SESSION_CAP_LEVAGE` and `PENDING_FILL_RETRY_INTERVAL_MS` configs live                                                            |

Planned (designed, not implemented): `agent_participation.sql` (plan §E) —
agents, grants, proposals and the action audit trail.

---

## 9. Extension points

**New exchange:** implement the `ExchangeClient` interface
(`engine/src/domain/exchange.ts`), add a client under
`engine/src/exchanges/<exchange>/`, and construct it in `BotManager` in place of
`createOrderlyClient(...)`. Nothing else in the engine core needs to change.

**New strategy:** add an implementation under `engine/src/strategies/`, expose it
through the strategy config resolved in `BotManager`, and drive it with a
`StrategyRunner` so the single-flight guarantee is preserved.

**New agent:** agents add no code path to the engine. Register a principal (the
`agents` table), grant it a capability on one account (`agent_grants`), and let it
either read the account-scoped market views or file an `agent_proposals` row;
coordinator capabilities are ordinary lifecycle commands behind a grant, and the
engine remains the only executor. Design: plan §E.

**New chain or network:** chain specifics belong to the exchange client; the core
stays chain-agnostic.
