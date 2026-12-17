// @ts-check
/**
 * Resolves the acting admin's identity so it can be stamped on audit-sensitive
 * records (e.g. manual withdrawals). Name/email are snapshotted onto the record so
 * attribution survives later changes to the admin's user row.
 *
 * @param {{ query: Function }} client A pg client/pool (already on the right schema).
 * @param {{ uid: string, email?: string, name?: string }} reqUser `req.user` from verifyFirebaseToken.
 * @returns {Promise<{ uid: string, name: string | null, email: string | null }>}
 */
async function resolveAdminIdentity(client, reqUser) {
  let name = reqUser.name || null;
  let email = reqUser.email || null;
  try {
    const { rows } = await client.query('SELECT name, email FROM users WHERE user_id = $1', [reqUser.uid]);
    if (rows.length > 0) {
      name = rows[0].name || name;
      email = rows[0].email || email;
    }
  } catch (_) {
    // Fall back to token claims; never block the withdrawal on a lookup failure.
  }
  return { uid: reqUser.uid, name, email };
}

module.exports = { resolveAdminIdentity };
