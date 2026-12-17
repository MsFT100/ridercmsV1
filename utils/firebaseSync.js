const { getDatabase } = require('firebase-admin/database');
const pool = require('../db');
const logger = require('./logger');
const {
  finalizeWithdrawalSession,
  finalizeRentalCollection,
  finalizeRentalOwnCollection,
  handleRentalReturnCompletion,
  completeAdminRentalPlacement,
  revertAdminRentalPlacement,
} = require('./sessionUtils');
const { reconcileSlotDeposit, ensureSlotBatteryLinked } = require('./depositReconcile');

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

/**
 * Checks if an error is a PostgreSQL pool connection timeout.
 * @param {any} error - The error object to check.
 * @returns {boolean} True if it is a connection timeout error.
 */
function isPoolConnectTimeoutError(error) {
  return String(error?.message || '').includes('timeout exceeded when trying to connect');
}

/**
 * Acquires a PostgreSQL client from the pool with retry logic for timeouts.
 * @param {object} dbPool - The PostgreSQL pool instance.
 * @param {string} boothUid - The booth UID for logging.
 * @param {string} slotIdentifier - The slot identifier for logging.
 * @param {number} [maxAttempts] - Maximum number of connection attempts.
 * @returns {Promise<object>} A connected PostgreSQL client.
 */
async function acquirePgClientWithRetry(dbPool, boothUid, slotIdentifier, maxAttempts = 3) {
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      return await dbPool.connect();
    } catch (error) {
      const isTimeout = isPoolConnectTimeoutError(error);
      if (!isTimeout || attempt === maxAttempts) {
        throw error;
      }

      const backoffMs = attempt * 250;
      logger.warn(
        `Pool connect timeout for ${boothUid}/${slotIdentifier} (attempt ${attempt}/${maxAttempts}). Retrying in ${backoffMs}ms.`
      );
      await sleep(backoffMs);
    }
  }

  throw new Error('Failed to acquire database client after retries.');
}

/**
 * Checks if any property in the slot data has changed.
 * @param {object|null} slotBefore - Previous slot state.
 * @param {object} slotAfter - Current slot state.
 * @returns {boolean} True if data has changed.
 */
function hasSlotChanged(slotBefore, slotAfter) {
  if (!slotBefore) return true;
  try {
    return JSON.stringify(slotBefore) !== JSON.stringify(slotAfter);
  } catch {
    // If serialization fails for any reason, fail safe and process the update.
    return true;
  }
}

// ---------------------------------------------------------------------------
// ACK de-duplication.
// The hardware ACK is a single Firebase field that the server clears after handling
// it. Every telemetry tick queues another booth event whose snapshot still carries
// the old ACK, so the queue replays it (5x collection_complete, 27x deposit_accepted,
// bursts of charging_resumed). A replayed ACK must not be handled again within the
// window; it is only remembered AFTER a successful handling so that a genuine
// failure (e.g. a DB timeout) is still retried by the next event.
// ---------------------------------------------------------------------------
const ACK_DEDUPE_WINDOW_MS = 10 * 1000;
/** @type {Map<string, {ack: string, at: number}>} */
const handledAcks = new Map();

/**
 * Returns true when this ACK should be processed (not a replay of one just handled).
 * An empty ACK means the slot was cleared, so the next ACK is always fresh.
 * @param {string} key - `${boothUid}/${slotIdentifier}`.
 * @param {string|undefined} ack - The ACK currently on the slot.
 * @param {number} [now] - Epoch ms (injectable for tests).
 * @returns {boolean} Whether to handle the ACK.
 */
function shouldHandleAck(key, ack, now = Date.now()) {
  if (!ack) {
    handledAcks.delete(key);
    return false;
  }
  const prior = handledAcks.get(key);
  return !(prior && prior.ack === ack && now - prior.at < ACK_DEDUPE_WINDOW_MS);
}

/**
 * Remembers that an ACK was handled successfully.
 * @param {string} key - `${boothUid}/${slotIdentifier}`.
 * @param {string} ack - The ACK that was handled.
 * @param {number} [now] - Epoch ms (injectable for tests).
 * @returns {void}
 */
function markAckHandled(key, ack, now = Date.now()) {
  handledAcks.set(key, { ack, at: now });
}

// ---------------------------------------------------------------------------
// Battery-absence debounce.
// A single telemetry sample with `batteryInserted: false` (booth controller
// reboot, plug/contact glitch, comms blip) used to flip the slot to 'available',
// clear its battery link and FAIL the rider's completed deposit — only for the
// next sample to bring the battery back and `reconcileSlotDeposit` to restore it
// ("Cleaned up orphaned deposit" / "Reconciled deposit failed -> completed" pairs
// seconds apart). Meanwhile the rider's battery vanished from the app.
// The destructive transition now requires the battery to stay absent for
// ABSENCE_CONFIRM_MS; a delayed re-check guarantees it is applied even when no
// further telemetry arrives for an empty slot.
// ---------------------------------------------------------------------------
const ABSENCE_CONFIRM_MS = 15 * 1000;
/** @type {Map<string, number>} slot key -> epoch ms the battery was first seen absent */
const absentSince = new Map();
/** @type {Map<string, NodeJS.Timeout>} slot key -> pending re-check timer */
const absenceRechecks = new Map();

/**
 * Tracks battery presence and reports whether an absence has lasted long enough
 * to be trusted.
 * @param {string} key - `${boothUid}/${slotIdentifier}`.
 * @param {boolean} batteryInserted - Latest telemetry reading.
 * @param {number} [now] - Epoch ms (injectable for tests).
 * @returns {boolean} True only when the battery has been absent for the full window.
 */
function isBatteryAbsenceConfirmed(key, batteryInserted, now = Date.now()) {
  if (batteryInserted) {
    absentSince.delete(key);
    return false;
  }
  if (!absentSince.has(key)) absentSince.set(key, now);
  return now - /** @type {number} */ (absentSince.get(key)) >= ABSENCE_CONFIRM_MS;
}

// Serialize sync work per booth to avoid pool storms during bursty hardware updates.
const boothSyncQueues = new Map();

/**
 * Enqueues a sync task for a specific booth to ensure sequential processing.
 * @param {string} boothUid - The unique identifier for the booth.
 * @param {Function} task - An async function representing the sync work.
 * @returns {void}
 */
function enqueueBoothSync(boothUid, task) {
  const previousTask = boothSyncQueues.get(boothUid) || Promise.resolve();
  const nextTask = previousTask
    .catch(() => {})
    .then(task)
    .catch((error) => {
      logger.error(`[FirebaseSync] Booth queue task failed for ${boothUid}:`, error);
    })
    .finally(() => {
      if (boothSyncQueues.get(boothUid) === nextTask) {
        boothSyncQueues.delete(boothUid);
      }
    });

  boothSyncQueues.set(boothUid, nextTask);
}

/**
 * Maps the status from Firebase to the corresponding status in the PostgreSQL enum.
 * @param {string} firebaseStatus - The overall status from the Firebase slot data (e.g., 'booting', 'available').
 * @param {string} currentDbStatus - The current status of the slot in the database.
 * @param {boolean} batteryInserted - From telemetry, indicates if a battery is physically present.
 * @returns {string} The corresponding PostgreSQL status.
 */
function mapSlotStatus(firebaseStatus, currentDbStatus, batteryInserted) {
  // This mapping can be expanded as more states are defined in the IoT device firmware.
  if (firebaseStatus === 'fault') return 'faulty';
  if (firebaseStatus === 'maintenance') return 'maintenance';
  if (currentDbStatus === 'disabled') return 'disabled';

  // Protect the 'opening' state: If the DB says we are waiting for a deposit,
  // do not revert to 'available' just because the battery isn't in yet.
  if (currentDbStatus === 'opening' && !batteryInserted) {
    return 'opening';
  }

  // If a battery is physically present, the slot should be considered 'occupied'
  // unless it's in a transient 'opening' state for a deposit.
  if (batteryInserted) {
    return currentDbStatus === 'opening' ? 'opening' : 'occupied';
  }

  // If no battery is present, it's available.
  return 'available';
}

/**
 * Maps the door status from Firebase to the PostgreSQL enum.
 * @param {boolean} doorClosed - From Firebase slot data.
 * @param {boolean} doorLocked - From Firebase slot data.
 * @returns {string} 'locked', 'closed', or 'open'.
 */
function mapDoorStatus(doorClosed, doorLocked) {
  if (doorLocked) return 'locked';
  if (doorClosed) return 'closed';
  return 'open';
}

/**
 * Normalizes a raw SOC value to an integer between 1 and 100.
 * @param {any} rawSoc - The raw SOC value from telemetry.
 * @returns {number|null} The normalized SOC or null if invalid.
 */
function normalizeSoc(rawSoc) {
  const parsed = Number(rawSoc);
  if (!Number.isFinite(parsed) || parsed <= 0 || parsed > 100) {
    return null;
  }
  return parsed;
}

/**
 * Extracts the SOC value from a telemetry object.
 * @param {object} telemetry - The telemetry data object.
 * @returns {number|null} The SOC or null if not found.
 */
function getChargeSocFromTelemetry(telemetry) {
  const soc = normalizeSoc(telemetry?.soc);
  if (soc !== null) {
    return soc;
  }

  return null;
}

/**
 * A robust function to find and complete a deposit session.
 * This can be triggered by telemetry changes or an explicit ACK from the hardware.
 * @param {object} pgClient - The active PostgreSQL client.
 * @param {string} boothUid - The UID of the booth.
 * @param {string} slotIdentifier - The identifier of the slot.
 * @param {number} slotId - The primary key of the slot in the database.
 * @param {object} telemetry - The latest telemetry data for the slot.
 * @returns {Promise<boolean>} True if a session was completed.
 */
async function handleDepositCompletion(pgClient, boothUid, slotIdentifier, slotId, telemetry) {
  const chargeLevel = getChargeSocFromTelemetry(telemetry);
  const findAndUpdateDepositQuery = `
    UPDATE deposits
    SET
      status = 'completed',
      initial_charge_level = $1,
      completed_at = NOW()
    WHERE
      id = (
        SELECT d.id
        FROM deposits d
        WHERE d.slot_id = $2
          AND d.status IN ('opening', 'occupied') -- The session must have been in an 'opening' or 'occupied' state.
          AND d.session_type = 'deposit'
        ORDER BY d.created_at DESC, d.id DESC
        LIMIT 1
        FOR UPDATE
      )
    RETURNING id, user_id;
  `;
  const depositUpdateResult = await pgClient.query(findAndUpdateDepositQuery, [chargeLevel, slotId]);

  if (depositUpdateResult.rowCount > 0) {
    const depositId = depositUpdateResult.rows[0].id;
    const depositUserId = depositUpdateResult.rows[0].user_id;
    logger.info(`Deposit session ${depositId} for slot ${slotIdentifier} completed with initial charge ${chargeLevel}%.`);

    // Any OLDER 'opening' deposit on this slot is stale: that rider lost the slot (a
    // force-unlock/reset freed it, or they never came back) and this rider's battery
    // is the one inside now. Left alone it kept showing "deposit in progress" under
    // the previous rider's name for hours.
    try {
      const staleOpening = await pgClient.query(
        `UPDATE deposits
         SET status = 'cancelled',
             updated_at = NOW(),
             notes = COALESCE(notes, '') || '\n[' || NOW() || '] Superseded: deposit #' || $3::text || ' completed on this slot.'
         WHERE slot_id = $1
           AND session_type = 'deposit'
           AND status = 'opening'
           AND id < $2
         RETURNING id`,
        [slotId, depositId, String(depositId)]
      );
      if (staleOpening.rowCount > 0) {
        logger.warn(`Cancelled ${staleOpening.rowCount} stale opening deposit(s) on ${slotIdentifier} (${staleOpening.rows.map((r) => r.id).join(', ')}) after deposit ${depositId}.`);
      }
    } catch (staleOpeningError) {
      logger.error(`Failed to cancel stale opening deposits on slot ${slotIdentifier}:`, staleOpeningError);
    }

    // A slot holds exactly one rider battery. Any older 'completed' deposit by a
    // DIFFERENT rider that was never redeemed (their withdrawal was lost, failed or
    // never recorded) is stale: its battery is gone because this rider just put theirs
    // in. Fail it so the previous renter's name can never resurface on this slot.
    // Deposits still tied to a live withdrawal/rental are left for those flows.
    try {
      const staleRes = await pgClient.query(
        `UPDATE deposits
         SET status = 'failed',
             updated_at = NOW(),
             notes = COALESCE(notes, '') || '\n[' || NOW() || '] Superseded: a new deposit (#' || $3::text || ') completed on this slot.'
         WHERE slot_id = $1
           AND session_type = 'deposit'
           AND status = 'completed'
           AND id < $2
           AND user_id <> $4
           AND NOT EXISTS (
             SELECT 1 FROM deposits w
             WHERE w.consumed_deposit_id = deposits.id
               AND w.session_type IN ('withdrawal', 'rental')
               AND w.status NOT IN ('cancelled', 'failed')
           )
         RETURNING id`,
        [slotId, depositId, String(depositId), depositUserId]
      );
      if (staleRes.rowCount > 0) {
        logger.warn(`Superseded ${staleRes.rowCount} stale deposit(s) on ${slotIdentifier} (${staleRes.rows.map((r) => r.id).join(', ')}) after deposit ${depositId}.`);
      }
    } catch (staleError) {
      logger.error(`Failed to supersede stale deposits on slot ${slotIdentifier}:`, staleError);
    }

    // A user's own deposited battery is NOT assigned a battery identity: battery
    // IDs are reserved for the company's rental batteries. The slot's physical
    // presence is tracked by `status = 'occupied'` (telemetry-driven), so a
    // rider-deposited battery legitimately keeps current_battery_id/battery_id
    // NULL. Only backfill deposits.battery_id when the slot ALREADY holds a real
    // battery (pre-seeded battery, admin simulation) — never fabricate one.
    try {
      await pgClient.query(
        `UPDATE deposits d
         SET battery_id = COALESCE(d.battery_id, s.current_battery_id)
         FROM booth_slots s
         WHERE d.id = $1 AND s.id = $2`,
        [depositId, slotId]
      );
    } catch (backfillError) {
      logger.error(`Failed to backfill battery_id for deposit ${depositId} on slot ${slotIdentifier}:`, backfillError);
    }

    // Mark the slot as physically occupied now that the deposit is confirmed.
    // Owner-rule queries (my-battery-status, withdrawal-info, activeBatterySession)
    // identify a rider's own battery by `booth_slots.status = 'occupied'` because
    // rider deposits have NO battery identity. `mapSlotStatus` intentionally keeps
    // a slot in 'opening' while it waits for a battery, so without this transition
    // an accepted deposit leaves the slot stuck in 'opening' forever and the rider
    // waits indefinitely for confirmation. Guarded to 'opening' so a slot that is
    // already occupied (e.g. rental return) is never downgraded.
    try {
      await pgClient.query(
        `UPDATE booth_slots
         SET status = 'occupied', updated_at = NOW()
         WHERE id = $1 AND status = 'opening'`,
        [slotId]
      );
    } catch (slotUpdateError) {
      logger.error(`Failed to mark slot ${slotIdentifier} occupied after deposit ${depositId}:`, slotUpdateError);
    }

    // Automatically send command to start charging the newly deposited battery.
    const db = getDatabase();
    const commandRef = db.ref(`booths/${boothUid}/slots/${slotIdentifier}/command`);
    await commandRef.update({
      startCharging: true,
      stopCharging: false // Ensure mutual exclusivity
    });
    logger.info(`Sent 'startCharging' command to ${slotIdentifier} at booth ${boothUid} after deposit completion.`);
    return true; // Indicate that a session was completed.
  }
  return false; // No session was completed.
}

/**
 * A robust function to find and complete a withdrawal session.
 * This can be triggered by telemetry changes or an explicit ACK from the hardware.
 * @param {object} pgClient - The active PostgreSQL client.
 * @param {string} slotIdentifier - The identifier of the slot.
 * @param {number} slotId - The primary key of the slot in the database.
 * @returns {Promise<boolean>} True if a session was completed.
 */
async function handleWithdrawalCompletion(pgClient, slotIdentifier, slotId) {
  const finalized = await finalizeWithdrawalSession(pgClient, slotId, slotIdentifier);
  return finalized !== null;
}

/**
 * Re-reads a slot shortly after its battery was first seen absent and re-runs the
 * sync, so a genuine removal is applied even if the empty slot sends no more
 * telemetry. If the battery came back meanwhile, the sync is a harmless no-op.
 * @param {string} boothUid - The booth UID.
 * @param {string} slotIdentifier - The slot identifier.
 * @returns {void}
 */
function scheduleAbsenceRecheck(boothUid, slotIdentifier) {
  const key = `${boothUid}/${slotIdentifier}`;
  if (absenceRechecks.has(key)) return;

  const timer = setTimeout(async () => {
    absenceRechecks.delete(key);
    try {
      const snapshot = await getDatabase().ref(`booths/${boothUid}/slots/${slotIdentifier}`).get();
      if (!snapshot.exists()) return;
      enqueueBoothSync(boothUid, () => syncSlotState(boothUid, slotIdentifier, snapshot.val(), null));
    } catch (error) {
      logger.error(`[FirebaseSync] Absence re-check failed for ${key}:`, error);
    }
  }, ABSENCE_CONFIRM_MS + 500);
  if (typeof timer.unref === 'function') timer.unref();
  absenceRechecks.set(key, timer);
}

/**
 * Syncs a single slot's state from Firebase to PostgreSQL.
 * @param {string} boothUid - The unique identifier for the booth.
 * @param {string} slotIdentifier - The identifier for the slot (e.g., 'slot001').
 * @param {object} slotData - The latest slot data from Firebase.
 * @param {object|null} slotBefore - The previous state of the slot (for change detection).
 * @returns {Promise<void>}
 */
async function syncSlotState(boothUid, slotIdentifier, slotData, slotBefore) {
  if (!slotData) return;

  // Use the refined change detection logic.
  if (!hasSlotChanged(slotBefore, slotData)) {
    return;
  }

  const dbPool = await pool;
  const pgClient = await acquirePgClientWithRetry(dbPool, boothUid, slotIdentifier);

  try {
    const telemetry = slotData.telemetry || {};
    const batteryInserted = !!telemetry.batteryInserted;
    const soc = getChargeSocFromTelemetry(telemetry);

    // 1. Fetch current database state for this slot.
    const currentSlotRes = await pgClient.query(
      `SELECT bs.id, bs.status, b.id as booth_id 
       FROM booth_slots bs
       JOIN booths b ON bs.booth_id = b.id
       WHERE b.booth_uid = $1 AND bs.slot_identifier = $2`,
      [boothUid, slotIdentifier]
    );

    let slotId;
    let boothId;
    let dbStatus;

    if (currentSlotRes.rowCount === 0) {
      // 2. If the slot doesn't exist, create it (Auto-provisioning).
      logger.info(`Slot ${slotIdentifier} not found for booth ${boothUid}. Auto-provisioning...`);
      const boothLookup = await pgClient.query("SELECT id FROM booths WHERE booth_uid = $1", [boothUid]);
      if (boothLookup.rowCount === 0) {
        throw new Error(`Booth ${boothUid} not found.`);
      }
      boothId = boothLookup.rows[0].id;
      const insertRes = await pgClient.query(
        `INSERT INTO booth_slots (booth_id, slot_identifier, status, door_status) 
         VALUES ($1, $2, 'available', 'closed') RETURNING id`,
        [boothId, slotIdentifier]
      );
      slotId = insertRes.rows[0].id;
      dbStatus = 'available';
    } else {
      slotId = currentSlotRes.rows[0].id;
      dbStatus = currentSlotRes.rows[0].status;
    }

    // 3. Map Firebase data to PostgreSQL enums.
    // Hold an occupied slot as occupied until the battery has been absent long enough
    // to rule out a telemetry flicker (see the debounce note above).
    const absenceConfirmed = isBatteryAbsenceConfirmed(`${boothUid}/${slotIdentifier}`, batteryInserted);
    const flickerHold = !batteryInserted && dbStatus === 'occupied' && !absenceConfirmed;
    let newStatus = mapSlotStatus(slotData.status, dbStatus, batteryInserted);
    if (flickerHold && newStatus === 'available') {
      newStatus = 'occupied';
      scheduleAbsenceRecheck(boothUid, slotIdentifier);
    }
    const doorStatus = mapDoorStatus(!!telemetry.doorClosed, !!telemetry.doorLocked);
    const isCharging = !!telemetry.isCharging;

    // 4. Update the database.
    // When the battery is physically removed, also clear current_battery_id to prevent
    // stale deposit credits from being usable against a slot that will be reassigned.
    // Only consider the battery "cleared" if the door is not locked — if doorLocked is true
    // the battery physically cannot have left the slot, so a transient telemetry flicker
    // should not clear the link or fail deposits.
    const doorLocked = !!telemetry.doorLocked;
    const batteryCleared = !batteryInserted && !doorLocked && !flickerHold && dbStatus !== 'available' && dbStatus !== 'opening';
    const result = await pgClient.query(
      `UPDATE booth_slots 
       SET 
         status = $1, 
         door_status = $2, 
         charge_level_percent = $3, 
         is_charging = $4,
         telemetry = $5,
         current_battery_id = CASE WHEN $7 THEN NULL ELSE current_battery_id END,
         last_seen_at = NOW(),
         updated_at = NOW()
       WHERE id = $6`,
      [newStatus, doorStatus, soc, isCharging, telemetry, slotId, batteryCleared]
    );

    if (result.rowCount === 0) {
      // This can happen if the booth_uid doesn't exist in the `booths` table yet.
      logger.warn(`Could not sync slot ${slotIdentifier}. Booth with UID ${boothUid} not found in the database.`);
      return; // Exit if we can't find the slot
    }

    if (!slotId) {
      slotId = result.rows[0].id; // Get the newly created slot ID.
    }
    logger.debug(`Successfully synced slot ${slotIdentifier} for booth ${boothUid}.`);

    // 4b. Telemetry-only fallback for rental collection: if a battery leaves a slot
    // that had a pending rental issued from it (no 'collection_complete' ACK arrived),
    // the rental just started — flip it to 'in_progress'.
    if (batteryCleared) {
      const rentalCollected = await finalizeRentalCollection(pgClient, slotId, slotIdentifier);
      if (rentalCollected) {
        logger.info(`Telemetry confirmed rental battery collected from ${slotIdentifier}.`);
      } else {
        // Telemetry-only fallback for paid withdrawals: the battery left a slot with
        // an 'in_progress' withdrawal but the 'collection_complete' ACK never arrived
        // (the ACK is a single overwritable field). Without this the withdrawal and
        // the rider's deposit credit stay open forever and the admin sees
        // "Awaiting Withdrawal" / the previous renter on an empty slot.
        try {
          const withdrawalDone = await handleWithdrawalCompletion(pgClient, slotIdentifier, slotId);
          if (withdrawalDone) {
            logger.info(`Telemetry confirmed withdrawal collected from ${slotIdentifier} (ACK fallback).`);
          }
        } catch (withdrawalError) {
          logger.error(`Failed telemetry withdrawal completion for slot ${slotIdentifier}:`, withdrawalError);
        }
      }
    }

    // 4c. The battery has been absent past the debounce but `batteryCleared` was false
    // (the rider re-locked the empty slot, or the slot was already marked available).
    // The absence is confirmed, so an 'in_progress' withdrawal on this slot is done.
    // Without this the slot sat on "Awaiting Withdrawal" until the cron's slow fallback.
    if (!batteryCleared && !batteryInserted && absenceConfirmed) {
      try {
        const lateDone = await handleWithdrawalCompletion(pgClient, slotIdentifier, slotId);
        if (lateDone) {
          logger.info(`Telemetry confirmed withdrawal collected from ${slotIdentifier} (empty slot, door re-locked).`);
        }
      } catch (lateError) {
        logger.error(`Failed late telemetry withdrawal completion for slot ${slotIdentifier}:`, lateError);
      }
    }

    // 5. Defensive cleanup: If the slot just transitioned to 'available' from a non-available
    // state (battery physically removed), fail any orphaned unredeemed completed deposits.
    // This is the critical safety net that prevents double-allocation: without this, a stale
    // deposit credit from a previous user would remain 'completed' when the slot is reassigned.
    if (newStatus === 'available' && dbStatus !== 'available' && dbStatus !== 'opening' && batteryCleared) {
      const orphanResult = await pgClient.query(
        `UPDATE deposits
         SET status = 'failed',
             updated_at = NOW(),
             notes = COALESCE(notes, '') || '\n[' || NOW() || '] Deposit failed: battery removed from slot, slot returned to available.'
         WHERE slot_id = $1
           AND session_type = 'deposit'
           AND status = 'completed'
           AND NOT EXISTS (
             SELECT 1 FROM deposits w
             WHERE w.consumed_deposit_id = deposits.id
               AND w.session_type = 'withdrawal'
               AND w.status NOT IN ('cancelled', 'failed')
           )`,
        [slotId]
      );
      if (orphanResult.rowCount > 0) {
        logger.warn(`Cleaned up ${orphanResult.rowCount} orphaned deposit(s) for slot ${slotIdentifier} (${dbStatus} -> available).`);
      }
    }

    // 5b. Self-healing reconcile: if the battery is physically present and the slot
    // is occupied, re-complete any deposit that was wrongly marked 'failed' (e.g. by
    // a transient telemetry flicker that briefly reported the battery as absent), and
    // re-link a battery record if the flicker cleared current_battery_id.
    if (batteryInserted && newStatus === 'occupied') {
      try {
        await reconcileSlotDeposit(pgClient, slotId, slotIdentifier);
      } catch (reconcileError) {
        logger.error(`Failed to reconcile deposit for slot ${slotIdentifier}:`, reconcileError);
      }

      // Independent of the failed-deposit reconcile above: an occupied slot may hold a
      // completed deposit whose battery link (current_battery_id) was cleared by an
      // earlier telemetry flicker. Re-link it so renter names, withdrawal-info and
      // manual withdrawals keep working (see depositReconcile.
      try {
        await ensureSlotBatteryLinked(pgClient, slotId, slotIdentifier, soc);
      } catch (linkError) {
        logger.error(`Failed to re-link battery for slot ${slotIdentifier}:`, linkError);
      }
    }

    // --- Event-driven logic based on hardware ACK messages ---
    const ackMessage = slotData.command?.ack;

    // Telemetry-only fallback for rider deposits: if a battery is physically
    // present and fully secured (door closed & locked, plug connected) while the
    // slot is still 'opening', the 'deposit_accepted' ACK may have been missed or
    // delayed. Finalize the newest 'opening' rider deposit straight from telemetry
    // so the rider is never stuck on "Waiting for Confirmation". handleDepositCompletion
    // returns false when no rider deposit matches, so rental returns/placements
    // (handled below) are unaffected. Requiring plugConnected avoids finalizing on
    // a 'rejected_no_plug' state.
    // The slot is not always still 'opening' when the rider finally locks the door (there
    // is no time limit): an admin force-unlock/reset or a stale-slot sweep may have moved
    // it to 'available'/'occupied' while the deposit stayed 'opening', after which the
    // battery arriving left the deposit stuck forever with no owner name. So also try on
    // the rising edge of "secured" for such slots (one cheap query per edge, not per tick).
    const isSecured = (tm) =>
      !!tm && tm.batteryInserted === true && tm.doorClosed === true &&
      tm.doorLocked === true && tm.plugConnected === true;
    const securedNow = isSecured(telemetry);
    const securedRisingEdge = securedNow && !isSecured(slotBefore?.telemetry);
    if (
      securedNow &&
      (newStatus === 'opening' || dbStatus === 'opening' || (newStatus === 'occupied' && securedRisingEdge))
    ) {
      try {
        const depositCompleted = await handleDepositCompletion(pgClient, boothUid, slotIdentifier, slotId, telemetry);
        if (depositCompleted) {
          logger.info(`Telemetry confirmed own-battery deposit on ${slotIdentifier} (ACK fallback).`);
        }
      } catch (depositError) {
        logger.error(`Failed telemetry deposit completion for slot ${slotIdentifier}:`, depositError);
      }
    }

    // Telemetry-only fallback for rental returns: if a battery becomes physically
    // present, it may be a rented battery dropped into its reserved return slot.
    // Normal deposits are unaffected (handleRentalReturnCompletion matches only
    // slots reserved via deposits.return_slot_id).
    if (batteryInserted && newStatus === 'opening') {
      const rentalReturned = await handleRentalReturnCompletion(pgClient, slotId, slotIdentifier, soc);
      if (rentalReturned) {
        logger.info(`Telemetry confirmed rental battery returned to ${slotIdentifier}.`);
      } else {
        // No rental return matched — the slot may be an admin rental-stock placement
        // that was reserved with a pre-assigned battery and is now waiting for the
        // admin to drop the battery in.
        const placementCompleted = await completeAdminRentalPlacement(pgClient, slotId, slotIdentifier, soc);
        if (placementCompleted) {
          logger.info(`Telemetry confirmed admin rental-stock placement on ${slotIdentifier}.`);
        }
      }
    }

    const ackKey = `${boothUid}/${slotIdentifier}`;
    let ackHandledOk = true;
    if (!ackMessage) {
      shouldHandleAck(ackKey, ackMessage); // ACK cleared: forget the last one so the next is fresh.
    }
    if (ackMessage && !shouldHandleAck(ackKey, ackMessage)) {
      logger.debug(`Ignoring replayed ACK '${ackMessage}' for ${ackKey} (already handled).`);
    } else if (ackMessage) {
      const db = getDatabase();
      const commandRef = db.ref(`booths/${boothUid}/slots/${slotIdentifier}/command`);

      // Use a switch to handle different ACK messages from the hardware.
      switch (ackMessage) {
        case 'openForCollection_pulsed': {
          // The hardware has successfully energized the solenoid.
          logger.info(`Received 'openForCollection_pulsed' for slot ${slotIdentifier}. Recording attempt.`);
          try {
            // Update the session notes so the user/admin can see that an attempt occurred.
            await pgClient.query(
              `UPDATE deposits 
               SET notes = COALESCE(notes, '') || '\n[' || NOW() || '] Hardware pulsed solenoid for collection.'
               WHERE slot_id = $1 AND status = 'in_progress' AND session_type = 'withdrawal'`,
              [slotId]
            );
            // IMPORTANT: Clear the command and ACK. By setting openForCollection back to false,
            // we allow the app to re-issue the command, which the hardware will see as a fresh trigger.
            await commandRef.update({ openForCollection: false, ack: "" });
          } catch (dbError) {
            ackHandledOk = false;
            logger.error(`Failed to log hardware pulse for ${slotIdentifier}:`, dbError);
          }
          break;
        }

        case 'collection_complete': {
          // This is the definitive signal that a user has taken a battery from a slot.
          logger.info(`Received 'collection_complete' ACK for slot ${slotIdentifier}. Resolving session finalization.`);
          try {
            // The slot may belong to: a completed rental (user collecting their own
            // charged battery), a pending rental (user collecting the rented battery),
            // or an in-progress withdrawal. Each handler checks its own state.
            const ownCollected = await finalizeRentalOwnCollection(pgClient, slotId, slotIdentifier);
            const rentalCollected = ownCollected ? false : await finalizeRentalCollection(pgClient, slotId, slotIdentifier);
            const withdrawalCompleted = (ownCollected || rentalCollected) ? false : await handleWithdrawalCompletion(pgClient, slotIdentifier, slotId);

            if (!ownCollected && !rentalCollected && !withdrawalCompleted) {
              logger.warn(`'collection_complete' ACK for ${slotIdentifier} received, but no matching session was found to complete.`);
            }
            // Clear command and ACK to stop hardware reporting
            await commandRef.update({ openForCollection: false, ack: "" });
          } catch (dbError) {
            ackHandledOk = false;
            logger.error(`Failed to finalize session in DB for slot ${slotIdentifier} after 'collection_complete' ACK:`, dbError);
          }
          break;
        }

        case 'deposit_accepted': {
          // This is the definitive signal that a user has successfully deposited a battery.
          logger.info(`Received 'deposit_accepted' ACK for slot ${slotIdentifier}. Finalizing deposit or rental-return session.`);
          try {
            const depositCompleted = await handleDepositCompletion(pgClient, boothUid, slotIdentifier, slotId, telemetry);
            if (!depositCompleted) {
              const rentalReturned = await handleRentalReturnCompletion(
                pgClient, slotId, slotIdentifier, getChargeSocFromTelemetry(telemetry)
              );
              if (!rentalReturned) {
                const placementCompleted = await completeAdminRentalPlacement(
                  pgClient, slotId, slotIdentifier, getChargeSocFromTelemetry(telemetry)
                );
                if (!placementCompleted) {
                  logger.warn(`'deposit_accepted' ACK for ${slotIdentifier} received, but no 'opening' session was found to complete.`);
                }
              }
            }
            // Clear command and ACK
            await commandRef.update({ openForDeposit: false, ack: "" });
          } catch (dbError) {
            ackHandledOk = false;
            logger.error(`Failed to finalize deposit/rental-return session in DB for slot ${slotIdentifier} after 'deposit_accepted' ACK:`, dbError);
          }
          break;
        }

        case 'collection_timeout': {
          logger.warn(`Received 'collection_timeout' ACK for slot ${slotIdentifier}. Failing the in-progress withdrawal session.`);
          // The user paid but did not collect the battery in time. The battery is likely still
          // in the slot, so we only mark the withdrawal as failed and let the user retry.
          // If the battery was actually removed, the next Firebase telemetry sync will
          // detect it and clean up via syncSlotState().
          const timeoutFailResult = await pgClient.query(
            "UPDATE deposits SET status = 'failed', updated_at = NOW() WHERE slot_id = $1 AND status = 'in_progress' AND session_type = 'withdrawal' RETURNING id",
            [slotId]
          );
          if (timeoutFailResult.rowCount > 0) {
            logger.info(`Session ${timeoutFailResult.rows[0].id} marked as 'failed' due to collection timeout.`);
          }
          await commandRef.update({ openForCollection: false, ack: "" });
          break;
        }

        case 'openForCollection_rejected_no_battery': {
          logger.warn(`Received 'openForCollection_rejected_no_battery' ACK for slot ${slotIdentifier}. Battery is physically gone — cleaning up slot and orphaned deposits.`);
          // The hardware confirmed no battery is present. The battery was removed during the
          // failed collection attempt. We must reset the slot AND fail any orphaned deposit
          // to prevent double-allocation when a new user is assigned to this slot.
          const noBatteryFailResult = await pgClient.query(
            "UPDATE deposits SET status = 'failed', updated_at = NOW() WHERE slot_id = $1 AND status = 'in_progress' AND session_type = 'withdrawal' RETURNING id",
            [slotId]
          );
          if (noBatteryFailResult.rowCount > 0) {
            logger.info(`Session ${noBatteryFailResult.rows[0].id} marked as 'failed' due to no battery in slot.`);
          }

          // Reset the slot: the battery is gone, so the slot is available again.
          await pgClient.query(
            `UPDATE booth_slots SET status = 'available', current_battery_id = NULL, updated_at = NOW() WHERE id = $1`,
            [slotId]
          );

          // Fail any orphaned completed deposit on this slot that hasn't been redeemed by a
          // successful withdrawal. This prevents double-allocation: without this, the old
          // deposit credit would remain 'completed' and a new user could be assigned to the
          // same slot, resulting in two users claiming the same slot.
          await pgClient.query(
            `UPDATE deposits
             SET status = 'failed',
                 updated_at = NOW(),
                 notes = COALESCE(notes, '') || '\n[' || NOW() || '] Deposit failed: battery physically removed during unsuccessful withdrawal.'
             WHERE slot_id = $1
               AND session_type = 'deposit'
               AND status = 'completed'
               AND NOT EXISTS (
                 SELECT 1 FROM deposits w
                 WHERE w.consumed_deposit_id = deposits.id
                   AND w.session_type = 'withdrawal'
                   AND w.status NOT IN ('cancelled', 'failed')
               )`,
            [slotId]
          );

          await commandRef.update({ openForCollection: false, ack: "" });
          break;
        }

        case 'deposit_timeout':
        case 'openForDeposit_rejected_battery_present':
        case 'rejected_no_plug': // Deposit failed: plug not connected
        case 'rejected_voltage': // Deposit failed: bad voltage
        case 'rejected_temperature': // Deposit failed: bad temp
        case 'rejected_door_open': { // Deposit failed: door not closed
          logger.warn(`Received deposit failure ACK '${ackMessage}' for slot ${slotIdentifier}. Cancelling pending deposit session.`);
          // The deposit failed. Cancel the session and free up the slot.
          const cancelQueryResult = await pgClient.query(
            `UPDATE deposits
             SET status = 'cancelled',
                 updated_at = NOW(),
                 notes = COALESCE(notes, '') || '\n[' || NOW() || '] Cancelled by hardware ACK: ' || $2
             WHERE slot_id = $1 AND status = 'opening' AND session_type = 'deposit'
             RETURNING id`,
            [slotId, ackMessage]
          );
          if (cancelQueryResult.rowCount > 0) {
            logger.info(`Session ${cancelQueryResult.rows[0].id} marked as 'cancelled' due to deposit failure.`);
          }
          // Revert an admin rental-stock placement if one is pending on this slot
          // (must run before the generic available reset, which would otherwise
          // leave the pre-assigned battery linked to an 'available' slot).
          const placementReverted = await revertAdminRentalPlacement(pgClient, slotId, slotIdentifier);
          if (placementReverted) {
            logger.warn(`Admin rental-stock placement on ${slotIdentifier} reverted after deposit failure ('${ackMessage}').`);
          }
          // Ensure the slot is released if it is still waiting for the deposit.
          // Guarded to 'opening' so a slot that already became 'occupied' (e.g. a
          // telemetry-confirmed deposit) is not clobbered by a late failure ACK.
          await pgClient.query("UPDATE booth_slots SET status = 'available' WHERE id = $1 AND status = 'opening'", [slotId]);
          // Reset command state
          await commandRef.update({ openForDeposit: false, ack: "" });
          break;
        }

        case 'charging_resumed': {
          // Hardware repeats this ACK (and the stale value is re-read until cleared), so
          // only write when the state actually changes and keep the log at debug level.
          logger.debug(`Received 'charging_resumed' for slot ${slotIdentifier}.`);
          await pgClient.query("UPDATE booth_slots SET is_charging = true WHERE id = $1 AND is_charging IS DISTINCT FROM true", [slotId]);
          await commandRef.update({ ack: "" });
          break;
        }

        case 'startCharging_accepted': {
          logger.debug(`Received 'startCharging_accepted' for slot ${slotIdentifier}.`);
          await pgClient.query("UPDATE booth_slots SET is_charging = true WHERE id = $1 AND is_charging IS DISTINCT FROM true", [slotId]);
          await commandRef.update({ startCharging: false, ack: "" });
          break;
        }

        case 'stopCharging_done': {
          logger.debug(`Received 'stopCharging_done' for slot ${slotIdentifier}.`);
          await pgClient.query("UPDATE booth_slots SET is_charging = false WHERE id = $1 AND is_charging IS DISTINCT FROM false", [slotId]);
          await commandRef.update({ stopCharging: false, ack: "" });
          break;
        }

        case 'resume_blocked_safety':
        case 'startCharging_rejected_safety': {
          logger.error(`CRITICAL: Received '${ackMessage}' for slot ${slotIdentifier}. Updating DB to reflect charging is OFF.`);
          // The hardware refused to charge. This is important to reflect in our database.
          await pgClient.query("UPDATE booth_slots SET is_charging = false WHERE id = $1", [slotId]);

          // Update any active session on this slot with a note about the safety block.
          await pgClient.query(
            `UPDATE deposits 
             SET notes = COALESCE(notes, '') || '\n[' || NOW() || '] Hardware Safety Block: ' || $1
             WHERE slot_id = $2 AND status NOT IN ('completed', 'failed', 'cancelled', 'redeemed')`,
            [ackMessage, slotId]
          );

          await commandRef.update({ startCharging: false, ack: "" });
          break;
        }

        case 'battery_full': {
          logger.debug(`Received 'battery_full' ACK for slot ${slotIdentifier}.`);
          // The battery is full, so we should stop charging it.
          await pgClient.query("UPDATE booth_slots SET is_charging = false WHERE id = $1 AND is_charging IS DISTINCT FROM false", [slotId]);
          await commandRef.update({ ack: "" });
          break;
        }

        // Log informational ACKs for debugging and visibility.
        case 'openForCollection_sent':
        case 'openForDeposit_sent':
        case 'startCharging_pulsed':
        case 'forceLock_done':
          logger.debug(`Hardware signal: ${ackMessage} for slot ${slotIdentifier}.`);
          break;

        case 'forceUnlock_pulsed':
        case 'forceUnlock_done': {
          logger.debug(`Hardware signal: ${ackMessage} for slot ${slotIdentifier}. Clearing command and resetting slot if empty.`);
          try {
            if (!batteryInserted) {
              await pgClient.query(
                `UPDATE booth_slots SET status = 'available', current_battery_id = NULL, updated_at = NOW() WHERE id = $1`,
                [slotId]
              );
              // Fail orphaned completed deposits so they don't appear as active sessions
              await pgClient.query(
                `UPDATE deposits
                 SET status = 'failed',
                     updated_at = NOW(),
                     notes = COALESCE(notes, '') || '\n[' || NOW() || '] Slot freed via force-unlock.'
                 WHERE slot_id = $1
                   AND session_type = 'deposit' AND status = 'completed'`,
                [slotId]
              );
              logger.info(`Force unlock acknowledged for empty slot ${slotIdentifier}. Slot reset to available.`);
            }
            await commandRef.update({ forceUnlock: false, ack: "" });
          } catch (dbError) {
            ackHandledOk = false;
            logger.error(`Failed to process force unlock cleanup for ${slotIdentifier}:`, dbError);
          }
          break;
        }

        default:
          logger.debug(`Received unhandled ACK '${ackMessage}' for slot ${slotIdentifier}. No action taken.`);
          break;
      }
    }
    if (ackMessage && ackHandledOk) {
      markAckHandled(ackKey, ackMessage);
    }
    // --- End of ACK-based logic ---

  } catch (error) {
    logger.error(`Error syncing slot ${boothUid}/${slotIdentifier}:`, error);
  } finally {
    pgClient.release();
  }
}

// In-memory cache to hold the last known state of each booth.
const boothStateCache = {};

/**
 * Initializes the Firebase listener for the 'booths' path.
 * @returns {void}
 */
function initializeFirebaseSync() {
  const db = getDatabase();
  const boothsRef = db.ref('booths');

  logger.info('Initializing Firebase Realtime Database sync for /booths...');

  // 1. Initial data load to populate the cache.
  boothsRef.once('value', (snapshot) => {
    Object.assign(boothStateCache, snapshot.val());
    logger.info('Firebase listener cache populated with initial booth states.');
  });

  // Listen for changes to any child under the 'booths' path.
  boothsRef.on('child_changed', (boothSnapshot) => {
    const boothUid = boothSnapshot.key;
    const boothAfter = boothSnapshot.val();

    enqueueBoothSync(boothUid, async () => {
      const boothBefore = boothStateCache[boothUid] || {};
      const beforeSlots = boothBefore.slots || {};
      const afterSlots = boothAfter?.slots || {};

      // Identify which slots have changed and need syncing.
      const slotIdentifiers = new Set([
        ...Object.keys(beforeSlots),
        ...Object.keys(afterSlots),
      ]);

      const syncPromises = [];
      for (const slotIdentifier of slotIdentifiers) {
        const slotBefore = beforeSlots[slotIdentifier];
        const slotAfter = afterSlots[slotIdentifier];

        // Process only if the slot exists in the latest snapshot.
        if (slotAfter) {
          syncPromises.push(syncSlotState(boothUid, slotIdentifier, slotAfter, slotBefore));
        }
      }

      await Promise.all(syncPromises);
      // Update the cache with the latest state for this booth.
      boothStateCache[boothUid] = boothAfter;
    });
  });
}

module.exports = { 
  initializeFirebaseSync, 
  handleWithdrawalCompletion, 
  handleDepositCompletion,
  syncSlotState,
  shouldHandleAck,
  markAckHandled,
  isBatteryAbsenceConfirmed,
};
