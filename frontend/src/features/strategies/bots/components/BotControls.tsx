/**
 * BotControls Component
 *
 * Uses the `useBotLifecycle` hook to get authoritative server state.
 * The frontend NEVER assumes immediate state transitions.
 *
 * UI States:
 * - Stopped: Bot is stopped and ready to start
 * - Starting...: Bot is in the process of starting (loading)
 * - Running: Bot is actively trading
 * - Stopping...: Bot is in the process of stopping (loading)
 * - Connection lost: WebSocket connection lost
 * - Error: Bot encountered an error
 *
 * @format
 */

import React, { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { UserLevel } from "../../../../shared/types";
import {
  Play,
  Square,
  Loader2,
  AlertTriangle,
  CheckCircle,
  Wallet,
  Shield,
  Zap,
  WifiOff,
} from "lucide-react";

import { tradingApi, authApi, marketApi } from "../../../../infrastructure/api";
import {
  accountsApi,
  ExchangeAccountDto,
} from "../../../../infrastructure/api/accounts";
import { useAuth } from "../../../auth";
import { OperationToasts } from "../../../../shared/utils/toast";
import { useWalletProof } from "../../../../shared/hooks/useWalletProof";
import {
  useBotState,
  useBotsList,
  BOT_INSTANCES_QUERY_KEY,
} from "../../../bots/hooks/useBotLifecycle";
import { useStrategyPerformance } from "../../hooks/useStrategyPerformance";
import { CleanupIncompleteBanner } from "./CleanupIncompleteBanner";
import { BotInstance } from "../../../strategies/types/strategies.types";
import { computeGridExposure } from "@trade-bot/shared";
import { extractFreshGridReferencePrice } from "../../utils/gridExposureEstimate";

interface BotControlsProps {
  strategyId: string;
  /**
   * The strategy's configured symbol (X2). Passed down from the card/modal
   * (which hold the full strategy) so the start flow can check it against the
   * selected account's venue before dispatching — turning the backend's
   * start-time `VenueSymbolError` reject into proactive UI guidance.
   */
  strategySymbol?: string;
  /**
   * The strategy's stored venue (migration 026). The picker only lists
   * ACTIVE accounts on this pair; absent = legacy unknown (all pairs).
   */
  strategyExchange?: "kodiak" | "lighter" | null;
  /** Paired with strategyExchange (migration 026). */
  strategyEnvironment?: "testnet" | "mainnet" | null;
  /** Grid geometry used for the account-size preflight. */
  strategyGridConfig?: {
    gridSize: number;
    gridRange: number;
    orderQuantity: number;
  };
  bot?: BotInstance;
  onStatusChange: () => void;
}

/**
 * Enhanced Action Button Component
 */
const ActionButton: React.FC<{
  icon: React.ReactNode;
  label: string;
  variant: "success" | "danger" | "warning" | "info";
  loading?: boolean;
  disabled?: boolean;
  onClick: () => void;
  fullWidth?: boolean;
}> = ({
  icon,
  label,
  variant,
  loading,
  disabled,
  onClick,
  fullWidth = false,
}) => {
  const variantStyles = {
    success:
      "bg-green-500/20 text-green-400 border-green-500/30 hover:bg-green-500/30",
    danger: "bg-red-500/20 text-red-400 border-red-500/30 hover:bg-red-500/30",
    warning:
      "bg-orange-500/20 text-orange-400 border-orange-500/30 hover:bg-orange-500/30",
    info: "bg-blue-500/20 text-blue-400 border-blue-500/30 hover:bg-blue-500/30",
  };

  return (
    <button
      onClick={onClick}
      disabled={disabled || loading}
      className={`
        flex items-center justify-center gap-2 px-4 py-2 rounded-lg font-medium
        border transition-all duration-200 hover-lift
        ${variantStyles[variant]}
        ${fullWidth ? "w-full" : ""}
        ${disabled || loading ? "opacity-50 cursor-not-allowed" : "hover:shadow-lg"}
      `}
    >
      {loading ? <Loader2 className="w-4 h-4 animate-spin" /> : icon}
      <span className="text-sm">{loading ? "Processing..." : label}</span>
    </button>
  );
};

/**
 * Access Gate Component (rendered below VERIFIED).
 *
 * Any VERIFIED user can control bots; QUALIFIED_ALPHA is reserved for future
 * advanced features and never gates start/stop.
 */
const QualificationGate: React.FC<{
  title: string;
  description: string;
  action: React.ReactNode;
}> = ({ title, description, action }) => (
  <div className="glass-card p-6 text-center border-amber-500/20 bg-amber-500/5">
    <div className="w-12 h-12 mx-auto mb-4 bg-amber-500/20 rounded-full flex items-center justify-center">
      <Shield className="w-6 h-6 text-amber-400" />
    </div>
    <h3 className="text-lg font-semibold text-text mb-2">{title}</h3>
    <p className="text-textMuted mb-4 text-sm">{description}</p>
    {action}
  </div>
);

/**
 * Alpha qualification check (future advanced features only).
 *
 * Kept for the future QUALIFIED_ALPHA surface; it is intentionally NOT part
 * of the bot start/stop flow, which any VERIFIED user can use.
 */
export const QualificationCheckButton: React.FC = () => {
  const [isChecking, setIsChecking] = useState(false);

  const handleCheckQualification = async () => {
    setIsChecking(true);
    try {
      const response = await authApi.checkQualification();
      if (response.success && response.data?.qualified) {
        OperationToasts.qualificationSuccess();
        window.location.reload(); // Refresh to update UI
      } else {
        OperationToasts.qualificationFailed(
          response.data?.reasons?.[0] || "Qualification check failed"
        );
      }
    } catch (error: unknown) {
      const errorMessage =
        error instanceof Error
          ? error.message
          : typeof error === "object" && error !== null && "response" in error
            ? (error as { response: { data: { error: string } } }).response.data
                .error
            : "Failed to check qualification";
      OperationToasts.qualificationFailed(errorMessage);
    } finally {
      setIsChecking(false);
    }
  };

  return (
    <ActionButton
      icon={<Wallet className="w-4 h-4" />}
      label="Check Qualification"
      variant="info"
      loading={isChecking}
      onClick={handleCheckQualification}
      fullWidth
    />
  );
};

/** Mirrors the backend's position-validator floor ($10 minimum notional). */
const MIN_NOTIONAL_AMOUNT = 10;
/** Pre-filled size; the operator can change it before every start. */
const DEFAULT_NOTIONAL_AMOUNT = 1000;

interface GridPreflightSummary {
  availableFunds: number;
  cap: number;
  remainingBudget: number;
  configuredExposure: number;
  maxOrderQuantity: number;
  fits: boolean;
}

/**
 * AccountSizePicker (C3a)
 *
 * The venue account a bot trades on plus the notional size. Both are required
 * by `POST /api/bot/management/start`: with many accounts per user the backend refuses to
 * guess which one the engine should trade.
 */
const AccountSizePicker: React.FC<{
  accounts: ExchangeAccountDto[];
  isLoading: boolean;
  selectedAccountId: string;
  onSelectAccount: (accountId: string) => void;
  notionalAmount: string;
  onNotionalChange: (value: string) => void;
  /** X2: the strategy's symbol is not listed on the selected venue. */
  symbolMismatch?: boolean;
  /** X2: true while the venue catalog is being checked (suppresses the warning). */
  symbolCheckPending?: boolean;
  /** 026: the strategy's stored pair (drives the empty-state copy). */
  strategyVenueLabel?: string | null;
  preflight?: GridPreflightSummary | null;
  preflightPending?: boolean;
}> = ({
  accounts,
  isLoading,
  selectedAccountId,
  onSelectAccount,
  notionalAmount,
  onNotionalChange,
  symbolMismatch,
  symbolCheckPending,
  strategyVenueLabel,
  preflight,
  preflightPending,
}) => {
  if (isLoading) {
    return (
      <div className="flex items-center gap-2 text-xs text-textMuted">
        <Loader2 className="w-3 h-3 animate-spin" />
        Loading accounts...
      </div>
    );
  }

  if (accounts.length === 0) {
    return (
      <div className="flex items-start gap-2 p-3 rounded-lg bg-warning/10 border border-warning/20">
        <AlertTriangle className="w-4 h-4 text-warning shrink-0 mt-0.5" />
        <p className="text-xs text-warning">
          {strategyVenueLabel
            ? `No verified ${strategyVenueLabel} account. Connect and verify one in Settings before starting this strategy.`
            : "No verified exchange account. Connect and verify one in Settings before starting a bot."}
        </p>
      </div>
    );
  }

  const amount = Number(notionalAmount);
  const amountValid = Number.isFinite(amount) && amount >= MIN_NOTIONAL_AMOUNT;

  return (
    <div className="space-y-2">
      <label className="block text-xs text-textMuted">
        Trading account
        <select
          value={selectedAccountId}
          onChange={event => onSelectAccount(event.target.value)}
          className="mt-1 w-full px-3 py-2 rounded-lg bg-surface border border-white/10 text-sm text-text focus:border-primary/50 focus:outline-none"
        >
          <option value="">Select an account...</option>
          {accounts.map(account => (
            <option key={account.id} value={account.id}>
              {account.exchange} · {account.environment} · {account.accountRef}
            </option>
          ))}
        </select>
      </label>

      <label className="block text-xs text-textMuted">
        Notional size (USDC)
        <input
          type="number"
          min={MIN_NOTIONAL_AMOUNT}
          step="any"
          value={notionalAmount}
          onChange={event => onNotionalChange(event.target.value)}
          className="mt-1 w-full px-3 py-2 rounded-lg bg-surface border border-white/10 text-sm text-text focus:border-primary/50 focus:outline-none"
        />
      </label>

      {!amountValid && (
        <p className="text-xs text-danger">
          Enter a size of at least ${MIN_NOTIONAL_AMOUNT}.
        </p>
      )}

      {preflightPending && (
        <p className="text-xs text-textMuted">Calculating account limits…</p>
      )}
      {preflight && (
        <div
          className={`rounded-lg border p-3 ${
            preflight.fits
              ? "border-green-500/20 bg-green-500/10"
              : "border-warning/20 bg-warning/10"
          }`}
        >
          <p className="text-xs font-medium text-text">
            Strategy exposure preflight
          </p>
          <div className="mt-2 grid grid-cols-2 gap-x-3 gap-y-1 text-xs">
            <span className="text-textMuted">Current funds</span>
            <span className="text-right text-text">
              ${preflight.availableFunds.toLocaleString()}
            </span>
            <span className="text-textMuted">Admission cap</span>
            <span className="text-right text-text">
              ${preflight.cap.toLocaleString()}
            </span>
            <span className="text-textMuted">Remaining budget</span>
            <span className="text-right text-text">
              ${preflight.remainingBudget.toLocaleString()}
            </span>
            <span className="text-textMuted">Estimated grid exposure</span>
            <span className="text-right text-text">
              ${preflight.configuredExposure.toLocaleString()}
            </span>
            <span className="text-textMuted">Maximum order size</span>
            <span className="text-right text-text">
              {preflight.maxOrderQuantity.toLocaleString(undefined, {
                maximumFractionDigits: 6,
              })}{" "}
              base units
            </span>
          </div>
          {!preflight.fits && (
            <p className="mt-2 text-xs text-warning">
              This grid exceeds the current account budget. Reduce order size to
              the maximum shown above before starting.
            </p>
          )}
        </div>
      )}

      {/* X2: proactive venue-symbol guidance. Shown only when the venue
          catalog is known and the strategy's symbol isn't on it — the start
          would otherwise fail with the backend's `VenueSymbolError`. */}
      {symbolMismatch && (
        <div className="flex items-start gap-2 p-2 rounded-lg bg-warning/10 border border-warning/20">
          <AlertTriangle className="w-4 h-4 text-warning shrink-0 mt-0.5" />
          <p className="text-xs text-warning">
            This strategy's symbol isn't listed on the selected account's venue,
            so it can't start there. Pick an account on a venue that lists it,
            or edit the strategy's symbol.
          </p>
        </div>
      )}
      {symbolCheckPending && !symbolMismatch && (
        <p className="text-xs text-textMuted">Checking venue symbols…</p>
      )}
    </div>
  );
};

/**
 * BotControls Component
 *
 * Uses the `useBotLifecycle` hook to get authoritative server state.
 * The frontend NEVER assumes immediate state transitions.
 */
export const BotControls: React.FC<BotControlsProps> = ({
  strategyId,
  strategySymbol,
  strategyExchange,
  strategyEnvironment,
  strategyGridConfig,
  bot,
  onStatusChange,
}) => {
  const { user } = useAuth();
  const queryClient = useQueryClient();
  // Any VERIFIED user can control bots. QUALIFIED_ALPHA is reserved for future
  // advanced features and never gates start/stop.
  const isVerified = user?.userLevel === UserLevel.VERIFIED;

  // Use the bot lifecycle hook for authoritative server state
  const { actualState, isTransitional, isConnectionLost } = useBotState(
    bot?.id ?? strategyId
  );
  const { bots: allBotSessions } = useBotsList();

  // Phase 1 (strategy-page PnL): the RUNNING line's trades/PnL come from the
  // LIFETIME ledger aggregate — restart-safe (the session's bot.total_pnl
  // resets to 0 on every start). Same query key as the workspace bot panel →
  // one fetch per strategy. Hook is unconditional (rules of hooks) but only
  // enabled while a bot exists and only polls while RUNNING.
  const currentState = actualState ?? bot?.status;
  const { performance: perf } = useStrategyPerformance(strategyId, {
    enabled: !!bot,
    live: currentState === "RUNNING",
  });

  // X4: wallet-owner proof for start/stop/resume (emergency-stop stays
  // ungated — the panic button never requires a signature).
  const { getWalletProof } = useWalletProof();

  // C3a: a bot trades on one explicit venue account — only verified accounts
  // can back it, and the picker never offers anything else.
  const [selectedAccountId, setSelectedAccountId] = useState("");
  const [notionalAmount, setNotionalAmount] = useState(
    String(DEFAULT_NOTIONAL_AMOUNT)
  );

  const accountsQuery = useQuery({
    queryKey: ["exchange-accounts", user?.id],
    queryFn: () => accountsApi.listAccounts(),
    enabled: !!user,
    staleTime: 30 * 1000,
  });

  // 026: the picker only lists ACTIVE accounts on the strategy's stored
  // pair. Legacy null venue → all pairs (today's behaviour). Zero matches →
  // "No verified <venue> account" instead of every account + a late warning.
  const hasStrategyVenue = !!strategyExchange && !!strategyEnvironment;
  const activeAccounts = (accountsQuery.data?.data?.accounts ?? []).filter(
    account =>
      account.status === "ACTIVE" &&
      (!hasStrategyVenue ||
        (account.exchange === strategyExchange &&
          account.environment === strategyEnvironment))
  );

  // One ACTIVE account leaves no choice, so default to it (derived during
  // render — the operator's explicit pick always wins). With several, the
  // backend refuses to guess, so the picker stays empty until one is chosen.
  const effectiveAccountId =
    selectedAccountId ||
    (activeAccounts.length === 1 ? activeAccounts[0].id : "");

  const selectedAccount = activeAccounts.find(
    account => account.id === effectiveAccountId
  );

  const admissionPreflightQuery = useQuery({
    queryKey: ["admission-preflight", effectiveAccountId],
    queryFn: () => marketApi.getAdmissionPreflight(effectiveAccountId),
    enabled: !!effectiveAccountId && !!strategyGridConfig && !!strategySymbol,
    staleTime: 15_000,
  });

  const preflightPriceQuery = useQuery({
    queryKey: [
      "grid-preflight-reference-price",
      selectedAccount?.exchange ?? null,
      selectedAccount?.environment ?? null,
      strategySymbol ?? null,
    ],
    enabled: !!selectedAccount && !!strategySymbol && !!strategyGridConfig,
    staleTime: 15_000,
    refetchInterval: 30_000,
    retry: 1,
    queryFn: async () => {
      const to = Math.floor(Date.now() / 1000);
      const response = await marketApi.getTvHistory({
        symbol: strategySymbol!,
        resolution: "1",
        from: to - 10 * 60,
        to,
        exchange: selectedAccount!.exchange,
        environment: selectedAccount!.environment,
      });
      const reference = extractFreshGridReferencePrice(response);
      if (!reference) {
        throw new Error("A fresh venue reference price is unavailable");
      }
      return reference;
    },
  });

  const gridPreflight = useMemo(() => {
    const data = admissionPreflightQuery.data?.data;
    const reference = preflightPriceQuery.data;
    if (
      !strategyGridConfig ||
      !data ||
      !reference ||
      !Number.isFinite(reference.price) ||
      reference.price <= 0
    ) {
      return null;
    }
    let unitExposure;
    try {
      unitExposure = computeGridExposure(reference.price, reference.price, {
        gridSize: strategyGridConfig.gridSize,
        gridRangePercent: strategyGridConfig.gridRange,
        orderQuantity: 1,
      });
    } catch {
      return null;
    }
    const unitNotional = unitExposure.estimatedRestingNotional;
    if (!Number.isFinite(unitNotional) || unitNotional <= 0) return null;
    const remainingBudget = Math.max(0, data.remainingBudget);
    const configuredExposure = unitNotional * strategyGridConfig.orderQuantity;
    return {
      availableFunds: data.availableFunds,
      cap: data.cap,
      remainingBudget,
      configuredExposure,
      maxOrderQuantity: remainingBudget / unitNotional,
      fits: configuredExposure <= remainingBudget,
    };
  }, [
    admissionPreflightQuery.data,
    preflightPriceQuery.data,
    strategyGridConfig,
  ]);

  // Admission is account-scoped, not strategy-scoped: a different strategy's
  // unresolved residual blocks this account too, until explicitly abandoned.
  const unresolvedExposureSession = allBotSessions.find(
    session =>
      session.exchange_account_id === effectiveAccountId &&
      !session.residualAbandonedAt &&
      (session.status === "STOPPING" ||
        (session.status === "STOPPED" &&
          !!session.forceStopReason?.includes("cleanup_incomplete")))
  );
  const unresolvedExposureMessage = unresolvedExposureSession
    ? `Account has unresolved venue exposure from session ${unresolvedExposureSession.id}. Close it or abandon the residual before starting.`
    : null;

  // X2: venue-aware symbol guidance. Once an account is chosen, ask the backend
  // what that venue lists and compare against the strategy's symbol — so the
  // user sees a warning BEFORE start instead of the backend's start-time 400.
  // Fail-open: an unfetchable catalog answers `available: false`, so we stay
  // silent and the authoritative start gate (`assertSymbolSupported`) decides.
  const venueSymbolsQuery = useQuery({
    queryKey: [
      "venue-symbols",
      selectedAccount?.exchange,
      selectedAccount?.environment,
    ],
    queryFn: () =>
      marketApi.getVenueSymbols({
        exchange: selectedAccount!.exchange,
        environment: selectedAccount!.environment,
      }),
    enabled: !!selectedAccount && !!strategySymbol,
    staleTime: 5 * 60 * 1000, // catalogs change rarely; 5 min is plenty
  });

  const venueCatalog = venueSymbolsQuery.data?.data;
  const symbolCheckPending =
    !!selectedAccount &&
    !!strategySymbol &&
    (venueSymbolsQuery.isLoading || venueSymbolsQuery.isFetching);
  const symbolMismatch =
    !!strategySymbol &&
    venueCatalog?.available === true &&
    Array.isArray(venueCatalog.symbols) &&
    !venueCatalog.symbols.some(
      (listed: string) => listed.toUpperCase() === strategySymbol.toUpperCase()
    );

  const parsedAmount = Number(notionalAmount);
  const pairMatches =
    !hasStrategyVenue ||
    (selectedAccount?.exchange === strategyExchange &&
      selectedAccount?.environment === strategyEnvironment);
  const canStart =
    !!effectiveAccountId &&
    !unresolvedExposureSession &&
    Number.isFinite(parsedAmount) &&
    parsedAmount >= MIN_NOTIONAL_AMOUNT &&
    !symbolMismatch &&
    pairMatches &&
    gridPreflight?.fits !== false;

  // Invalidate query cache when mutations succeed
  const invalidateCache = () => {
    queryClient.invalidateQueries({ queryKey: [BOT_INSTANCES_QUERY_KEY] });
    onStatusChange();
  };

  // Start bot mutation — bound to the picked account and size (C3a)
  // X4: a single-use wallet proof is signed first (no-op when the flag is
  // off); its friendly throw surfaces through the existing onError toast.
  const startMutation = useMutation({
    mutationFn: async () => {
      const walletProof = await getWalletProof("bot:start");
      return tradingApi.startBot(
        strategyId,
        effectiveAccountId,
        parsedAmount,
        walletProof
      );
    },
    onSuccess: () => {
      OperationToasts.botStarted("Strategy");
      invalidateCache();
    },
    onError: (error: unknown) => {
      const errorMessage =
        error instanceof Error
          ? error.message
          : typeof error === "object" && error !== null && "response" in error
            ? (error as { response: { data: { error: string } } }).response.data
                .error
            : "Unknown error";
      OperationToasts.botError("start", errorMessage);
    },
  });

  // Resume bot mutation (P0, 2026-10-05). `startBot` INSERTS a new instance, so
  // it must never be used to recover a bot that already exists — that is how a
  // crashed bot used to gain a SECOND live sibling on the same venue account.
  const resumeMutation = useMutation({
    mutationFn: async () => {
      // X4: same proof + binding gate as start, scoped to the resumed bot.
      const walletProof = await getWalletProof("bot:resume");
      return tradingApi.resumeBot(bot!.id, walletProof);
    },
    onSuccess: () => {
      OperationToasts.botStarted("Strategy");
      invalidateCache();
    },
    onError: (error: unknown) => {
      const errorMessage =
        error instanceof Error
          ? error.message
          : typeof error === "object" && error !== null && "response" in error
            ? (error as { response: { data: { error: string } } }).response.data
                .error
            : "Unknown error";
      OperationToasts.botError("resume", errorMessage);
    },
  });

  // Stop bot mutation
  const stopMutation = useMutation({
    mutationFn: async () => {
      // X4: stop is gated too (D1) — sign the proof before issuing the stop.
      const walletProof = await getWalletProof("bot:stop");
      return tradingApi.stopBot(bot!.id, walletProof);
    },
    onSuccess: () => {
      OperationToasts.botStopped("Strategy");
      invalidateCache();
    },
    onError: (error: unknown) => {
      const errorMessage =
        error instanceof Error
          ? error.message
          : typeof error === "object" && error !== null && "response" in error
            ? (error as { response: { data: { error: string } } }).response.data
                .error
            : "Unknown error";
      OperationToasts.botError("stop", errorMessage);
    },
  });

  // Emergency stop mutation
  const emergencyStopMutation = useMutation({
    mutationFn: () => tradingApi.emergencyStop(bot!.id),
    onSuccess: () => {
      OperationToasts.botEmergencyStop("Strategy");
      invalidateCache();
    },
    onError: (error: unknown) => {
      const errorMessage =
        error instanceof Error
          ? error.message
          : typeof error === "object" && error !== null && "response" in error
            ? (error as { response: { data: { error: string } } }).response.data
                .error
            : "Unknown error";
      OperationToasts.botError("emergency stop", errorMessage);
    },
  });

  // Determine loading state from server state (not local assumptions)
  const isLoading =
    isTransitional ||
    startMutation.isPending ||
    stopMutation.isPending ||
    resumeMutation.isPending;

  // Below VERIFIED the user cannot trade yet: point them at the upgrade path
  // (wallet → REGISTERED, exchange account → VERIFIED) instead of an alpha
  // qualification gate.
  if (!isVerified) {
    return (
      <QualificationGate
        title="Verification Required"
        description="Connect your wallet and verify an exchange account to start and stop trading bots."
        action={
          <ActionButton
            icon={<Wallet className="w-4 h-4" />}
            label="Go to Settings"
            variant="info"
            onClick={() => {
              window.location.href = "/settings";
            }}
            fullWidth
          />
        }
      />
    );
  }

  // Connection lost state
  if (isConnectionLost && bot) {
    return (
      <div className="space-y-3">
        <div className="flex gap-2">
          <ActionButton
            icon={<Square className="w-4 h-4" />}
            label="Stop Trading"
            variant="danger"
            disabled={true}
            onClick={() => stopMutation.mutate()}
          />
          <ActionButton
            icon={<AlertTriangle className="w-4 h-4" />}
            label="Emergency Stop"
            variant="warning"
            disabled={true}
            onClick={() => {}}
          />
        </div>
        <div className="text-xs text-danger text-center flex items-center justify-center gap-1">
          <WifiOff className="w-3 h-3" />
          <span>Connection lost • Reconnecting...</span>
        </div>
      </div>
    );
  }

  if (!bot) {
    // No bot exists - show start button
    return (
      <div className="flex flex-col gap-3">
        <AccountSizePicker
          accounts={activeAccounts}
          isLoading={accountsQuery.isLoading}
          selectedAccountId={effectiveAccountId}
          onSelectAccount={setSelectedAccountId}
          notionalAmount={notionalAmount}
          onNotionalChange={setNotionalAmount}
          symbolMismatch={symbolMismatch}
          symbolCheckPending={symbolCheckPending}
          strategyVenueLabel={
            hasStrategyVenue && strategyExchange && strategyEnvironment
              ? `${strategyExchange === "kodiak" ? "Kodiak" : "Lighter"} ${strategyEnvironment}`
              : null
          }
          preflight={gridPreflight}
          preflightPending={
            !!effectiveAccountId &&
            !!strategyGridConfig &&
            (admissionPreflightQuery.isPending || preflightPriceQuery.isPending)
          }
        />
        <ActionButton
          icon={<Play className="w-4 h-4" />}
          label="Start Trading Bot"
          variant="success"
          loading={isLoading}
          disabled={!canStart}
          onClick={() => startMutation.mutate()}
        />
        {unresolvedExposureMessage ? (
          <p
            className="text-xs text-red-300"
            role="alert"
            data-testid="unresolved-account-exposure"
          >
            {unresolvedExposureMessage}
          </p>
        ) : (
          <div className="text-xs text-textMuted text-center">
            <Zap className="w-3 h-3 inline mr-1" />
            {canStart
              ? `Trades ${parsedAmount} USDC on the selected account`
              : "Select an account and size to begin"}
          </div>
        )}
        {/* X4: wallet-owner proof gate (D1). */}
        <div className="text-xs text-textMuted text-center">
          Requires a wallet signature.
        </div>
      </div>
    );
  }

  // Bot exists - show appropriate controls based on actual server state
  // (`currentState` is derived once at the top, where the performance hook
  // also reads it — rules of hooks require the call before these returns.)

  // RUNNING state
  if (currentState === "RUNNING") {
    return (
      <div className="space-y-3">
        <div className="flex gap-2">
          <ActionButton
            icon={<Square className="w-4 h-4" />}
            label="Stop Trading"
            variant="danger"
            loading={isLoading}
            onClick={() => stopMutation.mutate()}
          />
          <ActionButton
            icon={<AlertTriangle className="w-4 h-4" />}
            label="Emergency Stop"
            variant="warning"
            loading={emergencyStopMutation.isPending}
            onClick={() => {
              if (
                window.confirm(
                  "🚨 EMERGENCY STOP\n\nThis will immediately cancel ALL open orders and stop trading.\n\nAre you sure?"
                )
              ) {
                emergencyStopMutation.mutate();
              }
            }}
          />
        </div>
        <div className="text-xs text-textMuted text-center flex items-center justify-center gap-1">
          <div className="w-2 h-2 bg-green-500 rounded-full animate-pulse"></div>
          {/* Phase 1: LIFETIME ledger figures (restart-safe). The session
              counters (bot.total_*) only fill in while the aggregate is
              loading or after a fetch error — same F2 incomplete marker on
              whichever source is displayed; unknown direction, never net. */}
          <span>
            Trading Active • {perf ? perf.totalTrades : (bot.total_trades ?? 0)}{" "}
            trades • $
            {Number(perf ? perf.totalPnL : bot.total_pnl || 0).toFixed(2)} P&L
            {(perf
              ? perf.unknownPnlFills
              : (bot.total_pnl_incomplete_fills ?? 0)) > 0
              ? ` (incomplete, ${
                  perf
                    ? perf.unknownPnlFills
                    : (bot.total_pnl_incomplete_fills ?? 0)
                } fills unknown)`
              : ""}
          </span>
        </div>
        {/* X4: wallet-owner proof gate (D1). Emergency stop stays exempt. */}
        <div className="text-xs text-textMuted text-center">
          Start, stop and resume require a wallet signature. Emergency stop does
          not.
        </div>
      </div>
    );
  }

  // STARTING state (transitional)
  if (currentState === "STARTING") {
    return (
      <div className="space-y-3">
        <ActionButton
          icon={<Loader2 className="w-4 h-4 animate-spin" />}
          label="Starting Bot..."
          variant="info"
          loading={true}
          disabled={true}
          onClick={() => {}}
        />
        <div className="text-xs text-warning text-center flex items-center justify-center gap-1">
          <Loader2 className="w-3 h-3 animate-spin" />
          <span>Initializing trading engine...</span>
        </div>
      </div>
    );
  }

  // STOPPING state (transitional)
  if (currentState === "STOPPING") {
    return (
      <div className="space-y-3">
        <ActionButton
          icon={<Loader2 className="w-4 h-4 animate-spin" />}
          label="Stopping Bot..."
          variant="info"
          loading={true}
          disabled={true}
          onClick={() => {}}
        />
        <div className="text-xs text-warning text-center flex items-center justify-center gap-1">
          <Loader2 className="w-3 h-3 animate-spin" />
          <span>Safely stopping trading engine...</span>
        </div>
      </div>
    );
  }

  // STOPPED state
  if (currentState === "STOPPED") {
    return (
      <div className="flex flex-col gap-3">
        {/* P0.1: a stop that could not verify its venue cleanup is NEVER
            presented as a clean "ready to trade" row — the verified residual
            + a read-only venue re-check come first. Renders null on clean
            stops (no marker). */}
        <CleanupIncompleteBanner
          forceStopReason={bot.forceStopReason}
          exchangeAccountId={bot.exchange_account_id}
          symbol={strategySymbol}
          residualAbandonedAt={bot.residualAbandonedAt}
          residualNormalizationHistory={
            bot.residualNormalizationHistory ?? null
          }
        />
        {/* Restarting creates a fresh bound bot, so the account is picked here. */}
        <AccountSizePicker
          accounts={activeAccounts}
          isLoading={accountsQuery.isLoading}
          selectedAccountId={effectiveAccountId}
          onSelectAccount={setSelectedAccountId}
          notionalAmount={notionalAmount}
          onNotionalChange={setNotionalAmount}
        />
        {unresolvedExposureMessage ? (
          <p
            className="text-xs text-red-300"
            role="alert"
            data-testid="unresolved-account-exposure"
          >
            {unresolvedExposureMessage}
          </p>
        ) : null}
        <ActionButton
          icon={<Play className="w-4 h-4" />}
          label="Resume Trading"
          variant="success"
          loading={isLoading}
          disabled={!canStart}
          onClick={() => startMutation.mutate()}
        />
        <div className="text-xs text-textMuted text-center">
          <CheckCircle className="w-3 h-3 inline mr-1" />
          Bot ready to trade • Last session: {bot.total_trades} trades
        </div>
        {/* X4: wallet-owner proof gate (D1). */}
        <div className="text-xs text-textMuted text-center">
          Requires a wallet signature.
        </div>
      </div>
    );
  }

  // ERROR or UNKNOWN state
  return (
    <div className="space-y-3">
      {/* P0.1: the residual fact persists across the next transition (the
          column is never reset) — an errored row may hold it too. */}
      <CleanupIncompleteBanner
        forceStopReason={bot.forceStopReason}
        exchangeAccountId={bot.exchange_account_id}
        symbol={strategySymbol}
      />
      <AccountSizePicker
        accounts={activeAccounts}
        isLoading={accountsQuery.isLoading}
        selectedAccountId={effectiveAccountId}
        onSelectAccount={setSelectedAccountId}
        notionalAmount={notionalAmount}
        onNotionalChange={setNotionalAmount}
      />
      <div className="flex gap-2">
        <ActionButton
          icon={<Square className="w-4 h-4" />}
          label="Stop Bot"
          variant="danger"
          loading={isLoading}
          onClick={() => stopMutation.mutate()}
        />
        {/* P0: with an existing bot this must RESUME it, never create a second
            one. `bot` is absent only before the first bot ever existed, in which
            case a plain start is correct. */}
        <ActionButton
          icon={<Play className="w-4 h-4" />}
          label={bot ? "Resume Bot" : "Start Bot"}
          variant="success"
          loading={isLoading}
          disabled={bot ? false : !canStart}
          onClick={() =>
            bot ? resumeMutation.mutate() : startMutation.mutate()
          }
        />
      </div>
      <div className="text-xs text-amber-400 text-center flex items-center justify-center gap-1">
        <AlertTriangle className="w-3 h-3" />
        <span>
          {bot?.needsUserAction
            ? "Action required: the trading engine was lost and this bot was NOT restarted automatically. Resume it when you are ready."
            : currentState === "UNKNOWN"
              ? "Connection lost • Resume restarts this bot without duplicating it"
              : "Bot in error state • Check logs for details"}
        </span>
      </div>
      {/* X4: stop and resume are gated (D1). */}
      <div className="text-xs text-textMuted text-center">
        Requires a wallet signature.
      </div>
    </div>
  );
};
