/**
 * ===========================================
 * 🚀 TRADE BOT BACKEND APPLICATION
 * ===========================================
 *
 * Main application entry point for the Trade Bot platform.
 * Handles HTTP API routes, WebSocket connections, and system orchestration.
 *
 * Architecture:
 * - Express.js REST API server
 * - Socket.IO WebSocket server for real-time updates
 * - PostgreSQL database with Redis caching
 * - JWT authentication with CSRF protection
 * - Bot engine management and monitoring
 *
 * Security Model:
 * - Browser routes: JWT + CSRF protection
 * - Engine routes: API key authentication
 * - WebSocket: JWT authentication required
 *
 * @format
 */

import "dotenv/config";
// 📦 Express.js core dependencies - used by ExpressConfig service
// These imports are required by the centralized Express configuration
import _express from "express";
import _cors from "cors";
import _helmet from "helmet";
import _rateLimit from "express-rate-limit";
import _cookieParser from "cookie-parser";
import { createServer } from "http";
import { Server } from "socket.io";

// ===========================================
// 📋 TABLE OF CONTENTS
// ===========================================
// 1. Environment Setup & Validation
// 2. Module Imports & Dependencies
// 3. Database & Redis Initialization
// 4. Client Connection Tracking
// 5. Express Application Setup
// 6. Security & Authentication Middleware
// 7. Route Registration
// 8. WebSocket Server Configuration
// 9. Server Lifecycle Management
// 10. Graceful Shutdown Handling
// ===========================================

// ===========================================
// 🔧 1. ENVIRONMENT SETUP & VALIDATION
// ===========================================
// Validates required environment variables and secrets
// Ensures production security requirements are met
// ===========================================

// Import logger first before any other code
import { contextLogger as logger } from "./core/logging";
import { BotEvent } from "@trade-bot/shared";
import { LedgerIntegrityAlertRepository } from "./infrastructure/adapters/repositories/ledger-integrity-alert-repository.adapter";
import {
  engineProtocolService,
  setEngineProtocolRedisDeps,
} from "./core/bots/engine-protocol.service";
import { RedisConnectionManager } from "./infrastructure/cache/redis/connection-manager";
import { RedisStreamOperations } from "./infrastructure/cache/redis/streams";
import { botLifecycleService } from "./core/bots/bot-lifecycle.service";
import { lifecycleReconciliationService } from "./core/bots/lifecycle-reconciliation.service";
import { setStrategyBadgeWriter } from "./core/bots/lifecycle/strategy-active-sync";
import { BotLifecycleRepositoryAdapter } from "./infrastructure/adapters/repositories/bot-lifecycle-repository.adapter";
import { exchangeAccountRepositoryAdapter } from "./infrastructure/adapters/repositories/exchange-account-repository.adapter";
import { walletRepositoryAdapter } from "./infrastructure/adapters/repositories/wallet-repository.adapter";
import { signatureVerificationServiceAdapter } from "./infrastructure/adapters/security/signature-verification.adapter";
import { setWalletProofDeps } from "./core/wallet/wallet-proof.service";
import { assertServiceFactoryWired } from "./core/service-factory";
import { setServiceFactoryDeps } from "./core/service-factory.ports";
import { strategyRepositoryAdapter } from "./infrastructure/adapters/repositories/strategy-repository.adapter";
import { TradeLedgerRepositoryAdapter } from "./infrastructure/adapters/repositories/trade-ledger-repository.adapter";
import { EngineRegistryRepositoryAdapter } from "./infrastructure/adapters/repositories/engine-registry-repository.adapter";
import { venueSymbolCatalog } from "./infrastructure/external/venue-symbols";
import { createSessionCapProvider } from "./infrastructure/external/exchange-accounts/session-cap.provider";
import { createGridAdmissionService } from "./infrastructure/external/admission/grid-admission.factory";
import { commandTimeoutSweeper } from "./core/bots/command-timeout.sweeper";
import { engineRegistryService } from "./core/bots/engine-registry.service";
import { tradeLedgerService } from "./core/strategies/trade-ledger.service";
// L8: no boot-wide `setRequestContext` — the old ambient store leaked its
// correlationId/startTime into every background logger (Redis consumer,
// DB pool, password-pool health ticks) and made `operationDuration` measure
// time-since-boot. Background subsystems run in their own stable scopes via
// `runWithBackgroundContext` instead.
import { runWithBackgroundContext } from "./shared/utils/context";

// Application start time for uptime tracking
const START_TIME = Date.now();

// Environment validation module
export const REQUIRED_ENV_VARS = [
  "DB_HOST",
  "DB_PORT",
  "DB_NAME",
  "DB_USER",
  "DB_PASSWORD", // PostgreSQL
  "REDIS_URL", // Redis cache
  "JWT_SECRET",
  "JWT_REFRESH_SECRET", // Authentication
  "ENCRYPTION_MASTER_KEY", // Data encryption
  "NODE_ENV", // Runtime environment
  "KODIAK_API_URL",
  "KODIAK_WS_URL", // External APIs
  "FRONTEND_URL", // CORS configuration
];

/**
 * Validates all required environment variables are present
 * Performs security checks for production deployments
 */
export function validateEnvironment(): void {
  const missing = REQUIRED_ENV_VARS.filter(key => !process.env[key]);

  if (missing.length > 0) {
    logger.warn("❌ Missing required environment variables");
    missing.forEach(key => logger.error(`   - ${key}`));
    logger.warn("💡 Create .env file from .env.example template");
    throw new Error("Missing required environment variables");
  }

  // 🔐 Validate secret strength in production
  if (process.env.NODE_ENV === "production") {
    const secrets = [
      "JWT_SECRET",
      "JWT_REFRESH_SECRET",
      "ENCRYPTION_MASTER_KEY",
    ];
    secrets.forEach(key => {
      const value = process.env[key];
      if (!value) {
        logger.warn(`🔴 SECURITY: ${key} is missing in production environment`);
        throw new Error(`Missing required secret: ${key}`);
      }
      if (value.length < 32) {
        logger.warn(
          `🔴 SECURITY: ${key} must be at least 32 characters in production. Current length: ${value.length}`
        );
        throw new Error(`Insufficient secret length for ${key}`);
      }
    });
  }

  logger.info("✅ Environment validation passed");
}

validateEnvironment();

// ===========================================
// 📦 2. MODULE IMPORTS & DEPENDENCIES
// ===========================================
// Core services and configuration modules
// ===========================================

// � Server Configuration Services
import { ExpressConfig } from "./server/express-config";
import { RouteConfig } from "./server/route-config";
import { MiddlewareConfig } from "./server/middleware-config";

// 🔄 Infrastructure Services
import { redisService } from "./infrastructure";

// 🏭 Dependency Injection Container
import { diContainer } from "./infrastructure/dependency-injection.container";

// 🤖 Bot Reconciliation Worker (legacy) - SUPERSEDED by lifecycle reconciliation
// The legacy worker was removed: its SQL predates desired/actual lifecycle
// state and its only external-call paths were placeholders. Reconciliation is
// handled by lifecycleReconciliationService (imported at the top with the
// other lifecycle wiring).

// ===========================================
// 🗄️ 3. DATABASE & REDIS INITIALIZATION
// ===========================================
// Critical infrastructure setup - must succeed before routes
// Handles connection pooling and caching layer initialization
// ===========================================

// ✅ Initialize database pool first (before routes)
import {
  initializePool,
  closePool,
  startPoolMetrics,
  stopPoolMetrics,
} from "./database/pool";
import { ensurePasswordWorkerPool } from "./workers/password-worker";
import { flushLogs } from "./core/logging/logger.service";

// Initialize PostgreSQL connection pool inside the stable db-pool scope (L8)
try {
  runWithBackgroundContext("db-pool", () => {
    initializePool();
    startPoolMetrics();
  });
  logger.info("✅ PostgreSQL connection pool initialized");
} catch (error) {
  logger.error(
    "❌ Failed to initialize database pool",
    error instanceof Error ? error : new Error(String(error))
  );
  throw new Error("Database pool initialization failed");
}

// Eagerly construct the password worker pool inside its own stable scope
// (L9) so the health-check interval and worker listeners never inherit the
// first login/register request's context.
if (process.env.NODE_ENV !== "test" && !process.env.JEST_WORKER_ID) {
  try {
    ensurePasswordWorkerPool();
    logger.info("✅ Password worker pool warmed up");
  } catch (error) {
    logger.error(
      "❌ Failed to warm up password worker pool",
      error instanceof Error ? error : new Error(String(error))
    );
  }
}

// Connect to Redis on startup (now imported from infrastructure)
runWithBackgroundContext("redis", () => {
  redisService.connect().catch((error: unknown) => {
    logger.error(
      "❌ Failed to connect to Redis",
      error instanceof Error ? error : new Error(String(error))
    );
    // The application stays online without Redis. Endpoints that require the
    // trading control plane (bot start/stop) return 503 via redisService.isHealthy()
    // rather than silently dispatching a command that cannot reach the engine.
  });
});

// Initialize dependency injection container once. startServer awaits this
// exact promise before wiring core dependencies or opening the listening socket.
const diInitPromise = diContainer.initialize();
diInitPromise.catch(error => {
  logger.error(
    "❌ Failed to initialize dependency injection container",
    error instanceof Error ? error : new Error(String(error))
  );
});

// ===========================================
// 📊 4. CLIENT CONNECTION TRACKING (REMOVED)
// ===========================================
// The previous in-process client/activity tracking (`_updateClientCount`,
// `_trackApiActivity`, `activeClients`) was dead code: nothing called it, and
// the Redis `active_clients` key it wrote was consumed by no dashboards.
// WebSocket/API activity is now surfaced by the monitoring/health services.
// ===========================================

// ===========================================
// 🚀 5. EXPRESS APPLICATION & SERVER SETUP
// ===========================================
// Configures Express.js application and Socket.IO server
// Uses centralized configuration services for clean setup
// ===========================================

// Create Express application with full configuration
const app = ExpressConfig.createApp({
  enableCors: true,
  corsOptions: {
    allowedOrigins: [
      process.env.FRONTEND_URL,
      process.env.CORS_ORIGIN,
      "http://localhost:3000",
      "http://localhost:5173",
    ].filter((origin): origin is string => Boolean(origin)),
    credentials: true,
  },
  enableSecurity: true,
  trustProxy: true,
});

// Create HTTP server for both Express and WebSocket support
const httpServer = createServer(app);

// L10: bound keep-alive so Phase 1 of graceful shutdown never waits ~10 s
// for idle sockets. 5 s keep-alive matches the forced `closeAllConnections`
// bound in `stopServer` below.
httpServer.keepAliveTimeout = 5000;
httpServer.headersTimeout = 60000;

// Initialize Socket.IO with CORS configuration
const io = new Server(httpServer, {
  cors: {
    origin: (origin, callback) => {
      // Allow requests with no origin (like mobile apps or curl requests)
      if (!origin) return callback(null, true);

      // Allow explicitly configured origins
      const allowedOrigins = [
        process.env.FRONTEND_URL,
        process.env.CORS_ORIGIN,
        "http://localhost:3000",
        "http://localhost:5173",
      ].filter(Boolean);

      if (allowedOrigins.includes(origin)) {
        return callback(null, true);
      }

      // For development, allow localhost and local network access
      if (process.env.NODE_ENV === "development") {
        const devOrigins = [
          "http://localhost:3000",
          "http://localhost:5173",
          "http://127.0.0.1:3000",
          "http://127.0.0.1:5173",
          "https://rewireapp.ddns.net",
        ];
        if (devOrigins.includes(origin)) {
          return callback(null, true);
        }

        // Allow local network access (192.168.x.x, 10.x.x.x, 172.16-31.x.x)
        const networkRegex =
          /^(https?:\/\/)(192\.168\.|10\.|172\.(1[6-9]|2[0-9]|3[0-1])\.)[\d]+\.[\d]+(:[\d]+)?$/;
        if (networkRegex.test(origin)) {
          return callback(null, true);
        }
      }

      return callback(new Error("CORS policy violation"));
    },
    methods: ["GET", "POST"],
    credentials: true,
  },
  // Fix for socket.io protocol error: "Cannot read properties of undefined (reading 'protocol')"
  allowEIO3: true, // Allow compatibility with Socket.IO v3 clients
  transports: ["polling"], // Disable WebSocket upgrade to prevent protocol errors
  path: "/socket.io/", // Match nginx proxy path
});

// Socket.IO runs in single-server mode. The Redis Streams adapter is NOT
// configured because it is incompatible with the polling transport used here
// (the cluster adapter writes via WebSocket methods that don't exist on
// polling sockets, causing "socket.client.writeToEngine is not a function").
// Re-enable the adapter only if moving to a multi-server deployment that uses
// the WebSocket transport.
logger.info(
  "Socket.IO running in single server mode (Redis Streams adapter disabled)"
);

// Add global error handler for Socket.IO server
// L8: engine-socket callbacks run in the stable `websocket` background scope
// so they never inherit a request ambient correlation id.
io.engine.on(
  "connection_error",
  (err: Error & { context?: unknown; code?: string | number }) => {
    runWithBackgroundContext("websocket", () => {
      logger.warn("Socket.IO connection error", {
        message: err.message,
        context: err.context,
        code: err.code,
      });
    });
  }
);

io.engine.on(
  "connection",
  (socket: {
    id: string;
    on: (event: string, callback: (err: Error) => void) => void;
  }) => {
    socket.on("error", (err: Error) => {
      runWithBackgroundContext("websocket", () => {
        logger.warn("Socket.IO engine socket error", {
          socketId: socket.id,
          error: err.message,
        });
      });
    });
  }
);

// Add global error handler for Socket.IO server
io.on("error", (error: Error) => {
  runWithBackgroundContext("websocket", () => {
    logger.warn("Socket.IO server error", {
      message: error.message,
      stack: error.stack,
    });
  });
});

// Make io available to routes

// Make io available to routes
app.set("io", io);

// ===========================================
// 🛡️ 6. MIDDLEWARE CONFIGURATION
// ===========================================
// Configures security middleware, CSRF protection, and rate limiting
// Uses centralized middleware configuration service
// ===========================================

MiddlewareConfig.configure(app, {
  enableCsrf: true,
  enableRateLimiting: true,
  enableActivityTracking: true,
});

// ===========================================
// 🛤️ 7. ROUTE REGISTRATION
// ===========================================
// Mounts all API route handlers using centralized route configuration
// Routes are organized by functional domain for clarity
// ===========================================

// Register routes synchronously at module load (RouteConfig.register is
// sync — L3). ExpressConfig.createApp already ran context + HTTP logging
// first, so every router below is covered. Error middleware comes AFTER
// the routes so route errors reach it through the normal Express chain.
RouteConfig.register(app, {
  enableApiRoutes: true,
  enableHealthRoutes: true,
  io, // Pass Socket.IO server for routes that need it
});

// L3: fail fast if the boot order ever regresses (logging after routers).
MiddlewareConfig.assertBootOrder(app);

import { handleErrors } from "./interfaces/middleware/error-handler.middleware";

app.use(handleErrors);

// ===========================================
// 🌐 8. WEBSOCKET SERVICE INITIALIZATION
// ===========================================
// Initialize the extracted WebSocket service for real-time communication
// Handles authentication, subscriptions, and market data streaming
// ===========================================

// 📡 Real-time Services
import { WebSocketService } from "./infrastructure/messaging";

//webSocketService.initialize(io);

// ===========================================
// ⚙️ 9. SERVER LIFECYCLE MANAGEMENT
// ===========================================
// Exports server control functions instead of automatically starting
// Allows for explicit server start/stop in tests and applications
// ===========================================

const PORT = process.env.PORT || 3000;

/**
 * Starts the HTTP and WebSocket server
 * @returns A promise that resolves when the server is ready
 */
/**
 * Initialize the application's core ports after infrastructure services are
 * ready. Exported so integration tests that exercise `app` without opening a
 * listening socket can use the same composition path as production startup.
 */
export const initializeCoreDependencies = async (): Promise<void> => {
  // DI initialization must finish successfully before any core dependency is wired.
  await diInitPromise;

  // X4 wallet-proof gate (review P3 persistence + Arch-2 infra): core consumes
  // ports; the adapters are wired here, BEFORE the server listens, so a
  // request can never observe an unwired proof gate (fail-fast throw).
  setWalletProofDeps({
    listWallets: userId => walletRepositoryAdapter.listWallets(userId),
    getAccountMeta: (exchangeAccountId, userId) =>
      exchangeAccountRepositoryAdapter.getAccountMeta(
        exchangeAccountId,
        userId
      ),
    challengeStore: redisService,
    signatureVerifier: signatureVerificationServiceAdapter,
  });

  // The infrastructure container is the sole composition owner. Capture its
  // prebuilt service instances before listen so request handlers never observe
  // an unwired ServiceFactory.
  setServiceFactoryDeps({
    authService: diContainer.authService,
    balanceService: diContainer.balanceService,
    positionService: diContainer.positionService,
    roleManagementService: diContainer.roleManagementService,
    roleQualificationService: diContainer.roleQualificationService,
    walletQualificationService: diContainer.walletQualificationService,
    userProfileService: diContainer.userProfileService,
    exchangeAccountService: diContainer.exchangeAccountService,
    botManagementService: diContainer.botManagementService,
    strategyService: diContainer.strategyService,
    marketService: diContainer.marketService,
    positionValidatorService: diContainer.positionValidatorService,
    positionSyncService: diContainer.positionSyncService,
    healthService: diContainer.healthService,
    engineManager: diContainer.engineManager,
  });
  assertServiceFactoryWired();
};

export const startServer = async (): Promise<typeof httpServer> => {
  await initializeCoreDependencies();

  return new Promise(resolve => {
    httpServer.listen(PORT, () => {
      logger.info(`🚀 Server running on port ${PORT}`);

      logger.info("🌐 WebSocket server ready");
      logger.info(`🏭 Environment: ${process.env.NODE_ENV || "development"}`);

      // 🩺 LIFECYCLE PERSISTENCE WIRING (review P1, dependency inversion):
      // core consumes ports; the PostgreSQL adapters are wired here, BEFORE
      // any lifecycle consumer (reconciler, sweeper, engine protocol) runs.
      // Unwired ports fail fast — they can never no-op a lifecycle write.
      const lifecycleRepository = new BotLifecycleRepositoryAdapter();
      botLifecycleService.setLifecycleRepository(lifecycleRepository);
      botLifecycleService.setExchangeAccountLookup(
        exchangeAccountRepositoryAdapter
      );
      botLifecycleService.setVenueSymbolCatalog(venueSymbolCatalog);
      lifecycleReconciliationService.setLifecycleRepository(
        lifecycleRepository
      );
      setStrategyBadgeWriter(strategyRepositoryAdapter);

      // ✅ START LIFECYCLE RECONCILIATION (after DB, engine protocol,
      // command-timeout sweeper and engine registry supervision are up).
      // Repairs desired/actual state drift through BotLifecycleService only.
      lifecycleReconciliationService.start();

      // Initialize WebSocket service with Socket.IO server
      const webSocketService = new WebSocketService(
        diContainer.authService,
        logger
      );
      webSocketService.initialize(io);
      logger.info("📡 WebSocket service initialized");

      // ✅ START ENGINE PROTOCOL LISTENER (Redis Streams control plane)
      // Consumes engine events and drives bot lifecycle persistence.
      botLifecycleService.setSocketServer(io);
      // ENGINE_REGISTER / ENGINE_HEARTBEAT go to the engine registry
      // (liveness supervision + authoritative engine identity).
      botLifecycleService.setEngineLifecycleHandler(event =>
        engineRegistryService.handleEngineEvent(event)
      );
      // Fail-closed authority: runtime events must come from the
      // registered engine process with a current epoch.
      botLifecycleService.setAuthorityChecker((engineId, epoch) =>
        engineRegistryService.isEngineAuthoritative(engineId, epoch)
      );
      // Durable financial-state ingest (Phase 4): ORDER_INTENT /
      // TRADE_EXECUTED / POSITION_UPDATED / PERFORMANCE_SNAPSHOT →
      // idempotent ledger writes (trade-ledger.service).
      tradeLedgerService.setTradeLedgerRepository(
        new TradeLedgerRepositoryAdapter()
      );
      engineRegistryService.setEngineRegistryRepository(
        new EngineRegistryRepositoryAdapter()
      );
      engineRegistryService.setUnknownMarker(engineId =>
        botLifecycleService.markBotsUnknownForEngine(engineId)
      );
      engineRegistryService.setInventoryReconciler((engineId, activeBotIds) =>
        botLifecycleService.reconcileHeartbeatInventory(engineId, activeBotIds)
      );
      botLifecycleService.setTradeLedgerHandler(event =>
        tradeLedgerService.handle(event)
      );
      // F1 notional admission: wire the account-scoped, fail-closed admission
      // snapshot provider so create / attach / start bound residual capacity —
      // `existingExposure + pendingRunNotional + incoming ≤ account cap`.
      // Unwired → the gate fails closed (503), never admits an unbounded notional.
      botLifecycleService.setSessionCapProvider(createSessionCapProvider());
      // Two-phase admission is mandatory for prepared grids. Keep this wired
      // before the engine event consumer starts so estimate waiters exist
      // before BOT_START can be published.
      botLifecycleService.setGridAdmissionService(createGridAdmissionService());
      logger.info("Two-phase grid admission service wired");
      // Wire the engine-protocol Redis ports (concrete adapters live in
      // infrastructure; core only sees the ports). A dedicated connection
      // manager + bound stream ops preserve the prior behavior. Must run
      // BEFORE engineProtocolService.start() so the fail-fast accessors
      // resolve (Arch-2).
      const engineProtocolConnectionManager = new RedisConnectionManager();

      // Persist the alert independently of bot lifecycle rows. UNKNOWN_BOT events
      // cannot satisfy bot_lifecycle_events.bot_id's FK, so the durable alert table
      // intentionally accepts an unrecognized bot ID and deduplicates atomically.
      const integrityAlertRepo = new LedgerIntegrityAlertRepository();
      const ledgerLifecycleRepo = new BotLifecycleRepositoryAdapter();
      const integrityAlertHandler = async (
        event: BotEvent,
        deliveries: number
      ): Promise<void> => {
        const rawBotId = (event.payload as { botId?: unknown })?.botId;
        const botId =
          typeof rawBotId === "string" && rawBotId.trim()
            ? rawBotId.trim()
            : "<missing-bot-id>";

        // Persistence errors propagate to EngineProtocolService, which logs the
        // failure and leaves the financial event pending. Never ACK because the
        // alert write failed.
        const firstAlert = await integrityAlertRepo.record({
          botId,
          eventType: event.type,
          messageId: event.messageId,
          correlationId: event.correlationId,
          deliveries,
          reason: "financial-event-poison-threshold",
        });

        // Preserve the existing per-bot audit/UI trail when this is a valid UUID.
        // This secondary audit write is best-effort; the independent alert row is
        // already durable and is not lost if the bot row is absent.
        if (
          firstAlert &&
          /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
            botId
          )
        ) {
          await ledgerLifecycleRepo.recordLifecycleEvent(botId, {
            eventType: "LEDGER_INTEGRITY_ALERT",
            fromState: null,
            toState: null,
            correlationId: event.correlationId,
            messageId: event.messageId,
            metadata: {
              eventType: event.type,
              deliveries,
              reason: "financial-event-poison-threshold",
            },
          });
        }
      };

      setEngineProtocolRedisDeps({
        connectionManager: engineProtocolConnectionManager,
        streamOperations: new RedisStreamOperations(
          engineProtocolConnectionManager
        ),
        integrityAlertHandler,
      });
      engineProtocolService
        .start(event => botLifecycleService.handleEngineEvent(event))
        .then(() => logger.info("🔌 Engine protocol listener started"))
        .catch((error: unknown) => {
          logger.error(
            "Failed to start engine protocol listener",
            error instanceof Error ? error : new Error(String(error))
          );
        });

      // ✅ START COMMAND TIMEOUT SWEEPER (lifecycle supervision)
      // Transitions bots to ERROR when the engine never confirms a command.
      commandTimeoutSweeper.start();

      // ✅ START ENGINE REGISTRY SUPERVISION (heartbeat liveness)
      // Marks engines OFFLINE after a heartbeat timeout and their
      // RUNNING bots to UNKNOWN (actual state untrusted).
      engineRegistryService.start();

      // Note: connectToOrderly requires a user accountId (only available for REGISTERED/VERIFIED).
      // It is triggered in websocket.service.ts when a REGISTERED/VERIFIED user connects.

      // 🚫 DEFERRED: Bot status service - only initialize when VERIFIED users with bots connect
      // botStatusService.initializeBackgroundProcesses()
      logger.info(
        "🤖 Bot status service deferred - initializes only for VERIFIED users with active bots"
      );

      // 🚫 TEMPORARILY DISABLED: Worker shutdown handlers
      // Dynamic import causing issues with ts-node-dev ES modules
      // Will re-enable once core functionality is stable
      logger.info(
        "Worker shutdown handlers temporarily disabled for stability",
        {
          reason: "Dynamic ES module import issues with ts-node-dev",
          status: "Core functionality remains fully operational",
        }
      );

      resolve(httpServer);
    });
  });
};

/**
 * Stops the HTTP and WebSocket server gracefully (L10).
 *
 * `httpServer.close()` alone waits indefinitely for keep-alive connections
 * (the ~9.7 s Phase 1 in the flow-test logs). We close idle connections
 * immediately, force-close the remainder after 5 s, and bound the whole
 * stop so shutdown can never hang here.
 * @returns A promise that resolves when the server is stopped
 */
export const stopServer = (): Promise<void> => {
  return new Promise(resolve => {
    // Check if server is actually running before trying to close
    // This prevents errors in test environments where server might not have been started
    let idleTimer: NodeJS.Timeout | undefined;
    let forceTimer: NodeJS.Timeout | undefined;
    let settled = false;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      if (forceTimer) clearTimeout(forceTimer);
      if (idleTimer) clearTimeout(idleTimer);
      logger.info("HTTP server closed - no longer accepting connections");
      resolve();
    };

    try {
      // Idle keep-alive sockets stop `close()` from ever resolving — drop
      // them immediately (Node ≥18.2), then force-close whatever is left.
      const closeIdle = (
        httpServer as unknown as { closeIdleConnections?: () => void }
      ).closeIdleConnections?.bind(httpServer);
      const closeAll = (
        httpServer as unknown as { closeAllConnections?: () => void }
      ).closeAllConnections?.bind(httpServer);
      closeIdle?.();
      idleTimer = setTimeout(() => closeAll?.(), 5000);
      forceTimer = setTimeout(() => {
        logger.warn("HTTP server close timed out - forcing shutdown", {
          timeoutMs: 10000,
        });
        closeAll?.();
        finish();
      }, 10000);
      // In test/mock environments, this check may fail, so we'll try to close directly
      // with error handling
      httpServer.close((err?: Error) => {
        if (err) {
          // If error is about server not running, just resolve
          if (err.message && err.message.includes("Server is not running")) {
            finish();
          } else {
            logger.error("Error closing HTTP server", err);
            finish();
          }
        } else {
          finish();
        }
      });
    } catch {
      // If we get any error during close (including "Server is not running"), resolve
      resolve();
    }
  });
};

// ===========================================
// 🛑 10. GRACEFUL SHUTDOWN HANDLING
// ===========================================
// Implements clean shutdown sequence to prevent data loss
// Closes connections gracefully and logs shutdown progress
// ===========================================

/**
 * Graceful shutdown handler (L10)
 * Ensures all connections are properly closed before exiting, with a
 * per-stop duration on every step so the next slow shutdown is attributable.
 */
let shutdownInProgress = false;

/** Run one shutdown step and log its duration. Never throws. */
async function timedShutdownStep(
  step: string,
  fn: () => void | Promise<unknown>
): Promise<number> {
  const start = Date.now();
  try {
    await fn();
  } catch (error) {
    logger.error(`Error during shutdown step: ${step}`, error as Error);
  }
  const durationMs = Date.now() - start;
  logger.info(`Shutdown step completed: ${step}`, { step, durationMs });
  return durationMs;
}

const gracefulShutdown = async (signal: string): Promise<void> => {
  // Prevent multiple shutdown attempts
  if (shutdownInProgress) {
    logger.warn(`Shutdown already in progress, ignoring ${signal}`, {
      uptime: Math.floor((Date.now() - START_TIME) / 1000),
    });
    return;
  }

  shutdownInProgress = true;
  logger.info(`${signal} received, starting graceful shutdown sequence`, {
    uptime: Math.floor((Date.now() - START_TIME) / 1000),
  });

  const shutdownStart = Date.now();
  let shutdownCompleted = false;

  // Set a maximum shutdown timeout (30 seconds). Best-effort flush before
  // forcing out so the timeout path also leaves a tail in the log file.
  const shutdownTimeout = setTimeout(() => {
    if (!shutdownCompleted) {
      logger.warn(
        "Forced shutdown after timeout - some connections may not be cleanly closed",
        {
          shutdownDuration: Date.now() - shutdownStart,
        }
      );
      void flushLogs().finally(() => {
        // Don't call process.exit() in test environment to avoid test failure
        if (process.env.NODE_ENV === "test") {
          shutdownCompleted = true;
          logger.warn("Graceful shutdown timed out");
          process.exitCode = 1;
        } else {
          logger.warn("Process will exit due to shutdown timeout");
          // eslint-disable-next-line no-process-exit -- process entrypoint: forced exit when the graceful shutdown deadline expires
          process.exit(1); // Force exit after timeout
          //process.exitCode = 1;
        }
      });
    }
  }, 30000);

  try {
    await timedShutdownStep("stop-socketio", async () => {
      await io.close();
      logger.info("Socket.IO server closed");
    });

    // Phase 1: Stop accepting new connections (bounded — see stopServer)
    logger.info("Phase 1: Stopping new connections");
    const phase1Ms = await timedShutdownStep("stop-http", () => stopServer());
    logger.info("Phase 1 complete: HTTP server stopped", {
      phase: 1,
      durationMs: phase1Ms,
    });

    // Stop consuming engine events (leaves in-flight messages for redelivery)
    await timedShutdownStep("stop-engine-listeners", () => {
      lifecycleReconciliationService.stop();
      commandTimeoutSweeper.stop();
      engineRegistryService.stop();
      engineProtocolService.stop();
      logger.info("Engine protocol listener stopped");
    });

    // Phase 2: Close external service connections
    logger.info("Phase 2: Closing external connections");

    // Disconnect Redis
    await timedShutdownStep("disconnect-redis", async () => {
      await redisService.disconnect();
      logger.info("Redis connection closed");
    });

    await timedShutdownStep("stop-db-metrics", () => {
      stopPoolMetrics();
    });

    await timedShutdownStep("shutdown-password-pool", async () => {
      try {
        const { passwordWorkerPool } =
          await import("./workers/password-worker");
        await passwordWorkerPool.shutdown();
        logger.info("Password worker pool shut down");
      } catch (error) {
        // Lazy pool may never have been constructed (e.g. no logins since
        // boot, or test env) — that is fine.
        logger.debug("Password worker pool shutdown skipped", {
          reason: (error as Error).message,
        });
      }
    });

    // Phase 3: Close database connections
    logger.info("Phase 3: Closing database connections");
    await timedShutdownStep("close-db-pool", async () => {
      await closePool();
      logger.info("Database pool closed");
    });

    // Phase 4: Final cleanup
    logger.info("Phase 4: Final cleanup completed");

    const shutdownDuration = Date.now() - shutdownStart;
    logger.info("Graceful shutdown completed successfully", {
      shutdownDurationMs: shutdownDuration,
      shutdownDurationSec: Math.floor(shutdownDuration / 1000),
    });

    shutdownCompleted = true;
    clearTimeout(shutdownTimeout);

    // Flush buffered file logs before exiting (L10) — otherwise the
    // "completed successfully" tail above can be truncated by process.exit.
    await flushLogs();

    // Don't call process.exit() in test environment to avoid test failure
    if (process.env.NODE_ENV !== "test") {
      // eslint-disable-next-line no-process-exit -- process entrypoint: clean exit after successful graceful shutdown
      process.exit(0); // Exit cleanly after successful shutdown
    }
  } catch (error) {
    const err = error instanceof Error ? error : new Error(String(error));
    logger.error(
      "Critical error during graceful shutdown",
      err as unknown as Error,
      {
        shutdownDuration: Date.now() - shutdownStart,
      }
    );
    shutdownCompleted = true;
    clearTimeout(shutdownTimeout);

    // Best-effort flush so the error tail survives the forced exit below.
    await flushLogs();

    // Don't call process.exit() in test environment to avoid test failure
    if (process.env.NODE_ENV === "test") {
      throw error;
    } else {
      // eslint-disable-next-line no-process-exit -- process entrypoint: exit non-zero when graceful shutdown failed
      process.exit(1); // Exit with error code
    }
  }
};

// ✅ Register graceful shutdown handlers
process.on("SIGTERM", () => gracefulShutdown("SIGTERM"));
process.on("SIGINT", () => gracefulShutdown("SIGINT"));

// Handle uncaught exceptions (development safety net)
process.on("uncaughtException", error => {
  // Check if this is the Socket.IO protocol error
  if (
    error instanceof TypeError &&
    error.message.includes(
      "Cannot read properties of undefined (reading 'protocol')"
    )
  ) {
    logger.warn("Socket.IO protocol error caught - ignoring to prevent crash", {
      error: error.message,
      stack: error.stack?.slice(0, 200), // Limit stack trace length
    });
    return; // Don't trigger shutdown for this specific error
  }

  logger.error("Uncaught exception - initiating emergency shutdown", error);
  gracefulShutdown("uncaughtException");
});

// Additional error handling for Socket.IO engine
/*io.engine.on("error", (error: Error) => {
    logger.warn("Socket.IO engine error", {
        message: error.message,
        stack: error.stack,
    });
});*/

// Handle unhandled promise rejections
process.on("unhandledRejection", (reason, _promise) => {
  // Ignore Socket.IO adapter errors that are non-fatal broadcast issues
  if (
    reason instanceof TypeError &&
    (reason.message.includes("writeToEngine is not a function") ||
      reason.message.includes(
        "Cannot read properties of undefined (reading 'protocol')"
      ))
  ) {
    logger.warn(
      "Socket.IO adapter error suppressed (non-fatal broadcast issue)",
      {
        error: reason.message,
      }
    );
    return;
  }
  logger.error(
    "Unhandled promise rejection - initiating emergency shutdown",
    reason instanceof Error ? reason : new Error(String(reason))
  );
  gracefulShutdown("unhandledRejection");
});

// Auto-start server only when directly run (not imported as module)
if (require.main === module) {
  startServer().catch(error => {
    logger.error(
      "Failed to start server",
      error instanceof Error ? error : new Error(String(error))
    );
    // Use process.exitCode instead of process.exit() for cleaner termination
    process.exitCode = 1;
  });
}

export { app, io };
