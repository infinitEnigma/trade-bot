import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, waitFor, fireEvent } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useAuthStore } from "../../../auth/hooks/useAuth";
import { UserLevel, StrategyType } from "../../../../shared/types";
import { marketApi, tradingApi } from "../../../../infrastructure/api";
import { accountsApi } from "../../../../infrastructure/api/accounts";
import { useBotState } from "../../../bots/hooks/useBotLifecycle";
import { BotInstance } from "../../../strategies/types/strategies.types";
import { BotControls } from "./BotControls";

/** Minimal state surface the component reads (the hook itself is mocked). */
const botState = (actualState: string) =>
  ({
    actualState,
    isTransitional: false,
    isConnectionLost: false,
  }) as unknown as ReturnType<typeof useBotState>;

/** Seed the auth store the component gates on. */
const setUser = (user: unknown) => {
  useAuthStore.setState({
    user: user as never,
    isAuthenticated: user !== null,
    isLoading: false,
  });
};

// The start/stop flow calls the management API + accounts list + bot state.
// All network is mocked; these tests pin the VERIFIED gating contract:
// any VERIFIED user sees bot controls, below VERIFIED sees the upgrade gate,
// and QUALIFIED_ALPHA is never required.
vi.mock("../../../../infrastructure/api", () => ({
  tradingApi: {
    getBotInstances: vi.fn(),
    getEngineStatus: vi.fn(),
    startBot: vi.fn(),
    stopBot: vi.fn(),
    resumeBot: vi.fn(),
    emergencyStop: vi.fn(),
  },
  authApi: {
    checkQualification: vi.fn(),
  },
  // P0.1: the CleanupIncompleteBanner mounted in the STOPPED/ERROR branches
  // reads these on "Re-check venue" (read-only venue re-verification).
  marketApi: {
    getPositions: vi.fn(),
    getOpenOrders: vi.fn(),
    getAdmissionPreflight: vi.fn(),
    getTvHistory: vi.fn(),
    getVenueSymbols: vi.fn(),
  },
}));

vi.mock("../../../../infrastructure/api/accounts", () => ({
  accountsApi: {
    listAccounts: vi
      .fn()
      .mockResolvedValue({ success: true, data: { accounts: [] } }),
  },
}));

vi.mock("../../../../shared/utils/toast", () => ({
  // The helpers BotControls actually calls.
  OperationToasts: {
    botStarted: vi.fn(),
    botStopped: vi.fn(),
    botEmergencyStop: vi.fn(),
    botError: vi.fn(),
    qualificationSuccess: vi.fn(),
    qualificationFailed: vi.fn(),
  },
}));

vi.mock("../../../bots/hooks/useBotLifecycle", () => ({
  BOT_INSTANCES_QUERY_KEY: ["bot-instances"],
  useBotState: vi.fn(() => ({
    actualState: "UNKNOWN",
    isTransitional: false,
    isConnectionLost: false,
  })),
  useBotsList: vi.fn(() => ({ bots: [] })),
}));

// X4: the wallet-proof hook. Default returns no proof (flag off); individual
// tests override getWalletProof to assert the proof is threaded through.
const mockGetWalletProof = vi.fn().mockResolvedValue(undefined);
vi.mock("../../../../shared/hooks/useWalletProof", () => ({
  useWalletProof: () => ({ getWalletProof: mockGetWalletProof }),
}));

// Phase 1: the RUNNING line's lifetime ledger aggregate (hook seam mocked,
// the useRecentTrades precedent). Null by default → session fallback, which
// keeps the existing payload tests deterministic.
const perfByStrategy: Record<string, unknown> = {};
vi.mock("../../hooks/useStrategyPerformance", () => ({
  useStrategyPerformance: (strategyId?: string) => ({
    performance: (strategyId && perfByStrategy[strategyId]) || null,
    isLoading: false,
    error: null,
    dataUpdatedAt: 0,
  }),
  strategyPerformanceQueryKey: (id?: string) => [
    "strategy-performance",
    id ?? null,
  ],
}));

const renderWithClient = (ui: React.ReactElement) => {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>{ui}</QueryClientProvider>
  );
};

describe("BotControls access gating", () => {
  beforeEach(() => {
    setUser(null);
  });

  describe("BotControls grid exposure preflight", () => {
    it("shows the current account budget and maximum order size", async () => {
      setUser({
        id: "u1",
        email: "v@example.com",
        username: "verified",
        userLevel: UserLevel.VERIFIED,
        roles: [],
        createdAt: new Date(),
        updatedAt: new Date(),
      });
      vi.mocked(accountsApi.listAccounts).mockResolvedValue({
        success: true,
        data: {
          accounts: [
            {
              id: "acct-1",
              userId: "u1",
              exchange: "lighter",
              environment: "testnet",
              accountRef: "3119",
              status: "ACTIVE",
              createdAt: "2026-01-01T00:00:00.000Z",
              updatedAt: "2026-01-01T00:00:00.000Z",
            },
          ],
        },
      });
      vi.mocked(marketApi.getAdmissionPreflight).mockResolvedValue({
        success: true,
        data: {
          availableFunds: 10000,
          cap: 5000,
          existingExposure: 0,
          pendingNotional: 0,
          remainingBudget: 5000,
        },
      });
      vi.mocked(marketApi.getTvHistory).mockResolvedValue({
        success: true,
        stale: false,
        freshness: { isStale: false, dataSource: "test" },
        data: {
          t: [Math.floor(Date.now() / 1000)],
          c: [1525.08],
        },
      });
      vi.mocked(marketApi.getVenueSymbols).mockResolvedValue({
        success: true,
        data: { available: true, symbols: ["ETH"] },
      });

      renderWithClient(
        <BotControls
          strategyId="strategy-1"
          strategySymbol="ETH"
          strategyExchange="lighter"
          strategyEnvironment="testnet"
          strategyGridConfig={{
            gridSize: 10,
            gridRange: 5,
            orderQuantity: 1,
          }}
          onStatusChange={() => {}}
        />
      );

      expect(
        await screen.findByText("Strategy exposure preflight")
      ).toBeVisible();
      expect(screen.getByText("Maximum order size")).toBeVisible();
      expect(screen.getByText(/0\.539/)).toBeVisible();
      expect(
        screen.getByText(/exceeds the current account budget/)
      ).toBeVisible();
    });
  });

  it("renders the start flow for a VERIFIED user without QUALIFIED_ALPHA", async () => {
    setUser({
      id: "u1",
      email: "v@example.com",
      username: "verified",
      userLevel: UserLevel.VERIFIED,
      roles: [],
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    renderWithClient(
      <BotControls strategyId="strategy-1" onStatusChange={() => {}} />
    );

    await waitFor(() => {
      expect(screen.getByText("Start Trading Bot")).toBeInTheDocument();
    });
    expect(
      screen.queryByText("Alpha Testing Access Required")
    ).not.toBeInTheDocument();
  });

  it("gates below VERIFIED behind the verification upgrade path", async () => {
    setUser({
      id: "u2",
      email: "b@example.com",
      username: "basic",
      userLevel: UserLevel.BASIC,
      roles: [],
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    renderWithClient(
      <BotControls strategyId="strategy-1" onStatusChange={() => {}} />
    );

    await waitFor(() => {
      expect(screen.getByText("Verification Required")).toBeInTheDocument();
    });
    expect(screen.queryByText("Start Trading Bot")).not.toBeInTheDocument();
  });
});

/**
 * L19: stop / emergency-stop must send the bot-instance id — the same value
 * `GET /api/bot/management/instances` returns in `id`. `/management/stop`
 * resolves the bot with `findBot(botId)`, so a strategy id 404s.
 */
describe("BotControls stop payload (L19)", () => {
  const verifiedUser = {
    id: "u1",
    email: "v@example.com",
    username: "verified",
    userLevel: UserLevel.VERIFIED,
    roles: [],
    createdAt: new Date(),
    updatedAt: new Date(),
  };

  // The row as the shared ["bot-instances"] cache holds it (022 shim-drop):
  // `id` is the session id; strategy resolution uses `runs`.
  const botRow: BotInstance = {
    id: "bot-1",
    status: "RUNNING" as const,
    total_trades: 0,
    total_pnl: 0,
    last_updated: "2026-09-29T12:00:00.000Z",
    config: {
      type: StrategyType.GRID,
      config: {
        symbol: "PERP_BTC_USDC",
        leverage: 1,
        gridSize: 10,
        gridRange: 5,
        orderQuantity: 1,
      },
    },
  };

  beforeEach(() => {
    setUser(verifiedUser);
    // Default: live state unknown, which renders the "Stop Bot" control.
    vi.mocked(useBotState).mockReturnValue(botState("UNKNOWN"));
  });

  it("sends the bot id, not the strategy id, to stop", async () => {
    vi.mocked(tradingApi.stopBot).mockResolvedValue({ success: true });

    renderWithClient(
      <BotControls
        strategyId="strategy-1"
        bot={botRow}
        onStatusChange={() => {}}
      />
    );

    fireEvent.click(await screen.findByText("Stop Bot"));

    await waitFor(() =>
      expect(tradingApi.stopBot).toHaveBeenCalledWith("bot-1", undefined)
    );
    expect(tradingApi.stopBot).not.toHaveBeenCalledWith("strategy-1");
  });

  // P0 (2026-10-05): the UNKNOWN branch used to offer a button labelled
  // "Restart Bot" that called startBot — which INSERTS a new bot, giving a
  // crashed bot a second live sibling on the same venue account. It must
  // resume the SAME bot id instead.
  it("resumes the existing bot instead of starting a new one when UNKNOWN", async () => {
    vi.mocked(tradingApi.resumeBot).mockResolvedValue({ success: true });

    renderWithClient(
      <BotControls
        strategyId="strategy-1"
        bot={botRow}
        onStatusChange={() => {}}
      />
    );

    fireEvent.click(await screen.findByText("Resume Bot"));

    await waitFor(() =>
      expect(tradingApi.resumeBot).toHaveBeenCalledWith("bot-1", undefined)
    );
    expect(tradingApi.startBot).not.toHaveBeenCalled();
  });

  // P0-3: when the backend reports an unresolved needs-action marker the UI must
  // say the engine was lost and the bot was NOT auto-restarted, next to Resume.
  it("surfaces the action-required notice when the backend flags the bot", async () => {
    vi.mocked(useBotState).mockReturnValue(botState("UNKNOWN"));

    renderWithClient(
      <BotControls
        strategyId="strategy-1"
        bot={{ ...botRow, needsUserAction: true }}
        onStatusChange={() => {}}
      />
    );

    expect(
      await screen.findByText(/Action required: the trading engine was lost/i)
    ).toBeInTheDocument();
    // The recovery affordance is still offered alongside it.
    expect(screen.getByText("Resume Bot")).toBeInTheDocument();
  });

  it("does not claim action is required when the backend flags nothing", async () => {
    vi.mocked(useBotState).mockReturnValue(botState("UNKNOWN"));

    renderWithClient(
      <BotControls
        strategyId="strategy-1"
        bot={botRow}
        onStatusChange={() => {}}
      />
    );

    await screen.findByText("Resume Bot");
    expect(screen.queryByText(/Action required/i)).not.toBeInTheDocument();
  });

  it("sends the bot id to stop and emergency-stop while RUNNING", async () => {
    vi.mocked(tradingApi.stopBot).mockResolvedValue({ success: true });
    vi.mocked(tradingApi.emergencyStop).mockResolvedValue({ success: true });
    vi.spyOn(window, "confirm").mockReturnValue(true);
    vi.mocked(useBotState).mockReturnValue(botState("RUNNING"));

    renderWithClient(
      <BotControls
        strategyId="strategy-1"
        bot={botRow}
        onStatusChange={() => {}}
      />
    );

    fireEvent.click(await screen.findByText("Stop Trading"));
    await waitFor(() =>
      expect(tradingApi.stopBot).toHaveBeenCalledWith("bot-1", undefined)
    );

    fireEvent.click(screen.getByText("Emergency Stop"));
    await waitFor(() =>
      expect(tradingApi.emergencyStop).toHaveBeenCalledWith("bot-1")
    );

    expect(tradingApi.stopBot).not.toHaveBeenCalledWith("strategy-1");
    expect(tradingApi.emergencyStop).not.toHaveBeenCalledWith("strategy-1");
  });

  // X4: start/stop/resume sign a wallet proof and thread it into the API call;
  // emergency-stop never does.
  describe("X4 wallet-proof threading", () => {
    const proof = { nonce: "n1", address: "0xabc", signature: "0xsig" };

    beforeEach(() => {
      mockGetWalletProof.mockReset();
      mockGetWalletProof.mockResolvedValue(undefined);
    });

    it("threads the signed proof into stop", async () => {
      vi.mocked(tradingApi.stopBot).mockResolvedValue({ success: true });
      mockGetWalletProof.mockResolvedValue(proof);

      renderWithClient(
        <BotControls
          strategyId="strategy-1"
          bot={botRow}
          onStatusChange={() => {}}
        />
      );

      fireEvent.click(await screen.findByText("Stop Bot"));
      await waitFor(() =>
        expect(tradingApi.stopBot).toHaveBeenCalledWith("bot-1", proof)
      );
      expect(mockGetWalletProof).toHaveBeenCalledWith("bot:stop");
    });

    it("threads the signed proof into resume", async () => {
      vi.mocked(tradingApi.resumeBot).mockResolvedValue({ success: true });
      mockGetWalletProof.mockResolvedValue(proof);

      renderWithClient(
        <BotControls
          strategyId="strategy-1"
          bot={botRow}
          onStatusChange={() => {}}
        />
      );

      fireEvent.click(await screen.findByText("Resume Bot"));
      await waitFor(() =>
        expect(tradingApi.resumeBot).toHaveBeenCalledWith("bot-1", proof)
      );
      expect(mockGetWalletProof).toHaveBeenCalledWith("bot:resume");
    });

    it("does not call stop when the proof is refused (friendly throw)", async () => {
      mockGetWalletProof.mockRejectedValue(
        new Error("Connect the wallet linked to your account.")
      );

      renderWithClient(
        <BotControls
          strategyId="strategy-1"
          bot={botRow}
          onStatusChange={() => {}}
        />
      );

      fireEvent.click(await screen.findByText("Stop Bot"));
      await waitFor(() => expect(tradingApi.stopBot).not.toHaveBeenCalled());
    });

    it("emergency-stop never requests or sends a proof", async () => {
      vi.mocked(tradingApi.emergencyStop).mockResolvedValue({ success: true });
      vi.spyOn(window, "confirm").mockReturnValue(true);
      vi.mocked(useBotState).mockReturnValue(botState("RUNNING"));

      renderWithClient(
        <BotControls
          strategyId="strategy-1"
          bot={botRow}
          onStatusChange={() => {}}
        />
      );

      fireEvent.click(await screen.findByText("Emergency Stop"));
      await waitFor(() =>
        expect(tradingApi.emergencyStop).toHaveBeenCalledWith("bot-1")
      );
      expect(mockGetWalletProof).not.toHaveBeenCalled();
    });
  });
});

/**
 * Phase 1 (strategy-page PnL): the RUNNING line shows the LIFETIME ledger
 * aggregate — restart-safe, unlike the session counters (every start inserts
 * a fresh session row, zeroing bot.total_pnl). Session figures remain the
 * loading/error fallback; the F2 incomplete marker rides whichever source is
 * displayed.
 */
describe("BotControls RUNNING line (Phase 1 ledger PnL)", () => {
  const verifiedUser = {
    id: "u1",
    email: "v@example.com",
    username: "verified",
    userLevel: UserLevel.VERIFIED,
    roles: [],
    createdAt: new Date(),
    updatedAt: new Date(),
  };

  // A FRESH session row: total_trades/total_pnl are 0 because this bot just
  // started — the strategy's real history lives in the ledger aggregate.
  const freshBotRow: BotInstance = {
    id: "bot-1",
    status: "RUNNING" as const,
    total_trades: 0,
    total_pnl: 0,
    last_updated: "2026-10-18T12:00:00.000Z",
    config: {
      type: StrategyType.GRID,
      config: {
        symbol: "PERP_BTC_USDC",
        leverage: 1,
        gridSize: 10,
        gridRange: 5,
        orderQuantity: 1,
      },
    },
  };

  beforeEach(() => {
    setUser(verifiedUser);
    for (const key of Object.keys(perfByStrategy)) delete perfByStrategy[key];
    vi.mocked(useBotState).mockReturnValue(botState("RUNNING"));
  });

  it("shows the lifetime aggregate over a zeroed fresh session (restart-survival)", async () => {
    perfByStrategy["strategy-1"] = {
      totalTrades: 5,
      totalPnL: 12.5,
      unknownPnlFills: 1,
    };

    renderWithClient(
      <BotControls
        strategyId="strategy-1"
        bot={freshBotRow}
        onStatusChange={() => {}}
      />
    );

    // Lifetime figures — NOT the fresh session's 0 trades / $0.00 P&L.
    expect(await screen.findByText(/Trading Active/)).toBeInTheDocument();
    expect(screen.getByText(/5 trades/)).toBeInTheDocument();
    expect(screen.getByText(/\$12\.50 P&L/)).toBeInTheDocument();
    expect(screen.getByText(/incomplete, 1 fills unknown/)).toBeInTheDocument();
  });

  it("falls back to the session counters while the aggregate is unavailable", async () => {
    renderWithClient(
      <BotControls
        strategyId="strategy-1"
        bot={freshBotRow}
        onStatusChange={() => {}}
      />
    );

    // No aggregate → the session's own counters fill the line (0 trades,
    // $0.00) — the line never goes blank mid-session.
    expect(await screen.findByText(/0 trades/)).toBeInTheDocument();
    expect(screen.getByText(/\$0\.00 P&L/)).toBeInTheDocument();
  });
});
