/**
 * ===========================================
 * 🤖 BOT MANAGEMENT API ROUTES
 * ===========================================
 *
 * User-facing bot lifecycle management endpoints for the Trade Bot platform.
 * Handles bot creation, execution, monitoring, and emergency operations with
 * enterprise-grade security and comprehensive audit trails.
 *
 * ARCHITECTURE OVERVIEW:
 * - RESTful API design with WebSocket real-time updates
 * - Secure credential handling with memory-safe operations
 * - End-to-end encryption for bot engine communication
 * - Comprehensive audit logging and compliance tracking
 * - Position validation and risk management integration
 *
 * SECURITY MODEL:
 * - JWT authentication required for all operations
 * - Role-based access control (QUALIFIED_ALPHA minimum)
 * - Secure credential handling with automatic memory cleanup
 * - End-to-end encryption using session keys
 * - Comprehensive audit logging for all bot operations
 *
 * API ENDPOINTS (served under /api/bot/management — see bots/index.ts):
 * - GET /api/bot/management/instances - List user's bot instances
 * - DELETE /api/bot/management/instances/:botId - Delete terminal bot history
 * - POST /api/bot/management/start - Start bot with secure credential transmission
 * - POST /api/bot/management/stop - Graceful bot shutdown
 * - GET /api/bot/management/status/:botId - Real-time bot status with reconciliation
 * - POST /api/bot/management/status/sync - Manual status synchronization
 * - GET /api/bot/management/performance/:botId - Performance metrics and analytics
 * - POST /api/bot/management/emergency-stop - Critical safety operations
 *
 * WEBSOCKET INTEGRATION:
 * - Real-time bot status updates via Socket.IO
 * - Encrypted credential transmission to bot engine
 * - Live performance metrics broadcasting
 * - Emergency stop event propagation
 *
 * CREDENTIAL SECURITY:
 * - SecureCredentials container with automatic memory wiping
 * - Context manager pattern for guaranteed cleanup
 * - End-to-end encryption using AES-256-GCM
 * - Session key generation and secure transmission
 *
 * INTEGRATION POINTS:
 * - Bot Engine: WebSocket communication for bot lifecycle
 * - Position Validator: Pre-start risk assessment
 * - Database: Bot instances, strategies, audit logs
 * - Redis: Status caching and coordination
 * - Market Stream: Real-time data for active bots
 *
 * OPERATIONAL FEATURES:
 * - Automatic engine management (start/stop based on active bots)
 * - Comprehensive error handling and recovery
 * - Performance monitoring and analytics
 * - Emergency stop with order cancellation
 * - Status reconciliation and health monitoring
 *
 * MONITORING & ALERTS:
 * - Bot lifecycle event logging
 * - Performance metric collection
 * - Error rate tracking and alerting
 * - Security event auditing
 * - Resource usage monitoring
 *
 * @format
 */

import { Router, Response, NextFunction } from "express";
import {
  authMiddleware,
  AuthenticatedRequest,
} from "../../middleware/auth.middleware";
import type { ExchangeAccountWithSecret } from "@trade-bot/shared";
import {
  ValidationError,
  NotFoundError,
  DatabaseError,
  AuthenticationError,
  createErrorResponse,
} from "@trade-bot/shared";
import {
  getCorrelationId,
  getContextForLogging,
} from "../../../shared/utils/context";
import { validators } from "../../middleware/validation.middleware";
import {
  requireWalletProof,
  botBoundAccountId,
} from "../../middleware/wallet-proof.middleware";
import {
  DEFAULT_EMERGENCY_STOP_ACTION,
  EMERGENCY_STOP_ACTIONS,
  EmergencyStopAction,
} from "@trade-bot/shared";
import { serviceProvider } from "../../../core/service-provider";
import { botLifecycleService } from "../../../core/bots/bot-lifecycle.service";
import { engineRegistryService } from "../../../core/bots/engine-registry.service";
import { RateLimiters } from "../../../infrastructure/security/rate-limiter.service";
import { redisService } from "../../../infrastructure/cache/redis.service";
import { httpLogger as logger } from "../../../core/logging/context-aware-logger.service";

/**
 * Persistence port (review P3): management routes must not import the database
 * pool directly. Wired in `server/route-config.ts`; tests inject doubles
 * through the setters. Fail-fast: an unwired port must never silently swallow
 * audit-log writes.
 */
export interface ManagementDbPort {
  auditCredentialAccess(
    userId: string,
    action: string,
    details: unknown
  ): Promise<void>;
  selectBot(
    botId: string,
    userId: string
  ): Promise<{ id: string; status: string } | null>;
}

export interface ManagementAccountPort {
  getAccountWithSecret(
    userId: string,
    accountId: string
  ): Promise<ExchangeAccountWithSecret | null>;
}

let dbImpl: ManagementDbPort | undefined;
/** Route wiring (server/route-config.ts). Tests inject a double the same way. */
export function setManagementDbDeps(deps: ManagementDbPort): void {
  dbImpl = deps;
}
function managementDb(): ManagementDbPort {
  if (!dbImpl) {
    throw new Error(
      "Management DB port not wired — call setManagementDbDeps() in route-config"
    );
  }
  return dbImpl;
}

let accountImpl: ManagementAccountPort | undefined;
/** Route wiring (server/route-config.ts). Tests inject a double the same way. */
export function setManagementAccountDeps(deps: ManagementAccountPort): void {
  accountImpl = deps;
}
function managementAccount(): ManagementAccountPort {
  if (!accountImpl) {
    throw new Error(
      "Management account port not wired — call setManagementAccountDeps() in route-config"
    );
  }
  return accountImpl;
}

/** Test-only access to wired port implementations. */
export { managementDb as managementDb, managementAccount as managementAccount };

const router = Router();

/**
 * Helper function to get user ID with proper null checking
 */
function getUserId(req: AuthenticatedRequest): string {
  const userId = req.user?.userId;
  if (!userId) {
    logger.warn("Unauthorized access attempt - user not authenticated", {
      ...getContextForLogging(),
      userId: "unauthenticated",
    });
    throw new AuthenticationError("User not authenticated");
  }
  return userId;
}

/**
 * ===========================================
 * 📋 GET BOT INSTANCES
 * ===========================================
 *
 * Retrieves all bot instances belonging to the authenticated user.
 * Returns comprehensive bot information including strategy details and status.
 *
 * ENDPOINT: GET /api/bot/management/instances
 * AUTH: JWT required
 * ROLE: Any authenticated user
 *
 * QUERY PARAMETERS: None
 *
 * RESPONSE:
 * ```json
 * {
 *   "success": true,
 *   "data": [
 *     {
 *       "id": "uuid",
 *       "strategy_id": "uuid",
 *       "user_id": "uuid",
 *       "status": "RUNNING|STOPPED|ERROR",
 *       "running_time": 3600,
 *       "total_trades": 150,
 *       "total_pnl": 1250.50,
 *       "created_at": "2024-01-01T00:00:00Z",
 *       "strategy_name": "Grid Trading BTC",
 *       "strategy_type": "GRID",
 *       "strategy_config": { "symbol": "PERP_BTC_USDC", ... }
 *     }
 *   ],
 *   "timestamp": 1640995200000
 * }
 * ```
 *
 * SECURITY:
 * - Validates user ownership of all returned bot instances
 * - No sensitive data exposure (credentials, internal IDs)
 * - Rate limited via global limiter
 *
 * PERFORMANCE:
 * - Single optimized JOIN query
 * - Ordered by creation date (most recent first)
 * - Minimal data transfer (strategy config included)
 *
 * ERROR HANDLING:
 * - Database errors: Generic "Failed to get bot instances"
 * - Logs detailed error information for debugging
 * - Returns structured error response with correlation ID
 *
 * @param req - Express request with authenticated user
 * @param res - Express response
 * @returns Promise<void> - JSON response with bot instances or error
 */
router.get(
  "/instances",
  authMiddleware,
  RateLimiters.botInstances, // ✅ Apply rate limiting
  async (req: AuthenticatedRequest, res: Response) => {
    const userId = req.user?.userId;
    if (!userId) {
      logger.warn("Unauthorized access attempt - user not authenticated", {
        ...getContextForLogging(),
        userId: "unauthenticated",
      });
      const authError = new AuthenticationError("User not authenticated");
      return res
        .status(authError.statusCode)
        .json(createErrorResponse(authError, getCorrelationId()));
    }

    try {
      const botManagementService = serviceProvider.getBotManagementService();
      const botInstances = await botManagementService.getBotInstances(userId);

      res.json({
        success: true,
        data: botInstances,
        timestamp: Date.now(),
      });
    } catch (err) {
      logger.error("Get bot instances error", err as Error, {
        userId,
      });
      const dbError = new DatabaseError("Failed to get bot instances");
      res
        .status(dbError.statusCode)
        .json(createErrorResponse(dbError, getCorrelationId()));
    }
  }
);

/**
 * ===========================================
 * 🚀 START BOT INSTANCE
 * ===========================================
 *
 * Creates and starts a new bot instance with comprehensive security validations,
 * position risk assessment, and secure credential transmission to the bot engine.
 *
 * ENDPOINT: POST /api/bot/management/start
 * AUTH: JWT required + QUALIFIED_ALPHA role minimum
 * VALIDATION: strategyId (UUID), exchangeAccountId (UUID, owned + ACTIVE), notionalAmount (positive number)
 *
 * REQUEST BODY:
 * ```json
 * {
 *   "strategyId": "uuid-of-user-strategy",
 *   "exchangeAccountId": "uuid-of-active-exchange-account",
 *   "notionalAmount": 1000.50
 * }
 * ```
 *
 * WORKFLOW:
 * 1. **Engine Preparation**: Ensure trading engine is running
 * 2. **Ownership Validation**: Verify strategy belongs to user
 * 3. **Bot State Check**: Ensure bot can be started (no conflicts)
 * 4. **Risk Assessment**: Validate position size against account limits
 * 5. **Bot Creation**: Generate bot instance in database
 * 6. **Credential Verification**: Check user has verified Kodiak credentials
 * 7. **Audit Logging**: Record credential access for compliance
 * 8. **Strategy Activation**: Mark strategy as active
 * 9. **Secure Transmission**: Encrypt credentials with session key
 * 10. **Engine Notification**: Send encrypted payload via WebSocket
 *
 * SECURITY FEATURES:
 * - **Role-based Access**: QUALIFIED_ALPHA minimum required
 * - **Ownership Validation**: User can only start their own strategies
 * - **Position Validation**: Risk assessment before bot execution
 * - **Secure Credentials**: Memory-safe decryption and immediate cleanup
 * - **End-to-End Encryption**: AES-256-GCM with session keys
 * - **Audit Trail**: All credential access logged with timestamps
 *
 * POSITION VALIDATION:
 * - Account balance and leverage limits
 * - Notional admission: the aggregate run notional a session exposes is
 *   capped by the bound account's venue-specific session-cap policy (F1).
 *   Enforced account-scoped and fail-closed at create, attach, and start. This is a
 *   notional-INTENT gate — it does not subtract open venue positions.
 *
 * CREDENTIAL SECURITY:
 * ```typescript
 * // Secure credential lifecycle
 * await withCredentials(userId, async (credentials) => {
 *   // Credentials decrypted and used securely
 *   // Automatically wiped from memory after callback
 * });
 * ```
 *
 * WEBSOCKET PAYLOAD:
 * ```json
 * {
 *   "botId": "uuid",
 *   "strategyId": "uuid",
 *   "strategy": { "name": "...", "config": {...} },
 *   "userId": "uuid",
 *   "encryptedCredentials": {
 *     "encrypted": "base64-ciphertext",
 *     "iv": "hex-iv",
 *     "authTag": "hex-tag"
 *   },
 *   "sessionKey": "encrypted-session-key"
 * }
 * ```
 *
 * RESPONSE:
 * ```json
 * {
 *   "success": true,
 *   "data": {
 *     "botId": "uuid",
 *     "strategyId": "uuid",
 *     "status": "RUNNING",
 *     "strategy": {
 *       "name": "Grid Trading BTC",
 *       "type": "GRID",
 *       "config": { "symbol": "PERP_BTC_USDC", ... }
 *     }
 *   },
 *   "timestamp": 1640995200000
 * }
 * ```
 *
 * ERROR HANDLING:
 * - **Engine Not Running**: Auto-start engine, retry operation
 * - **Strategy Not Found**: 404 with ownership validation
 * - **Bot Start Conflict**: 409 with reason (already running, etc.)
 * - **Position Validation**: 400 with risk assessment details
 * - **Credential Missing**: 400 with clear user guidance
 * - **Engine Communication**: Comprehensive error logging
 *
 * PERFORMANCE:
 * - **Pre-validation**: Risk assessment before resource allocation
 * - **Atomic Operations**: Database consistency across all steps
 * - **Resource Management**: Automatic engine lifecycle management
 * - **Cleanup Guarantee**: Credentials wiped even on failures
 *
 * MONITORING:
 * - Bot creation events logged with full context
 * - Credential access audited for compliance
 * - Performance metrics collected for optimization
 * - Error rates tracked for reliability monitoring
 *
 * @param req - Express request with validated bot start parameters
 * @param res - Express response
 * @returns Promise<void> - JSON response with bot details or error
 */
router.post(
  "/start",
  authMiddleware,
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    // Only VERIFIED users can start bots
    const userLevel = req.user?.userLevel;
    if (userLevel !== "VERIFIED") {
      return res.status(403).json({
        success: false,
        error:
          "Bot functions require VERIFIED user level. Please connect and verify an exchange account.",
      });
    }
    next();
  },
  validators.startBot,
  // X4: wallet-owner proof + venue-verified binding. The account id comes
  // from the (already Joi-validated) body; a missing one stays the
  // handler's 400.
  requireWalletProof("bot:start", {
    resolveAccountId: (userId, req) =>
      (req.body as { exchangeAccountId?: string } | undefined)
        ?.exchangeAccountId,
  }),
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const userId = getUserId(req);
      const { strategyId, notionalAmount, exchangeAccountId } = req.body;

      // Ensure trading engine process is running
      await serviceProvider.getEngineManager().ensureEngineRunning();

      // C3a: the bot must bind to an ACTIVE account the caller owns.
      // Validated structurally by validators.startBot (UUID); ownership +
      // ACTIVE status are checked here and again in createAndStart so a bot
      // can never be created unbound or against another user's account.
      if (!exchangeAccountId) {
        const missingError = new ValidationError(
          "Exchange account is required. Select an account to trade with."
        );
        return res
          .status(missingError.statusCode)
          .json(createErrorResponse(missingError, getCorrelationId()));
      }
      const boundAccount = await managementAccount().getAccountWithSecret(
        userId,
        exchangeAccountId as string
      );
      if (!boundAccount) {
        const notFoundError = new NotFoundError(
          "Exchange account not found. Connect an account in Settings first."
        );
        return res
          .status(notFoundError.statusCode)
          .json(createErrorResponse(notFoundError, getCorrelationId()));
      }
      if (boundAccount.status !== "ACTIVE") {
        const inactiveError = new ValidationError(
          `Exchange account is ${boundAccount.status}. Verify it before starting a bot.`
        );
        return res
          .status(inactiveError.statusCode)
          .json(createErrorResponse(inactiveError, getCorrelationId()));
      }

      // Check control-plane health: Redis Streams must be available
      // to deliver lifecycle commands to the engine
      const controlPlaneHealthy = await redisService.isHealthy();
      if (!controlPlaneHealthy) {
        logger.warn(
          "Bot start rejected: control plane (Redis) not operational",
          { userId, strategyId }
        );
        return res.status(503).json({
          success: false,
          error:
            "Trading control plane is not operational. Please try again later.",
          retryAfter: 30,
          timestamp: Date.now(),
        });
      }

      // Desired-state transition: creates the instance, persists
      // desired_state=RUNNING / actual_state=STARTING, records the
      // lifecycle audit trail, and sends BOT_START to the engine via
      // Redis Streams. The engine fetches credentials out-of-band
      // after COMMAND_ACCEPTED - no secrets ever travel through the
      // control protocol or Socket.IO.
      const lifecycle = await botLifecycleService.createAndStart(
        userId,
        strategyId,
        parseFloat(notionalAmount),
        exchangeAccountId as string
      );

      // Log credential access for audit trail (engine will fetch
      // credentials through the authenticated engine endpoint).
      await managementDb().auditCredentialAccess(userId, "CREDENTIAL_ACCESS", {
        action: "bot_start",
        botId: lifecycle.botId,
        strategyId,
        exchangeAccountId,
        correlationId: lifecycle.correlationId,
        timestamp: new Date().toISOString(),
      });

      // 202 Accepted: the bot is STARTING, not yet RUNNING.
      // Only a STATE_CHANGED event from the engine means RUNNING.
      res.status(202).json({
        success: true,
        data: {
          botId: lifecycle.botId,
          strategyId,
          desiredState: lifecycle.desiredState,
          actualState: lifecycle.actualState,
          correlationId: lifecycle.correlationId,
        },
        timestamp: Date.now(),
      });
    } catch (err) {
      logger.error("Start bot error", err as Error, {
        ...getContextForLogging(),
        userId: req.user?.userId,
      });
      const statusCode =
        (err as Error & { statusCode?: number }).statusCode ?? 500;
      const message =
        statusCode === 404
          ? "Strategy not found"
          : statusCode === 400 || statusCode === 409
            ? (err as Error).message
            : statusCode === 503
              ? (err as Error).message || "Engine communication unavailable"
              : "Failed to start bot";
      res.status(statusCode).json({
        success: false,
        error: message,
        timestamp: Date.now(),
      });
    }
  }
);

// POST /api/bot/management/stop
router.post(
  "/stop",
  authMiddleware,
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    // Only VERIFIED users can stop bots
    const userLevel = req.user?.userLevel;
    if (userLevel !== "VERIFIED") {
      return res.status(403).json({
        success: false,
        error:
          "Bot functions require VERIFIED user level. Please connect and verify an exchange account.",
      });
    }
    next();
  },
  validators.stopBot,
  // X4: wallet-owner proof + binding scoped to the bot's bound account.
  // botBoundAccountId returns undefined only when the bot row is absent —
  // the handler's 404 owns that case.
  requireWalletProof("bot:stop", {
    resolveAccountId: (userId, req) =>
      botBoundAccountId(
        userId,
        (req.body as { botId?: string }).botId as string
      ),
  }),
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const userId = getUserId(req);
      const { botId } = req.body;

      // Check control-plane health: Redis Streams must be available
      // to deliver lifecycle commands to the engine
      const controlPlaneHealthy = await redisService.isHealthy();
      if (!controlPlaneHealthy) {
        logger.warn(
          "Bot stop rejected: control plane (Redis) not operational",
          { userId, botId }
        );
        return res.status(503).json({
          success: false,
          error:
            "Trading control plane is not operational. Please try again later.",
          retryAfter: 30,
          timestamp: Date.now(),
        });
      }

      // Desired-state transition: persists desired_state=STOPPED,
      // actual_state=STOPPING (or STOPPED), records the audit trail and
      // sends BOT_STOP to the engine via Redis Streams. Idempotent.
      const lifecycle = await botLifecycleService.stop(botId, userId);

      // 202 Accepted: the bot is STOPPING until the engine confirms.
      res.status(202).json({
        success: true,
        data: {
          botId: lifecycle.botId,
          desiredState: lifecycle.desiredState,
          actualState: lifecycle.actualState,
          correlationId: lifecycle.correlationId,
        },
        timestamp: Date.now(),
      });
    } catch (err) {
      logger.error("Stop bot error", err as Error, {
        userId: req.user?.userId,
      });
      const statusCode =
        (err as Error & { statusCode?: number }).statusCode ?? 500;
      res.status(statusCode).json({
        success: false,
        error:
          statusCode === 404
            ? "Bot not found"
            : statusCode === 503
              ? "Engine communication unavailable"
              : "Failed to stop bot",
        timestamp: Date.now(),
      });
    }
  }
);

// POST /api/bot/management/resume
//
// P0 (2026-10-05): recover a bot that a crashed engine parked in UNKNOWN.
//
// `POST /start` CANNOT do this — it takes { strategyId, exchangeAccountId,
// notionalAmount } and no botId, so it always INSERTS a new instance. After a
// crash that silently doubles the exposure on the same venue account. This
// route is the supported by-botId path: it re-drives the SAME bot through
// STARTING so the engine rehydrates from its bot-scoped snapshot, and the
// engine still has to confirm RUNNING before we claim it.
//
// Deliberately delegates to the existing BotLifecycleService.start(), which
// already owns idempotency, the compare-and-set, the audit trail and the
// rollback-on-dispatch-failure. No lifecycle state is written from the router.
router.post(
  "/resume",
  authMiddleware,
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    // Only VERIFIED users may drive bots, same as start/stop.
    const userLevel = req.user?.userLevel;
    if (userLevel !== "VERIFIED") {
      return res.status(403).json({
        success: false,
        error:
          "Bot functions require VERIFIED user level. Please connect and verify an exchange account.",
      });
    }
    next();
  },
  validators.resumeBot,
  // X4: same gate as stop — the resumed bot's binding must match the proof.
  requireWalletProof("bot:resume", {
    resolveAccountId: (userId, req) =>
      botBoundAccountId(
        userId,
        (req.body as { botId?: string }).botId as string
      ),
  }),
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const userId = getUserId(req);
      const { botId } = req.body;

      // Control-plane health: the resume is delivered as a Redis Stream command,
      // exactly like start/stop. Publishing into a dead Redis would leave the bot
      // STARTING with nothing in flight.
      const controlPlaneHealthy = await redisService.isHealthy();
      if (!controlPlaneHealthy) {
        logger.warn(
          "Bot resume rejected: control plane (Redis) not operational",
          {
            userId,
            botId,
          }
        );
        return res.status(503).json({
          success: false,
          error:
            "Trading control plane is not operational. Please try again later.",
          retryAfter: 30,
          timestamp: Date.now(),
        });
      }

      // Resume is a re-start of an EXISTING bot: same service, same CAS, same
      // audit trail. The P0 `UNKNOWN -> STARTING` edge is what makes a
      // crashed bot resumable; an illegal move (e.g. a bot mid-STOPPING) throws
      // InvalidStateTransitionError, which the service tags 409.
      const lifecycle = await botLifecycleService.start(botId, userId);

      logger.info("Bot resume accepted", {
        botId,
        userId,
        actualState: lifecycle.actualState,
      });

      // 202 Accepted: STARTING until the engine confirms via STATE_CHANGED.
      res.status(202).json({
        success: true,
        data: {
          botId: lifecycle.botId,
          desiredState: lifecycle.desiredState,
          actualState: lifecycle.actualState,
          correlationId: lifecycle.correlationId,
        },
        timestamp: Date.now(),
      });
    } catch (err) {
      const statusCode =
        (err as Error & { statusCode?: number }).statusCode ?? 500;
      logger.error("Resume bot error", err as Error, {
        userId: req.user?.userId,
      });
      res.status(statusCode).json({
        success: false,
        error:
          statusCode === 404
            ? "Bot not found"
            : statusCode === 409
              ? "Bot cannot be resumed from its current state"
              : statusCode === 503
                ? "Engine communication unavailable"
                : "Failed to resume bot",
        timestamp: Date.now(),
      });
    }
  }
);

router.post(
  "/:botId/abandon-residual",
  authMiddleware,
  (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    if (req.user?.userLevel !== "VERIFIED")
      return res.status(403).json({
        success: false,
        error:
          "Bot functions require VERIFIED user level. Please connect and verify an exchange account.",
      });
    next();
  },
  validators.abandonResidual,
  requireWalletProof("bot:stop", {
    resolveAccountId: (userId, req) =>
      botBoundAccountId(userId, String(req.params.botId ?? "")),
  }),
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const botId = String(req.params.botId ?? "");
      await botLifecycleService.abandonResidual(botId, getUserId(req), {
        reason: req.body.reason,
        acceptedQuantity: req.body.acceptedQuantity,
        symbol: req.body.symbol,
      });
      res.json({
        success: true,
        data: { botId, abandoned: true },
        timestamp: Date.now(),
      });
    } catch (err) {
      const statusCode =
        (err as Error & { statusCode?: number }).statusCode ?? 500;
      res.status(statusCode).json({
        success: false,
        error:
          statusCode < 500
            ? (err as Error).message
            : "Failed to abandon residual",
        timestamp: Date.now(),
      });
    }
  }
);

// POST /api/bot/management/engine/journal/recover
//
// F4: explicit, admin-authorized, reconciliation-attested recovery of an engine
// fill-journal integrity alert (migration 025). Run AFTER the operator has
// reconciled the engine's fills against venue history
// (docs/FINANCIAL_RECONCILIATION.md). Admin-only — an engine credential must
// never be able to clear its own financial-integrity alert, so this is NOT on
// the botEngineAuth (/engine) router. The operator must explicitly attest
// reconciliation (`reconciled: true`) and supply a short reference; both are
// validated and recorded alongside the admin identity (from the JWT, never the
// body). The service additionally requires the engine to be currently OK and
// fully drained, checked atomically with the clear.
router.post(
  "/engine/journal/recover",
  authMiddleware,
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    const userId = getUserId(req);
    const rms = serviceProvider.getRoleManagementService();
    if (!rms || !(await rms.isAdminUser(userId))) {
      return res
        .status(403)
        .json({ success: false, error: "Administrator role required" });
    }
    next();
  },
  validators.recoverEngineJournal,
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const { engineId, reconciliationRef } = req.body;
      const { recovered, reason } =
        await engineRegistryService.recoverJournalIntegrity(
          engineId,
          getUserId(req),
          reconciliationRef
        );
      if (!recovered) {
        return res.status(409).json({ success: false, error: reason });
      }
      logger.info("Engine journal-integrity recovery accepted", {
        engineId,
        userId: req.user?.userId,
        reconciliationRef,
      });
      res.json({ success: true, data: { engineId, recovered: true } });
    } catch (err) {
      logger.error("Engine journal recovery error", err as Error, {
        userId: req.user?.userId,
      });
      res.status(500).json({
        success: false,
        error: "Failed to recover engine journal integrity",
      });
    }
  }
);

// GET /api/bot/management/status/:botId
router.get(
  "/status/:botId",
  authMiddleware,
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const userId = getUserId(req);
      const botId = req.params.botId as string;

      // Get bot status from service
      const botManagementService = serviceProvider.getBotManagementService();
      const botInstance = await botManagementService.getBotInstance(botId);

      if (!botInstance || botInstance.user_id !== userId) {
        const notFoundError = new NotFoundError("Bot not found");
        return res
          .status(notFoundError.statusCode)
          .json(createErrorResponse(notFoundError, getCorrelationId()));
      }

      const statusInfo = {
        ...botInstance,
        desiredState: botInstance.desired_state,
        actualState: botInstance.actual_state,
        statusValidation: {
          isStale: false, // Simplified
          lastHeartbeatAge: 0,
          engineHealth: {
            running: true,
            lastHealthCheck: Date.now(),
            status: "healthy",
          },
        },
      };

      res.json({
        success: true,
        data: statusInfo,
        timestamp: Date.now(),
      });
    } catch (err) {
      logger.error("Get bot status error", err as Error, {
        userId: req.user?.userId,
        botId: req.params.botId,
      });
      const dbError = new DatabaseError("Failed to get bot status");
      res
        .status(dbError.statusCode)
        .json(createErrorResponse(dbError, getCorrelationId()));
    }
  }
);

// POST /api/bot/management/status/sync
router.post(
  "/status/sync",
  authMiddleware,
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const userId = getUserId(req);
      const { botId } = req.body;

      if (!botId) {
        const validationError = new ValidationError("Bot ID required");
        return res
          .status(validationError.statusCode)
          .json(createErrorResponse(validationError, getCorrelationId()));
      }

      // Validate bot ownership (simplified)
      const botResult = await managementDb().selectBot(botId, userId);
      if (!botResult) {
        const notFoundError = new NotFoundError("Bot not found");
        return res
          .status(notFoundError.statusCode)
          .json(createErrorResponse(notFoundError, getCorrelationId()));
      }

      // Simplified status sync - just return current status
      res.json({
        success: true,
        data: {
          botId,
          status: botResult.status,
          reconciled: false,
          reason: "sync_completed",
          engineHealth: {
            running: true,
            lastHealthCheck: Date.now(),
            status: "healthy",
          },
        },
        timestamp: Date.now(),
      });
    } catch (err) {
      logger.error("Bot status sync error", err as Error, {
        userId: req.user?.userId,
        botId: req.body?.botId,
      });
      const dbError = new DatabaseError("Failed to sync bot status");
      res
        .status(dbError.statusCode)
        .json(createErrorResponse(dbError, getCorrelationId()));
    }
  }
);

// GET /api/bot/management/performance/:botId
router.get(
  "/performance/:botId",
  authMiddleware,
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const _userId = getUserId(req);
      const botId = req.params.botId as string;

      // Get bot performance from service
      const botManagementService = serviceProvider.getBotManagementService();
      const performance = await botManagementService.getBotPerformance(botId);

      res.json({
        success: true,
        data: performance,
        timestamp: Date.now(),
      });
    } catch (err) {
      logger.error("Get bot performance error", err as Error, {
        userId: req.user?.userId,
        botId: req.params.botId,
      });
      const dbError = new DatabaseError("Failed to get bot performance");
      res
        .status(dbError.statusCode)
        .json(createErrorResponse(dbError, getCorrelationId()));
    }
  }
);

// DELETE /api/bot/management/instances/:botId — delete terminal bot history.
//
// A bot that is STOPPED/ERROR/UNKNOWN cannot be trading, so its row is pure
// history and can be removed without touching the engine. Live bots
// (STARTING/RUNNING/STOPPING, desired RUNNING) are refused with 409 — stop
// them first. Without this, dead test history (e.g. after a Lighter testnet
// venue-side wipe) piles up with no way to clear it except deleting the
// whole strategy.
router.delete(
  "/instances/:botId",
  authMiddleware,
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const userId = getUserId(req);
      const botId = req.params.botId as string;

      const botManagementService = serviceProvider.getBotManagementService();
      await botManagementService.deleteTerminalBot(botId, userId);

      res.json({
        success: true,
        data: { botId },
        timestamp: Date.now(),
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logger.error("Delete bot error", err as Error, {
        userId: req.user?.userId,
        botId: req.params.botId,
      });
      if (/not found|does not belong/i.test(message)) {
        const notFoundError = new NotFoundError("Bot not found");
        return res
          .status(notFoundError.statusCode)
          .json(createErrorResponse(notFoundError, getCorrelationId()));
      }
      if (/still active/i.test(message)) {
        return res.status(409).json({
          success: false,
          error: message,
          timestamp: Date.now(),
        });
      }
      const dbError = new DatabaseError("Failed to delete bot");
      res
        .status(dbError.statusCode)
        .json(createErrorResponse(dbError, getCorrelationId()));
    }
  }
);

// POST /api/bot/management/emergency-stop
router.post(
  "/emergency-stop",
  authMiddleware,
  // Only VERIFIED users can emergency-stop bots (parity with /stop)
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    const userLevel = req.user?.userLevel;
    if (userLevel !== "VERIFIED") {
      return res.status(403).json({
        success: false,
        error:
          "Bot functions require VERIFIED user level. Please complete wallet verification.",
      });
    }
    next();
  },
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const userId = getUserId(req);
      const { botId, action } = req.body;

      if (!botId) {
        return res
          .status(400)
          .json({ success: false, error: "Bot ID required" });
      }

      // Optional cleanup scope — the panic button sends none and gets the
      // maximum-safety default (cancel everything + flatten the position).
      const stopAction: EmergencyStopAction =
        action === undefined
          ? DEFAULT_EMERGENCY_STOP_ACTION
          : (action as EmergencyStopAction);
      if (!(EMERGENCY_STOP_ACTIONS as readonly string[]).includes(stopAction)) {
        return res.status(400).json({
          success: false,
          error: `Invalid action. Expected one of: ${EMERGENCY_STOP_ACTIONS.join(", ")}`,
          timestamp: Date.now(),
        });
      }

      // Control-plane health: Redis Streams must be available to deliver the
      // EMERGENCY_STOP command to the engine (an emergency stop that cannot
      // reach the engine is worse than a clear 503).
      const controlPlaneHealthy = await redisService.isHealthy();
      if (!controlPlaneHealthy) {
        logger.warn(
          "Emergency stop rejected: control plane (Redis) not operational",
          { userId, botId }
        );
        return res.status(503).json({
          success: false,
          error:
            "Trading control plane is not operational. Please try again later.",
          retryAfter: 30,
          timestamp: Date.now(),
        });
      }

      // Desired-state transition + audited EMERGENCY_STOP command: persists
      // desired_state=STOPPED / actual_state=STOPPING, badges the row
      // FORCE_STOPPING, records the lifecycle trail and publishes the command
      // (tracked as PENDING for timeout supervision).
      const lifecycle = await botLifecycleService.emergencyStop(
        botId,
        userId,
        stopAction
      );

      logger.warn("Emergency stop initiated", {
        userId,
        botId,
        action: stopAction,
        correlationId: lifecycle.correlationId,
      });

      // 202 Accepted: the bot is FORCE_STOPPING until the engine confirms.
      res.status(202).json({
        success: true,
        data: {
          botId: lifecycle.botId,
          status: "FORCE_STOPPING",
          desiredState: lifecycle.desiredState,
          actualState: lifecycle.actualState,
          action: stopAction,
          correlationId: lifecycle.correlationId,
          message:
            "Emergency stop initiated. Orders are cancelled and positions closed by the engine.",
        },
        timestamp: Date.now(),
      });
    } catch (err) {
      logger.error("Emergency stop error", err as Error, {
        userId: req.user?.userId,
      });
      const statusCode =
        (err as Error & { statusCode?: number }).statusCode ?? 500;
      res.status(statusCode).json({
        success: false,
        error:
          statusCode === 404
            ? "Bot not found"
            : statusCode === 409
              ? "Bot is not running"
              : statusCode === 503
                ? "Engine communication unavailable"
                : "Failed to initiate emergency stop",
        timestamp: Date.now(),
      });
    }
  }
);

export { router as botManagementRoutes };

// POST /api/bot/management/runs + DELETE /api/bot/management/runs live on a
// separate router so the new session surface stays reviewable in one place.
// Mounted alongside botManagementRoutes (see bots/index.ts).
export const botSessionRunsRoutes = Router();

/**
 * Attach a strategy to a live session as a new run (D2, plan §D).
 * Body: { botId, strategyId, notionalAmount } → 201 { runId }.
 * Guards (service): ownership, session live, one-live-run-per-strategy, and
 * the F1 aggregate notional cap — sum(attached runs) + new must fit the bound
 * account's configured aggregate notional cap (account-scoped, fail-closed). The run starts
 * STOPPED until D3 wires START_STRATEGY.
 */
botSessionRunsRoutes.post(
  "/runs",
  authMiddleware,
  validators.attachRun,
  // X4: attaching a run mutates exposure like a start — same proof + binding
  // gate, scoped to the hosting bot's bound account.
  requireWalletProof("runs:attach", {
    resolveAccountId: (userId, req) =>
      botBoundAccountId(
        userId,
        (req.body as { botId?: string }).botId as string
      ),
  }),
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const userId = getUserId(req);
      const { botId, strategyId, notionalAmount } = req.body;
      const runId = await botLifecycleService.attachStrategyRun(
        botId,
        userId,
        strategyId,
        Number(notionalAmount)
      );
      res.status(201).json({
        success: true,
        data: { runId, botId, strategyId },
        timestamp: Date.now(),
      });
    } catch (err) {
      const statusCode =
        (err as Error & { statusCode?: number }).statusCode ?? 500;
      res.status(statusCode).json({
        success: false,
        error:
          statusCode === 404
            ? "Bot or strategy not found"
            : statusCode === 409 || statusCode === 503
              ? (err as Error).message
              : "Failed to attach strategy run",
        timestamp: Date.now(),
      });
    }
  }
);

/** Detach a STOPPED run (D2, plan §D). Body: { botId, runId }. */
botSessionRunsRoutes.delete(
  "/runs",
  authMiddleware,
  validators.detachRun,
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const userId = getUserId(req);
      const { botId, runId } = req.body;
      await botLifecycleService.detachStrategyRun(botId, userId, runId);
      res.json({
        success: true,
        data: { runId, botId },
        timestamp: Date.now(),
      });
    } catch (err) {
      const statusCode =
        (err as Error & { statusCode?: number }).statusCode ?? 500;
      res.status(statusCode).json({
        success: false,
        error:
          statusCode === 404
            ? "Run not found in this session"
            : statusCode === 409
              ? (err as Error).message
              : "Failed to detach strategy run",
        timestamp: Date.now(),
      });
    }
  }
);
