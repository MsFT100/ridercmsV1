const mockSlot = { current: null };
const mockPool = { connect: jest.fn() };
const mockHandleDepositCompletion = jest.fn();

jest.mock('node-cron', () => ({ schedule: jest.fn() }));
jest.mock('firebase-admin/database', () => ({
  getDatabase: () => ({
    ref: () => ({
      get: async () => ({ exists: () => !!mockSlot.current, val: () => mockSlot.current }),
    }),
  }),
}));
jest.mock('../db', () => Promise.resolve(mockPool));
jest.mock('../utils/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../utils/mpesa', () => ({ querySTKStatus: jest.fn() }));
jest.mock('../utils/sessionUtils', () => ({ completePaidWithdrawal: jest.fn(), completePaidRental: jest.fn() }));
jest.mock('../utils/reconciliationWorker', () => ({ runMpesaReconciliation: jest.fn() }));
jest.mock('../utils/firebaseSync', () => ({
  handleDepositCompletion: (...a) => mockHandleDepositCompletion(...a),
}));

const { completeStuckOpeningDeposits } = require('../utils/cron-functions/hardware-cron');

const SECURED = { batteryInserted: true, doorClosed: true, doorLocked: true, plugConnected: true, soc: 76, relayOn: true };
const ROW = { id: 29800, slot_id: 13, slot_identifier: 'slot013', booth_uid: 'b1' };

/**
 * @param {object[]} rows - Rows the stuck-deposit lookup returns.
 * @returns {{lookup: any, tx: any}} The fake clients handed out in order.
 */
function wire(rows) {
  const lookup = { query: jest.fn(async () => ({ rowCount: rows.length, rows })), release: jest.fn() };
  const tx = { query: jest.fn(async () => ({ rowCount: 0, rows: [] })), release: jest.fn() };
  mockPool.connect.mockReset();
  mockPool.connect.mockResolvedValueOnce(lookup).mockResolvedValue(tx);
  return { lookup, tx };
}

beforeEach(() => {
  mockHandleDepositCompletion.mockReset().mockResolvedValue(true);
  mockSlot.current = null;
});

describe('completeStuckOpeningDeposits (slot013: charging, locked, still "opening")', () => {
  test('completes the deposit when live telemetry shows the battery secured', async () => {
    const { tx } = wire([ROW]);
    mockSlot.current = { telemetry: SECURED };
    expect(await completeStuckOpeningDeposits()).toBe(1);
    expect(mockHandleDepositCompletion).toHaveBeenCalledWith(tx, 'b1', 'slot013', 13, SECURED);
    expect(tx.query.mock.calls.map(([t]) => t)).toEqual(['BEGIN', 'COMMIT']);
  });

  test.each([
    ['battery not inserted', { ...SECURED, batteryInserted: false }],
    ['door not locked', { ...SECURED, doorLocked: false }],
    ['door not closed', { ...SECURED, doorClosed: false }],
    ['plug not connected', { ...SECURED, plugConnected: false }],
  ])('keeps waiting (no time limit) when %s', async (_name, telemetry) => {
    wire([ROW]);
    mockSlot.current = { telemetry };
    expect(await completeStuckOpeningDeposits()).toBe(0);
    expect(mockHandleDepositCompletion).not.toHaveBeenCalled();
  });

  test('does nothing when the slot has no live Firebase node', async () => {
    wire([ROW]);
    mockSlot.current = null;
    expect(await completeStuckOpeningDeposits()).toBe(0);
    expect(mockHandleDepositCompletion).not.toHaveBeenCalled();
  });

  test('does nothing when there are no opening deposits', async () => {
    wire([]);
    expect(await completeStuckOpeningDeposits()).toBe(0);
  });

  test('the lookup has a short settle delay but never an age cut-off', async () => {
    const { lookup } = wire([]);
    await completeStuckOpeningDeposits();
    const [sql, params] = lookup.query.mock.calls[0];
    expect(sql).toContain("d.status = 'opening'");
    expect(sql).toContain('DISTINCT ON (d.slot_id)');
    expect(params).toEqual([10]);
    expect(sql).not.toMatch(/INTERVAL '\d+ (hours?|days?)'/);
  });

  test('a failure rolls back and does not stop the other slots', async () => {
    const { tx } = wire([ROW, { ...ROW, id: 29801, slot_id: 14, slot_identifier: 'slot014' }]);
    mockSlot.current = { telemetry: SECURED };
    mockHandleDepositCompletion.mockRejectedValueOnce(new Error('db')).mockResolvedValueOnce(true);
    expect(await completeStuckOpeningDeposits()).toBe(1);
    expect(tx.query.mock.calls.map(([t]) => t)).toContain('ROLLBACK');
    expect(mockHandleDepositCompletion).toHaveBeenCalledTimes(2);
  });
});
