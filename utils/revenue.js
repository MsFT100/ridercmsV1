// @ts-check
/**
 * Single source of truth for headline revenue figures (today / this month).
 * Used by both the admin dashboard summary and the payments listing so the
 * two sections can never disagree.
 *
 * Criterion: successful M-Pesa callbacks (processing_notes contains 'Result: 0'),
 * joined to deposits by CheckoutRequestID, bucketed by callback created_at in the
 * Africa/Nairobi calendar day / month. Not filter-scoped.
 */

const REVENUE_PERIODS_SQL = `
  WITH bounds AS (
    SELECT
      (date_trunc('day', NOW() AT TIME ZONE 'Africa/Nairobi') AT TIME ZONE 'Africa/Nairobi') AS day_start,
      ((date_trunc('day', NOW() AT TIME ZONE 'Africa/Nairobi') + interval '1 day') AT TIME ZONE 'Africa/Nairobi') AS day_end,
      (date_trunc('month', NOW() AT TIME ZONE 'Africa/Nairobi') AT TIME ZONE 'Africa/Nairobi') AS month_start,
      ((date_trunc('month', NOW() AT TIME ZONE 'Africa/Nairobi') + interval '1 month') AT TIME ZONE 'Africa/Nairobi') AS month_end
  )
  SELECT
    COUNT(*) FILTER (WHERE cb.created_at >= b.day_start AND cb.created_at < b.day_end) AS "todayTransactions",
    COALESCE(SUM(d.amount) FILTER (WHERE cb.created_at >= b.day_start AND cb.created_at < b.day_end), 0) AS "todayRevenue",
    COUNT(*) FILTER (WHERE cb.created_at >= b.month_start AND cb.created_at < b.month_end) AS "monthTransactions",
    COALESCE(SUM(d.amount) FILTER (WHERE cb.created_at >= b.month_start AND cb.created_at < b.month_end), 0) AS "monthRevenue"
  FROM mpesa_callbacks cb
  LEFT JOIN deposits d ON cb.payload->'Body'->'stkCallback'->>'CheckoutRequestID' = d.mpesa_checkout_id
  CROSS JOIN bounds b
  WHERE cb.processing_notes ILIKE '%Result: 0%';
`;

/**
 * @param {{ query: (sql: string, params?: any[]) => Promise<{ rows: any[] }> }} client
 * @returns {Promise<{ todayRevenue: number, todayTransactions: number, monthRevenue: number, monthTransactions: number }>}
 */
async function getRevenuePeriods(client) {
  const { rows } = await client.query(REVENUE_PERIODS_SQL);
  const r = rows[0] || {};
  return {
    todayRevenue: parseFloat(r.todayRevenue || 0),
    todayTransactions: parseInt(r.todayTransactions || 0, 10),
    monthRevenue: parseFloat(r.monthRevenue || 0),
    monthTransactions: parseInt(r.monthTransactions || 0, 10),
  };
}

module.exports = { getRevenuePeriods };
