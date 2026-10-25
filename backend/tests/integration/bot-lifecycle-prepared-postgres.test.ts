import { randomUUID } from "crypto";
import { query } from "../../src/database/pool";
import { BotLifecycleRepositoryAdapter } from "../../src/infrastructure/adapters/repositories/bot-lifecycle-repository.adapter";

describe("PREPARED lifecycle persistence (PostgreSQL)", () => {
  const userId = randomUUID();
  const accountId = randomUUID();
  const secondAccountId = randomUUID();
  const strategyIds = [randomUUID(), randomUUID(), randomUUID()];
  const botId = randomUUID();
  const secondBotId = randomUUID();
  let databaseReady = false;

  beforeAll(async () => {
    let schema: { ready: boolean };
    try {
      const result = await query<{ ready: boolean }>(`
        SELECT
          EXISTS (
            SELECT 1 FROM pg_constraint
             WHERE conrelid = 'bot_instances'::regclass
               AND conname = 'chk_bot_actual_state_valid'
               AND pg_get_constraintdef(oid) LIKE '%PREPARED%'
          )
          AND EXISTS (
            SELECT 1 FROM pg_index
             WHERE indexrelid = to_regclass('bot_instances_one_live_per_account')
               AND indisvalid
               AND pg_get_indexdef(indexrelid) LIKE '%PREPARED%'
          )
          AND EXISTS (
            SELECT 1 FROM pg_index
             WHERE indexrelid = to_regclass('strategy_runs_one_active_per_strategy')
               AND indisvalid
               AND pg_get_indexdef(indexrelid) LIKE '%PREPARING%'
          ) AS ready
      `);
      schema = result.rows[0];
    } catch (error) {
      console.warn(
        "PREPARED PostgreSQL regression skipped: database unavailable",
        error instanceof Error ? error.message : String(error)
      );
      return;
    }

    if (!schema?.ready) {
      console.warn(
        "PREPARED PostgreSQL regression skipped: migration 032 is not applied"
      );
      return;
    }
    databaseReady = true;

    await query(
      `INSERT INTO users (id, email, password_hash)
       VALUES ($1, $2, 'prepared-regression-test')`,
      [userId, `prepared-${userId}@example.test`]
    );
    await query(
      `INSERT INTO exchange_accounts
         (id, user_id, exchange, environment, account_ref, credentials_encrypted, status)
       VALUES
         ($1, $3, 'lighter', 'testnet', $4, 'test-credentials', 'ACTIVE'),
         ($2, $3, 'lighter', 'testnet', $5, 'test-credentials', 'ACTIVE')`,
      [
        accountId,
        secondAccountId,
        userId,
        `account-${accountId}`,
        `account-${secondAccountId}`,
      ]
    );
    for (const [index, strategyId] of strategyIds.entries()) {
      await query(
        `INSERT INTO strategies (id, user_id, name, type)
         VALUES ($1, $2, $3, 'GRID')`,
        [strategyId, userId, `prepared-regression-${index}`]
      );
    }
    await query(
      `INSERT INTO bot_instances
         (id, user_id, exchange_account_id, status, desired_state, actual_state)
       VALUES ($1, $3, $4, 'STARTING', 'RUNNING', 'STARTING'),
              ($2, $3, $5, 'STOPPED', 'STOPPED', 'STOPPED')`,
      [botId, secondBotId, userId, accountId, secondAccountId]
    );
  });

  afterAll(async () => {
    if (!databaseReady) return;
    await query("DELETE FROM users WHERE id = $1", [userId]);
  });

  it("persists PREPARED, enforces both uniqueness guards, and excludes preparation from exposure", async () => {
    if (!databaseReady) return;

    const adapter = new BotLifecycleRepositoryAdapter();
    expect(
      await adapter.persistTransition(
        botId,
        {
          desiredState: "RUNNING",
          actualState: "PREPARED",
          engineId: "prepared-test-engine",
        },
        "STARTING"
      )
    ).toBe(true);

    const persisted = await query<{
      actual_state: string;
      status: string;
    }>("SELECT actual_state, status FROM bot_instances WHERE id = $1", [botId]);
    expect(persisted.rows[0]).toEqual({
      actual_state: "PREPARED",
      status: "STARTING",
    });

    await expect(
      query(
        `INSERT INTO bot_instances
           (user_id, exchange_account_id, status, desired_state, actual_state)
         VALUES ($1, $2, 'STARTING', 'RUNNING', 'PREPARED')`,
        [userId, accountId]
      )
    ).rejects.toMatchObject({ code: "23505" });

    await query(
      `INSERT INTO strategy_runs
         (bot_id, strategy_id, notional_amount, state)
       VALUES ($1, $2, 100, 'PREPARING')`,
      [botId, strategyIds[0]]
    );
    await expect(
      query(
        `INSERT INTO strategy_runs
           (bot_id, strategy_id, notional_amount, state)
         VALUES ($1, $2, 100, 'PREPARING')`,
        [secondBotId, strategyIds[0]]
      )
    ).rejects.toMatchObject({ code: "23505" });

    await query(
      `INSERT INTO strategy_runs
         (bot_id, strategy_id, notional_amount, state)
       VALUES ($1, $2, 200, 'PREPARING'),
              ($1, $3, 30, 'AUTHORIZATION_PENDING')`,
      [botId, strategyIds[1], strategyIds[2]]
    );
    await expect(
      adapter.sumPendingRunNotionalForAccount(accountId)
    ).resolves.toBe(30);
  });
});
