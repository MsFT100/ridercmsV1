const { Router } = require('express');
const logger = require('../../utils/logger.js');
const poolPromise = require('../../db');
const { verifyFirebaseToken, isAdmin } = require('../../middleware/auth');
const { initiateSTKPush, querySTKStatus } = require('../../utils/mpesa');
const { completePaidWithdrawal } = require('../../utils/sessionUtils');
const { getRevenuePeriods } = require('../../utils/revenue');
const { resolveAdminIdentity } = require('../../utils/adminIdentity');

const router = Router();

/**
 * GET /api/admin/payments
 * @summary Get M-Pesa payment logs
 * @description Retrieves a paginated list of M-Pesa callback records joined with session and user data to track actual payments made.
 * @tags [Admin]
 * @security
 *   - bearerAuth: []
 * @parameters
 *   - in: query
 *     name: limit
 *     type: integer
 *     description: Max records to return.
 *   - in: query
 *     name: offset
 *     type: integer
 *     description: Records to skip.
 *   - in: query
 *     name: searchTerm
 *     type: string
 *     description: Search by user name, email, or receipt number.
 *   - in: query
 *     name: startDate
 *     type: string
 *     description: Filter by start date (ISO).
 *   - in: query
 *     name: endDate
 *     type: string
 *     description: Filter by end date (ISO).
 *   - in: query
 *     name: status
 *     type: string
 *     enum: [success, failure]
 *     description: Filter by payment status.
 *   - in: query
 *     name: boothUid
 *     type: string
 *     description: Filter by specific booth UID.
 *   - in: query
 *     name: sortBy
 *     type: string
 *     enum: [amount, date]
 *     description: Field to sort by.
 *   - in: query
 *     name: sortOrder
 *     type: string
 *     enum: [ASC, DESC]
 *     default: DESC
 *     description: Order of sorting.
 * @responses
 *   200:
 *     description: A list of payment records.
 *     content:
 *       application/json:
 *         schema:
 *           type: object
 *           properties:
 *             payments:
 *               type: array
 *               items:
 *                 type: object
 *                 properties:
 *                   id: { type: integer, description: "The ID of the M-Pesa callback record." }
 *                   callbackType: { type: string, description: "Type of M-Pesa callback (e.g., 'stk_push')." }
 *                   payload: { type: object, description: "The raw JSON payload from M-Pesa." }
 *                   notes: { type: string, description: "Processing notes from the callback." }
 *                   createdAt: { type: string, format: "date-time", description: "Timestamp when the callback was received." }
 *                   amount: { type: number, format: "float", description: "The amount of the associated deposit/withdrawal." }
 *                   userName: { type: string, description: "Name of the user associated with the payment." }
 *                   userEmail: { type: string, description: "Email of the user associated with the payment." }
 *             total:
 *               type: integer
 *               description: Total number of payment records matching the filters.
 *             totalSuccessfulAmount:
 *               type: number
 *               format: float
 *               description: Sum of amounts for successful payments matching the filters.
 *             todaySuccessfulAmount:
 *               type: number
 *               format: float
 *               description: Global sum of amounts for successful payments received today (Africa/Nairobi business day starting 00:00, independent of filters).
 *             monthSuccessfulAmount:
 *               type: number
 *               format: float
 *               description: Global sum of amounts for successful payments received this month (Africa/Nairobi month start, independent of filters).
 *   500:
 *     description: Internal server error.
 */
router.get('/payments', [verifyFirebaseToken, isAdmin], async (req, res) => {
  const limit = parseInt(req.query.limit, 10) || 50;
  const offset = parseInt(req.query.offset, 10) || 0;
  const { searchTerm, startDate, endDate, sortBy, sortOrder, status, boothUid } = req.query;

  const pool = await poolPromise;
  const client = await pool.connect();
  try {
    let whereClauses = [];
    let queryParams = [];
    let paramIndex = 1;

    // Sorting Logic
    const sortFields = {
      amount: 'd.amount',
      date: 'cb.created_at'
    };
    const orderByField = sortFields[sortBy] || 'cb.created_at';
    const orderDirection = sortOrder?.toUpperCase() === 'ASC' ? 'ASC' : 'DESC';

    // Separate parameters for the total successful amount query to ensure correct indexing
    let sumQueryParams = [];
    let sumParamIndex = 1;

    if (searchTerm) {
      whereClauses.push(`(cb.processing_notes ILIKE $${paramIndex} OR u.email ILIKE $${paramIndex} OR u.name ILIKE $${paramIndex++})`);
      queryParams.push(`%${searchTerm}%`);
    }
    if (startDate) {
      whereClauses.push(`cb.created_at >= $${paramIndex++}`);
      queryParams.push(startDate);
    }
    if (endDate) {
      whereClauses.push(`cb.created_at <= $${paramIndex++}`);
      queryParams.push(endDate);
    }
    if (status) {
      if (status === 'success') {
        whereClauses.push(`cb.processing_notes ILIKE $${paramIndex++}`);
        queryParams.push('%Result: 0%');
      } else if (status === 'failure') {
        whereClauses.push(`cb.processing_notes NOT ILIKE $${paramIndex++}`);
        queryParams.push('%Result: 0%');
      }
    }
    if (boothUid) {
      whereClauses.push(`b.booth_uid = $${paramIndex++}`);
      queryParams.push(boothUid);
    }

    // Build parameters for the sum query, always including the success condition
    let sumWhereClauses = [`cb.processing_notes ILIKE $${sumParamIndex++}`];
    sumQueryParams.push(`%Result: 0%`);
    if (searchTerm) {
      sumWhereClauses.push(`(cb.processing_notes ILIKE $${sumParamIndex} OR u.email ILIKE $${sumParamIndex} OR u.name ILIKE $${sumParamIndex++})`);
      sumQueryParams.push(`%${searchTerm}%`);
    }
    if (startDate) {
      sumWhereClauses.push(`cb.created_at >= $${sumParamIndex++}`);
      sumQueryParams.push(startDate);
    }
    if (status) {
      if (status === 'success') {
        // Already covered by the default success condition, but keeping for logic clarity
      } else if (status === 'failure') {
        sumWhereClauses.push(`cb.processing_notes NOT ILIKE $${sumParamIndex++}`);
        sumQueryParams.push('%Result: 0%');
      }
    }
    if (boothUid) {
      sumWhereClauses.push(`b.booth_uid = $${sumParamIndex++}`);
      sumQueryParams.push(boothUid);
    }

    const whereString = whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';

    const dataQuery = `
      SELECT 
        cb.id, 
        cb.callback_type AS "callbackType", 
        cb.payload, 
        cb.processing_notes AS "notes", 
        cb.created_at AS "createdAt",
        d.amount,
        u.name AS "userName",
        u.email AS "userEmail"
      FROM mpesa_callbacks cb
      LEFT JOIN deposits d ON cb.payload->'Body'->'stkCallback'->>'CheckoutRequestID' = d.mpesa_checkout_id
      LEFT JOIN users u ON d.user_id = u.user_id
      LEFT JOIN booths b ON d.booth_id = b.id
      ${whereString}
      ORDER BY ${orderByField} ${orderDirection}
      LIMIT $${paramIndex++} OFFSET $${paramIndex++};
    `;

    const countQuery = `SELECT COUNT(*) FROM mpesa_callbacks cb LEFT JOIN deposits d ON cb.payload->'Body'->'stkCallback'->>'CheckoutRequestID' = d.mpesa_checkout_id LEFT JOIN users u ON d.user_id = u.user_id LEFT JOIN booths b ON d.booth_id = b.id ${whereString}`;

    const sumWhereString = sumWhereClauses.length > 0 ? `WHERE ${sumWhereClauses.join(' AND ')}` : '';
    const totalSuccessfulAmountQuery = `
      SELECT COALESCE(SUM(d.amount), 0) AS "totalSuccessfulAmount"
      FROM mpesa_callbacks cb
      LEFT JOIN deposits d ON cb.payload->'Body'->'stkCallback'->>'CheckoutRequestID' = d.mpesa_checkout_id
      LEFT JOIN users u ON d.user_id = u.user_id
      LEFT JOIN booths b ON d.booth_id = b.id
      ${sumWhereString};
    `;

    // Global headline revenue (today / this month): shared with the dashboard summary
    // via utils/revenue.js so both sections always agree.
    const [dataRes, countRes, sumRes, revenuePeriodsRes] = await Promise.all([
      client.query(dataQuery, [...queryParams, limit, offset]),
      client.query(countQuery, queryParams),
      client.query(totalSuccessfulAmountQuery, sumQueryParams),
      getRevenuePeriods(client)
    ]);

    res.status(200).json({
      payments: dataRes.rows,
      total: parseInt(countRes.rows[0].count, 10),
      totalSuccessfulAmount: parseFloat(sumRes.rows[0].totalSuccessfulAmount || 0),
      todaySuccessfulAmount: revenuePeriodsRes.todayRevenue,
      monthSuccessfulAmount: revenuePeriodsRes.monthRevenue
    });
  } catch (error) {
    logger.error('Failed to get payments for admin:', error);
    res.status(500).json({ error: 'Failed to retrieve payments.', details: error.message });
  } finally {
    client.release();
  }
});

/**
 * POST /api/admin/payments/manual-withdraw
 * @summary Admin manually triggers an M-Pesa STK push withdrawal for a user
 * @description Creates a manual withdrawal session for the specified user and sends an STK push to their phone number.
 * Guards: the target user must be the current owner of the battery physically present
 * in the slot (ownership + battery-identity checks), no active withdrawal may already
 * exist on the slot, and the deposit credit must not have been consumed. This prevents
 * a withdrawal against another user's deposit.
 * @tags [Admin]
 * @security
 *   - bearerAuth: []
 * @requestBody
 *   required: true
 *   content:
 *     application/json:
 *       schema:
 *         type: object
 *         required: [userId, phoneNumber, amount, boothUid, slotIdentifier]
 *         properties:
 *           userId:
 *             type: string
 *             description: Firebase UID of the target user (must own the battery in the slot).
 *           phoneNumber:
 *             type: string
 *             description: Phone number to send the STK push to (E.164 or local format).
 *           amount:
 *             type: number
 *             description: Amount in KES to charge.
 *           boothUid:
 *             type: string
 *             description: The UID of the booth holding the battery.
 *           slotIdentifier:
 *             type: string
 *             description: The slot identifier (e.g., slot001).
 * @responses
 *   200:
 *     description: STK push sent successfully.
 *   400:
 *     description: Missing required fields.
 *   404:
 *     description: User or slot not found.
 *   409:
 *     description: Slot empty, active withdrawal in progress, or target user is not the slot's current battery owner.
 *   500:
 *     description: Internal server error.
 */
router.post('/payments/manual-withdraw', [verifyFirebaseToken, isAdmin], async (req, res) => {
  const { userId, phoneNumber, amount, boothUid, slotIdentifier } = req.body;

  if (!userId || !phoneNumber || !amount) {
    return res.status(400).json({ error: 'userId, phoneNumber, and amount are required.' });
  }

  if (isNaN(amount) || amount < 1) {
    return res.status(400).json({ error: 'Amount must be a number greater than or equal to 1.' });
  }

  // A withdrawal session must be tied to a specific booth slot.
  // (deposits.booth_id and deposits.slot_id are NOT NULL.)
  if (!boothUid || !slotIdentifier) {
    return res.status(400).json({ error: 'boothUid and slotIdentifier are required for a manual withdrawal.' });
  }

  const pool = await poolPromise;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // 1. Verify the user exists in our database
    const userRes = await client.query('SELECT user_id, name, email, phone FROM users WHERE user_id = $1', [userId]);
    if (userRes.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: `User with ID ${userId} not found.` });
    }

    // 2. Resolve booth and slot, locking the slot row to serialize concurrent manual withdrawals.
    const slotRes = await client.query(`
      SELECT s.id AS "slotId", s.status, s.current_battery_id, b.id AS "boothId"
      FROM booth_slots s
      JOIN booths b ON s.booth_id = b.id
      WHERE b.booth_uid = $1 AND s.slot_identifier = $2
      FOR UPDATE OF s
    `, [boothUid, slotIdentifier]);

    if (slotRes.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: `Slot '${slotIdentifier}' in booth '${boothUid}' not found.` });
    } 

    const { slotId, status: slotStatus, boothId } = slotRes.rows[0];

    // 3. Guard: the withdrawal must target a battery physically present in the slot.
    //    An empty slot must never be withdrawn from against a stale deposit.
    //    Physical presence is `status = 'occupied'` (telemetry truth): a rider's
    //    own deposited battery has NO battery identity (battery IDs are reserved
    //    for company rental batteries), so current_battery_id may legitimately
    //    be NULL while the slot is occupied.
    if (slotStatus !== 'occupied') {
      await client.query('ROLLBACK');
      logger.warn(`[Admin Manual Withdraw] Attempt to withdraw from empty slot ${slotIdentifier} in booth ${boothUid} by admin ${req.user.uid}.`);
      return res.status(409).json({ error: 'This slot is empty (no battery physically present). Cannot withdraw from it.' });
      
    } 

    // 4. Guard: no active withdrawal may already be in progress on the slot.
    const activeWithdrawalRes = await client.query(`
      SELECT 1 FROM deposits
      WHERE slot_id = $1 AND session_type = 'withdrawal' AND status IN ('pending', 'in_progress')
      LIMIT 1
    `, [slotId]);

    if (activeWithdrawalRes.rows.length > 0) {
      await client.query('ROLLBACK');
      logger.warn(`[Admin Manual Withdraw] Attempt to create a new withdrawal on slot ${slotIdentifier} in booth ${boothUid} while an active withdrawal exists. Admin: ${req.user.uid}.`);
      return res.status(409).json({ error: 'An active withdrawal session already exists on this slot. Resolve it first.' });
    }

    // 5. Resolve the original deposit credit to link as consumed_deposit_id.
    //    The credit must belong to the TARGET user: a user must never withdraw
    //    against another user's battery deposit. It must also be for a battery
    //    physically present in the slot (`status = 'occupied'`) and it must not
    //    already be consumed by a withdrawal/rental. The slot's owner is the
    //    most recent completed deposit with no NEWER unconsumed deposit by
    //    another user owning the slot first.
    const depositCreditRes = await client.query(`
      SELECT d.id
      FROM deposits d
      JOIN booth_slots s ON d.slot_id = s.id
      WHERE d.slot_id = $1
        AND d.user_id = $2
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
      ORDER BY d.completed_at DESC, d.id DESC
      LIMIT 1
    `, [slotId, userId]);

    if (depositCreditRes.rows.length === 0) {
      await client.query('ROLLBACK');
      logger.warn(`[Admin Manual Withdraw] User ${userId} has no active deposit credit in slot ${slotIdentifier} of booth ${boothUid}. Admin: ${req.user.uid}.`);
      return res.status(409).json({
        error: `User ${userId} has no active battery credit in slot. The target user must be the current owner of the battery physically present in this slot.`,
      });
    }
    const consumedDepositId = depositCreditRes.rows[0].id;

    // 6. Create a manual withdrawal session
    const admin = await resolveAdminIdentity(client, req.user);
    const sessionRes = await client.query(
      `INSERT INTO deposits (user_id, booth_id, slot_id, session_type, status, amount, consumed_deposit_id, notes,
                             is_manual, initiated_by, initiated_by_name, initiated_by_email)
       VALUES ($1, $2, $3, 'withdrawal', 'pending', $4, $5, 'manual_withdrawal', true, $6, $7, $8)
       RETURNING id`,
      [userId, boothId, slotId, amount, consumedDepositId, admin.uid, admin.name, admin.email]
    );
    const sessionId = sessionRes.rows[0].id;

    // 7. Dev mode: skip M-Pesa, auto-approve
    if (req.user.role === 'developer') {
      const devCheckoutId = `DEV_MANUAL_${sessionId}_${Date.now()}`;
      await client.query(
        "UPDATE deposits SET mpesa_checkout_id = $1, started_at = NOW(), status = 'in_progress', notes = 'manual_withdrawal' WHERE id = $2",
        [devCheckoutId, sessionId]
      );
      // Insert a synthetic callback record so it shows in the Payments page
      await client.query(
        `INSERT INTO mpesa_callbacks (callback_type, payload, processing_notes)
         VALUES ($1, $2, $3)`,
        [
          'stk_push',
          JSON.stringify({
            Body: {
              stkCallback: {
                MerchantRequestID: `MANUAL_${sessionId}`,
                CheckoutRequestID: devCheckoutId,
                ResultCode: 0,
                ResultDesc: 'The service request is processed successfully.',
                CallbackMetadata: {
                  Item: [
                    { Name: 'Amount', Value: amount },
                    { Name: 'MpesaReceiptNumber', Value: devCheckoutId },
                    { Name: 'PhoneNumber', Value: parseInt(phoneNumber.replace(/[^0-9]/g, '')) },
                  ]
                }
              }
            }
          }),
          `Result: 0 - Success. Receipt: ${devCheckoutId}. Paid: KES ${amount}. Manual withdrawal (dev).`
        ]
      );
      await client.query('COMMIT');
      logger.info(`[Admin Manual Withdraw] Dev mode: auto-approved session ${sessionId} for user ${userId}.`);
      return res.status(200).json({
        success: true,
        message: 'Manual withdrawal auto-approved (dev mode).',
        sessionId,
        transactionId: devCheckoutId,
      });
    }

    // 8. Production: trigger M-Pesa STK push
    const safePhone = phoneNumber.replace(/[^0-9]/g, '');
    const mpesaResponse = await initiateSTKPush({
      phone: safePhone,
      amount: amount,
      accountReference: `ADMIN_WD_${sessionId}`,
      transactionDesc: `Manual WD #${sessionId}`,
    });

    const checkoutRequestId = mpesaResponse.data.CheckoutRequestID;
    await client.query(
      "UPDATE deposits SET mpesa_checkout_id = $1, started_at = NOW() WHERE id = $2",
      [checkoutRequestId, sessionId]
    );

    await client.query('COMMIT');

    logger.info(`[Admin Manual Withdraw] STK push sent for session ${sessionId} to ${safePhone}. CheckoutRequestID: ${checkoutRequestId}`);

    return res.status(200).json({
      success: true,
      message: 'STK push sent to user. Waiting for PIN confirmation.',
      sessionId,
      transactionId: checkoutRequestId,
    });
  } catch (error) {
    await client.query('ROLLBACK');
    logger.error('[Admin Manual Withdraw] Failed:', error);
    return res.status(500).json({ error: 'Failed to initiate manual withdrawal.', details: error.message });
  } finally {
    client.release();
  }
});

/**
 * GET /api/admin/payments/status/:sessionId
 * @summary Check payment status of a manual withdrawal session
 * @description Returns the current status of a withdrawal session by its ID.
 * @tags [Admin]
 * @security
 *   - bearerAuth: []
 * @parameters
 *   - in: path
 *     name: sessionId
 *     required: true
 *     schema:
 *       type: integer
 *     description: The deposit session ID.
 * @responses
 *   200:
 *     description: Payment status.
 */
router.get('/payments/status/:sessionId', [verifyFirebaseToken, isAdmin], async (req, res) => {
  const { sessionId } = req.params;
  const pool = await poolPromise;
  const client = await pool.connect();
  try {
    const sessionRes = await client.query(
      'SELECT id, status, mpesa_checkout_id, amount, started_at, completed_at FROM deposits WHERE id = $1 AND session_type = $2',
      [sessionId, 'withdrawal']
    );

    if (sessionRes.rows.length === 0) {
      return res.status(404).json({ error: 'Session not found.' });
    }

    const session = sessionRes.rows[0];

    // Dev checkout IDs are always complete
    if (session.mpesa_checkout_id && session.mpesa_checkout_id.startsWith('DEV_')) {
      res.set('Cache-Control', 'no-store, no-cache, must-revalidate');
      return res.status(200).json({ success: true, status: session.status, sessionId: session.id });
    }

    // If already completed or in_progress, payment was received
    if (session.status === 'in_progress' || session.status === 'completed') {
      res.set('Cache-Control', 'no-store, no-cache, must-revalidate');
      return res.status(200).json({ success: true, status: session.status, sessionId: session.id });
    }

    // If failed
    if (session.status === 'failed' || session.status === 'cancelled') {
      res.set('Cache-Control', 'no-store, no-cache, must-revalidate');
      return res.status(200).json({ success: false, status: session.status, sessionId: session.id });
    }

    // Still pending â€” optionally self-heal by querying M-Pesa
    if (session.mpesa_checkout_id && session.started_at) {
      const secondsSinceStart = (Date.now() - new Date(session.started_at).getTime()) / 1000;
      if (secondsSinceStart > 60) {
        try {
          const mpesaResponse = await querySTKStatus(session.mpesa_checkout_id);
          const { ResultCode } = mpesaResponse.data;
          // Safaricom returns ResultCode as a number (0); the callback handler
          // also treats it as such. Use a numeric compare to be safe.
          if (Number(ResultCode) === 0) {
            await completePaidWithdrawal(client, session.mpesa_checkout_id);
            res.set('Cache-Control', 'no-store, no-cache, must-revalidate');
            return res.status(200).json({ success: true, status: 'in_progress', sessionId: session.id });
          }
        } catch (e) {
          logger.warn(`[Admin Payment Status] M-Pesa query failed for session ${sessionId}: ${e.message}`);
        }
      }
    }

    res.set('Cache-Control', 'no-store, no-cache, must-revalidate');
    return res.status(200).json({ success: false, status: session.status, sessionId: session.id });
  } catch (error) {
    logger.error('[Admin Payment Status] Failed:', error);
    return res.status(500).json({ error: 'Failed to check payment status.', details: error.message });
  } finally {
    client.release();
  }
});

module.exports = router;

