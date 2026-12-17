const assert = require('node:assert/strict');

const mockSnapshotRef = { get: jest.fn() };
const mockPool = { connect: jest.fn() };
const mockHandleWithdrawalCompletion = jest.fn();

jest.mock('node-cron', () => ({ schedule: jest.fn() }));
jest.mock('firebase-admin/database', () => ({
  getDatabase: () => ({ ref: jest.fn(() => ({ ...mockSnapshotRef, update: jest.fn() })) }),
}));
jest.mock('../db', () => Promise.resolve(mockPool));
jest.mock('../utils/logger', () => ({
  info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn(),
}));
jest.mock('../utils/firebase', () => ({ admin: { messaging: () => ({ send: jest.fn() }) } }));
jest.mock('../utils/mpesa', () => ({ querySTKStatus: jest.fn() }));
jest.mock('../utils/reconciliationWorker', () => ({ runMpesaReconciliation: jest.fn() }));
jest.mock('../utils/firebaseSync', () => ({
  handleWithdrawalCompletion: (...args) => mockHandleWithdrawalCompletion(...args),
}));

const { finalizeWithdrawalSession, completePaidWithdrawal } = require('../utils/sessionUtils');
const { handleDepositCompletion } = jest.requireActual('../utils/firebaseSync');
const { resolveStuckWithdrawals, resolvePendingPayments } = require('../utils/cron-functions/hardware-cron');
const { querySTKStatus } = require('../utils/mpesa');

/**
 * Builds a fake pg client driven by a handler returning a result per query.
 * @param {(text: string, params: any[]) => any} handler - Per-query result factory.
 * @returns {any} Fake client with a `calls` log.
 */
function fakeClient(handler) {
  const calls = [];
  return {
    calls,
    release: jest.fn(),
    query: jest.fn(async (text, params) => {
      calls.push({ text, params });
      return handler(text, params) ?? { rowCount: 0, rows: [] };
    }),
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  mockPool.connect.mockReset(); // clearAllMocks keeps queued mockResolvedValueOnce values
});

describe('finalizeWithdrawalSession: no session => no slot reset', () => {
  test('the slot reset is guarded by the selected session', async () => {
    const client = fakeClient(() => ({ rowCount: 0, rows: [] }));
    await finalizeWithdrawalSession(client, 4, 'slot004');
    assert.match(client.calls[0].text, /AND EXISTS \(SELECT 1 FROM selected\)/);
  });

  test('returns null when nothing matched (duplicate collection_complete ACK)', async () => {
    const client = fakeClient(() => ({ rowCount: 0, rows: [] }));
    assert.equal(await finalizeWithdrawalSession(client, 4, 'slot004'), null);
  });
});

describe('completePaidWithdrawal recovery', () => {
  const session = (status) => ({
    rowCount: 1,
    rows: [{ id: 9, status, user_id: 'u1', amount: 86, slot_id: 5, consumed_deposit_id: 3 }],
  });

  /**
   * @param {string} status - Current session status.
   * @param {boolean} recoverable - Whether the recovery check finds the deposit still free.
   * @returns {any} Fake client.
   */
  function clientFor(status, recoverable) {
    return fakeClient((text) => {
      if (text.includes('FOR UPDATE')) return session(status);
      if (text.includes('FROM deposits dep')) return { rowCount: recoverable ? 1 : 0, rows: [] };
      if (text.includes('fcm_token')) return { rowCount: 0, rows: [] };
      return { rowCount: 1, rows: [] };
    });
  }

  const movedToInProgress = (client) =>
    client.calls.some((c) => c.text.includes("SET status = 'in_progress'"));

  test('pending session is completed as before', async () => {
    const client = clientFor('pending');
    assert.equal(await completePaidWithdrawal(client, 'ws_1'), true);
    assert.ok(movedToInProgress(client));
  });

  test('a session already failed is recovered when the deposit is still free', async () => {
    const client = clientFor('failed', true);
    assert.equal(await completePaidWithdrawal(client, 'ws_1'), true);
    assert.ok(movedToInProgress(client));
    assert.ok(client.calls.some((c) => c.text.includes('Recovered: payment confirmed')));
  });

  test('a failed session is NOT recovered when the slot moved on, and is flagged for admin', async () => {
    const client = clientFor('failed', false);
    assert.equal(await completePaidWithdrawal(client, 'ws_1'), false);
    assert.equal(movedToInProgress(client), false);
    assert.ok(client.calls.some((c) => c.text.includes('needs admin review')));
  });

  test.each(['in_progress', 'completed'])('an already-processed %s session stays idempotent', async (status) => {
    const client = clientFor(status, true);
    assert.equal(await completePaidWithdrawal(client, 'ws_1'), false);
    assert.equal(movedToInProgress(client), false);
  });

  test('unknown checkout id returns false', async () => {
    const client = fakeClient(() => ({ rowCount: 0, rows: [] }));
    assert.equal(await completePaidWithdrawal(client, 'nope'), false);
  });
});

describe('handleDepositCompletion supersedes stale deposits', () => {
  test('fails older completed deposits by OTHER riders that are not tied to a live withdrawal', async () => {
    const client = fakeClient((text) => {
      if (text.includes("status = 'completed'") && text.includes('initial_charge_level')) {
        return { rowCount: 1, rows: [{ id: 100, user_id: 'riderB' }] };
      }
      if (text.includes('Superseded: a new deposit')) return { rowCount: 1, rows: [{ id: 90 }] };
      return { rowCount: 1, rows: [] };
    });

    assert.equal(await handleDepositCompletion(client, 'booth', 'slot005', 5, { soc: 50 }), true);

    const stale = client.calls.find((c) => c.text.includes('Superseded: a new deposit'));
    assert.ok(stale, 'stale-deposit sweep must run');
    assert.deepEqual(stale.params, [5, 100, '100', 'riderB']);
    assert.match(stale.text, /id < \$2/);
    assert.match(stale.text, /user_id <> \$4/);
    assert.match(stale.text, /w\.status NOT IN \('cancelled', 'failed'\)/);
  });

  test('a failing sweep does not break deposit completion', async () => {
    const client = fakeClient((text) => {
      if (text.includes("status = 'completed'") && text.includes('initial_charge_level')) {
        return { rowCount: 1, rows: [{ id: 100, user_id: 'riderB' }] };
      }
      if (text.includes('Superseded: a new deposit')) throw new Error('boom');
      return { rowCount: 1, rows: [] };
    });
    assert.equal(await handleDepositCompletion(client, 'booth', 'slot005', 5, { soc: 50 }), true);
  });

  test('does nothing when no opening deposit matched', async () => {
    const client = fakeClient(() => ({ rowCount: 0, rows: [] }));
    assert.equal(await handleDepositCompletion(client, 'booth', 'slot005', 5, {}), false);
    assert.equal(client.calls.some((c) => c.text.includes('Superseded: a new deposit')), false);
  });
});

describe('resolveStuckWithdrawals: locked-door grace', () => {
  /**
   * Runs the cron for one stuck session with the given live telemetry.
   * @param {{ageSeconds: number, telemetry: object|null}} opts - Session age and telemetry.
   * @returns {Promise<void>}
   */
  async function run({ ageSeconds, telemetry }) {
    const lookup = fakeClient(() => ({
      rowCount: 1,
      rows: [{ id: 29753, slot_id: 5, user_id: 'u', slot_identifier: 'slot005', booth_uid: 'b', age_seconds: ageSeconds }],
    }));
    const tx = fakeClient(() => ({ rowCount: 1, rows: [] }));
    mockPool.connect.mockResolvedValueOnce(lookup).mockResolvedValueOnce(tx);
    mockSnapshotRef.get.mockResolvedValue({
      exists: () => telemetry !== null,
      val: () => (telemetry ? { telemetry } : null),
    });
    mockHandleWithdrawalCompletion.mockResolvedValue(true);
    await resolveStuckWithdrawals();
  }

  test('empty + unlocked door completes immediately', async () => {
    await run({ ageSeconds: 400, telemetry: { batteryInserted: false, doorLocked: false } });
    expect(mockHandleWithdrawalCompletion).toHaveBeenCalledTimes(1);
  });

  test('empty + re-locked door waits during the grace period', async () => {
    await run({ ageSeconds: 400, telemetry: { batteryInserted: false, doorLocked: true } });
    expect(mockHandleWithdrawalCompletion).not.toHaveBeenCalled();
  });

  test('empty + re-locked door completes once the session is 15+ minutes old (the slot005 case)', async () => {
    await run({ ageSeconds: 16 * 60, telemetry: { batteryInserted: false, doorLocked: true } });
    expect(mockHandleWithdrawalCompletion).toHaveBeenCalledTimes(1);
  });

  test('battery still present is never completed, however old', async () => {
    await run({ ageSeconds: 3 * 3600, telemetry: { batteryInserted: true, doorLocked: true } });
    expect(mockHandleWithdrawalCompletion).not.toHaveBeenCalled();
  });

  test('missing Firebase node is never completed', async () => {
    await run({ ageSeconds: 3 * 3600, telemetry: null });
    expect(mockHandleWithdrawalCompletion).not.toHaveBeenCalled();
  });
});

describe('resolvePendingPayments failure handling', () => {
  /**
   * @param {{status: string, resultCode: string}} opts - Row status and M-Pesa ResultCode.
   * @returns {Promise<any>} The fake client used.
   */
  async function run({ status, resultCode }) {
    const client = fakeClient((text) => {
      if (text.includes('FROM deposits') && text.includes('mpesa_checkout_id IS NOT NULL')) {
        return { rowCount: 1, rows: [{ id: 7, session_type: 'withdrawal', mpesa_checkout_id: 'ws_1', status }] };
      }
      if (text.includes('age_seconds')) return { rowCount: 1, rows: [{ age_seconds: 600 }] };
      return { rowCount: 1, rows: [] };
    });
    mockPool.connect.mockResolvedValueOnce(client);
    querySTKStatus.mockResolvedValue({ data: { ResultCode: resultCode, ResultDesc: 'x' } });
    await resolvePendingPayments();
    return client;
  }

  const markedFailed = (client) => client.calls.some((c) => c.text.includes("SET status = 'failed'"));

  test('4999 (still processing) does not fail a pending withdrawal', async () => {
    assert.equal(markedFailed(await run({ status: 'pending', resultCode: '4999' })), false);
  });

  test('a definitive failure (1032 cancelled) still fails an old pending withdrawal', async () => {
    assert.equal(markedFailed(await run({ status: 'pending', resultCode: '1032' })), true);
  });

  test('a swept-failed withdrawal that M-Pesa says was unpaid is left alone', async () => {
    assert.equal(markedFailed(await run({ status: 'failed', resultCode: '1032' })), false);
  });

  test('the re-check query covers recently swept-failed withdrawals', async () => {
    const client = await run({ status: 'failed', resultCode: '1032' });
    const select = client.calls.find((c) => c.text.includes('Re-verify withdrawals'));
    assert.ok(select);
    assert.match(select.text, /Auto-failed by cleanup sweep/);
    assert.match(select.text, /INTERVAL '2 hours'/);
  });
});
