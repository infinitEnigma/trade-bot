-- Migration 032: persist PREPARED bot sessions without weakening admission guards.
--
-- The legacy `status` column deliberately remains unchanged: application writes
-- map PREPARED to STARTING. PREPARING run rows occupy their strategy but do not
-- reserve exposure; AUTHORIZATION_PENDING remains both strategy-occupied and
-- exposure-reserved.

-- Replace every single-column actual_state check, including the unnamed inline
-- check from migration 007, without touching checks on other columns.
DO $$
DECLARE
  constraint_name text;
  actual_state_attnum smallint;
BEGIN
  SELECT attnum INTO actual_state_attnum
    FROM pg_attribute
   WHERE attrelid = 'bot_instances'::regclass
     AND attname = 'actual_state'
     AND NOT attisdropped;

  IF actual_state_attnum IS NULL THEN
    RAISE EXCEPTION '032: bot_instances.actual_state does not exist';
  END IF;

  FOR constraint_name IN
    SELECT conname
      FROM pg_constraint
     WHERE conrelid = 'bot_instances'::regclass
       AND contype = 'c'
       AND conkey = ARRAY[actual_state_attnum]
  LOOP
    EXECUTE format(
      'ALTER TABLE bot_instances DROP CONSTRAINT %I', constraint_name);
  END LOOP;

  ALTER TABLE bot_instances
    ADD CONSTRAINT chk_bot_actual_state_valid
    CHECK (actual_state IN (
      'STOPPED', 'STARTING', 'PREPARED', 'RUNNING', 'STOPPING', 'ERROR', 'UNKNOWN'
    ));
END $$;

-- One live-or-parked session per account. Hold a write-blocking table lock
-- while checking duplicates and replacing the index. This prevents a PREPARED
-- session from slipping through the old predicate between the check and the
-- expanded index becoming valid. Readers remain available during the build.
DO $$
DECLARE dupes integer;
BEGIN
  LOCK TABLE bot_instances IN SHARE MODE;

  SELECT COUNT(*) INTO dupes FROM (
    SELECT 1
      FROM bot_instances
     WHERE exchange_account_id IS NOT NULL
       AND (
         actual_state IN ('STARTING', 'PREPARED', 'RUNNING')
         OR (desired_state = 'RUNNING' AND actual_state IN ('UNKNOWN', 'ERROR'))
       )
     GROUP BY exchange_account_id
    HAVING COUNT(*) > 1
  ) AS d;
  IF dupes > 0 THEN
    RAISE EXCEPTION
      '032: % exchange account(s) already have duplicate live-or-parked sessions; resolve them before retrying',
      dupes;
  END IF;

  EXECUTE $index$
    CREATE UNIQUE INDEX bot_instances_one_live_per_account_v032
      ON bot_instances (exchange_account_id)
      WHERE actual_state IN ('STARTING', 'PREPARED', 'RUNNING')
         OR (desired_state = 'RUNNING' AND actual_state IN ('UNKNOWN', 'ERROR'))
  $index$;
  EXECUTE 'DROP INDEX IF EXISTS bot_instances_one_live_per_account';
  EXECUTE 'ALTER INDEX bot_instances_one_live_per_account_v032
    RENAME TO bot_instances_one_live_per_account';
END $$;

-- PREPARING reserves no exposure, but it must occupy its strategy so another
-- session cannot start the same strategy during preparation. Admitted runs
-- remain occupied until authorization completes or reconciliation resolves.
-- Keep the duplicate check, index build, and swap under one write-blocking lock
-- so starts on different exchange accounts cannot create conflicting
-- PREPARING runs during the replacement.
DO $$
DECLARE dupes integer;
BEGIN
  LOCK TABLE strategy_runs IN SHARE MODE;

  SELECT COUNT(*) INTO dupes FROM (
    SELECT 1
      FROM strategy_runs
     WHERE state IN ('PREPARING', 'STARTING', 'RUNNING', 'AUTHORIZATION_PENDING')
     GROUP BY strategy_id
    HAVING COUNT(*) > 1
  ) AS d;
  IF dupes > 0 THEN
    RAISE EXCEPTION
      '032: % strateg(ies) already have duplicate occupied runs; resolve them before retrying',
      dupes;
  END IF;

  EXECUTE $index$
    CREATE UNIQUE INDEX strategy_runs_one_active_per_strategy_v032
      ON strategy_runs (strategy_id)
      WHERE state IN ('PREPARING', 'STARTING', 'RUNNING', 'AUTHORIZATION_PENDING')
  $index$;
  EXECUTE 'DROP INDEX IF EXISTS strategy_runs_one_active_per_strategy';
  EXECUTE 'ALTER INDEX strategy_runs_one_active_per_strategy_v032
    RENAME TO strategy_runs_one_active_per_strategy';
END $$;
