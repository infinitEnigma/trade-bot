import { BotLifecycleRepositoryAdapter } from "../../src/infrastructure/adapters/repositories/bot-lifecycle-repository.adapter";
import { query, transaction } from "../../src/database/pool";
import type { LifecycleTx } from "../../src/core/bots/lifecycle/lifecycle-repository.port";
import type {
  LifecycleEventInput,
  PersistTransitionInput,
} from "../../src/core/bots/lifecycle/types";

jest.mock("../../src/database/pool", () => {
  const mockQuery = jest.fn();
  return {
    query: mockQuery,
    transaction: jest.fn(
      async (callback: (client: { query: typeof mockQuery }) => unknown) =>
        callback({ query: mockQuery })
    ),
  };
});

jest.mock("../../src/core/logging", () => ({
  contextLogger: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  },
}));

const mockQuery = query as jest.Mock;
const mockTransaction = transaction as jest.Mock;
const adapter = new BotLifecycleRepositoryAdapter();

const preparedInput: PersistTransitionInput = {
  desiredState: "RUNNING",
  actualState: "PREPARED",
  engineId: "engine-1",
  startedAt: null,
  stoppedAt: null,
};

const event: LifecycleEventInput = {
  eventType: "START_REQUESTED",
  fromState: "STOPPED",
  toState: "STARTING",
  correlationId: "correlation-1",
  messageId: "message-1",
  metadata: {},
};

describe("PREPARED bot lifecycle persistence", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockQuery.mockResolvedValue({ rows: [], rowCount: 1 });
    mockTransaction.mockImplementation(
      async (callback: (client: { query: typeof mockQuery }) => unknown) =>
        callback({ query: mockQuery })
    );
  });

  it.each([
    [
      "persistTransition",
      () => adapter.persistTransition("bot-1", preparedInput, "STARTING"),
    ],
    [
      "persistStartTx",
      () =>
        adapter.persistStartTx("bot-1", null, preparedInput, "STARTING", event),
    ],
    [
      "persistStopTx",
      () => adapter.persistStopTx("bot-1", preparedInput, "STARTING"),
    ],
  ])("%s maps legacy status to STARTING", async (_name, persist) => {
    mockQuery.mockImplementation(async (sql: string) => {
      if (sql.startsWith("SELECT exchange_account_id FROM bot_instances")) {
        return { rows: [{ exchange_account_id: null }], rowCount: 1 };
      }
      return { rows: [], rowCount: 1 };
    });

    await persist();

    const update = mockQuery.mock.calls.find(call =>
      String(call[0]).includes("UPDATE bot_instances")
    );
    expect(update).toBeDefined();
    expect(update[1][2]).toBe("PREPARED");
    expect(update[1][3]).toBe("STARTING");
  });

  it("includes PREPARING and admitted runs in both strategy guards", async () => {
    const tx = { query: mockQuery } as unknown as LifecycleTx;

    await adapter.findLiveRunForStrategy("strategy-1");
    await adapter.findLiveRunForStrategyTx(tx, "strategy-1");

    const guards = mockQuery.mock.calls.filter(call =>
      String(call[0]).includes("FROM strategy_runs")
    );
    expect(guards).toHaveLength(2);
    for (const [sql] of guards) {
      expect(sql).toContain(
        "state IN ('PREPARING', 'STARTING', 'RUNNING', 'AUTHORIZATION_PENDING')"
      );
    }
  });

  it("includes PREPARED in both account-session guards", async () => {
    const tx = { query: mockQuery } as unknown as LifecycleTx;

    await adapter.findLiveSessionForAccount("account-1");
    await adapter.findLiveSessionForAccountTx(tx, "account-1");

    const guards = mockQuery.mock.calls.filter(call =>
      String(call[0]).includes("FROM bot_instances")
    );
    expect(guards).toHaveLength(2);
    for (const [sql] of guards) {
      expect(sql).toContain(
        "actual_state IN ('STARTING', 'PREPARED', 'RUNNING')"
      );
    }
  });

  it("keeps PREPARING outside pending exposure while counting admitted runs", async () => {
    mockQuery.mockResolvedValue({ rows: [{ total: "12.5" }], rowCount: 1 });

    await expect(
      adapter.sumPendingRunNotionalForAccount("account-1")
    ).resolves.toBe(12.5);

    const [sql] = mockQuery.mock.calls[0];
    expect(sql).toContain(
      "r.state IN ('STOPPED', 'STARTING', 'AUTHORIZATION_PENDING')"
    );
    expect(sql).not.toContain("'PREPARING'");
  });

  it("keeps PREPARED in desired-stopped and transitional reconciliation queries", async () => {
    await adapter.findDesiredStoppedButActiveBots();
    await adapter.findStuckTransitionalBots(30);

    expect(mockQuery.mock.calls[0][0]).toContain(
      "actual_state IN ('STARTING', 'PREPARED', 'RUNNING', 'STOPPING')"
    );
    expect(mockQuery.mock.calls[1][0]).toContain(
      "actual_state IN ('STARTING', 'PREPARED', 'STOPPING')"
    );
  });
});
