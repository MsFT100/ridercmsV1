const { Router } = require('express');
const { getDatabase } = require('firebase-admin/database');
const { v4: uuidv4 } = require('uuid');
const logger = require('../../utils/logger.js');
const poolPromise = require('../../db');
const { verifyFirebaseToken, isAdmin } = require('../../middleware/auth');
const { reconcileSlotDeposit } = require('../../utils/depositReconcile');
const { resolveAdminIdentity } = require('../../utils/adminIdentity');

const router = Router();

/**
 * GET /api/admin/booths
 * @summary Get a list of all booths
 * @description Retrieves a paginated list of all registered booths in the system. This is a protected route only accessible by users with the 'admin' role.
 * @tags [Admin]
 * @security
 *   - bearerAuth: []
 * @parameters
 *   - in: query
 *     name: limit
 *     schema:
 *       type: integer
 *       default: 25
 *     description: The number of booths to return per page.
 *   - in: query
 *     name: offset
 *     schema:
 *       type: integer
 *       default: 0
 *     description: The number of booths to skip for pagination.
 * @responses
 *   200:
 *     description: A paginated list of booths.
 *     content:
 *       application/json:
 *         schema:
 *           type: object
 *           properties:
 *             booths:
 *               type: array
 *               items:
 *                 type: object
 *             total:
 *               type: integer
 *   500:
 *     description: Internal server error.
 */
router.get('/booths', [verifyFirebaseToken, isAdmin],
  /**
   * @param {import('express').Request} req
   * @param {import('express').Response} res
   */
  async (req, res) => {
  const limit = parseInt(String(req.query.limit ?? ''), 10) || 25;
  const offset = parseInt(String(req.query.offset ?? ''), 10) || 0;


  const pool = await poolPromise;
  const client = await pool.connect();
  try {
    // This query now joins with booth_slots and batteries to get all necessary info.
    // It uses a window function to get the total count of booths efficiently.
    const listQuery = `
      SELECT
        b.booth_uid, b.name, b.location_address, b.status, b.created_at, b.updated_at, b.latitude, b.longitude,
        s.slot_identifier, s.status as slot_status, s.door_status, s.charge_level_percent as slot_charge_level,
        bat.battery_uid,
        u.name AS user_name,
        u.phone AS user_phone,
        u.email AS user_email,
        -- True while a withdrawal session is awaiting the STK payment or the
        -- battery removal (status 'pending'/'in_progress'). Falls off once it is
        -- finalized/failed, at which point the UI restores the normal display.
        EXISTS (
          SELECT 1 FROM deposits aw
          WHERE aw.slot_id = s.id
            AND aw.session_type = 'withdrawal'
            AND aw.status IN ('pending', 'in_progress')
            -- A withdrawal can only be "awaiting" while a battery is physically in the
            -- slot. On an 'available' (empty) slot it is a stale session whose
            -- completion was missed; the cleanup resolves it, the UI must not show it.
            AND s.status <> 'available'
        ) AS has_active_withdrawal,
        -- True when the slot holds an unowned battery (rental-pool stock):
        -- occupied, physically has a battery, and no user "owns" it via an
        -- unconsumed completed deposit.
        (s.status = 'occupied' AND s.current_battery_id IS NOT NULL AND last_deposit.user_id IS NULL) AS is_rental_pool,
        COUNT(*) OVER() as total_booths
      FROM (
        SELECT * FROM booths ORDER BY created_at DESC LIMIT $1 OFFSET $2
      ) b
      LEFT JOIN booth_slots s ON b.id = s.booth_id
      LEFT JOIN batteries bat ON s.current_battery_id = bat.id
      -- Find the user from the most recent completed deposit that owns the slot.
      -- The slot must be physically occupied (telemetry truth); a rider's own
      -- battery has NO battery identity (battery IDs are for company rentals),
      -- so ownership is by "latest unconsumed deposit with no newer deposit by
      -- another user", never by a battery_id match.
      LEFT JOIN LATERAL (
        SELECT d.user_id
        FROM deposits d
        WHERE d.slot_id = s.id AND d.session_type = 'deposit' AND d.status = 'completed'
          AND s.status = 'occupied'
          AND NOT EXISTS (
            SELECT 1 FROM deposits w
            WHERE w.consumed_deposit_id = d.id
              AND w.session_type IN ('withdrawal', 'rental')
              AND w.status NOT IN ('cancelled', 'failed')
          )
          AND NOT EXISTS (
            SELECT 1 FROM deposits newer
            WHERE newer.slot_id = d.slot_id
              AND newer.session_type = 'deposit'
              AND newer.id > d.id
              AND newer.user_id <> d.user_id
              AND newer.status IN ('opening', 'in_progress', 'completed')
              AND NOT EXISTS (
                SELECT 1 FROM deposits w2
                WHERE w2.consumed_deposit_id = newer.id
                  AND w2.session_type IN ('withdrawal', 'rental')
                  AND w2.status NOT IN ('cancelled', 'failed')
              )
          )
        ORDER BY d.completed_at DESC
        LIMIT 1
      ) last_deposit ON true
      LEFT JOIN users u ON last_deposit.user_id = u.user_id
      ORDER BY b.created_at DESC, s.slot_identifier;
    `;

    const countQuery = 'SELECT COUNT(*) FROM booths;';

    const [boothsResult, totalCountResult] = await Promise.all([
      client.query(listQuery, [limit, offset]),
      client.query(countQuery)
    ]);

    // Process the flat list of rows into a structured, nested object.
    const booths = boothsResult.rows.reduce((acc, row) => {
      let booth = acc.find(b => b.booth_uid === row.booth_uid);
      if (!booth) {
        booth = {
          booth_uid: row.booth_uid,
          name: row.name,
          location_address: row.location_address,
          status: row.status,
          created_at: row.created_at,
          latitude: row.latitude,
          longitude: row.longitude,
          updated_at: row.updated_at,
          slots: [],
          slotCount: 0
        };
        acc.push(booth);
      }

      if (row.slot_identifier) {
        booth.slots.push({
          identifier: row.slot_identifier,
          status: row.slot_status,
          doorStatus: row.door_status,
          chargeLevel: row.slot_charge_level,
          batteryUid: row.battery_uid,
          userName: row.user_name,
          userPhone: row.user_phone,
          userEmail: row.user_email,
          isRentalPool: row.is_rental_pool,
          awaitingWithdrawal: row.has_active_withdrawal
        });
        booth.slotCount++;
      }
      return acc;
    }, []);

    res.status(200).json({
      booths: booths,
      total: parseInt(totalCountResult.rows[0].count, 10),
    });
  } catch (error) {
    logger.error('Failed to get list of booths for admin:', error);
    res.status(500).json({ error: 'Failed to retrieve booths list.', details: error.message });
  } finally {
    client.release();
  }
});

/**
 * GET /api/admin/booths/status
 * @summary Get status of all booths and slots
 * @description Retrieves a comprehensive, nested status of all booths, their slots, and any batteries currently within those slots. This is a protected route only accessible by users with the 'admin' role.
 * @tags [Admin]
 * @security
 *   - bearerAuth: []
 * @responses
 *   200:
 *     description: A structured list of all booths and their current status.
 *   500:
 *     description: Internal server error.
 */
router.get('/booths/status', [verifyFirebaseToken, isAdmin], async (req, res) => {
  const pool = await poolPromise;
  const pgClient = await pool.connect();
  try {
    // 1. Get all booths from PostgreSQL to know which UIDs to query in Firebase.
    // Also fetch slot, battery, and user details to get the user's name for each occupied slot.
    const boothsResult = await pgClient.query(`
      SELECT
        b.booth_uid, b.name, b.location_address, b.status, b.updated_at,
        s.slot_identifier,
        u.name AS user_name,
        u.phone AS user_phone,
        u.email AS user_email,
        manual_wd.manual_withdrawal_id IS NOT NULL AS pending_manual_unlock,
        opening_dep.started_at AS deposit_started_at,
        opening_dep.user_name AS deposit_user_name,
        -- True while a withdrawal session is awaiting payment or battery removal.
        EXISTS (
          SELECT 1 FROM deposits aw
          WHERE aw.slot_id = s.id
            AND aw.session_type = 'withdrawal'
            AND aw.status IN ('pending', 'in_progress')
            -- A withdrawal can only be "awaiting" while a battery is physically in the
            -- slot. On an 'available' (empty) slot it is a stale session whose
            -- completion was missed; the cleanup resolves it, the UI must not show it.
            AND s.status <> 'available'
        ) AS has_active_withdrawal,
        -- True when the slot holds an unowned battery (rental-pool stock).
        (s.status = 'occupied' AND s.current_battery_id IS NOT NULL AND last_deposit.user_id IS NULL) AS is_rental_pool
      FROM booths b
      LEFT JOIN booth_slots s ON b.id = s.booth_id
      -- Use a lateral join to find the user from the most recent completed deposit that
      -- owns the slot. The slot must be physically occupied (telemetry truth); a rider's
      -- own battery has NO battery identity, so ownership is by "latest unconsumed
      -- deposit with no newer deposit by another user", never by a battery_id match.
      LEFT JOIN LATERAL (
        SELECT d.user_id
        FROM deposits d
        WHERE d.slot_id = s.id AND d.session_type = 'deposit' AND d.status = 'completed'
          AND s.status = 'occupied'
          AND NOT EXISTS (
            SELECT 1 FROM deposits w
            WHERE w.consumed_deposit_id = d.id
              AND w.session_type IN ('withdrawal', 'rental')
              AND w.status NOT IN ('cancelled', 'failed')
          )
          AND NOT EXISTS (
            SELECT 1 FROM deposits newer
            WHERE newer.slot_id = d.slot_id
              AND newer.session_type = 'deposit'
              AND newer.id > d.id
              AND newer.user_id <> d.user_id
              AND newer.status IN ('opening', 'in_progress', 'completed')
              AND NOT EXISTS (
                SELECT 1 FROM deposits w2
                WHERE w2.consumed_deposit_id = newer.id
                  AND w2.session_type IN ('withdrawal', 'rental')
                  AND w2.status NOT IN ('cancelled', 'failed')
              )
          )
        ORDER BY d.completed_at DESC
        LIMIT 1
      ) last_deposit ON true
      LEFT JOIN users u ON last_deposit.user_id = u.user_id
      -- A rider has opened the door and is still placing the battery. They can lock it
      -- at any time (no limit); surface that so the admin does not mistake the wait
      -- for a fault and reset the slot.
      LEFT JOIN LATERAL (
        SELECT COALESCE(od.started_at, od.created_at) AS started_at, odu.name AS user_name
        FROM deposits od
        LEFT JOIN users odu ON odu.user_id = od.user_id
        WHERE od.slot_id = s.id
          AND od.session_type = 'deposit'
          AND od.status = 'opening'
          -- Not stale: a newer deposit on the same slot means this rider lost the slot.
          AND NOT EXISTS (
            SELECT 1 FROM deposits nd
            WHERE nd.slot_id = od.slot_id
              AND nd.session_type = 'deposit'
              AND nd.id > od.id
              AND nd.status IN ('opening', 'in_progress', 'completed')
          )
        ORDER BY od.created_at DESC
        LIMIT 1
      ) opening_dep ON true
      -- Detect completed or in-progress manual withdrawals pending unlock (within last 24h).
      -- Only flag if the slot is still physically occupied (status = 'occupied'), so
      -- already-unlocked slots (status 'available') don't show the alert.
      LEFT JOIN LATERAL (
        SELECT d.id AS manual_withdrawal_id
        FROM deposits d
        WHERE d.slot_id = s.id
          AND d.session_type = 'withdrawal'
          AND d.status IN ('completed', 'in_progress')
          AND d.notes = 'manual_withdrawal'
          AND (d.completed_at > NOW() - INTERVAL '24 hours' OR d.started_at > NOW() - INTERVAL '24 hours')
          AND s.status = 'occupied'
        ORDER BY d.created_at DESC
        LIMIT 1
      ) manual_wd ON true
      ORDER BY b.name, s.slot_identifier;
    `);
    const boothsFromDb = boothsResult.rows;

    const db = getDatabase();

    // --- Optimization: Group results by booth ---
    // The DB query returns one row per slot. We group them here to avoid 
    // calling Firebase multiple times for the same booth UID.
    const groupedBooths = boothsFromDb.reduce((acc, row) => {
      if (!acc[row.booth_uid]) {
        acc[row.booth_uid] = {
          details: {
            booth_uid: row.booth_uid,
            name: row.name,
            location_address: row.location_address,
            status: row.status,
            updated_at: row.updated_at
          },
          slotUserMap: {},
          slotUserPhoneMap: {},
          slotUserEmailMap: {},
          slotManualUnlockMap: {},
          slotPoolMap: {},
          slotAwaitingWithdrawalMap: {},
          slotDepositInProgressMap: {}
        };
      }
      if (row.slot_identifier) {
        acc[row.booth_uid].slotDepositInProgressMap[row.slot_identifier] = row.deposit_started_at
          ? { startedAt: row.deposit_started_at, userName: row.deposit_user_name || null }
          : null;
        acc[row.booth_uid].slotUserMap[row.slot_identifier] = row.user_name;
        acc[row.booth_uid].slotUserPhoneMap[row.slot_identifier] = row.user_phone;
        acc[row.booth_uid].slotUserEmailMap[row.slot_identifier] = row.user_email;
        acc[row.booth_uid].slotManualUnlockMap[row.slot_identifier] = row.pending_manual_unlock;
        acc[row.booth_uid].slotPoolMap[row.slot_identifier] = row.is_rental_pool;
        acc[row.booth_uid].slotAwaitingWithdrawalMap[row.slot_identifier] = row.has_active_withdrawal;
      }
      return acc;
    }, {});

    // 2. Fetch real-time data from Firebase for each unique booth.
    const boothStatusPromises = Object.values(groupedBooths).map(async ({ details: booth, slotUserMap, slotUserPhoneMap, slotUserEmailMap, slotManualUnlockMap, slotPoolMap, slotAwaitingWithdrawalMap, slotDepositInProgressMap }) => {
      const boothRef = db.ref(`booths/${booth.booth_uid}`);
      const snapshot = await boothRef.get();

      const boothData = {
        boothUid: booth.booth_uid,
        name: booth.name,
        location: booth.location_address,
        // Use the live status from Firebase if available, otherwise fallback to DB status.
        status: snapshot.exists() && snapshot.val().status
          ? snapshot.val().status
          : booth.status,
        lastHeartbeatAt: booth.updated_at,
        slots: [],
      };

      if (snapshot.exists()) {
        const firebaseBooth = snapshot.val();
        if (firebaseBooth.slots) {
          // Map over the slots from Firebase to get the most real-time data.
          boothData.slots = Object.entries(firebaseBooth.slots).map(([slotIdentifier, slotData]) => {
            const telemetry = slotData.telemetry || {};
            const isCharging = telemetry.relayOn === true;
            return {
              slotIdentifier: slotIdentifier,
              // Use live data from Firebase for these critical fields
              status: slotData.status || 'unknown',
              doorStatus: telemetry.doorLocked ? 'locked' : (telemetry.doorClosed ? 'closed' : 'open'),
              relayState: telemetry.relayOn ? 'ON' : 'OFF',
              isCharging: isCharging,
               // A slot the hardware reports empty has no owner, whatever the DB says.
               userName: (slotData.status === 'available' && telemetry.batteryInserted !== true) ? null : (slotUserMap[slotIdentifier] || null),
               userPhone: (slotData.status === 'available' && telemetry.batteryInserted !== true) ? null : (slotUserPhoneMap[slotIdentifier] || null),
               userEmail: slotUserEmailMap[slotIdentifier] || null,
               pendingManualUnlock: slotManualUnlockMap[slotIdentifier] || false,
              // Never show "awaiting" on a slot the hardware reports empty.
              awaitingWithdrawal: (slotAwaitingWithdrawalMap[slotIdentifier] || false)
                && !(slotData.status === 'available' && telemetry.batteryInserted !== true),
              depositInProgress: slotDepositInProgressMap[slotIdentifier] || null,
              isRentalPool: slotPoolMap[slotIdentifier] || false,
              telemetry: telemetry,
              // The battery object contains the most up-to-date info.
              // `telemetry.batteryInserted` is the source of truth for a
              // battery being physically in the slot (see SYSTEM_CRITERIA.md).
              // `devicePresent` is NOT a reliable occupancy signal, so it is
              // ignored here.
              battery: {
                isOccupied: telemetry.batteryInserted === true || slotData.battery === true,
                chargeLevel: telemetry.soc || slotData.soc || 0,
                voltage: telemetry.voltage,
                temperature: telemetry.temperature ?? telemetry.temperatureC,
              }
            };
          });
        }
      } else {
        logger.warn(`Booth ${booth.booth_uid} exists in PostgreSQL but not in Firebase.`);
      }
      // Sort slots for a consistent UI
      boothData.slots.sort((a, b) => a.slotIdentifier.localeCompare(b.slotIdentifier));
      return boothData;
    });

    // 3. Resolve all promises and return the unique booth list.
    const results = await Promise.all(boothStatusPromises);
    res.status(200).json(results);
  } catch (error) {
    logger.error('Failed to get booths status for admin:', error);
    res.status(500).json({ error: 'Failed to retrieve booths status.', details: error.message });
  } finally {
    pgClient.release();
  }
});

/**
 * Generates the initial data structure for 15 slots in a new booth.
 * @returns {object} An object containing 15 slots with default values.
 */
function initializeFirebaseSlots() {
  const slots = {};
  const defaultSlotData = {
    battery: false,
    command: {
      ack: "",
      forceLock: false,
      forceUnlock: false,
      lastScannedSerial: "",
      openDoorId: "",
      openForCollection: false,
      openForDeposit: false,
      startCharging: false,
      stopCharging: false
    },
    devicePresent: false,
    events: {},
    final_soc: 22,
    final_voltage: 0,
    initial_soc: 0,
    initial_voltage: 0,
    pendingCmd: false,
    rejection: {},
    relay: "OFF",
    relayOn: false,
    safetyReason: "",
    shouldCharge: true,
    soc: 0,
    status: "booting", // Or 'available'
    telemetry: {
      batteryInserted: false,
      doorClosed: true,
      doorLocked: true,
      plugConnected: false,
      qr: "",
      relayOn: false,
      restVoltage: 0,
      soc: 0,
      status: "booting",
      temperature: 0,
      temperatureC: 0,
      timestamp: 0,
      voltage: 0
    }
  };

  for (let i = 1; i <= 15; i++) {
    const slotIdentifier = `slot${String(i).padStart(3, '0')}`; // e.g., slot001
    slots[slotIdentifier] = { ...defaultSlotData };
  }
  return slots;
}

/**
 * POST /api/admin/booths
 * @summary Create a new booth
 * @description Creates a new booth in both PostgreSQL and Firebase Realtime Database. This is a protected route only accessible by users with the 'admin' role.
 * @tags [Admin]
 * @security
 *   - bearerAuth: []
 * @requestBody
 *   required: true
 *   content:
 *     application/json:
 *       schema:
 *         type: object
 *         required: [name, locationAddress]
 *         properties:
 *           name:
 *             type: string
 *             description: A descriptive name for the booth (e.g., "Mall Entrance Booth").
 *           locationAddress:
 *             type: string
 *             description: The physical address or location of the booth.
 * @responses
 *   201:
 *     description: Booth created successfully. Returns the new booth's UID.
 *   400:
 *     description: Bad request (e.g., missing parameters).
 *   500:
 *     description: Internal server error.
 */
router.post('/booths', [verifyFirebaseToken, isAdmin], async (req, res) => {
  const { name, locationAddress, latitude, longitude } = req.body;

  if (!name || !locationAddress) {
    return res.status(400).json({ error: 'Booth name and locationAddress are required.' });
  }
  if (latitude && isNaN(parseFloat(latitude))) {
    return res.status(400).json({ error: 'Latitude must be a valid number.' });
  }
  if (longitude && isNaN(parseFloat(longitude))) {
    return res.status(400).json({ error: 'Longitude must be a valid number.' });
  }

  console.log('Creating new booth with data:', { name, locationAddress, latitude, longitude });

  const pool = await poolPromise;
  const client = await pool.connect();
  try {
    // Start a transaction to ensure both DBs are updated or neither are.
    await client.query('BEGIN');

    // 1. Generate a new UUID for the booth.
    const boothUid = uuidv4();

    // 2. Insert the new booth into PostgreSQL with the generated UID.
    const boothInsertResult = await client.query(
      "INSERT INTO booths (booth_uid, name, location_address, latitude, longitude, status) VALUES ($1, $2, $3, $4, $5,'online') RETURNING id",
      [boothUid, name, locationAddress, latitude, longitude]
    );
    const newBoothId = boothInsertResult.rows[0].id;

    // 3. Create the corresponding slots in the PostgreSQL `booth_slots` table.
    const firebaseSlots = initializeFirebaseSlots();
    const slotInsertQuery = 'INSERT INTO booth_slots (booth_id, slot_identifier, status, door_status) VALUES ($1, $2, $3, $4)';

    // Use Promise.all to run inserts in parallel for efficiency.
    const slotInsertPromises = Object.keys(firebaseSlots).map(slotIdentifier => {
      // The default status in the DB is 'available', and door is 'closed'.
      // This matches the initial state from Firebase.
      return client.query(slotInsertQuery, [newBoothId, slotIdentifier, 'available', 'closed']);
    });
    await Promise.all(slotInsertPromises);

    // 4. Create the corresponding structure in Firebase Realtime Database.
    const db = getDatabase();
    const newBoothRef = db.ref(`booths/${boothUid}`);
    await newBoothRef.set({ slots: firebaseSlots });

    // 5. If all operations succeed, commit the transaction.
    await client.query('COMMIT');

    logger.info(`Admin (UID: ${req.user.uid}) created new booth '${name}' with UID '${boothUid}'.`);
    res.status(201).json({ message: 'Booth created successfully.', boothUid: boothUid });
  } catch (error) {
    await client.query('ROLLBACK'); // Rollback the transaction on any error.
    logger.error(`Failed to create new booth:`, error);
    res.status(500).json({ error: 'Failed to create new booth. The operation was rolled back.', details: error.message });
  } finally {
    client.release();
  }
});

/**
 * DELETE /api/admin/booths/:boothUid
 * @summary Delete a booth
 * @description Deletes a booth from both PostgreSQL and Firebase Realtime Database. This is a protected route only accessible by users with the 'admin' role.
 * @tags [Admin]
 * @security
 *   - bearerAuth: []
 * @parameters
 *   - in: path
 *     name: boothUid
 *     required: true
 *     schema:
 *       type: string
 *     description: The UID of the booth to delete.
 * @responses
 *   200:
 *     description: Booth deleted successfully.
 *   404:
 *     description: Booth not found.
 *   500:
 *     description: Internal server error.
 */
router.delete('/booths/:boothUid', [verifyFirebaseToken, isAdmin], async (req, res) => {
  const { boothUid } = req.params;

  const pool = await poolPromise;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // 1. Delete from PostgreSQL. The ON DELETE CASCADE will handle related booth_slots.
    const deleteResult = await client.query('DELETE FROM booths WHERE booth_uid = $1 RETURNING name', [boothUid]);

    if (deleteResult.rowCount === 0) {
      // If no rows are deleted, the booth doesn't exist. No need to proceed.
      return res.status(404).json({ error: `Booth with UID ${boothUid} not found.` });
    }
    const boothName = deleteResult.rows[0].name;

    // 2. Delete from Firebase Realtime Database.
    const db = getDatabase();
    const boothRef = db.ref(`booths/${boothUid}`);
    await boothRef.remove();

    // 3. If both succeed, commit the transaction.
    await client.query('COMMIT');

    logger.info(`Admin (UID: ${req.user.uid}) deleted booth '${boothName}' (UID: ${boothUid}).`);
    res.status(200).json({ message: `Booth ${boothUid} deleted successfully.` });
  } catch (error) {
    await client.query('ROLLBACK');
    logger.error(`Failed to delete booth ${boothUid}:`, error);
    res.status(500).json({ error: 'Failed to delete booth. The operation was rolled back.', details: error.message });
  } finally {
    client.release();
  }
});

/**
 * DELETE /api/admin/booths/:boothUid/slots/:slotIdentifier
 * @summary Delete a specific booth slot
 * @description Deletes a specific slot from a booth in both PostgreSQL and Firebase. This is a destructive action and should be used with caution. It will also attempt to fail any active sessions associated with the slot.
 * @tags [Admin]
 * @security
 *   - bearerAuth: []
 * @parameters
 *   - in: path
 *     name: boothUid
 *     required: true
 *     schema:
 *       type: string
 *     description: The UID of the booth containing the slot.
 *   - in: path
 *     name: slotIdentifier
 *     required: true
 *     schema:
 *       type: string
 *     description: The identifier of the slot to delete (e.g., slot001).
 * @responses
 *   200:
 *     description: Slot deleted successfully.
 *   404:
 *     description: Booth or slot not found.
 *   500:
 *     description: Internal server error.
 */
router.delete('/booths/:boothUid/slots/:slotIdentifier', [verifyFirebaseToken, isAdmin], async (req, res) => {
  const { boothUid, slotIdentifier } = req.params;

  const pool = await poolPromise;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // 1. Find the slot to get its ID and ensure it exists.
    const slotRes = await client.query(
      'SELECT s.id FROM booth_slots s JOIN booths b ON s.booth_id = b.id WHERE b.booth_uid = $1 AND s.slot_identifier = $2',
      [boothUid, slotIdentifier]
    );

    if (slotRes.rowCount === 0) {
      return res.status(404).json({ error: `Slot '${slotIdentifier}' in booth '${boothUid}' not found.` });
    }
    const slotId = slotRes.rows[0].id;

    // 2. Delete any associated deposit records to satisfy the foreign key constraint.
    await client.query('DELETE FROM deposits WHERE slot_id = $1', [slotId]);

    // 3. Delete the slot from PostgreSQL.
    await client.query('DELETE FROM booth_slots WHERE id = $1', [slotId]);

    // 4. Delete the slot from Firebase Realtime Database.
    const db = getDatabase();
    const slotRef = db.ref(`booths/${boothUid}/slots/${slotIdentifier}`);
    await slotRef.remove();

    await client.query('COMMIT');
    logger.info(`Admin (UID: ${req.user.uid}) deleted slot '${slotIdentifier}' from booth '${boothUid}'.`);
    res.status(200).json({ message: `Slot ${slotIdentifier} from booth ${boothUid} deleted successfully.` });
  } catch (error) {
    await client.query('ROLLBACK');
    logger.error(`Failed to delete slot ${slotIdentifier} from booth ${boothUid}:`, error);
    res.status(500).json({ error: 'Failed to delete slot. The operation was rolled back.', details: error.message });
  } finally {
    client.release();
  }
});

/**
 * PATCH /api/admin/booths/:boothUid
 * @summary Update a booth's details
 * @description Updates a booth's name and/or location details. This is a protected route only accessible by users with the 'admin' role.
 * @tags [Admin]
 * @security
 *   - bearerAuth: []
 * @parameters
 *   - in: path
 *     name: boothUid
 *     required: true
 *     schema:
 *       type: string
 *     description: The UID of the booth to update.
 * @requestBody
 *   required: true
 *   content:
 *     application/json:
 *       schema:
 *         type: object
 *         properties:
 *           name:
 *             type: string
 *             description: The new descriptive name for the booth.
 *           locationAddress:
 *             type: string
 *             description: The new physical address or location of the booth.
 *           latitude:
 *             type: number
 *             nullable: true
 *             description: Updated latitude for the booth. Send null to clear.
 *           longitude:
 *             type: number
 *             nullable: true
 *             description: Updated longitude for the booth. Send null to clear.
 * @responses
 *   200:
 *     description: Booth updated successfully.
 *   400:
 *     description: Bad request (e.g., no fields to update).
 *   404:
 *     description: Booth not found.
 *   500:
 *     description: Internal server error.
 */
router.patch('/booths/:boothUid', [verifyFirebaseToken, isAdmin], async (req, res) => {
  const { boothUid } = req.params;
  const { name, locationAddress, latitude, longitude } = req.body;

  const hasName = typeof name === 'string' && name.trim() !== '';
  const hasLocationAddress = typeof locationAddress === 'string' && locationAddress.trim() !== '';
  const hasLatitude = typeof latitude !== 'undefined';
  const hasLongitude = typeof longitude !== 'undefined';

  if (!hasName && !hasLocationAddress && !hasLatitude && !hasLongitude) {
    return res.status(400).json({ error: 'Provide at least one field to update: name, locationAddress, latitude, or longitude.' });
  }

  let parsedLatitude = null;
  let parsedLongitude = null;

  if (hasLatitude) {
    if (latitude !== null && latitude !== '') {
      parsedLatitude = parseFloat(latitude);
      if (Number.isNaN(parsedLatitude)) {
        return res.status(400).json({ error: 'Latitude must be a valid number or null.' });
      }
      if (parsedLatitude < -90 || parsedLatitude > 90) {
        return res.status(400).json({ error: 'Latitude must be between -90 and 90.' });
      }
    }
  }

  if (hasLongitude) {
    if (longitude !== null && longitude !== '') {
      parsedLongitude = parseFloat(longitude);
      if (Number.isNaN(parsedLongitude)) {
        return res.status(400).json({ error: 'Longitude must be a valid number or null.' });
      }
      if (parsedLongitude < -180 || parsedLongitude > 180) {
        return res.status(400).json({ error: 'Longitude must be between -180 and 180.' });
      }
    }
  }

  const pool = await poolPromise;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const setClauses = [];
    const queryParams = [];
    let paramIndex = 1;

    if (hasName) {
      setClauses.push(`name = $${paramIndex++}`);
      queryParams.push(name.trim());
    }
    if (hasLocationAddress) {
      setClauses.push(`location_address = $${paramIndex++}`);
      queryParams.push(locationAddress.trim());
    }
    if (hasLatitude) {
      setClauses.push(`latitude = $${paramIndex++}`);
      queryParams.push(latitude === null || latitude === '' ? null : parsedLatitude);
    }
    if (hasLongitude) {
      setClauses.push(`longitude = $${paramIndex++}`);
      queryParams.push(longitude === null || longitude === '' ? null : parsedLongitude);
    }

    const updateQuery = `UPDATE booths SET ${setClauses.join(', ')}, updated_at = NOW() WHERE booth_uid = $${paramIndex} RETURNING *`;
    queryParams.push(boothUid);

    const result = await client.query(updateQuery, queryParams);

    if (result.rowCount === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: `Booth with UID ${boothUid} not found.` });
    }

    await client.query('COMMIT');

    logger.info(`Admin (UID: ${req.user.uid}) updated details for booth '${boothUid}'.`);
    res.status(200).json({ message: 'Booth updated successfully.', booth: result.rows[0] });
  } catch (error) {
    await client.query('ROLLBACK');
    logger.error(`Failed to update booth ${boothUid}:`, error);
    res.status(500).json({ error: 'Failed to update booth.', details: error.message });
  } finally {
    client.release();
  }
});

/**
 * POST /api/admin/booths/:boothUid/status
 * @summary Update a booth's status
 * @description Updates the operational status of a specific booth (e.g., to take it offline for maintenance). This is a protected route only accessible by users with the 'admin' role.
 * @tags [Admin]
 * @security
 *   - bearerAuth: []
 * @parameters
 *   - in: path
 *     name: boothUid
 *     required: true
 *     schema:
 *       type: string
 *     description: The UID of the booth to update.
 * @requestBody
 *   required: true
 *   content:
 *     application/json:
 *       schema:
 *         type: object
 *         required: [status]
 *         properties:
 *           status:
 *             type: string
 *             description: The new operational status for the booth.
 *             enum: [online, maintenance, offline]
 * @responses
 *   200:
 *     description: Booth status updated successfully.
 *   400:
 *     description: Bad request (e.g., invalid status).
 *   404:
 *     description: Booth not found.
 *   500:
 *     description: Internal server error.
 */
router.post('/booths/:boothUid/status', [verifyFirebaseToken, isAdmin], async (req, res) => {
  const { boothUid } = req.params;
  const { status } = req.body;
  const validStatuses = ['online', 'maintenance', 'offline'];

  if (!status || !validStatuses.includes(status)) {
    return res.status(400).json({ error: `Invalid status. Must be one of: ${validStatuses.join(', ')}` });
  }

  const pool = await poolPromise;
  const client = await pool.connect();
  try {
    const updateQuery = `UPDATE booths SET status = $1, updated_at = NOW() WHERE booth_uid = $2 RETURNING *`;
    const result = await client.query(updateQuery, [status, boothUid]);

    if (result.rowCount === 0) {
      return res.status(404).json({ error: `Booth with UID ${boothUid} not found.` });
    }

    // If the booth is being taken offline or put into maintenance, update Firebase slots.
    if (status === 'maintenance' || status === 'offline') {
      const db = getDatabase();
      const boothSlotsRef = db.ref(`booths/${boothUid}/slots`);
      const snapshot = await boothSlotsRef.get();

      if (snapshot.exists()) {
        const updates = {};
        // Create a multi-path update to change the status of all slots at once.
        snapshot.forEach((slotSnapshot) => {
          updates[`${slotSnapshot.key}/status`] = status;
        });

        if (Object.keys(updates).length > 0) {
          await boothSlotsRef.update(updates);
          logger.info(`Propagated status '${status}' to all slots in Firebase for booth ${boothUid}.`);
        }
      }
    }
    // Note: We don't automatically change slots back to 'available' when a booth comes 'online'.
    // The hardware's own telemetry should be the source of truth for individual slot availability.
    // The firebaseSync listener will handle updating the DB from that telemetry.

    logger.info(`Admin (UID: ${req.user.uid}) updated status for booth '${boothUid}' to '${status}'.`);
    res.status(200).json({ message: 'Booth status updated successfully.', booth: result.rows[0] });
  } catch (error) {
    logger.error(`Failed to update status for booth ${boothUid}:`, error);
    res.status(500).json({ error: 'Failed to update booth status.', details: error.message });
  } finally {
    client.release();
  }
});

/**
 * POST /api/admin/booths/:boothUid/slots/:slotIdentifier/status
 * @summary Update a specific slot's status (e.g., enable/disable)
 * @description Updates the operational status of a specific slot. 'disabled' will prevent it from being used. 'available' will re-enable it (if it's empty). This is a protected route only accessible by users with the 'admin' role.
 * @tags [Admin]
 * @security
 *   - bearerAuth: []
 * @parameters
 *   - in: path
 *     name: boothUid
 *     required: true
 *     schema:
 *       type: string
 *     description: The UID of the booth containing the slot.
 *   - in: path
 *     name: slotIdentifier
 *     required: true
 *     schema:
 *       type: string
 *     description: The identifier of the slot to update (e.g., slot001).
 * @requestBody
 *   required: true
 *   content:
 *     application/json:
 *       schema:
 *         type: object
 *         required: [status]
 *         properties:
 *           status:
 *             type: string
 *             description: The new status for the slot.
 *             enum: [available, disabled]
 * @responses
 *   200:
 *     description: Slot status updated successfully.
 *   400:
 *     description: Bad request (e.g., invalid status).
 *   404:
 *     description: Booth or slot not found.
 *   500:
 *     description: Internal server error.
 */
router.post('/booths/:boothUid/slots/:slotIdentifier/status', [verifyFirebaseToken, isAdmin], async (req, res) => {
  const { boothUid, slotIdentifier } = req.params;
  const { status } = req.body;
  const validStatuses = ['available', 'disabled'];

  if (!status || !validStatuses.includes(status)) {
    return res.status(400).json({ error: `Invalid status. Must be one of: ${validStatuses.join(', ')}` });
  }

  const pool = await poolPromise;
  const client = await pool.connect();
  try {
    const updateQuery = `UPDATE booth_slots SET status = $1, updated_at = NOW() WHERE slot_identifier = $2 AND booth_id = (SELECT id FROM booths WHERE booth_uid = $3) RETURNING *`;
    const result = await client.query(updateQuery, [status, slotIdentifier, boothUid]);

    if (result.rowCount === 0) {
      return res.status(404).json({ error: `Slot '${slotIdentifier}' in booth '${boothUid}' not found.` });
    }

    logger.info(`Admin (UID: ${req.user.uid}) updated status for slot '${slotIdentifier}' in booth '${boothUid}' to '${status}'.`);
    res.status(200).json({ message: 'Slot status updated successfully.', slot: result.rows[0] });
  } catch (error) {
    logger.error(`Failed to update status for slot ${slotIdentifier} in booth ${boothUid}:`, error);
    res.status(500).json({ error: 'Failed to update slot status.', details: error.message });
  } finally {
    client.release();
  }
});

/**
 * POST /api/admin/booths/:boothUid/slots/:slotIdentifier/command
 * @summary Send a command to a specific booth slot
 * @description Sends a command to a specific slot (e.g., force unlock, start charging) by updating its command object in Firebase. This is a protected route only accessible by users with the 'admin' role.
 * @tags [Admin]
 * @security
 *   - bearerAuth: []
 * @parameters
 *   - in: path
 *     name: boothUid
 *     required: true
 *     schema:
 *       type: string
 *     description: The UID of the target booth.
 *   - in: path
 *     name: slotIdentifier
 *     required: true
 *     schema:
 *       type: string
 *     description: The identifier of the target slot (e.g., slot001).
 * @requestBody
 *   required: true
 *   content:
 *     application/json:
 *       schema:
 *         type: object
 *         description: An object containing the command(s) to execute. Only valid command keys are accepted.
 *         example:
 *           forceUnlock: true
 * @responses
 *   200:
 *     description: Command sent successfully.
 *   400:
 *     description: Bad request (e.g., invalid command key).
 *   500:
 *     description: Internal server error.
 */
router.post('/booths/:boothUid/slots/:slotIdentifier/command', [verifyFirebaseToken, isAdmin], async (req, res) => {
  const { boothUid, slotIdentifier } = req.params;
  const commandsToUpdate = req.body;

  // A whitelist of mutable properties within the 'command' object.
  const validCommands = [
    'forceLock',
    'forceUnlock',
    'openForCollection',
    'openForDeposit',
    'startCharging',
    'stopCharging',
    'openDoorId' // Often used to trigger an open action with a unique ID
  ];

  let updates = {};
  for (const [key, value] of Object.entries(commandsToUpdate)) {
    if (!validCommands.includes(key)) {
      return res.status(400).json({ error: `Invalid command key: '${key}'.` });
    }
    updates[key] = value;
  }

  // --- Manual Start Charging Precautions ---
  // Before sending the command to hardware, verify that the slot is in a state
  // that allows charging (active, battery present, and associated with a session).
  if (updates.startCharging === true) {
    const pool = await poolPromise;
    const pgClient = await pool.connect();
    try {
      const verifyRes = await pgClient.query(`
        SELECT s.status,
               EXISTS(SELECT 1 FROM deposits d WHERE d.slot_id = s.id AND d.status IN ('opening', 'completed') AND d.session_type = 'deposit') as "hasSession"
        FROM booth_slots s
        JOIN booths b ON s.booth_id = b.id
        WHERE b.booth_uid = $1 AND s.slot_identifier = $2
      `, [boothUid, slotIdentifier]);

      if (verifyRes.rowCount === 0) {
        return res.status(404).json({ error: 'Slot not found in database record.' });
      }

      const { status, hasSession } = verifyRes.rows[0];

      if (status === 'disabled' || status === 'faulty') {
        return res.status(400).json({ error: `Manual charging blocked: Slot is currently ${status}.` });
      }
      if (!hasSession) {
        return res.status(400).json({ error: 'Manual charging blocked: No active deposit session found for this battery.' });
      }
    } finally {
      pgClient.release();
    }
  }

  // --- Mutual Exclusivity Logic ---
  // Ensure that lock and unlock commands are not simultaneously true.
  if (updates.forceLock === true) {
    updates.forceUnlock = false;
  }
  if (updates.forceUnlock === true) {
    updates.forceLock = false;

    // --- Resolve stuck withdrawal sessions on Force Unlock ---
    // If an admin is force-unlocking, it often implies a manual intervention for a withdrawal.
    // We resolve the newest 'in_progress' withdrawal (paid, awaiting collection) by
    // completing it, or, if none exists, fail any lingering 'pending' withdrawal so it
    // stops holding the slot and the rider's deposit credit (a pending withdrawal consumes it).
    const pool = await poolPromise;
    const pgClient = await pool.connect();
    try {
      await pgClient.query('BEGIN');

      const updateResult = await pgClient.query(`
        UPDATE deposits
        SET
          status = 'completed',
          completed_at = NOW(),
          notes = COALESCE(notes, '') || '\n[' || NOW() || '] Session force-completed by admin via manual unlock command.'
        WHERE id = (
          SELECT d.id
          FROM deposits d
          JOIN booth_slots s ON d.slot_id = s.id
          JOIN booths b ON s.booth_id = b.id
          WHERE b.booth_uid = $1
            AND s.slot_identifier = $2
            AND d.session_type = 'withdrawal'
            AND d.status = 'in_progress'
          ORDER BY d.created_at DESC
          LIMIT 1
        )
        RETURNING id, consumed_deposit_id;
      `, [boothUid, slotIdentifier]);

      // If we force-completed a withdrawal, we must also mark the associated 'deposit credit'
      // as 'redeemed' to prevent the user from withdrawing again with the same credit.
      if (updateResult.rowCount > 0 && updateResult.rows[0].consumed_deposit_id) {
        await pgClient.query(
          "UPDATE deposits SET status = 'redeemed', updated_at = NOW() WHERE id = $1",
          [updateResult.rows[0].consumed_deposit_id]
        );
      }

      // No paid withdrawal to complete: fail any lingering 'pending' withdrawal on this
      // slot. A pending withdrawal consumes the deposit credit (the owner rule only
      // releases it for cancelled/failed), so leaving it would keep the rider blocked
      // and the slot tied up even after a manual unlock.
      let failedPending = 0;
      if (updateResult.rowCount === 0) {
        const pendingResult = await pgClient.query(`
          UPDATE deposits
          SET status = 'failed',
              updated_at = NOW(),
              notes = COALESCE(notes, '') || '\n[' || NOW() || '] Pending withdrawal failed by admin manual unlock.'
          WHERE id = (
            SELECT d.id
            FROM deposits d
            JOIN booth_slots s ON d.slot_id = s.id
            JOIN booths b ON s.booth_id = b.id
            WHERE b.booth_uid = $1
              AND s.slot_identifier = $2
              AND d.session_type = 'withdrawal'
              AND d.status = 'pending'
            ORDER BY d.created_at DESC
            LIMIT 1
          )
          RETURNING id;
        `, [boothUid, slotIdentifier]);
        failedPending = pendingResult.rowCount;

        // Annotate stale manual-withdrawal sessions so pending_manual_unlock stops flagging them.
        await pgClient.query(`
          UPDATE deposits
          SET notes = COALESCE(notes, '') || '\n[' || NOW() || '] Slot force-unlocked — already completed.'
          WHERE slot_id = (
            SELECT s.id FROM booth_slots s
            JOIN booths b ON s.booth_id = b.id
            WHERE b.booth_uid = $1 AND s.slot_identifier = $2
          )
            AND session_type = 'withdrawal'
            AND status = 'completed'
            AND notes = 'manual_withdrawal'
        `, [boothUid, slotIdentifier]);
      }

      // Also reset the slot status to 'available' and remove the battery link.
      // This ensures the slot is immediately ready for the next user. Stamping
      // last_seen_at marks the admin action as a fresh observation so the stale-slot
      // sweep does not immediately re-process this slot.
      await pgClient.query(`
        UPDATE booth_slots
        SET 
          status = 'available',
          current_battery_id = NULL,
          last_seen_at = NOW(),
          updated_at = NOW()
        WHERE slot_identifier = $2 
          AND booth_id = (SELECT id FROM booths WHERE booth_uid = $1)
      `, [boothUid, slotIdentifier]);

      await pgClient.query('COMMIT');

      if (updateResult.rowCount > 0) {
        logger.info(`Admin (UID: ${req.user.uid}) force-unlocked slot ${slotIdentifier}. Withdrawal session ${updateResult.rows[0].id} was auto-completed and slot reset to available.`);
      } else if (failedPending > 0) {
        logger.info(`Admin (UID: ${req.user.uid}) force-unlocked slot ${slotIdentifier}. A pending withdrawal was failed and the slot reset to available.`);
      }
    } catch (dbError) {
      await pgClient.query('ROLLBACK');
      logger.error(`Failed to resolve session during forceUnlock for ${slotIdentifier}:`, dbError);
    } finally {
      pgClient.release();
    }
  }

  // Ensure that start and stop charging commands are not simultaneously true.
  if (updates.startCharging === true) {
    updates.stopCharging = false;
  }
  if (updates.stopCharging === true) {
    updates.startCharging = false;
  }
  // --- End of Logic ---

  if (Object.keys(updates).length === 0) {
    return res.status(400).json({ error: 'No valid commands provided to execute.' });
  }

  try {
    const db = getDatabase();
    const commandRef = db.ref(`booths/${boothUid}/slots/${slotIdentifier}/command`);
    await commandRef.update(updates);

    logger.info(`Admin (UID: ${req.user.uid}) sent command(s) to ${boothUid}/${slotIdentifier}: ${JSON.stringify(updates)}`);
    res.status(200).json({ message: 'Command sent successfully.', commands: updates });
  } catch (error) {
    logger.error(`Failed to send command to ${boothUid}/${slotIdentifier}:`, error);
    res.status(500).json({ error: 'Failed to send command to slot.', details: error.message });
  }
});

/**
 * GET /api/admin/booths/:boothUid
 * @summary Get details of a single booth by UID
 * @description Retrieves details of a specific booth using its UID. This is a protected route only accessible by users with the 'admin' role.
 * @tags [Admin]
 * @security
 *   - bearerAuth: []
 * @parameters
 *   - in: path
 *     name: boothUid
 *     required: true
 *     schema:
 *       type: string
 *     description: The UID of the booth to retrieve.
 * @responses
 *   200:
 *     description: Details of the booth.
 *   404:
 *     description: Booth not found.
 *   500:
 *     description: Internal server error.
 */
router.get('/booths/:boothUid', [verifyFirebaseToken, isAdmin], async (req, res) => {
  const { boothUid } = req.params;

  const pool = await poolPromise;
  const client = await pool.connect();
  try {
    // Query 1: Get the main booth details
    const boothQuery = `
      SELECT
        id,
        booth_uid,
        name,
        location_address,
        status,
        created_at,
        updated_at
      FROM booths
      WHERE booth_uid = $1;
    `;
    const boothResult = await client.query(boothQuery, [boothUid]);

    if (boothResult.rows.length === 0) {
      return res.status(404).json({ error: `Booth with UID ${boothUid} not found.` });
    }
    const boothDetails = boothResult.rows[0];

    // Query 2: Get all associated slots and their details
    const slotsQuery = `
      SELECT
        s.slot_identifier,
        s.status,
        s.door_status,
        s.charge_level_percent,
        bat.battery_uid,
        u.name AS user_name,
        u.phone AS user_phone,
        -- True while a withdrawal session is awaiting payment or battery removal.
        EXISTS (
          SELECT 1 FROM deposits aw
          WHERE aw.slot_id = s.id
            AND aw.session_type = 'withdrawal'
            AND aw.status IN ('pending', 'in_progress')
            -- A withdrawal can only be "awaiting" while a battery is physically in the
            -- slot. On an 'available' (empty) slot it is a stale session whose
            -- completion was missed; the cleanup resolves it, the UI must not show it.
            AND s.status <> 'available'
        ) AS has_active_withdrawal
      FROM booth_slots s
      LEFT JOIN batteries bat ON s.current_battery_id = bat.id
      LEFT JOIN LATERAL (
        SELECT d.user_id
        FROM deposits d
        WHERE d.slot_id = s.id AND d.session_type = 'deposit' AND d.status = 'completed'
          AND s.status = 'occupied'
          AND NOT EXISTS (
            SELECT 1 FROM deposits w
            WHERE w.consumed_deposit_id = d.id
              AND w.session_type IN ('withdrawal', 'rental')
              AND w.status NOT IN ('cancelled', 'failed')
          )
          AND NOT EXISTS (
            SELECT 1 FROM deposits newer
            WHERE newer.slot_id = d.slot_id
              AND newer.session_type = 'deposit'
              AND newer.id > d.id
              AND newer.user_id <> d.user_id
              AND newer.status IN ('opening', 'in_progress', 'completed')
              AND NOT EXISTS (
                SELECT 1 FROM deposits w2
                WHERE w2.consumed_deposit_id = newer.id
                  AND w2.session_type IN ('withdrawal', 'rental')
                  AND w2.status NOT IN ('cancelled', 'failed')
              )
          )
        ORDER BY d.completed_at DESC
        LIMIT 1
      ) last_deposit ON true
      LEFT JOIN users u ON last_deposit.user_id = u.user_id
      WHERE s.booth_id = $1
      ORDER BY s.slot_identifier ASC;
    `;
    const slotsResult = await client.query(slotsQuery, [boothDetails.id]);

    // Combine the results into a single response object
    res.status(200).json({
      booth_uid: boothDetails.booth_uid, // Keep snake_case for consistency
      name: boothDetails.name,
      location_address: boothDetails.location_address,
      status: boothDetails.status,
      created_at: boothDetails.created_at,
      updated_at: boothDetails.updated_at,
      slots: slotsResult.rows.map(slot => ({
        identifier: slot.slot_identifier,
        status: slot.status,
        doorStatus: slot.door_status,
        chargeLevel: slot.charge_level_percent,
        batteryUid: slot.battery_uid,
        userName: slot.user_name,
        userPhone: slot.user_phone,
        awaitingWithdrawal: slot.has_active_withdrawal
      }))
    });
  } catch (error) {
    logger.error(`Failed to get booth ${boothUid} for admin:`, error);
    res.status(500).json({ error: 'Failed to retrieve booth.', details: error.message });
  } finally {
    client.release();
  }
});

/**
 * GET /api/admin/booths/:boothUid/slots/:slotIdentifier
 * @summary Get details of a single slot in a booth
 * @description Retrieves detailed information about a specific slot, including its current state in the database, real-time data from Firebase, and any active user session (deposit or withdrawal) with the user's name.
 * @tags [Admin]
 * @security
 *   - bearerAuth: []
 * @parameters
 *   - in: path
 *     name: boothUid
 *     required: true
 *     schema:
 *       type: string
 *     description: The UID of the booth containing the slot.
 *   - in: path
 *     name: slotIdentifier
 *     required: true
 *     schema:
 *       type: string
 *     description: The identifier of the slot to retrieve (e.g., slot001).
 * @responses
 *   200:
 *     description: Details of the slot and its active session.
 *   404:
 *     description: Slot not found.
 *   500:
 *     description: Internal server error.
 */
router.get('/booths/:boothUid/slots/:slotIdentifier', [verifyFirebaseToken, isAdmin], async (req, res) => {
  const { boothUid, slotIdentifier } = req.params;

  const pool = await poolPromise;
  const client = await pool.connect();
  try {
    // 1. Get slot details from PostgreSQL
    const slotQuery = `
      SELECT
        s.id as "slotId",
        s.slot_identifier as "identifier",
        s.status as "status",
        s.door_status as "doorStatus",
        s.charge_level_percent as "chargeLevel",
        s.is_charging as "isCharging",
        s.last_seen_at as "lastSeenAt",
        b.name as "boothName",
        bat.battery_uid as "batteryUid"
      FROM booth_slots s
      JOIN booths b ON s.booth_id = b.id
      LEFT JOIN batteries bat ON s.current_battery_id = bat.id
      WHERE b.booth_uid = $1 AND s.slot_identifier = $2;
    `;
    const slotRes = await client.query(slotQuery, [boothUid, slotIdentifier]);

    if (slotRes.rows.length === 0) {
      return res.status(404).json({ error: 'Slot not found.' });
    }
    const slotInfo = slotRes.rows[0];

    // 2. Find any active (non-terminal) session for this slot and join with user details.
    const activeSessionQuery = `
      SELECT
        d.id as "sessionId",
        d.session_type as "sessionType",
        d.status as "sessionStatus",
        d.amount,
        d.created_at as "createdAt",
        u.name as "userName",
        u.email as "userEmail",
        u.user_id as "userId"
      FROM deposits d
      JOIN users u ON d.user_id = u.user_id
      WHERE d.slot_id = $1
        AND d.status IN ('pending', 'opening', 'in_progress')
      ORDER BY d.created_at DESC
      LIMIT 1;
    `;
    const sessionRes = await client.query(activeSessionQuery, [slotInfo.slotId]);
    const activeSession = sessionRes.rows[0] || null;

    // 3. Find the battery owner from the most recent completed deposit that owns
    // an occupied slot. No battery identity is required (a rider's own deposited
    // battery has none); ownership is by the "latest unconsumed deposit with no
    // newer deposit by another user" rule.
    const ownerQuery = `
      SELECT
        u.name AS "userName",
        u.email AS "userEmail",
        u.user_id AS "userId"
      FROM deposits d
      JOIN users u ON d.user_id = u.user_id
      JOIN booth_slots s ON d.slot_id = s.id
      WHERE d.slot_id = $1
        AND d.session_type = 'deposit'
        AND d.status = 'completed'
        AND s.status = 'occupied'
        AND NOT EXISTS (
          SELECT 1 FROM deposits w
          WHERE w.consumed_deposit_id = d.id
            AND w.session_type IN ('withdrawal', 'rental')
            AND w.status NOT IN ('cancelled', 'failed')
        )
        AND NOT EXISTS (
          SELECT 1 FROM deposits newer
          WHERE newer.slot_id = d.slot_id
            AND newer.session_type = 'deposit'
            AND newer.id > d.id
            AND newer.user_id <> d.user_id
            AND newer.status IN ('opening', 'in_progress', 'completed')
            AND NOT EXISTS (
              SELECT 1 FROM deposits w2
              WHERE w2.consumed_deposit_id = newer.id
                AND w2.session_type IN ('withdrawal', 'rental')
                AND w2.status NOT IN ('cancelled', 'failed')
            )
        )
      ORDER BY d.completed_at DESC
      LIMIT 1;
    `;
    const ownerRes = await client.query(ownerQuery, [slotInfo.slotId]);
    const batteryOwner = ownerRes.rows[0] || null;

    // 4. Fetch real-time data from Firebase for comparison and debugging.
    const db = getDatabase();
    const slotRef = db.ref(`booths/${boothUid}/slots/${slotIdentifier}`);
    const snapshot = await slotRef.get();
    const realTimeData = snapshot.exists() ? snapshot.val() : null;

    res.status(200).json({
      boothUid,
      slot: slotInfo,
      activeSession: activeSession,
      batteryOwner: batteryOwner,
      realTimeData: realTimeData
    });

  } catch (error) {
    logger.error(`Failed to get slot details for ${boothUid}/${slotIdentifier}:`, error);
    res.status(500).json({ error: 'Failed to retrieve slot details.', details: error.message });
  } finally {
    client.release();
  }
});

/**
 * POST /api/admin/booths/:boothUid/reset-slots
 * @summary Reset one or all slots in a booth to their default state.
 * @description Resets slot data in both PostgreSQL and Firebase to a default, 'available' state. This is a powerful maintenance tool. If `slotIdentifier` is provided in the body, only that slot is reset. Otherwise, all slots in the booth are reset.
 * @tags [Admin, Simulation]
 * @security
 *   - bearerAuth: []
 * @parameters
 *   - in: path
 *     name: boothUid
 *     required: true
 *     schema:
 *       type: string
 *     description: The UID of the booth to perform the reset on.
 * @requestBody
 *   required: false
 *   content:
 *     application/json:
 *       schema:
 *         type: object
 *         properties:
 *           slotIdentifier:
 *             type: string
 *             description: (Optional) The specific slot to reset. If omitted, all slots in the booth will be reset.
 * @responses
 *   200:
 *     description: Slot(s) reset successfully.
 *   404:
 *     description: Booth not found.
 *   500:
 *     description: Internal server error.
 */
router.post('/booths/:boothUid/reset-slots', [verifyFirebaseToken, isAdmin], async (req, res) => {
  const { boothUid } = req.params;
  const { slotIdentifier, force } = req.body; // slotIdentifier optional: reset a single slot

  const pool = await poolPromise;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // 1. Get the internal booth ID
    const boothRes = await client.query('SELECT id FROM booths WHERE booth_uid = $1', [boothUid]);
    if (boothRes.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: `Booth with UID ${boothUid} not found.` });
    }

    const booth = boothRes.rows[0];
    const boothId = booth.id;

    // 1b. Safety check. A reset fails every live session, frees the slot and blanks its
    // Firebase node, so the next rider can be handed a slot that still holds someone's
    // battery. A rider can lock the door at ANY time after opening it (there is no
    // limit), and the dashboard used to show nothing meanwhile, so a reset there is
    // almost always a mistake. Refuse unless the admin explicitly confirms with
    // `force: true`.
    if (force !== true) {
      const liveRes = await client.query(
        `SELECT s.slot_identifier, d.id AS session_id, d.status,
                COALESCE(d.started_at, d.created_at) AS since, u.name AS user_name
         FROM deposits d
         JOIN booth_slots s ON d.slot_id = s.id
         LEFT JOIN users u ON u.user_id = d.user_id
         WHERE s.booth_id = $1
           ${slotIdentifier ? 'AND s.slot_identifier = $2' : ''}
           AND d.session_type = 'deposit'
           AND (
             d.status = 'opening'
             OR (d.status = 'completed' AND s.status = 'occupied'
                 AND NOT EXISTS (
                   SELECT 1 FROM deposits w
                   WHERE w.consumed_deposit_id = d.id
                     AND w.session_type IN ('withdrawal', 'rental')
                     AND w.status NOT IN ('cancelled', 'failed')
                 ))
           )
         ORDER BY s.slot_identifier`,
        slotIdentifier ? [boothId, slotIdentifier] : [boothId]
      );

      if (liveRes.rows.length > 0) {
        await client.query('ROLLBACK');
        const blockers = liveRes.rows.map((r) => ({
          slotIdentifier: r.slot_identifier,
          sessionId: r.session_id,
          reason: r.status === 'opening' ? 'deposit_in_progress' : 'rider_battery_present',
          userName: r.user_name,
          since: r.since,
        }));
        logger.warn(`Admin ${req.user.uid} reset of ${boothUid}${slotIdentifier ? `/${slotIdentifier}` : ''} blocked: ${blockers.length} live slot(s).`);
        return res.status(409).json({
          error: 'Reset blocked: a rider has a deposit in progress or a battery in the slot.',
          requiresForce: true,
          blockers,
        });
      }
    }

    // 2. Find and terminate any active user sessions in the slot(s) being reset.
    // An active session is one that is not already in a terminal state (failed, cancelled, or a completed withdrawal).
    const terminateSessionsQuery = `
      UPDATE deposits
      SET status = 'failed'
      WHERE id IN (
        SELECT d.id FROM deposits d
        JOIN booth_slots s ON d.slot_id = s.id
        WHERE s.booth_id = $1
          ${slotIdentifier ? 'AND s.slot_identifier = $2' : ''}
          AND d.status NOT IN ('failed', 'cancelled')
          AND NOT (d.session_type = 'withdrawal' AND d.status = 'completed')
      );
    `;
    const terminateParams = slotIdentifier ? [boothId, slotIdentifier] : [boothId];
    await client.query(terminateSessionsQuery, terminateParams);

    // 2. Reset the slot(s) in PostgreSQL
    const pgResetQuery = `
      UPDATE booth_slots
      SET
        status = 'available',
        current_battery_id = NULL,
        charge_level_percent = NULL,
        door_status = 'closed',
        is_charging = FALSE,
        telemetry = NULL,
        updated_at = NOW()
      WHERE booth_id = $1
    ` + (slotIdentifier ? 'AND slot_identifier = $2' : '');

    const pgQueryParams = slotIdentifier ? [boothId, slotIdentifier] : [boothId];
    await client.query(pgResetQuery, pgQueryParams);

    // 3. Reset the slot(s) in Firebase
    const db = getDatabase();
    const allDefaultSlots = initializeFirebaseSlots();

    if (slotIdentifier) {
      // Reset a single slot in Firebase
      const defaultSlotData = allDefaultSlots[slotIdentifier];
      if (!defaultSlotData) {
        throw new Error(`Invalid slot identifier '${slotIdentifier}' provided.`);
      }
      const slotRef = db.ref(`booths/${boothUid}/slots/${slotIdentifier}`);
      await slotRef.set(defaultSlotData);
      logger.info(`Admin ${req.user.uid} reset slot ${boothUid}/${slotIdentifier}.`);
    } else {
      // Reset all slots for the booth in Firebase
      const slotsRef = db.ref(`booths/${boothUid}/slots`);
      await slotsRef.set(allDefaultSlots);
      logger.info(`Admin ${req.user.uid} reset all slots for booth ${boothUid}.`);
    }

    await client.query('COMMIT');

    res.status(200).json({
      message: slotIdentifier
        ? `Slot ${slotIdentifier} in booth ${boothUid} has been reset.`
        : `All slots in booth ${boothUid} have been reset.`
    });

  } catch (error) {
    await client.query('ROLLBACK');
    logger.error(`Failed to reset slots for booth ${boothUid}:`, error);
    res.status(500).json({ error: 'Failed to reset slots.', details: error.message });
  } finally {
    client.release();
  }
});

/**
 * POST /api/admin/booths/:boothUid/slots/:slotIdentifier/manual-withdraw
 * @summary Prepare a manual withdrawal session for admin-M-Pesa flow
 * @description Creates a pending withdrawal session for a battery left in a slot and returns
 * session details (phone, calculated cost, SOC) so the admin can review and trigger payment
 * via the /charge endpoint. Charging is stopped. The door is NOT opened yet.
 * @tags [Admin]
 * @security
 *   - bearerAuth: []
 * @parameters
 *   - in: path
 *     name: boothUid
 *     required: true
 *     schema:
 *       type: string
 *     description: The UID of the booth.
 *   - in: path
 *     name: slotIdentifier
 *     required: true
 *     schema:
 *       type: string
 *     description: The slot identifier (e.g., slot001).
 * @responses
 *   200:
 *     description: Pending withdrawal session created with details.
 *   400:
 *     description: No deposited battery found in this slot.
 *   404:
 *     description: Booth or slot not found.
 *   409:
 *     description: Active withdrawal already in progress on this slot.
 *   500:
 *     description: Internal server error.
 */
router.get('/booths/:boothUid/slots/:slotIdentifier/withdrawal-info', [verifyFirebaseToken, isAdmin], async (req, res) => {
  const { boothUid, slotIdentifier } = req.params;

  const pool = await poolPromise;
  const client = await pool.connect();
  try {
    const slotRes = await client.query(`
      SELECT s.id AS "slotId"
      FROM booth_slots s
      JOIN booths b ON s.booth_id = b.id
      WHERE b.booth_uid = $1 AND s.slot_identifier = $2
    `, [boothUid, slotIdentifier]);

    if (slotRes.rows.length === 0) {
      return res.status(404).json({ error: `Slot '${slotIdentifier}' in booth '${boothUid}' not found.` });
    }

    const { slotId } = slotRes.rows[0];

    const depositRes = await client.query(`
      SELECT d.user_id, d.initial_charge_level, d.completed_at,
             u.name AS "userName", u.phone AS "userPhone"
      FROM deposits d
      JOIN users u ON d.user_id = u.user_id
      JOIN booth_slots s ON d.slot_id = s.id
      WHERE d.slot_id = $1 AND d.session_type = 'deposit' AND d.status = 'completed'
        -- Only surface deposit info when the battery is physically in the slot: an
        -- empty slot must not report a stale rider's withdrawal info. Physical
        -- presence is 'occupied' (telemetry truth); a rider's own
        -- battery has no battery identity, so ownership is the "latest unconsumed
        -- deposit with no newer deposit by another user" rule.
        AND s.status = 'occupied'
        AND NOT EXISTS (
          SELECT 1 FROM deposits w
          WHERE w.consumed_deposit_id = d.id
            AND w.session_type IN ('withdrawal', 'rental')
            AND w.status NOT IN ('cancelled', 'failed')
        )
        AND NOT EXISTS (
          SELECT 1 FROM deposits newer
          WHERE newer.slot_id = d.slot_id
            AND newer.session_type = 'deposit'
            AND newer.id > d.id
            AND newer.user_id <> d.user_id
            AND newer.status IN ('opening', 'in_progress', 'completed')
            AND NOT EXISTS (
              SELECT 1 FROM deposits w2
              WHERE w2.consumed_deposit_id = newer.id
                AND w2.session_type IN ('withdrawal', 'rental')
                AND w2.status NOT IN ('cancelled', 'failed')
            )
        )
      ORDER BY d.completed_at DESC
      LIMIT 1
    `, [slotId]);

    if (depositRes.rows.length === 0) {
      return res.status(400).json({ error: 'No deposited battery found in this slot.' });
    }

    const { user_id: userId, initial_charge_level: slotInitialSoc, userName, userPhone, completed_at: depositCompletedAt } = depositRes.rows[0];

    const settingsRes = await client.query("SELECT value FROM app_settings WHERE key = 'pricing'");
    if (settingsRes.rows.length === 0) {
      return res.status(500).json({ error: 'Pricing settings are not configured.' });
    }

    const pricingRules = settingsRes.rows[0].value;
    const baseSwapFee = pricingRules.base_swap_fee;
    const costPerChargePercent = pricingRules.cost_per_charge_percent;

    const dbChargeRes = await client.query(
      'SELECT charge_level_percent FROM booth_slots WHERE id = $1',
      [slotId]
    );
    const dbChargeLevel = dbChargeRes.rows[0]?.charge_level_percent;

    const db = getDatabase();
    const slotRef = db.ref(`booths/${boothUid}/slots/${slotIdentifier}`);
    const snapshot = await slotRef.get();
    const slotData = snapshot.exists() ? snapshot.val() : null;

    const { extractValidSoc } = require('../booths/shared');
    const currentChargeLevel = Number(extractValidSoc(slotData, dbChargeLevel) ?? 0);

    const chargeAddedToBattery = Math.max(0, currentChargeLevel - Number(slotInitialSoc || 0));
    const chargeComponent = chargeAddedToBattery * Number(costPerChargePercent || 0);
    const totalCost = Number(Math.max(baseSwapFee, chargeComponent).toFixed(2));

    const chargeDurationMs = Date.now() - new Date(depositCompletedAt).getTime();
    const chargeDurationMinutes = Math.round(chargeDurationMs / 60000);

    res.status(200).json({
      userId,
      userName,
      userPhone,
      calculatedAmount: totalCost,
      socAtDeposit: Number(slotInitialSoc || 0),
      socCurrent: currentChargeLevel,
      chargeDurationMinutes,
    });
  } catch (error) {
    logger.error(`Failed to fetch withdrawal info for ${boothUid}/${slotIdentifier}:`, error);
    res.status(500).json({ error: 'Failed to fetch withdrawal info.', details: error.message });
  } finally {
    client.release();
  }
});

router.post('/booths/:boothUid/slots/:slotIdentifier/manual-withdraw', [verifyFirebaseToken, isAdmin], async (req, res) => {
  const { boothUid, slotIdentifier } = req.params;

  const pool = await poolPromise;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // 1. Resolve the slot and booth
    const slotRes = await client.query(`
      SELECT s.id AS "slotId", s.charge_level_percent AS "chargeLevel", s.current_battery_id,
             b.id AS "boothId", b.booth_uid
      FROM booth_slots s
      JOIN booths b ON s.booth_id = b.id
      WHERE b.booth_uid = $1 AND s.slot_identifier = $2
      FOR UPDATE OF s
    `, [boothUid, slotIdentifier]);

    if (slotRes.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: `Slot '${slotIdentifier}' in booth '${boothUid}' not found.` });
    }

    const { slotId, chargeLevel: dbChargeLevel, boothId } = slotRes.rows[0];

    // 2. Find the most recent completed deposit on this slot (the battery owner)
    // The withdrawal must reference a deposit that owns a PHYSICALLY occupied
    // slot: this prevents creating withdrawals against stale/orphaned deposits on
    // empty slots (a source of the 152 orphaned deposits). Physical presence is
    // `s.status = 'occupied'` (telemetry truth) — a rider's own battery has no
    // battery identity, so ownership is the "latest unconsumed deposit with no
    // newer deposit by another user" rule.
    const depositRes = await client.query(`
      SELECT d.id, d.user_id, d.initial_charge_level, d.completed_at,
             u.name AS "userName", u.phone AS "userPhone"
      FROM deposits d
      JOIN users u ON d.user_id = u.user_id
      JOIN booth_slots s ON d.slot_id = s.id
      WHERE d.slot_id = $1 AND d.session_type = 'deposit' AND d.status = 'completed'
        AND s.status = 'occupied'
        AND NOT EXISTS (
          SELECT 1 FROM deposits w
          WHERE w.consumed_deposit_id = d.id
            AND w.session_type IN ('withdrawal', 'rental')
            AND w.status NOT IN ('cancelled', 'failed')
        )
        AND NOT EXISTS (
          SELECT 1 FROM deposits newer
          WHERE newer.slot_id = d.slot_id
            AND newer.session_type = 'deposit'
            AND newer.id > d.id
            AND newer.user_id <> d.user_id
            AND newer.status IN ('opening', 'in_progress', 'completed')
            AND NOT EXISTS (
              SELECT 1 FROM deposits w2
              WHERE w2.consumed_deposit_id = newer.id
                AND w2.session_type IN ('withdrawal', 'rental')
                AND w2.status NOT IN ('cancelled', 'failed')
            )
        )
      ORDER BY d.completed_at DESC
      LIMIT 1
    `, [slotId]);

    if (depositRes.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'No deposited battery found in this slot. No withdrawal session to complete.' });
    }

    const { id: depositCreditId, user_id: userId, initial_charge_level: slotInitialSoc, userName, userPhone, completed_at: depositCompletedAt } = depositRes.rows[0];

    // 3. Guard: ensure there is no active withdrawal on this slot
    const activeWithdrawalRes = await client.query(`
      SELECT 1 FROM deposits
      WHERE slot_id = $1 AND session_type = 'withdrawal' AND status IN ('pending', 'in_progress')
      LIMIT 1
    `, [slotId]);

    if (activeWithdrawalRes.rows.length > 0) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'An active withdrawal session already exists on this slot. Resolve it first.' });
    }

    // 4. Stop charging via Firebase command
    const db = getDatabase();
    const commandRef = db.ref(`booths/${boothUid}/slots/${slotIdentifier}/command`);
    await commandRef.update({ stopCharging: true });

    // 5. Fetch pricing
    const settingsRes = await client.query("SELECT value FROM app_settings WHERE key = 'pricing'");
    if (settingsRes.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(500).json({ error: 'Pricing settings are not configured in the database.' });
    }

    const pricingRules = settingsRes.rows[0].value;
    const baseSwapFee = pricingRules.base_swap_fee;
    const costPerChargePercent = pricingRules.cost_per_charge_percent;

    // 6. Read current SOC from Firebase telemetry, fallback to DB
    const slotRef = db.ref(`booths/${boothUid}/slots/${slotIdentifier}`);
    const snapshot = await slotRef.get();
    const slotData = snapshot.exists() ? snapshot.val() : null;

    const { extractValidSoc } = require('../booths/shared');
    const currentChargeLevel = Number(extractValidSoc(slotData, dbChargeLevel) ?? 0);

    // 7. Calculate cost
    const chargeAddedToBattery = Math.max(
      0,
      currentChargeLevel - Number(slotInitialSoc || 0)
    );
    const chargeComponent = chargeAddedToBattery * Number(costPerChargePercent || 0);
    const totalCost = Number(Math.max(baseSwapFee, chargeComponent).toFixed(2));

    // 8. Create withdrawal session as PENDING (not completed)
    const admin = await resolveAdminIdentity(client, req.user);
    const insertRes = await client.query(`
      INSERT INTO deposits
        (user_id, booth_id, slot_id, session_type, status, amount, initial_charge_level, consumed_deposit_id, notes,
         is_manual, initiated_by, initiated_by_name, initiated_by_email)
      VALUES
        ($1, $2, $3, 'withdrawal', 'pending', $4, $5, $6, 'Manual admin withdraw — awaiting M-Pesa payment',
         true, $7, $8, $9)
      RETURNING id
    `, [userId, boothId, slotId, totalCost, currentChargeLevel, depositCreditId, admin.uid, admin.name, admin.email]);

    const newSessionId = insertRes.rows[0].id;

    await client.query('COMMIT');

    const chargeDurationMs = Date.now() - new Date(depositCompletedAt).getTime();
    const chargeDurationMinutes = Math.round(chargeDurationMs / 60000);

    logger.info(`Admin (UID: ${req.user.uid}) prepared manual withdraw session ${newSessionId} for ${boothUid}/${slotIdentifier}. ` +
      `User: ${userId} (${userName}), amount KES ${totalCost}.`);

    res.status(200).json({
      message: `Pending withdrawal session created for slot ${slotIdentifier}. Ready for M-Pesa payment.`,
      sessionId: newSessionId,
      userName,
      userPhone,
      calculatedAmount: totalCost,
      socAtDeposit: Number(slotInitialSoc || 0),
      socCurrent: currentChargeLevel,
      chargeDurationMinutes,
    });
  } catch (error) {
    await client.query('ROLLBACK');
    logger.error(`Failed manual withdrawal for ${boothUid}/${slotIdentifier}:`, error);
    res.status(500).json({ error: 'Failed to prepare manual withdrawal.', details: error.message });
  } finally {
    client.release();
  }
});

/**
 * POST /api/admin/booths/:boothUid/slots/:slotIdentifier/reconcile-deposit
 * @summary Re-sync a slot's deposit status against the physically present battery
 * @description If a deposit was wrongly marked 'failed' (e.g. by a transient telemetry
 * glitch) while the battery is still physically in the slot, restore it to 'completed'
 * so the user's battery credit and withdrawal path are recovered.
 * @tags [Admin]
 * @security
 *   - bearerAuth: []
 * @parameters
 *   - in: path
 *     name: boothUid
 *     required: true
 *     schema:
 *       type: string
 *   - in: path
 *     name: slotIdentifier
 *     required: true
 *     schema:
 *       type: string
 * @responses
 *   200:
 *     description: Reconciliation result
 *   404:
 *     description: Slot not found
 */
router.post('/booths/:boothUid/slots/:slotIdentifier/reconcile-deposit', [verifyFirebaseToken, isAdmin], async (req, res) => {
  const { boothUid, slotIdentifier } = req.params;

  const pool = await poolPromise;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const slotRes = await client.query(`
      SELECT s.id AS "slotId"
      FROM booth_slots s
      JOIN booths b ON s.booth_id = b.id
      WHERE b.booth_uid = $1 AND s.slot_identifier = $2
      FOR UPDATE OF s
    `, [boothUid, slotIdentifier]);

    if (slotRes.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: `Slot '${slotIdentifier}' in booth '${boothUid}' not found.` });
    }

    const { slotId } = slotRes.rows[0];
    const result = await reconcileSlotDeposit(client, slotId, slotIdentifier);

    await client.query('COMMIT');

    logger.info(`Admin (UID: ${req.user.uid}) reconciled deposit for slot ${boothUid}/${slotIdentifier}: ${result.previousStatus} -> ${result.newStatus} (${result.reason}).`);

    res.status(200).json({
      boothUid,
      slotIdentifier,
      reconciled: result.reconciled,
      depositId: result.depositId,
      previousStatus: result.previousStatus,
      newStatus: result.newStatus,
      reason: result.reason,
    });
  } catch (error) {
    await client.query('ROLLBACK');
    logger.error(`Failed to reconcile deposit for ${boothUid}/${slotIdentifier}:`, error);
    res.status(500).json({ error: 'Failed to reconcile deposit.', details: error.message });
  } finally {
    client.release();
  }
});

module.exports = router;
