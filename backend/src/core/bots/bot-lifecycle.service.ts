/**
 * Bot Lifecycle Service - desired/actual state machine owner (orchestrator)
 *
 * The ONLY component allowed to mutate bot lifecycle state in PostgreSQL.
 * Validates every transition against the central state machine from
 * `@trade-bot/shared`, persists desired/actual state plus a lifecycle
 * audit trail, sends protocol commands to the engine, and processes
 * engine events (acknowledgements / failures / state changes).
 *
 * The service is pure orchestration; the actual work lives in focused
 * components under `lifecycle/`:
 * - ILifecycleRepository (port) - persistence contract (CAS transitions,
 *                             audit trail, command tracking); the PostgreSQL
 *                             adapter is wired at startup (review P1)
 * - BotCommandDispatcher    - command payloads + pending-command tracking
 * - BotLifecycleNotifier    - Socket.IO `bot.stateChanged` bridge
 * - BotEventProcessor       - engine event handling + supervision sweeps
 *
 * API routes must not touch `bot_instances.status` or stream messages
 * directly; they call this service and return 202 Accepted.
 *
 * @format
 */

import {
  assertTransition,
  BotActualState,
  BotEvent,
  EmergencyStopAction,
  InvalidStateTransitionError,
} from "@trade-bot/shared";
import { contextLogger as logger } from "../logging";
import {
  EngineProtocolService,
  engineProtocolService,
} from "./engine-protocol.service";
import { BotCommandDispatcher } from "./lifecycle/bot-command-dispatcher";
import { BotLifecycleNotifier } from "./lifecycle/bot-lifecycle-notifier";
import {
  BotEventProcessor,
  EngineAuthorityChecker,
  EngineLifecycleEventHandler,
  TradeLedgerEventHandler,
  isTerminalActualState,
} from "./lifecycle/bot-event-processor";
import {
  ILifecycleRepository,
  RunNotionalCapExceededError,
} from "./lifecycle/lifecycle-repository.port";
import {
  GridAdmissionRejectedError,
  GridAdmissionService,
  type GridEstimateReport,
} from "../strategies/admission/grid-admission.service";
import type { EstimateWaitKey } from "./lifecycle/estimate-waiter";
import { ExchangeAccountLookup } from "./lifecycle/exchange-account-lookup.port";
import { IVenueSymbolCatalog } from "./lifecycle/venue-symbol-catalog.port";
import { revalidateSymbolAgainstCatalog } from "../market/venue-catalog.policy";
import { syncSessionStrategiesActive } from "./lifecycle/strategy-active-sync";
import { parseResidualEvidence } from "./lifecycle/residual-evidence";
import {
  BotLifecycleResult,
  BotRow,
  BOT_COMMAND_TIMEOUT_MS,
  MAX_STOP_REISSUES_PER_HOUR,
} from "./lifecycle/types";

// Re-exported for existing consumers (timeout sweeper, tests).
export { BOT_COMMAND_TIMEOUT_MS };
export type { BotLifecycleResult };
// Re-exported for existing consumers (routes, tests) that catch the F1 error.
export { RunNotionalCapExceededError };

/**
 * F1 notional admission — residual-capacity snapshot for the bound exchange
 * account, read in one account-scoped, fail-closed venue round-trip pair.
 *
 * - `cap` = `totalBalance × leverage` — the gross notional ceiling.
 * - `existingExposure` = `Σ |qty × markPrice|` over the account's OPEN venue
 *   positions (manual trades + other activity on the same account), so the
 *   gate can bound *residual* capacity, not just requested size.
 *
 * The admission invariant is:
 *   `existingExposure + Σ(pending run notionals) + incoming ≤ cap`
 * where "pending" = STOPPED + STARTING runs (requested, not yet reflected in
 * venue exposure). Live RUNNING runs are counted ONCE — via `existingExposure`
 * (their actual filled notional) — never added again in the pending sum.
 *
 * Implementations are account-scoped and FAIL-CLOSED: they throw when balance
 * OR positions cannot be read (venue down, unsupported venue), so the service
 * refuses the write (503) rather than admitting against an unknown capacity.
 *
 * `balance` is total equity (`totalBalance`) — neither venue reader currently
 * exposes free/available collateral — so residual capacity is approximate
 * until a free-collateral reader lands (honest follow-up, documented).
 */
export interface AdmissionSnapshot {
  cap: number;
  existingExposure: number;
  /** Venue balance basis used to compute the cap (for preflight display). */
  availableFunds?: number;
}

export interface SessionCapProvider {
  getAdmissionSnapshot(
    userId: string,
    exchangeAccountId: string
  ): Promise<AdmissionSnapshot>;
}

export class BotLifecycleService {
  private repositoryImpl?: ILifecycleRepository;
  private accountLookupImpl?: ExchangeAccountLookup;
  private venueCatalogImpl?: IVenueSymbolCatalog;
  private notifier = new BotLifecycleNotifier();
  private dispatcher: BotCommandDispatcher;
  /** The engine protocol — used for the admission flow's estimate wait. */
  private engineProtocol: EngineProtocolService;
  private eventProcessor: BotEventProcessor;
  // F1: injected so tests can supply a deterministic cap and production wires
  // the venue-aware default (see dependency-injection.container). Optional —
  // when unset the admission gate fails closed (503) rather than admit.
  private sessionCapProvider?: SessionCapProvider;
  /**
   * The grid admission gate — the backend's authoritative decision on whether
   * a prepared grid may trade. When unset, the admission gate fails CLOSED
   * (503): a grid must never be authorized without it.
   */
  private gridAdmission?: GridAdmissionService;
  /**
   * How long to wait for the engine's estimate after publishing BOT_START.
   * A timeout is an UNKNOWN outcome — the caller must not authorize on it.
   */
  private estimateWaitTimeoutMs = 30_000;

  constructor(engineProtocol: EngineProtocolService) {
    // The engine protocol is kept for the admission flow's typed estimate
    // wait — the service that owns the Redis Streams consumer owns the
    // correlation mechanism for a preparation and its response.
    this.engineProtocol = engineProtocol;
    // Lazy accessor: the repository is setter-injected at startup (the
    // module-load singleton is constructed before the composition root can
    // hand over the infrastructure adapter). An unwired repository must
    // throw — never no-op a lifecycle write.
    this.dispatcher = new BotCommandDispatcher(
      engineProtocol,
      () => this.repository
    );
    this.eventProcessor = new BotEventProcessor(
      () => this.repository,
      this.notifier
    );
    // L24: when a supervision sweep declares a bot terminal (timeout → ERROR/
    // UNKNOWN, heartbeat drift), the engine-side runner must be stopped too -
    // this service owns command dispatch, so the repair is wired back in here.
    this.eventProcessor.setTerminalBotStopRepair((botId, reason) =>
      this.stopEngineRunnerForTerminalBot(botId, reason)
    );
  }

  /**
   * Fail-fast accessor — an unwired port must never no-op a lifecycle write.
   * Wired in index.ts (`setLifecycleRepository`), beside setSessionCapProvider.
   */
  private get repository(): ILifecycleRepository {
    if (!this.repositoryImpl) {
      throw new Error(
        "Lifecycle repository not wired — call setLifecycleRepository() at startup"
      );
    }
    return this.repositoryImpl;
  }

  private get accountLookup(): ExchangeAccountLookup {
    if (!this.accountLookupImpl) {
      throw new Error(
        "Exchange account lookup not wired — call setExchangeAccountLookup() at startup"
      );
    }
    return this.accountLookupImpl;
  }

  private get venueCatalog(): IVenueSymbolCatalog {
    if (!this.venueCatalogImpl) {
      throw new Error(
        "Venue symbol catalog not wired — call setVenueSymbolCatalog() at startup"
      );
    }
    return this.venueCatalogImpl;
  }

  /**
   * Composition-root wiring (index.ts, beside setSessionCapProvider): the
   * PostgreSQL lifecycle adapter. Tests inject their own (backed by the
   * mocked pool) the same way.
   */
  setLifecycleRepository(repository: ILifecycleRepository): void {
    this.repositoryImpl = repository;
  }

  /** Account venue/status read for create/attach admission (C3a, 026). */
  setExchangeAccountLookup(lookup: ExchangeAccountLookup): void {
    this.accountLookupImpl = lookup;
  }

  /** Live symbol catalog for start/attach venue validation (L20, 026). */
  setVenueSymbolCatalog(catalog: IVenueSymbolCatalog): void {
    this.venueCatalogImpl = catalog;
  }

  /** Register the Socket.IO server for frontend `bot.stateChanged` events. */
  setSocketServer(
    io: Parameters<BotLifecycleNotifier["setSocketServer"]>[0]
  ): void {
    this.notifier.setSocketServer(io);
  }

  /**
   * Register the handler for ENGINE_REGISTER / ENGINE_HEARTBEAT events
   * (injected to avoid a circular dependency with EngineRegistryService).
   */
  setEngineLifecycleHandler(handler: EngineLifecycleEventHandler): void {
    this.eventProcessor.setEngineLifecycleHandler(handler);
  }

  /**
   * Register the durable financial-state ingest (Phase 4 / N7):
   * ORDER_INTENT / TRADE_EXECUTED / POSITION_UPDATED / PERFORMANCE_SNAPSHOT
   * (injected to avoid a circular dependency with TradeLedgerService).
   */
  setTradeLedgerHandler(handler: TradeLedgerEventHandler): void {
    this.eventProcessor.setTradeLedgerHandler(handler);
  }

  /**
   * Inject the fail-closed engine-authority checker (EngineRegistryService).
   * Must be wired at startup, otherwise no runtime event is trusted.
   */
  setAuthorityChecker(checker: EngineAuthorityChecker): void {
    this.eventProcessor.setAuthorityChecker(checker);
  }

  /**
   * F1: inject the account-scoped, fail-closed session-cap provider. Wired at
   * startup to the venue-aware default; tests inject a deterministic cap. When
   * unset, the notional admission gate fails closed (503).
   */
  setSessionCapProvider(provider: SessionCapProvider): void {
    this.sessionCapProvider = provider;
  }

  /**
   * Inject the grid admission gate. Wired at startup; when unset the
   * admission gate fails CLOSED (503) — a grid is never authorized without
   * it, because the gate is what recomputes the exposure independently.
   */
  setGridAdmissionService(service: GridAdmissionService): void {
    this.gridAdmission = service;
  }

  /** Override the estimate wait budget (tests inject a shorter one). */
  setEstimateWaitTimeoutMs(timeoutMs: number): void {
    this.estimateWaitTimeoutMs = timeoutMs;
  }

  // ===========================================
  // START
  // ===========================================

  /**
   * Desired-state transition to RUNNING for an existing bot instance.
   * Idempotent: starting a STARTING/PREPARED/RUNNING bot is a no-op success.
   */
  async start(botId: string, userId: string): Promise<BotLifecycleResult> {
    const bot = await this.getOwnedBot(botId, userId);

    // Idempotency: already starting, prepared, or running with the same desired state.
    if (
      bot.desired_state === "RUNNING" &&
      (bot.actual_state === "STARTING" ||
        bot.actual_state === "PREPARED" ||
        bot.actual_state === "RUNNING")
    ) {
      logger.info(
        "Start requested but bot already starting/prepared/running - no-op",
        {
          botId,
          actualState: bot.actual_state,
        }
      );
      return { botId, desiredState: "RUNNING", actualState: bot.actual_state };
    }

    // Validate the transition (throws InvalidStateTransitionError on illegal
    // moves, e.g. STOPPING -> STARTING). The error carries no statusCode, so
    // tag it 409 here — otherwise every HTTP caller would surface an illegal
    // transition as a 500. Same convention as the CAS conflict below.
    let nextState: BotActualState;
    try {
      nextState = assertTransition(bot.actual_state, "STARTING");
    } catch (err) {
      if (err instanceof InvalidStateTransitionError) {
        (err as Error & { statusCode?: number }).statusCode = 409;
      }
      throw err;
    }

    // F1 residual notional admission (start-time gate): before we flip state
    // or fan the session's runs out to the engine, residual capacity must still
    // hold — venue exposure + pending (STOPPED/STARTING) run notionals <= cap.
    // The pending sum is ACCOUNT-grain (all sessions on the account), matching
    // the attach guard — a bot-grain sum would drop every other session's
    // pending runs and admit over cap (Arch-3).
    const pendingTotal = await this.repository.sumPendingRunNotionalForAccount(
      bot.exchange_account_id ?? ""
    );
    const startAdmissionSnapshot = await this.assertSessionNotionalAllowed(
      userId,
      bot.exchange_account_id,
      pendingTotal,
      0
    );

    // Atomically serialize resume/start with STOPPED cleanup-marker writes
    // and residual abandonment. Frontend button state is not an admission
    // boundary: the account lock + unresolved-exposure query must share the
    // transaction with the CAS transition.
    const startTransition = await this.repository.persistStartTx(
      botId,
      bot.exchange_account_id,
      { desiredState: "RUNNING", actualState: nextState },
      bot.actual_state,
      {
        eventType: "START_REQUESTED",
        fromState: bot.actual_state,
        toState: nextState,
        correlationId: null,
        messageId: null,
        metadata: { userId },
      },
      this.gridAdmission !== undefined
    );
    if (startTransition.unresolvedExposureId) {
      const error = new Error(
        `Account has unresolved venue exposure from session ${startTransition.unresolvedExposureId}. Close it or abandon the residual before starting.`
      );
      (error as Error & { statusCode?: number }).statusCode = 409;
      throw error;
    }
    if (!startTransition.persisted) {
      const error = new Error(
        "Bot lifecycle state changed concurrently - retry"
      );
      (error as Error & { statusCode?: number }).statusCode = 409;
      throw error;
    }

    // Session start (022 shim-drop): the dispatch payload fans the session's
    // attached runs out to N engine runners. The legacy top-level
    // strategyId predates sessions — derive it from the oldest run so the
    // engine's legacy single-run path keeps working; a session with no
    // runs yet carries the empty string and runs `[]`.
    //
    // TWO-PHASE ADMISSION: the engine PREPARES first (it prices the grid and
    // reports its estimate, placing no orders); the backend validates that
    // estimate, admits the recomputed exposure under the account lock, and
    // only then authorizes execution. A failure in any phase leaves the run
    // non-tradable.
    let startCorrelationId: string | null = null;
    let startMessageId: string | null = null;

    if (this.gridAdmission) {
      logger.warn?.(
        `[DEBUG] start() taking grid admission path; gridAdmission set for bot ${botId}`
      );
      const bootRuns = await this.repository.getRunsForBot(botId);

      try {
        const blockedRun = bootRuns.find(run => run.state !== "PREPARING");
        if (blockedRun) {
          const error = new Error(
            `Run ${blockedRun.id} is ${blockedRun.state}; reconciliation is required before starting this session`
          ) as Error & { statusCode?: number; code?: string };
          error.statusCode = 409;
          error.code = "RUN_RECONCILIATION_REQUIRED";
          throw error;
        }

        await this.admitPreparedRuns(
          botId,
          userId,
          bootRuns.map(run => ({
            runId: run.id,
            strategyId: run.strategy_id,
          })),
          bot.exchange_account_id ?? "",
          startAdmissionSnapshot.cap
        );
      } catch (error) {
        // The preparation or admission failed. Runs that never acquired an
        // exposure reservation can return to STOPPED; AUTHORIZATION_PENDING
        // runs are retained for reconciliation because they already reserve
        // notional.
        for (const run of bootRuns) {
          try {
            await this.repository.setRunState(run.id, "STOPPED", "PREPARING");
          } catch (runResetError) {
            logger.error(
              "Failed to reset an unadmitted run after start failure",
              runResetError as Error,
              { botId, runId: run.id }
            );
          }
        }
        // The engine emits PREPARED before estimates, so the session may
        // already have advanced beyond STARTING when admission fails. Re-read
        // and CAS from the state that actually persisted; never leave a
        // prepared-but-non-trading session stranded in PREPARED.
        const currentBot = await this.repository.findBot(botId);
        const currentState = currentBot?.actual_state;
        if (currentState === nextState || currentState === "PREPARED") {
          const reset = await this.repository.persistTransition(
            botId,
            { desiredState: "STOPPED", actualState: "STOPPED" },
            currentState
          );
          if (reset) {
            await this.repository.recordLifecycleEvent(botId, {
              eventType: "START_FAILED",
              fromState: currentState,
              toState: "STOPPED",
              correlationId: null,
              messageId: null,
              metadata: {
                reason: error instanceof Error ? error.message : String(error),
              },
            });
          }
        }
        throw error;
      }
    } else {
      // Legacy path for deployments/strategies that do not use grid admission.
      // Keep the original single-phase dispatch behavior in this branch only.
      const sendResult = await this.dispatcher.sendStartCommand(
        botId,
        userId,
        (await this.repository.getRunsForBot(botId))[0]?.strategy_id ?? ""
      );

      startCorrelationId = sendResult.correlationId ?? null;
      startMessageId = sendResult.messageId ?? null;

      if (!sendResult.success) {
        await this.repository.persistTransition(
          botId,
          { desiredState: "STOPPED", actualState: "STOPPED" },
          nextState
        );
        await this.repository.recordLifecycleEvent(botId, {
          eventType: "START_FAILED",
          fromState: nextState,
          toState: "STOPPED",
          correlationId: startCorrelationId,
          messageId: startMessageId,
          metadata: { reason: sendResult.error ?? "unknown" },
        });
        const error = new Error(
          `Failed to deliver start command: ${sendResult.error ?? "unknown"}`
        ) as Error & { statusCode?: number };
        error.statusCode = 503;
        throw error;
      }
    }

    // Dispatch already tracked the command as PENDING (record-before-publish),
    // so the timeout sweeper can detect an engine that never processes it.
    await this.repository.recordLifecycleEvent(botId, {
      eventType: "START_COMMAND_SENT",
      fromState: nextState,
      toState: nextState,
      correlationId: startCorrelationId,
      messageId: startMessageId,
      metadata: {},
    });

    // Strategy badge (Phase 2, 022 shim-drop): the session's runs are
    // starting with this bot — badge follows the runs, not the retired
    // `bot_instances.strategy_id` column.
    await syncSessionStrategiesActive(this.repository, botId, true);

    return {
      botId,
      desiredState: "RUNNING",
      actualState: nextState,
      correlationId: startCorrelationId ?? undefined,
    };
  }

  // ===========================================
  // CREATE AND START
  // ===========================================

  /**
   * Create a new bot instance for a strategy and start it.
   * The instance is created in actual STOPPED, then transitioned to STARTING.
   *
   * C3a: the caller supplies the ACTIVE venue account the bot trades on.
   * Ownership + ACTIVE status are validated here (defence in depth — the
   * route also checks) so a bot can never be created unbound or against
   * another user's / unverified account.
   */
  async createAndStart(
    userId: string,
    strategyId: string,
    notionalAmount: number,
    exchangeAccountId: string
  ): Promise<BotLifecycleResult> {
    // Strategy must exist and belong to the user.
    const strategyExists = await this.repository.strategyExistsForUser(
      strategyId,
      userId
    );
    if (!strategyExists) {
      const error = new Error("Strategy not found");
      (error as Error & { statusCode?: number }).statusCode = 404;
      throw error;
    }

    // Account must exist, belong to the user, and be ACTIVE (verified).
    const account = await this.accountLookup.getAccountWithSecret(
      userId,
      exchangeAccountId
    );
    if (!account) {
      const error = new Error(
        "Exchange account not found. Connect an account in Settings first."
      );
      (error as Error & { statusCode?: number }).statusCode = 404;
      throw error;
    }
    if (account.status !== "ACTIVE") {
      const error = new Error(
        `Exchange account is ${account.status}. Verify it before starting a bot.`
      );
      (error as Error & { statusCode?: number }).statusCode = 400;
      throw error;
    }

    // One live run per strategy (022 shim-drop, runs-only): the retired
    // bot-level `strategy_id` guard is gone — `findLiveRunForStrategy` is
    // the authority.
    const liveRun = await this.repository.findLiveRunForStrategy(strategyId);
    if (liveRun) {
      const error = new Error("Strategy is already running in another session");
      (error as Error & { statusCode?: number }).statusCode = 409;
      throw error;
    }

    // One live session per account (migration 019): a second POST /start on
    // the same account is refused — attach via POST /runs instead.
    const liveSession =
      await this.repository.findLiveSessionForAccount(exchangeAccountId);
    if (liveSession) {
      const error = new Error(
        "A live session already exists for this exchange account. Attach the strategy to it instead."
      );
      (error as Error & { statusCode?: number }).statusCode = 409;
      throw error;
    }

    // L20 + 026 Phase A (no tx, network allowed): venue equality first, then
    // the symbol catalog snapshot. Venue-bound rows fail CLOSED on an
    // unavailable catalog; legacy null rows keep the fail-open check.
    const venueSnap = await this.repository.findStrategyVenue(strategyId);
    BotLifecycleService.assertVenueMatchesAccount(
      venueSnap.exchange,
      venueSnap.environment,
      account.exchange,
      account.environment
    );
    const boundVenue =
      venueSnap.exchange !== null && venueSnap.environment !== null;
    const symbolExchange = boundVenue
      ? String(venueSnap.exchange)
      : String(account.exchange ?? "");
    const symbolEnvironment = boundVenue
      ? String(venueSnap.environment)
      : String(account.environment ?? "");
    let catalog: string[] | null = null;
    if (venueSnap.symbol) {
      catalog = await this.venueCatalog.listSymbols(
        symbolExchange,
        symbolEnvironment
      );
      revalidateSymbolAgainstCatalog(
        venueSnap.symbol,
        symbolExchange,
        symbolEnvironment,
        catalog,
        { strict: boundVenue }
      );
    }

    // F1 residual notional admission: the boot run's notional must fit the
    // account's residual capacity. The snapshot is resolved OUTSIDE the tx
    // (venue balance + positions must not hold a DB lock across network I/O);
    // the fail-closed pre-tx reject below catches an over-cap boot run before
    // any DB write, and attachRunWithCapGuardTx re-checks atomically under the
    // account lock inside the tx, so concurrent creates cannot both pass on a
    // stale sum (Arch-3).
    const { cap, existingExposure } = await this.computeAdmission(
      userId,
      exchangeAccountId
    );
    await this.assertSessionNotionalAllowed(
      userId,
      exchangeAccountId,
      0,
      notionalAmount
    );

    // 026 Phase B (one tx, no network): lock strategy FIRST, revalidate the
    // locked row against the Phase A catalog snapshot, then insert. Lock the
    // account row BEFORE the live-session guard so concurrent creates on the
    // same account serialize — a racing create either committed first (its
    // session blocks us) or loses (its attach hits the cap guard → 409).
    // Rollback removes session + run + audit together — no orphans, locks
    // released. Lock order everywhere: strategy → exchange_accounts →
    // bot_instances (session row), matching attachStrategyRun.
    const botId: string = await this.repository.inTransaction(async tx => {
      const cur = await this.repository.lockStrategyRow(tx, strategyId);
      if (!cur) {
        const error = new Error("Strategy not found");
        (error as Error & { statusCode?: number }).statusCode = 404;
        throw error;
      }
      BotLifecycleService.assertVenueMatchesAccount(
        cur.exchange,
        cur.environment,
        account.exchange,
        account.environment
      );
      const curBound = cur.exchange !== null && cur.environment !== null;
      if (cur.symbol) {
        revalidateSymbolAgainstCatalog(
          cur.symbol,
          curBound ? String(cur.exchange) : symbolExchange,
          curBound ? String(cur.environment) : symbolEnvironment,
          catalog,
          { strict: curBound }
        );
      }
      const lockedLive = await this.repository.findLiveRunForStrategyTx(
        tx,
        strategyId
      );
      if (lockedLive) {
        const error = new Error(
          "Strategy is already running in another session"
        );
        (error as Error & { statusCode?: number }).statusCode = 409;
        throw error;
      }
      await this.repository.lockAccountRowTx(tx, exchangeAccountId);
      const unresolved = await this.repository.findUnresolvedExposureTx(
        tx,
        exchangeAccountId
      );
      if (unresolved) {
        const error = new Error(
          `Account has unresolved venue exposure from session ${unresolved.id}. Close it or abandon the residual before starting.`
        );
        (error as Error & { statusCode?: number }).statusCode = 409;
        throw error;
      }
      const lockedSession = await this.repository.findLiveSessionForAccountTx(
        tx,
        exchangeAccountId
      );
      if (lockedSession) {
        const error = new Error(
          "A live session already exists for this exchange account. Attach the strategy to it instead."
        );
        (error as Error & { statusCode?: number }).statusCode = 409;
        throw error;
      }
      const txBotId = await this.repository.insertBotInstanceTx(
        tx,
        userId,
        exchangeAccountId
      );
      try {
        await this.repository.attachRunWithCapGuardTx(
          tx,
          txBotId,
          strategyId,
          cur.config,
          notionalAmount,
          cap,
          existingExposure,
          exchangeAccountId
        );
      } catch (error) {
        if (error instanceof RunNotionalCapExceededError) {
          (error as Error & { statusCode?: number }).statusCode = 409;
          throw error;
        }
        const err = error as Error & { code?: string };
        if (err?.code === "23505") {
          const conflict = new Error(
            "Strategy is already running in another session"
          );
          (conflict as Error & { statusCode?: number }).statusCode = 409;
          throw conflict;
        }
        throw error;
      }
      await this.repository.recordLifecycleEventTx(tx, txBotId, {
        eventType: "BOT_CREATED",
        fromState: null,
        toState: "STOPPED",
        correlationId: null,
        messageId: null,
        metadata: { userId, strategyId, notionalAmount, exchangeAccountId },
      });
      return txBotId;
    });

    // Delegate to start() so the transition/command logic has a single home.
    return this.start(botId, userId);
  }

  // ===========================================
  // PREPARATION → ADMISSION → AUTHORIZATION
  // ===========================================

  /**
   * The two-phase admission flow for ONE prepared run.
   *
   * The sequence, and what each step guarantees:
   *
   *  1. WAIT — a waiter is registered BEFORE `BOT_START` is published, so a
   *     fast engine response cannot arrive before the waiter exists.
   *  2. PREPARE — `BOT_START` makes the engine price the grid and report
   *     its estimate. The engine places NO orders.
   *  3. VALIDATE — `GridAdmissionService` recomputes the exposure from the
   *     PERSISTED config and the backend's own validated price, cross-checks
   *     the engine's report, and enforces the per-order policy. A rejection
   *     here means no authorization, ever.
   *  4. ADMIT — the authoritative F1 transaction runs under the account
   *     lock: it re-reads the account-scoped pending-admitted sum, enforces
   *     the cap, and persists the BACKEND-computed notional together with the
   *     AUTHORIZATION_PENDING state. One transaction — a run can never be
   *     reserved without its notional.
   *  5. AUTHORIZE — `BOT_AUTHORIZE` is published ONLY after that commit.
   *     A publication failure leaves the reservation in place for idempotent
   *     recovery; it must never re-admit the same exposure.
   *
   * The transaction is deliberately SHORT: the wait for the engine's estimate
   * happens OUTSIDE it, so the account lock is never held across a network
   * wait.
   */
  private async admitPreparedRuns(
    botId: string,
    userId: string,
    runs: Array<{ runId: string; strategyId: string }>,
    exchangeAccountId: string,
    accountNotionalCap: number
  ): Promise<void> {
    const admission = this.gridAdmission;
    if (!admission) {
      const error = new Error(
        "Grid admission is not wired: refusing to authorize a grid without the admission gate."
      ) as Error & { statusCode?: number; code?: string };
      error.statusCode = 503;
      error.code = "ADMISSION_UNAVAILABLE";
      throw error;
    }
    if (runs.length === 0) {
      const error = new Error(
        "Cannot start a session without an attached strategy run"
      ) as Error & { statusCode?: number };
      error.statusCode = 409;
      throw error;
    }

    // The command correlation is known before dispatch and shared by every
    // estimate emitted for this preparation batch. Each run's preparation
    // version remains engine-assigned and is taken from its matching report.
    const preparationCorrelationId = crypto.randomUUID();
    const runContexts = await Promise.all(
      runs.map(async run => {
        const venue = await this.repository.findStrategyVenue(run.strategyId);
        const strategyConfig = await this.repository.findStrategyConfig(
          run.strategyId
        );
        return {
          ...run,
          venue,
          gridConfig: {
            gridSize: Number(strategyConfig.gridSize ?? 10),
            gridRangePercent: Number(strategyConfig.gridRange ?? 5),
            orderQuantity: Number(strategyConfig.orderQuantity ?? 1),
          },
          waitKey: {
            botId,
            runId: run.runId,
            correlationId: preparationCorrelationId,
          } satisfies EstimateWaitKey,
        };
      })
    );
    // Register only after all DB reads succeed, then register every run before
    // publishing BOT_START so no fast estimate can race registration.
    const contexts = runContexts.map(context => ({
      ...context,
      wait: this.engineProtocol.waitForEstimate(
        context.waitKey,
        this.estimateWaitTimeoutMs
      ),
    }));
    // Observe cancellation rejections immediately; all waits are registered
    // before BOT_START can publish estimates for any run.
    for (const context of contexts) void context.wait.catch(() => undefined);

    let sendResult;
    try {
      sendResult = await this.dispatcher.sendStartCommand(
        botId,
        userId,
        runs[0].strategyId,
        preparationCorrelationId
      );
    } catch (error) {
      for (const context of contexts) {
        this.engineProtocol.cancelEstimateWait(
          context.waitKey,
          "BOT_START dispatch threw before preparation was confirmed"
        );
      }
      throw error;
    }
    if (!sendResult.success) {
      for (const context of contexts) {
        this.engineProtocol.cancelEstimateWait(
          context.waitKey,
          "BOT_START publication failed"
        );
      }
      const error = new Error(
        "Failed to deliver the preparation command to the engine"
      ) as Error & { statusCode?: number };
      error.statusCode = 503;
      throw error;
    }

    // Once BOT_START is published, any later validation/admission failure
    // must cancel the engine's prepared-only session. The engine handles
    // BOT_STOP both before and after a runtime exists.
    try {
      let estimates: GridEstimateReport[];
      try {
        estimates = await Promise.all(contexts.map(context => context.wait));
      } catch (error) {
        for (const context of contexts) {
          this.engineProtocol.cancelEstimateWait(
            context.waitKey,
            "Another run's preparation estimate failed"
          );
        }
        const failure = new Error(
          `The engine did not report all grid estimates: ${
            error instanceof Error ? error.message : String(error)
          }`
        ) as Error & { statusCode?: number; code?: string };
        failure.statusCode = 503;
        failure.code = "ESTIMATE_UNAVAILABLE";
        throw failure;
      }

      // Validate every run before reserving any notional or authorizing any
      // execution. A single rejected estimate prevents the whole session from
      // partially starting.
      const admitted: Array<{
        runId: string;
        strategyId: string;
        venue: Awaited<ReturnType<ILifecycleRepository["findStrategyVenue"]>>;
        gridConfig: {
          gridSize: number;
          gridRangePercent: number;
          orderQuantity: number;
        };
        estimate: GridEstimateReport;
        authorizedNotional: number;
      }> = [];
      for (let index = 0; index < contexts.length; index++) {
        const context = contexts[index];
        const estimate = estimates[index];
        try {
          const result = await admission.admit(
            {
              botId,
              runId: context.runId,
              preparationVersion: estimate.preparationVersion,
              config: context.gridConfig,
              symbol: context.venue.symbol,
              venue: (context.venue.exchange ?? "lighter") as
                "kodiak" | "lighter",
              environment: (context.venue.environment ?? "testnet") as
                "testnet" | "mainnet",
              accountNotionalCap:
                context.venue.exchange === "lighter"
                  ? accountNotionalCap
                  : undefined,
            },
            estimate
          );
          admitted.push({
            ...context,
            estimate,
            authorizedNotional: result.authorizedNotional,
          });
        } catch (error) {
          if (error instanceof GridAdmissionRejectedError) {
            logger.warn("Grid admission rejected", {
              botId,
              runId: context.runId,
              reason: error.reason,
              message: error.message,
            });
            const failure = new Error(error.message) as Error & {
              statusCode?: number;
              code?: string;
            };
            failure.statusCode = 409;
            failure.code = error.reason;
            throw failure;
          }
          throw error;
        }
      }

      // One account-locked transaction reserves every run or none. The cap
      // check inside the repository sees earlier reservations from this same
      // transaction, so a multi-run session cannot oversubscribe the account.
      const { cap, existingExposure } = await this.computeAdmission(
        userId,
        exchangeAccountId
      );
      await this.repository.inTransaction(async tx => {
        await this.repository.lockAccountRowTx(tx, exchangeAccountId);
        for (const run of admitted) {
          try {
            await this.repository.admitPreparedRunWithCapGuardTx(
              tx,
              run.runId,
              run.authorizedNotional,
              cap,
              existingExposure,
              exchangeAccountId
            );
          } catch (error) {
            if (error instanceof RunNotionalCapExceededError) {
              (error as Error & { statusCode?: number }).statusCode = 409;
            }
            throw error;
          }
        }
      });

      // Authorization is issued only after all reservations commit. If any
      // publication fails, retain all reservations and request a session stop;
      // recovery must reconcile the already-committed exposure rather than
      // re-admit it.
      for (const run of admitted) {
        const authorize = await this.dispatcher.sendAuthorizeCommand(
          botId,
          userId,
          run.strategyId,
          run.runId,
          run.estimate.preparationVersion,
          preparationCorrelationId
        );
        if (!authorize.success) {
          logger.error(
            "Authorization publication failed after multi-run admission committed",
            undefined,
            {
              botId,
              runId: run.runId,
              reservedNotional: run.authorizedNotional,
            }
          );
          const error = new Error(
            "The session was admitted but not every run could be authorized; all reservations remain until reconciliation"
          ) as Error & { statusCode?: number; code?: string };
          error.statusCode = 503;
          error.code = "AUTHORIZATION_FAILED";
          throw error;
        }
      }
    } catch (error) {
      try {
        await this.dispatcher.sendStopCommand(botId);
      } catch (stopError) {
        logger.error(
          "Failed to cancel prepared session after admission failure",
          stopError as Error,
          { botId }
        );
      }
      throw error;
    }
  }

  /**
   * Strict venue equality (migration 026): when the strategy names a venue,
   * the account must match exactly — a symbol listed on both venues still
   * cannot cross-start. Legacy null rows skip this gate and keep the
   * symbol-catalog check only. Throws 400, before any session row.
   */
  private static assertVenueMatchesAccount(
    strategyExchange: string | null,
    strategyEnvironment: string | null,
    accountExchange: string,
    accountEnvironment: string
  ): void {
    if (strategyExchange === null && strategyEnvironment === null) return;
    if (
      strategyExchange !== accountExchange ||
      strategyEnvironment !== accountEnvironment
    ) {
      const error = new Error(
        `Strategy venue ${strategyExchange} ${strategyEnvironment} does not match account ${accountExchange} ${accountEnvironment}. Pick a ${strategyExchange} ${strategyEnvironment} account.`
      );
      (error as Error & { statusCode?: number }).statusCode = 400;
      throw error;
    }
  }

  // ===========================================
  // STRATEGY RUNS (account sessions, plan §D)
  // ===========================================

  /**
   * Attach a strategy to a live session as a new run (POST /runs).
   * Guards: ownership, session live, strategy not live elsewhere, and the F1
   * aggregate notional cap — sum(attached run notionals) + new must fit the
   * bound account's configured aggregate notional cap. Scoped to the bot's
   * bound exchange account (never user-only) and fail-closed.
   * Returns the new run id. Engine wiring (START_STRATEGY) lands in D3;
   * until then the run is STOPPED and starts with the next session start.
   */
  async attachStrategyRun(
    botId: string,
    userId: string,
    strategyId: string,
    notionalAmount: number
  ): Promise<string> {
    const bot = await this.getOwnedBot(botId, userId);
    if (bot.actual_state !== "RUNNING" && bot.actual_state !== "STARTING") {
      const error = new Error("Session must be live to attach a strategy");
      (error as Error & { statusCode?: number }).statusCode = 409;
      throw error;
    }
    const strategyExists = await this.repository.strategyExistsForUser(
      strategyId,
      userId
    );
    if (!strategyExists) {
      const error = new Error("Strategy not found");
      (error as Error & { statusCode?: number }).statusCode = 404;
      throw error;
    }
    const liveRun = await this.repository.findLiveRunForStrategy(strategyId);
    if (liveRun) {
      const error = new Error("Strategy is already running in another session");
      (error as Error & { statusCode?: number }).statusCode = 409;
      throw error;
    }
    // 026 Phase A (no tx, network allowed): the session's bound account must
    // load — a missing account fails CLOSED, never skips venue validation.
    // Then venue equality + catalog snapshot (bound rows fail closed).
    const exchangeAccountId = bot.exchange_account_id;
    if (!exchangeAccountId) {
      const error = new Error("Session has no verifiable bound account");
      (error as Error & { statusCode?: number }).statusCode = 400;
      throw error;
    }
    const botAccount = await this.accountLookup.getAccountWithSecret(
      userId,
      exchangeAccountId
    );
    if (!botAccount) {
      const error = new Error("Session has no verifiable bound account");
      (error as Error & { statusCode?: number }).statusCode = 400;
      throw error;
    }
    const attachSnap = await this.repository.findStrategyVenue(strategyId);
    BotLifecycleService.assertVenueMatchesAccount(
      attachSnap.exchange,
      attachSnap.environment,
      botAccount.exchange,
      botAccount.environment
    );
    const snapBound =
      attachSnap.exchange !== null && attachSnap.environment !== null;
    const snapEx = snapBound
      ? String(attachSnap.exchange)
      : String(botAccount.exchange);
    const snapEnv = snapBound
      ? String(attachSnap.environment)
      : String(botAccount.environment);
    let attachCatalog: string[] | null = null;
    if (attachSnap.symbol) {
      attachCatalog = await this.venueCatalog.listSymbols(snapEx, snapEnv);
      revalidateSymbolAgainstCatalog(
        attachSnap.symbol,
        snapEx,
        snapEnv,
        attachCatalog,
        { strict: snapBound }
      );
    }
    // F1 residual notional admission (concurrency-safe): resolve the account
    // cap + existing venue exposure OUTSIDE the transaction (no DB lock across
    // the venue balance + positions calls), then let the repository re-check the
    // PENDING sum UNDER the session row lock and insert atomically. The
    // re-check-under-lock — not a pre-lock sum read — is what stops two
    // concurrent POST /runs from both passing on a stale sum and over-filling
    // the session. Invariant: existingExposure + pending + incoming <= cap.
    const { cap, existingExposure } = await this.computeAdmission(
      userId,
      exchangeAccountId
    );
    // 026: venue equality + symbol check were resolved in Phase A (above);
    // revalidate the locked strategy row against that snapshot inside the tx.
    // const snapConfig = await this.repository.findStrategyConfig(strategyId);
    let runId: string;
    try {
      runId = await this.repository.inTransaction(async tx => {
        const cur = await this.repository.lockStrategyRow(tx, strategyId);
        if (!cur) {
          const error = new Error("Strategy not found");
          (error as Error & { statusCode?: number }).statusCode = 404;
          throw error;
        }
        BotLifecycleService.assertVenueMatchesAccount(
          cur.exchange,
          cur.environment,
          botAccount.exchange,
          botAccount.environment
        );
        const curBound = cur.exchange !== null && cur.environment !== null;
        if (cur.symbol) {
          revalidateSymbolAgainstCatalog(
            cur.symbol,
            curBound ? String(cur.exchange) : snapEx,
            curBound ? String(cur.environment) : snapEnv,
            attachCatalog,
            { strict: curBound }
          );
        }
        await this.repository.lockAccountRowTx(tx, exchangeAccountId);
        const unresolved = await this.repository.findUnresolvedExposureTx(
          tx,
          exchangeAccountId
        );
        if (unresolved) {
          const error = new Error(
            `Account has unresolved venue exposure from session ${unresolved.id}. Close it or abandon the residual before starting.`
          );
          (error as Error & { statusCode?: number }).statusCode = 409;
          throw error;
        }
        const txLive = await this.repository.findLiveRunForStrategyTx(
          tx,
          strategyId
        );
        if (txLive) {
          const error = new Error(
            "Strategy is already running in another session"
          );
          (error as Error & { statusCode?: number }).statusCode = 409;
          throw error;
        }
        try {
          return await this.repository.attachRunWithCapGuardTx(
            tx,
            botId,
            strategyId,
            cur.config,
            notionalAmount,
            cap,
            existingExposure,
            exchangeAccountId
          );
        } catch (err) {
          if (err instanceof RunNotionalCapExceededError) {
            (err as Error & { statusCode?: number }).statusCode = 409;
          }
          throw err;
        }
      });
    } catch (err) {
      if (err instanceof RunNotionalCapExceededError) {
        (err as Error & { statusCode?: number }).statusCode = 409;
      }
      throw err;
    }
    await this.repository.recordLifecycleEvent(botId, {
      eventType: "RUN_ATTACHED",
      fromState: bot.actual_state,
      toState: bot.actual_state,
      correlationId: null,
      messageId: null,
      metadata: { runId, strategyId, notionalAmount },
    });
    return runId;
  }

  /**
   * Detach a STOPPED run (DELETE /runs/:runId). Live runs must be stopped
   * first via stopStrategyRun.
   */
  async detachStrategyRun(
    botId: string,
    userId: string,
    runId: string
  ): Promise<void> {
    const bot = await this.getOwnedBot(botId, userId);
    const run = await this.repository.findRun(runId);
    if (!run || run.bot_id !== bot.id) {
      const error = new Error("Run not found in this session");
      (error as Error & { statusCode?: number }).statusCode = 404;
      throw error;
    }
    if (run.state === "STARTING" || run.state === "RUNNING") {
      const error = new Error("Stop the run before detaching it");
      (error as Error & { statusCode?: number }).statusCode = 409;
      throw error;
    }
    await this.repository.detachRun(runId);
    await this.repository.recordLifecycleEvent(botId, {
      eventType: "RUN_DETACHED",
      fromState: bot.actual_state,
      toState: bot.actual_state,
      correlationId: null,
      messageId: null,
      metadata: { runId, strategyId: run.strategy_id },
    });
  }

  /**
   * F1 notional admission: the single read-only gate create / start funnel
   * through (attach uses the concurrency-safe `attachRunWithCapGuard` instead).
   * Rejects when residual capacity is exceeded:
   *   `existingExposure + pendingSum + incoming > cap`
   *
   * - `pendingSum` = Σ STOPPED+STARTING run notionals on the session (0 on the
   *   create path, before the first run exists).
   * - `incoming` = the notional about to be added (the create request; 0 when
   *   re-checking an unchanged set at start time).
   * - Live RUNNING runs are NOT in `pendingSum` — their filled notional is
   *   already inside `existingExposure` (venue positions), so counting both
   *   would double-count.
   * - Fail-CLOSED: an unwired provider or unresolvable snapshot throws 503
   *   (`SESSION_CAP_UNAVAILABLE`) rather than admitting.
   * - Over-cap throws 409 with the full breakdown so ops can tell a real size
   *   reject from a flaky venue.
   */
  private async assertSessionNotionalAllowed(
    userId: string,
    exchangeAccountId: string | null,
    pendingSum: number,
    incoming: number
  ): Promise<AdmissionSnapshot> {
    const snapshot = await this.computeAdmission(userId, exchangeAccountId);
    const { cap, existingExposure } = snapshot;
    const total = existingExposure + pendingSum + incoming;
    if (total > cap) {
      const error = new Error(
        `Session cap exceeded: venue exposure $${existingExposure} + pending runs $${pendingSum} + new $${incoming} = $${total} exceeds the account's configured aggregate notional cap $${cap}.`
      );
      (error as Error & { statusCode?: number }).statusCode = 409;
      throw error;
    }
    return snapshot;
  }

  /**
   * F1: resolve the account-scoped admission snapshot (cap + existing venue
   * exposure) from the provider, fail-closed. Callers use this OUTSIDE any DB
   * transaction so the venue balance + positions calls never hold a lock
   * across network I/O; the concurrency-safe attach then re-checks the pending
   * sum under the lock in `attachRunWithCapGuard`.
   *
   * Throws 503 (`SESSION_CAP_UNAVAILABLE`) when the provider is unwired, the
   * session has no bound account, or the snapshot (balance OR positions) cannot
   * be determined — never a sentinel that would admit an unbounded notional.
   */
  private async computeAdmission(
    userId: string,
    exchangeAccountId: string | null
  ): Promise<AdmissionSnapshot> {
    const provider = this.sessionCapProvider;
    if (!provider) {
      const error = new Error(
        "Session cap unavailable: notional admission provider is not wired. Refusing to start or size a session."
      );
      (error as Error & { statusCode?: number; code?: string }).statusCode =
        503;
      (error as Error & { code?: string }).code = "SESSION_CAP_UNAVAILABLE";
      throw error;
    }
    if (!exchangeAccountId) {
      const error = new Error(
        "Session has no bound exchange account; cannot determine the notional cap."
      );
      (error as Error & { statusCode?: number; code?: string }).statusCode =
        503;
      (error as Error & { code?: string }).code = "SESSION_CAP_UNAVAILABLE";
      throw error;
    }

    try {
      return await provider.getAdmissionSnapshot(userId, exchangeAccountId);
    } catch (err) {
      const error = new Error(
        `Session cap could not be determined for account ${exchangeAccountId}: ${
          err instanceof Error ? err.message : String(err)
        }`
      );
      (error as Error & { statusCode?: number; code?: string }).statusCode =
        503;
      (error as Error & { code?: string }).code = "SESSION_CAP_UNAVAILABLE";
      throw error;
    }
  }

  async abandonResidual(
    botId: string,
    userId: string,
    input: { reason: string; acceptedQuantity: string; symbol: string }
  ): Promise<void> {
    const owned = await this.getOwnedBot(botId, userId);
    if (!owned.exchange_account_id) {
      const e = new Error("Bot is not bound to an exchange account");
      (e as Error & { statusCode?: number }).statusCode = 409;
      throw e;
    }
    await this.repository.inTransaction(async tx => {
      await this.repository.lockAccountRowTx(
        tx,
        owned.exchange_account_id as string
      );
      const row = await this.repository.findResidualAbandonContextTx(
        tx,
        botId,
        userId
      );
      if (!row) {
        const e = new Error("Bot not found");
        (e as Error & { statusCode?: number }).statusCode = 404;
        throw e;
      }
      if (
        row.actual_state !== "STOPPED" ||
        !row.force_stop_reason?.includes("cleanup_incomplete")
      ) {
        const e = new Error(
          "Residual abandonment requires a STOPPED session with cleanup_incomplete evidence"
        );
        (e as Error & { statusCode?: number }).statusCode = 409;
        throw e;
      }
      if (row.residual_abandoned_at) {
        const e = new Error("Residual has already been abandoned");
        (e as Error & { statusCode?: number }).statusCode = 409;
        throw e;
      }
      const evidence = parseResidualEvidence(row.force_stop_reason);
      if (evidence.kind === "parsed") {
        if (
          input.acceptedQuantity !== evidence.quantity ||
          input.symbol.toLowerCase() !== evidence.symbol.toLowerCase()
        ) {
          const e = new Error(
            "Accepted quantity and symbol must exactly match the cleanup evidence"
          );
          (e as Error & { statusCode?: number }).statusCode = 400;
          throw e;
        }
      } else if (
        row.run_symbols.length &&
        !row.run_symbols.some(
          x => x.toLowerCase() === input.symbol.toLowerCase()
        )
      ) {
        const e = new Error(
          "For unparsed cleanup evidence, symbol must match a strategy symbol from this session"
        );
        (e as Error & { statusCode?: number }).statusCode = 400;
        throw e;
      }
      await this.repository.completeResidualAbandonTx(tx, botId, userId, {
        reason: input.reason.trim(),
        quantity: input.acceptedQuantity,
        symbol: input.symbol,
        operator: userId,
        forceStopReason: row.force_stop_reason,
        resolution: evidence.kind === "parsed" ? "parsed" : "operator",
      });
    });
  }

  // ===========================================
  // STOP
  // ===========================================

  /**
   * Desired-state transition to STOPPED. Idempotent: stopping a STOPPED or
   * STOPPING bot is a no-op success. Stopping a STARTING bot transitions
   * directly to STOPPED (STARTING -> STOPPING is not a legal transition)
   * while still notifying the engine so an in-flight initialization aborts.
   */
  async stop(botId: string, userId: string): Promise<BotLifecycleResult> {
    const bot = await this.getOwnedBot(botId, userId);

    // Idempotency: already stopped or stopping with the same desired state.
    if (
      bot.desired_state === "STOPPED" &&
      (bot.actual_state === "STOPPED" || bot.actual_state === "STOPPING")
    ) {
      logger.info("Stop requested but bot already stopped/stopping - no-op", {
        botId,
        actualState: bot.actual_state,
      });
      return { botId, desiredState: "STOPPED", actualState: bot.actual_state };
    }

    // RUNNING goes through STOPPING; STARTING/ERROR go straight to STOPPED.
    const targetState: "STOPPING" | "STOPPED" =
      bot.actual_state === "RUNNING" ? "STOPPING" : "STOPPED";
    const nextState = assertTransition(bot.actual_state, targetState);

    const persisted = await this.repository.persistTransition(
      botId,
      {
        desiredState: "STOPPED",
        actualState: nextState,
        stoppedAt: nextState === "STOPPED" ? new Date() : null,
      },
      bot.actual_state
    );
    if (!persisted) {
      const error = new Error(
        "Bot lifecycle state changed concurrently - retry"
      );
      (error as Error & { statusCode?: number }).statusCode = 409;
      throw error;
    }
    await this.repository.recordLifecycleEvent(botId, {
      eventType: "STOP_REQUESTED",
      fromState: bot.actual_state,
      toState: nextState,
      correlationId: null,
      messageId: null,
      metadata: { userId },
    });

    const sendResult = await this.dispatcher.sendStopCommand(botId);
    if (!sendResult.success) {
      // Desired state stays STOPPED; reconciliation will re-send the stop later.
      await this.repository.recordLifecycleEvent(botId, {
        eventType: "STOP_FAILED",
        fromState: nextState,
        toState: nextState,
        correlationId: sendResult.correlationId ?? null,
        messageId: sendResult.messageId ?? null,
        metadata: { reason: sendResult.error ?? "unknown" },
      });
      const error = new Error("Failed to deliver stop command to engine");
      (error as Error & { statusCode?: number }).statusCode = 503;
      throw error;
    }

    // Dispatch already tracked the command as PENDING (record-before-publish),
    // giving the timeout sweeper a row to detect an engine that never stops it.
    await this.repository.recordLifecycleEvent(botId, {
      eventType: "STOP_COMMAND_SENT",
      fromState: nextState,
      toState: nextState,
      correlationId: sendResult.correlationId ?? null,
      messageId: sendResult.messageId ?? null,
      metadata: {},
    });

    // Strategy badge (Phase 2, 022 shim-drop): the session's runs stop with
    // this bot — badge follows the runs.
    await syncSessionStrategiesActive(this.repository, botId, false);

    return {
      botId,
      desiredState: "STOPPED",
      actualState: nextState,
      correlationId: sendResult.correlationId,
    };
  }

  // ===========================================
  // EMERGENCY STOP (M1)
  // ===========================================

  /**
   * Emergency stop: dispatch a real, audited EMERGENCY_STOP command to the
   * engine (which stops the runner and performs the venue-side cleanup
   * selected by `action`) and badge the row FORCE_STOPPING.
   *
   * `status` is set to FORCE_STOPPING *after* the CAS transition (which
   * mirrors status to actual_state); the engine's terminal STATE_CHANGED
   * converges the row back to STOPPED through the normal event path, so the
   * badge can never outlive the engine work it describes.
   *
   * Only a RUNNING bot can be emergency-stopped: anything else has no runner
   * to kill, and reporting success would leave a FORCE_STOPPING row with no
   * command behind it (409 instead).
   */
  async emergencyStop(
    botId: string,
    userId: string,
    action: EmergencyStopAction
  ): Promise<BotLifecycleResult> {
    const bot = await this.getOwnedBot(botId, userId);

    if (bot.actual_state !== "RUNNING") {
      const error = new Error(
        `Bot is not running (actual state: ${bot.actual_state})`
      );
      (error as Error & { statusCode?: number }).statusCode = 409;
      throw error;
    }

    const fromState = bot.actual_state;
    const nextState = assertTransition(fromState, "STOPPING");

    const persisted = await this.repository.persistTransition(
      botId,
      { desiredState: "STOPPED", actualState: nextState, stoppedAt: null },
      fromState
    );
    if (!persisted) {
      const error = new Error(
        "Bot lifecycle state changed concurrently - retry"
      );
      (error as Error & { statusCode?: number }).statusCode = 409;
      throw error;
    }

    await this.repository.recordLifecycleEvent(botId, {
      eventType: "EMERGENCY_STOP_REQUESTED",
      fromState,
      toState: nextState,
      correlationId: null,
      messageId: null,
      metadata: { userId, action },
    });

    // Badge only after the transition (persistTransition mirrors status).
    await this.repository.updateStatus(botId, "FORCE_STOPPING");

    const sendResult = await this.dispatcher.sendEmergencyStopCommand(
      botId,
      action
    );
    if (!sendResult.success) {
      // No engine work is in flight: drop the badge so the row reflects the
      // graceful STOPPING recovery path (reconciliation re-issues BOT_STOP).
      await this.repository.updateStatus(botId, nextState);
      await this.repository.recordLifecycleEvent(botId, {
        eventType: "EMERGENCY_STOP_FAILED",
        fromState: nextState,
        toState: nextState,
        correlationId: sendResult.correlationId ?? null,
        messageId: sendResult.messageId ?? null,
        metadata: { action, reason: sendResult.error ?? "unknown" },
      });
      const error = new Error(
        "Failed to deliver emergency stop command to engine"
      );
      (error as Error & { statusCode?: number }).statusCode = 503;
      throw error;
    }

    await this.repository.recordLifecycleEvent(botId, {
      eventType: "EMERGENCY_STOP_COMMAND_SENT",
      fromState: nextState,
      toState: nextState,
      correlationId: sendResult.correlationId ?? null,
      messageId: sendResult.messageId ?? null,
      metadata: { action },
    });

    // Strategy badge (Phase 2, 022 shim-drop): the session's runs stop with
    // this bot — badge follows the runs.
    await syncSessionStrategiesActive(this.repository, botId, false);

    logger.warn("Emergency stop dispatched", {
      botId,
      action,
      fromState,
      toState: nextState,
      correlationId: sendResult.correlationId,
    });

    return {
      botId,
      desiredState: "STOPPED",
      actualState: nextState,
      correlationId: sendResult.correlationId,
    };
  }

  // ===========================================
  // ENGINE EVENTS & SUPERVISION (delegated)
  // ===========================================

  /** Process one event from the engine (see BotEventProcessor). */
  handleEngineEvent(event: BotEvent): Promise<void> {
    return this.eventProcessor.handleEngineEvent(event);
  }

  /** Timeout supervision sweep (see BotEventProcessor). */
  sweepTimedOutCommands(): Promise<number> {
    return this.eventProcessor.sweepTimedOutCommands();
  }

  /** Mark an offline engine's RUNNING bots as UNKNOWN (see BotEventProcessor). */
  markBotsUnknownForEngine(engineId: string): Promise<number> {
    return this.eventProcessor.markBotsUnknownForEngine(engineId);
  }

  /** Reconcile a heartbeat's runtime inventory against backend state. */
  reconcileHeartbeatInventory(
    engineId: string,
    activeBotIds: string[]
  ): Promise<{ unlisted: number; drift: number; stopReissued: number }> {
    return this.eventProcessor.reconcileHeartbeatInventory(
      engineId,
      activeBotIds
    );
  }

  // ===========================================
  // LIFECYCLE RECONCILIATION (authoritative repairs)
  // ===========================================

  /**
   * Re-send a BOT_STOP command for a bot whose desired state is STOPPED but
   * whose engine still reports an active lifecycle. This is the ONLY
   * automatic-repair path for stop drift; the command is tracked PENDING so
   * the timeout sweeper continues to supervise it.
   *
   * Returns the dispatch result so the reconciler can bound retry attempts.
   */
  async reissueStopForReconciliation(
    botId: string,
    reason: string
  ): Promise<BotLifecycleResult> {
    const bot = await this.repository.findBot(botId);
    if (!bot) {
      const error = new Error("Bot not found");
      (error as Error & { statusCode?: number }).statusCode = 404;
      throw error;
    }

    if (bot.desired_state !== "STOPPED") {
      throw new Error(
        `Refusing reconcile stop-reissue: desired_state is ${bot.desired_state}`
      );
    }
    if (
      bot.actual_state === "STOPPED" ||
      bot.actual_state === "ERROR" ||
      bot.actual_state === "UNKNOWN"
    ) {
      throw new Error(
        `Refusing reconcile stop-reissue: actual_state is ${bot.actual_state}`
      );
    }

    const sendResult = await this.dispatcher.sendStopCommand(botId);
    await this.repository.recordLifecycleEvent(botId, {
      eventType: sendResult.success
        ? "RECONCILE_STOP_REISSUED"
        : "RECONCILE_STOP_REISSUE_FAILED",
      fromState: bot.actual_state,
      toState: bot.actual_state,
      correlationId: sendResult.correlationId ?? null,
      messageId: sendResult.messageId ?? null,
      metadata: { reason, dispatchError: sendResult.error ?? null },
    });

    if (!sendResult.success) {
      throw new Error(
        `Reconcile stop-reissue dispatch failed: ${sendResult.error ?? "unknown"}`
      );
    }

    // Surface the reconciliation to the frontend without a fake transition.
    this.notifier.emitStateChanged(
      botId,
      bot.user_id,
      bot.actual_state,
      bot.actual_state,
      sendResult.correlationId ?? ""
    );

    return {
      botId,
      desiredState: "STOPPED",
      actualState: bot.actual_state,
      correlationId: sendResult.correlationId,
    };
  }

  /**
   * L24 repair: stop the engine-side runner of a bot the authority has already
   * declared terminal (ERROR/STOPPED/UNKNOWN) but which a healthy engine still
   * reports as active.
   *
   * A command timeout is backend bookkeeping only. Without this repair a
   * timed-out BOT_START left the engine placing and filling orders for a bot
   * the backend had marked ERROR - exposure that ended only on a manual stop.
   * The stop goes through the normal tracked dispatch path
   * (record-before-publish) so it is supervised like any other command, and is
   * bounded per bot per hour so an unreachable engine cannot be spammed.
   *
   * Best-effort by contract: it is called from supervision sweeps, so it never
   * throws and returns true only when a stop was actually dispatched.
   */
  async stopEngineRunnerForTerminalBot(
    botId: string,
    reason: string
  ): Promise<boolean> {
    try {
      const bot = await this.repository.findBot(botId);
      if (!bot) {
        logger.warn("Terminal-stop repair skipped: unknown bot", {
          botId,
          reason,
        });
        return false;
      }

      // Only repair states where the authority has concluded the bot must not
      // trade. RUNNING/STARTING/STOPPING describe a live lifecycle: there the
      // engine inventory is simply ahead of the backend and must not be
      // second-guessed.
      if (!isTerminalActualState(bot.actual_state)) {
        logger.debug("Terminal-stop repair skipped: bot is mid-lifecycle", {
          botId,
          actualState: bot.actual_state,
          reason,
        });
        return false;
      }

      if (!bot.engine_id) {
        logger.warn("Terminal-stop repair skipped: bot has no engine binding", {
          botId,
          actualState: bot.actual_state,
          reason,
        });
        return false;
      }

      const reissues = await this.repository.countRecentStopReissues(botId);
      if (reissues >= MAX_STOP_REISSUES_PER_HOUR) {
        logger.error(
          "Terminal-stop repair budget exhausted - engine may still be trading",
          undefined,
          {
            botId,
            actualState: bot.actual_state,
            engineId: bot.engine_id,
            reissuesLastHour: reissues,
            reason,
          }
        );
        return false;
      }

      const sendResult = await this.dispatcher.sendStopCommand(botId);
      await this.repository.recordLifecycleEvent(botId, {
        eventType: sendResult.success
          ? "RECONCILE_STOP_REISSUED"
          : "RECONCILE_STOP_REISSUE_FAILED",
        fromState: bot.actual_state,
        toState: bot.actual_state,
        correlationId: sendResult.correlationId ?? null,
        messageId: sendResult.messageId ?? null,
        metadata: {
          reason,
          source: "terminal-state-drift",
          dispatchError: sendResult.error ?? null,
        },
      });

      if (!sendResult.success) {
        logger.error(
          "Terminal-stop repair dispatch failed - engine may still be trading",
          undefined,
          {
            botId,
            actualState: bot.actual_state,
            engineId: bot.engine_id,
            error: sendResult.error,
            reason,
          }
        );
        return false;
      }

      logger.error(
        "Terminal-stop repair dispatched: engine must tear down a terminal bot",
        undefined,
        {
          botId,
          actualState: bot.actual_state,
          engineId: bot.engine_id,
          correlationId: sendResult.correlationId,
          reason,
        }
      );
      return true;
    } catch (error) {
      logger.error("Terminal-stop repair failed", undefined, {
        botId,
        reason,
        error: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  }

  /**
   * Degrade a transitional bot whose actual state can no longer be confirmed
   * (no PENDING command, no recent state change) to UNKNOWN via a
   * compare-and-set transition. UNKNOWN tells the user/reconciliation that
   * the engine state is unverified, without fabricating a terminal state.
   */
  async reconcileStuckTransitionToUnknown(
    botId: string,
    reason: string
  ): Promise<boolean> {
    const bot = await this.repository.findBot(botId);
    if (!bot) {
      return false;
    }
    if (bot.actual_state !== "STARTING" && bot.actual_state !== "STOPPING") {
      return false;
    }

    const persisted = await this.repository.persistTransition(
      botId,
      {
        desiredState: bot.desired_state,
        actualState: "UNKNOWN",
        errorCode: "RECONCILE_STATE_UNCONFIRMED",
        errorMessage: `Lifecycle reconciliation could not confirm ${bot.actual_state} state (${reason})`,
      },
      bot.actual_state
    );

    if (persisted) {
      await this.repository.recordLifecycleEvent(botId, {
        eventType: "RECONCILE_MARKED_UNKNOWN",
        fromState: bot.actual_state,
        toState: "UNKNOWN",
        correlationId: null,
        messageId: null,
        metadata: { reason },
      });
      this.notifier.emitStateChanged(
        botId,
        bot.user_id,
        bot.actual_state,
        "UNKNOWN",
        `reconcile-${reason}`
      );
    }

    return persisted;
  }

  /**
   * Audit-only marker: desired RUNNING but engine state is unconfirmed. No
   * auto-start is performed — recovery is the operator's explicit call
   * (`POST /management/resume`).
   *
   * P0-3: returns `true` only when a NEW marker row was written. The
   * reconciler runs every ~60 s, and recording unconditionally buried the audit
   * trail under duplicates: 794 `RECONCILE_NEEDS_USER_ACTION` rows against 24
   * `STATE_CHANGED` in this database, 725 of them for a single bot. An identical
   * marker already sitting at the tail of the trail means the episode is already
   * recorded, so we skip. Any real transition becomes the new tail, so a bot that
   * parks again later is still marked.
   */
  async recordReconcileNeedsUserAction(
    botId: string,
    reason: string
  ): Promise<boolean> {
    const bot = await this.repository.findBot(botId);
    if (!bot) {
      return false;
    }

    const latest = await this.repository.findLatestLifecycleEvent(botId);
    if (
      latest?.event_type === "RECONCILE_NEEDS_USER_ACTION" &&
      latest.from_state === bot.actual_state &&
      latest.metadata?.reason === reason
    ) {
      return false;
    }

    await this.repository.recordLifecycleEvent(botId, {
      eventType: "RECONCILE_NEEDS_USER_ACTION",
      fromState: bot.actual_state,
      toState: bot.actual_state,
      correlationId: null,
      messageId: null,
      metadata: { reason, desiredState: bot.desired_state },
    });
    return true;
  }

  // ===========================================
  // HELPERS
  // ===========================================

  private async getOwnedBot(botId: string, userId: string): Promise<BotRow> {
    const bot = await this.repository.findBot(botId);
    if (!bot || bot.user_id !== userId) {
      const error = new Error("Bot not found");
      (error as Error & { statusCode?: number }).statusCode = 404;
      throw error;
    }
    return bot;
  }
}

// ===========================================
// SINGLETON
// ===========================================

// Singleton instance
export const botLifecycleService = new BotLifecycleService(
  engineProtocolService
);
