const poolPromise = require('./index.js');
const logger = require('../utils/logger');

//postgres
const initializeDatabase = async () => {
  const pool = await poolPromise;
  const client = await pool.connect();
  try {
    logger.info('Initializing database schema...');

    // It's good practice to wrap table creation in transactions
    // and check for existence to prevent errors on subsequent runs.
    await client.query('BEGIN');

    const createUsersTableQuery = `
      CREATE TABLE IF NOT EXISTS users (
        id SERIAL PRIMARY KEY,
        user_id VARCHAR(255) UNIQUE NOT NULL, -- Firebase UID
        name VARCHAR(255) NOT NULL,
        phone VARCHAR(20) UNIQUE,
        phone_verified BOOLEAN DEFAULT false,
        balance DECIMAL(10, 2) DEFAULT 0.00 NOT NULL,
        email VARCHAR(255) UNIQUE NOT NULL,
        profile_image_url TEXT, -- URL for the user's profile picture
        fcm_token TEXT, -- For sending push notifications
        status VARCHAR(20) DEFAULT 'active' CHECK (status IN ('active', 'inactive', 'suspended')),
        role VARCHAR(20) DEFAULT 'user' CHECK (role IN ('user', 'admin', 'developer')),
        created_at TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW()
      );`;

    const createMpesaCallbacksTableQuery = `
      CREATE TABLE IF NOT EXISTS mpesa_callbacks (
        id SERIAL PRIMARY KEY,
        callback_type VARCHAR(20),
        payload JSONB NOT NULL,
        is_processed BOOLEAN DEFAULT false,
        processing_notes TEXT,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW()
      );`;

    const createAppSettingsTableQuery = `
      CREATE TABLE IF NOT EXISTS app_settings (
        key VARCHAR(100) PRIMARY KEY,
        value JSONB NOT NULL,
        description TEXT,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW()
      );`;

    const createBoothsTableQuery = `
      CREATE TABLE IF NOT EXISTS booths (
        id SERIAL PRIMARY KEY,
        booth_uid VARCHAR(100) UNIQUE NOT NULL, -- e.g., 'booth-001'
        name VARCHAR(255),
        location_address TEXT,
        latitude DECIMAL(9, 6),
        longitude DECIMAL(9, 6),
        status VARCHAR(50) NOT NULL DEFAULT 'offline' CHECK (status IN ('online', 'offline', 'maintenance')),
        created_at TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW()
      );
    `;

    const createBatteriesTableQuery = `
      CREATE TABLE IF NOT EXISTS batteries (
        id SERIAL PRIMARY KEY,
        battery_uid VARCHAR(100) UNIQUE NOT NULL, -- A unique serial number for the battery
        charge_level_percent INT DEFAULT 100 CHECK (charge_level_percent BETWEEN 0 AND 100),
        health_status VARCHAR(50) NOT NULL DEFAULT 'good' CHECK (health_status IN ('good', 'degraded', 'faulty')),
        withdrawn_at TIMESTAMPTZ, -- When an admin withdrew the battery from the rental pool
        withdrawal_reason VARCHAR(255), -- Reason the battery was withdrawn (e.g. 'Damaged')
        withdrawal_notes TEXT,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW(),
        UNIQUE(battery_uid)
      );
    `;

    const createBoothSlotsTableQuery = `
      CREATE TABLE IF NOT EXISTS booth_slots (
        id SERIAL PRIMARY KEY,
        booth_id INT NOT NULL REFERENCES booths(id) ON DELETE CASCADE,
        slot_identifier VARCHAR(50) NOT NULL, -- e.g., 'A01', 'B05'
        status VARCHAR(50) NOT NULL DEFAULT 'available' CHECK (status IN ('available', 'occupied', 'opening', 'maintenance', 'faulty', 'offline', 'disabled')),
        current_battery_id INT REFERENCES batteries(id) ON DELETE SET NULL,
        charge_level_percent INT CHECK (charge_level_percent BETWEEN 0 AND 100), -- Mirrored from Firebase for quick lookups
        door_status VARCHAR(20) DEFAULT 'closed' CHECK (door_status IN ('open', 'closed', 'locked')), -- Mirrored from Firebase
        is_charging BOOLEAN DEFAULT FALSE,
        telemetry JSONB, -- To store the full telemetry object from Firebase
        created_at TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW(),
        last_seen_at TIMESTAMPTZ, -- To track when the last telemetry was received
        UNIQUE(booth_id, slot_identifier) -- A slot identifier must be unique within its booth
      );
    `;

    const createDepositsTableQuery = `
      CREATE TABLE IF NOT EXISTS deposits (
        id SERIAL PRIMARY KEY,
        user_id VARCHAR(255) NOT NULL REFERENCES users(user_id) ON DELETE CASCADE, -- Firebase UID of the user
        booth_id INT NOT NULL REFERENCES booths(id),
        slot_id INT NOT NULL REFERENCES booth_slots(id),
        battery_id INT REFERENCES batteries(id) ON DELETE SET NULL,
        consumed_deposit_id INT REFERENCES deposits(id) ON DELETE SET NULL, -- Links a withdrawal to the deposit it consumes
        session_type VARCHAR(20) NOT NULL CHECK (session_type IN ('deposit', 'withdrawal', 'rental')),
        initial_charge_level INT, -- Stored on deposit
        amount DECIMAL(10, 2) NOT NULL DEFAULT 0.00, -- Amount charged for the session
        mpesa_checkout_id VARCHAR(255) UNIQUE, -- For tracking payment status
        status VARCHAR(50) NOT NULL CHECK (status IN ('pending', 'opening', 'in_progress', 'completed', 'failed', 'cancelled', 'redeemed', 'manual')),
        started_at TIMESTAMPTZ DEFAULT NOW(),
        completed_at TIMESTAMPTZ,
        notes TEXT, -- For logging reasons for state changes (e.g., auto-cancellation)
        created_at TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW()
      );
    `;

    const createProblemReportsTableQuery = `
      CREATE TABLE IF NOT EXISTS problem_reports (
        id SERIAL PRIMARY KEY,
        user_id VARCHAR(255) NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
        booth_id INT REFERENCES booths(id) ON DELETE SET NULL,
        slot_id INT REFERENCES booth_slots(id) ON DELETE SET NULL,
        battery_id INT REFERENCES batteries(id) ON DELETE SET NULL,
        report_type VARCHAR(50) NOT NULL CHECK (report_type IN ('battery_issue', 'slot_issue', 'general_feedback')),
        description TEXT NOT NULL,
        status VARCHAR(50) DEFAULT 'open' CHECK (status IN ('open', 'investigating', 'resolved', 'wont_fix')),
        resolved_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW(),
        -- Ensure at least one of the reported items is not null
        CHECK (booth_id IS NOT NULL OR battery_id IS NOT NULL)
      );
    `;


    const applyTrigger = async (tableName) => {
      const triggerName = `trigger_update_${tableName}_updated_at`;
      const checkTrigger = await client.query(
        "SELECT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = $1)",
        [triggerName]
      );
      if (!checkTrigger.rows[0].exists) {
        await client.query(`
          CREATE TRIGGER ${triggerName}
          BEFORE UPDATE ON ${tableName}
          FOR EACH ROW
          EXECUTE PROCEDURE update_updated_at_column();
        `);
      }
    };


    await client.query(createUsersTableQuery);
    await client.query(createMpesaCallbacksTableQuery);
    await client.query(createAppSettingsTableQuery);
    await client.query(createBoothsTableQuery);
    await client.query(createBatteriesTableQuery);
    await client.query(createBoothSlotsTableQuery);
    await client.query(createDepositsTableQuery);
    await client.query(createProblemReportsTableQuery);

    // --- Schema Alterations for existing databases (Idempotent) ---
    const runAlteration = async (tableName, columnName, alterationSql, description) => {
      const checkColumnQuery = `
        SELECT 1 FROM information_schema.columns
        WHERE table_name=$1 AND column_name=$2;
      `;
      const { rows } = await client.query(checkColumnQuery, [tableName, columnName]);
      if (rows.length === 0) {
        await client.query(alterationSql);
        logger.info(description);
      }
    };

    // Add 'notes' column to 'deposits'
    await runAlteration('deposits', 'notes', 'ALTER TABLE deposits ADD COLUMN notes TEXT;', "Added 'notes' column to 'deposits' table.");

    // --- Manual-withdrawal accountability (additive only; nothing is deleted) ---
    // is_manual      : session was created by an admin via a manual-withdraw flow.
    // initiated_by   : Firebase UID of that admin (NULL for legacy rows where it was never recorded).
    // initiated_by_name / _email : snapshot taken at creation so attribution survives
    //                  even if the admin's user row is later changed or removed.
    await client.query(`
      ALTER TABLE deposits
        ADD COLUMN IF NOT EXISTS is_manual BOOLEAN NOT NULL DEFAULT false,
        ADD COLUMN IF NOT EXISTS initiated_by VARCHAR(255),
        ADD COLUMN IF NOT EXISTS initiated_by_name VARCHAR(255),
        ADD COLUMN IF NOT EXISTS initiated_by_email VARCHAR(255);
    `);
    // Mark legacy manual withdrawals (admin unknown -> initiated_by stays NULL).
    const manualBackfill = await client.query(`
      UPDATE deposits SET is_manual = true
      WHERE is_manual = false
        AND session_type = 'withdrawal'
        AND (notes = 'manual_withdrawal' OR notes LIKE 'Manual admin withdraw%' OR notes LIKE 'manual_withdrawal%');
    `);
    if (manualBackfill.rowCount > 0) {
      logger.info(`Marked ${manualBackfill.rowCount} legacy manual withdrawal(s) in 'deposits' (initiator unknown).`);
    }

    // Add 'fcm_token' column to 'users'
    await runAlteration(
      'users',
      'fcm_token',
      'ALTER TABLE users ADD COLUMN fcm_token TEXT;',
      "Added 'fcm_token' column to 'users' table."
    );

    // Add 'consumed_deposit_id' column to 'deposits'
    await runAlteration(
      'deposits',
      'consumed_deposit_id',
      'ALTER TABLE deposits ADD COLUMN consumed_deposit_id INT REFERENCES deposits(id) ON DELETE SET NULL;',
      "Added 'consumed_deposit_id' column to 'deposits' table."
    );

    // Add 'return_slot_id' column to 'deposits' (rental returns)
    await runAlteration(
      'deposits',
      'return_slot_id',
      'ALTER TABLE deposits ADD COLUMN return_slot_id INT REFERENCES booth_slots(id) ON DELETE SET NULL;',
      "Added 'return_slot_id' column to 'deposits' table."
    );

    // Add rental withdrawal tracking columns to 'batteries'
    await runAlteration(
      'batteries',
      'withdrawn_at',
      'ALTER TABLE batteries ADD COLUMN withdrawn_at TIMESTAMPTZ;',
      "Added 'withdrawn_at' column to 'batteries' table."
    );
    await runAlteration(
      'batteries',
      'withdrawal_reason',
      'ALTER TABLE batteries ADD COLUMN withdrawal_reason VARCHAR(255);',
      "Added 'withdrawal_reason' column to 'batteries' table."
    );
    await runAlteration(
      'batteries',
      'withdrawal_notes',
      'ALTER TABLE batteries ADD COLUMN withdrawal_notes TEXT;',
      "Added 'withdrawal_notes' column to 'batteries' table."
    );

    // Add 'redeemed' to the status check constraint on 'deposits'
    const checkConstraintRes = await client.query("SELECT 1 FROM pg_constraint WHERE conname = 'deposits_status_check' AND conrelid = 'deposits'::regclass AND pg_get_constraintdef(oid) LIKE '%redeemed%';");
    if (checkConstraintRes.rowCount === 0) {
      await client.query("ALTER TABLE deposits DROP CONSTRAINT deposits_status_check;");
      await client.query("ALTER TABLE deposits ADD CONSTRAINT deposits_status_check CHECK (status IN ('pending', 'opening', 'in_progress', 'completed', 'failed', 'cancelled', 'redeemed', 'manual'));");
      logger.info("Updated 'deposits.status' CHECK constraint to include 'manual' and 'redeemed'.");
    }

    // Add 'rental' to the session_type check constraint on 'deposits'
    const sessionTypeConstraintRes = await client.query("SELECT 1 FROM pg_constraint WHERE conname = 'deposits_session_type_check' AND pg_get_constraintdef(oid) LIKE '%rental%';");
    if (sessionTypeConstraintRes.rowCount === 0) {
      await client.query("ALTER TABLE deposits DROP CONSTRAINT deposits_session_type_check;");
      await client.query("ALTER TABLE deposits ADD CONSTRAINT deposits_session_type_check CHECK (session_type IN ('deposit', 'withdrawal', 'rental'));");
      logger.info("Added 'rental' to the 'deposits.session_type' CHECK constraint.");
    }

    // Add foreign key from deposits.user_id to users.user_id
    const fkRes = await client.query("SELECT 1 FROM pg_constraint WHERE conname = 'deposits_user_id_fkey';");
    if (fkRes.rowCount === 0) {
      // Before adding the constraint, we must clean up any orphan deposit records
      // where the user_id does not exist in the users table.
      const cleanupQuery = `
        DELETE FROM deposits
        WHERE user_id NOT IN (SELECT user_id FROM users);
      `;
      const cleanupResult = await client.query(cleanupQuery);
      if (cleanupResult.rowCount > 0) {
        logger.warn(`Cleaned up ${cleanupResult.rowCount} orphan deposit records before adding foreign key.`);
      }
      await client.query("ALTER TABLE deposits ADD CONSTRAINT deposits_user_id_fkey FOREIGN KEY (user_id) REFERENCES users(user_id) ON DELETE CASCADE;");
      logger.info("Added foreign key constraint from 'deposits.user_id' to 'users.user_id'.");
    }

    // Remove user_id from batteries table if it exists
    const batteryUserColRes = await client.query("SELECT 1 FROM information_schema.columns WHERE table_name='batteries' AND column_name='user_id';");
    if (batteryUserColRes.rowCount > 0) {
      await client.query("ALTER TABLE batteries DROP COLUMN user_id;");
      logger.info("Removed obsolete 'user_id' column from 'batteries' table.");
    }

    const createUpdateTimestampFunction = `
      CREATE OR REPLACE FUNCTION update_updated_at_column()
      RETURNS TRIGGER AS $$
      BEGIN
        NEW.updated_at = now();
        RETURN NEW;
      END;
      $$ language 'plpgsql';
    `;

    
    await client.query(createUpdateTimestampFunction);
    await Promise.all([ 'users', 'mpesa_callbacks', 'app_settings', 'booths', 'batteries', 'booth_slots', 'deposits', 'problem_reports'].map(applyTrigger));

    // --- Performance Indexes ---
    // Speeds up the weekly cleanup of old cancelled sessions.
    await client.query("CREATE INDEX IF NOT EXISTS idx_deposits_status_updated_at ON deposits (status, updated_at);");

    // Speeds up queries involving the JSONB 'telemetry' column in booth_slots,
    // particularly for `->>` operations used in hardware-cron for charging conditions.
    await client.query("CREATE INDEX IF NOT EXISTS idx_booth_slots_telemetry_gin ON booth_slots USING GIN (telemetry);");

    // Speeds up user-facing lookups (e.g., "does this user have an active session?")
    await client.query("CREATE INDEX IF NOT EXISTS idx_deposits_user_status_type ON deposits (user_id, status, session_type);");

    // Speeds up hardware sync and dashboard lateral joins (e.g., "find session for this slot")
    await client.query("CREATE INDEX IF NOT EXISTS idx_deposits_slot_status_type ON deposits (slot_id, status, session_type);");

    // Speeds up revenue and swap volume trends in the admin dashboard
    await client.query("CREATE INDEX IF NOT EXISTS idx_deposits_completed_at ON deposits (completed_at) WHERE status = 'completed';");

    // Speeds up transaction history sorting
    await client.query("CREATE INDEX IF NOT EXISTS idx_deposits_started_at ON deposits (started_at DESC);");

    // --- Populate default settings if they don't exist ---
    const defaultSettings = [
      {
        key: 'pricing',
        value: JSON.stringify({
          base_swap_fee: 5.00,
          cost_per_charge_percent: 10.00,
          overtime_penalty_per_minute: 0.10,
          rental_time_fee_per_minute: 0.20,
          rental_energy_rate_per_percent: 10.00
        }),
        description: 'Pricing rules for battery swaps.'
      },
      {
        key: 'withdrawal_rules',
        value: JSON.stringify({
          min_charge_level: 95
        }),
        description: 'Rules governing when a user can withdraw a battery.'
      },
      {
        key: 'rental',
        value: JSON.stringify({
          allocate_highest_soc_first: true,
          minimum_soc_percent: 50,
          max_rental_batteries_per_user: 1,
          rental_time_limit_minutes: 60,
          rental_energy_rate_per_percent: 0.5,
          rental_energy_rate_per_kwh: 50,
          rental_time_rate_per_minute: 10,
          // Repurposed: the assigned rental battery is locked in its slot and
          // cannot be scanned, so this now means "require scanning the BOOTH QR
          // before issuing". Off by default because the booth/slot is already
          // resolved by the availability check.
          require_rental_scan_before_issue: false,
          require_return_scan: true,
          auto_charge_returned_battery: true,
          allow_rental_while_own_battery_charging: true
        }),
        description: 'Battery rental pricing, allocation, duration and verification rules.'
      }
    ];

    const insertSettingQuery = `
      INSERT INTO app_settings (key, value, description)
      VALUES ($1, $2::jsonb, $3)
      ON CONFLICT (key) DO NOTHING;
    `;

    for (const setting of defaultSettings) {
      await client.query(insertSettingQuery, [setting.key, setting.value, setting.description]);
    }
    logger.info('Default application settings verified.');

    // --- Dev Schema (mirror of public for developer isolation) ---
    await client.query('CREATE SCHEMA IF NOT EXISTS dev');
    const devQueries = [
      createUsersTableQuery,
      createMpesaCallbacksTableQuery,
      createAppSettingsTableQuery,
      createBoothsTableQuery,
      createBatteriesTableQuery,
      createBoothSlotsTableQuery,
      createDepositsTableQuery,
      createProblemReportsTableQuery,
    ];
    await client.query('SET search_path TO dev');
    for (const q of devQueries) {
      await client.query(q);
    }

    // Mirror the public-schema alterations into the dev schema so the isolated
    // dev booth flow behaves identically (e.g. rental returns need return_slot_id).
    await runAlteration('deposits', 'notes', 'ALTER TABLE deposits ADD COLUMN notes TEXT;', "Added 'notes' column to 'dev.deposits' table.");
    await runAlteration('deposits', 'return_slot_id', 'ALTER TABLE deposits ADD COLUMN return_slot_id INT REFERENCES booth_slots(id) ON DELETE SET NULL;', "Added 'return_slot_id' column to 'dev.deposits' table.");
    await client.query(`
      ALTER TABLE deposits
        ADD COLUMN IF NOT EXISTS is_manual BOOLEAN NOT NULL DEFAULT false,
        ADD COLUMN IF NOT EXISTS initiated_by VARCHAR(255),
        ADD COLUMN IF NOT EXISTS initiated_by_name VARCHAR(255),
        ADD COLUMN IF NOT EXISTS initiated_by_email VARCHAR(255);
    `);
    await client.query(`
      UPDATE deposits SET is_manual = true
      WHERE is_manual = false
        AND session_type = 'withdrawal'
        AND (notes = 'manual_withdrawal' OR notes LIKE 'Manual admin withdraw%' OR notes LIKE 'manual_withdrawal%');
    `);
    await runAlteration('batteries', 'withdrawn_at', 'ALTER TABLE batteries ADD COLUMN withdrawn_at TIMESTAMPTZ;', "Added 'withdrawn_at' column to 'dev.batteries' table.");
    await runAlteration('batteries', 'withdrawal_reason', 'ALTER TABLE batteries ADD COLUMN withdrawal_reason VARCHAR(255);', "Added 'withdrawal_reason' column to 'dev.batteries' table.");
    await runAlteration('batteries', 'withdrawal_notes', 'ALTER TABLE batteries ADD COLUMN withdrawal_notes TEXT;', "Added 'withdrawal_notes' column to 'dev.batteries' table.");

    await client.query('SET search_path TO public');

    logger.info('Dev schema initialized with mirrored tables.');

    await client.query('COMMIT');
    logger.info('Database schema initialized successfully.');
  } catch (err) {
    await client.query('ROLLBACK');
    logger.error('Error initializing database schema:', err);
    // Re-throw the error to be caught by the caller in server.js
    throw err;
  } finally {
    client.release();
  }
};

module.exports = { initializeDatabase };
