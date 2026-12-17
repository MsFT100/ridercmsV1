const mockSlotData = {};
const mockUpdates = [];
const mockPool = { connect: jest.fn() };

jest.mock('node-cron', () => ({ schedule: jest.fn() }));
jest.mock('firebase-admin/database', () => ({
  getDatabase: () => ({
    ref: (path) => ({
      get: async () => {
        const slotId = path.split('/')[3];
        const data = mockSlotData[slotId];
        return { exists: () => !!data, val: () => data };
      },
      update: async (payload) => {
        mockUpdates.push({ path, payload });
      },
    }),
  }),
}));
jest.mock('../db', () => Promise.resolve(mockPool));
jest.mock('../utils/logger', () => ({
  info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn(),
}));
jest.mock('../utils/mpesa', () => ({ querySTKStatus: jest.fn() }));
jest.mock('../utils/sessionUtils', () => ({ completePaidWithdrawal: jest.fn(), completePaidRental: jest.fn() }));
jest.mock('../utils/reconciliationWorker', () => ({ runMpesaReconciliation: jest.fn() }));

const { checkChargingConditions } = require('../utils/cron-functions/hardware-cron');

const SAFE = { batteryInserted: true, doorClosed: true, doorLocked: true, plugConnected: true, relayOn: false, soc: 60 };
let counter = 0;

/**
 * Registers one candidate slot (unique id per test: the cooldown map is module state).
 * @param {{telemetry?: object, command?: object}} opts - Live Firebase slot data.
 * @returns {string} The slot identifier.
 */
function givenSlot({ telemetry = {}, command = {} } = {}) {
  const id = `slot${String(++counter).padStart(3, '0')}`;
  mockSlotData[id] = { telemetry: { ...SAFE, ...telemetry }, command };
  mockPool.connect.mockResolvedValue({
    query: jest.fn(async (text) => (text.includes('FROM booth_slots')
      ? { rows: [{ id: counter, slot_identifier: id, booth_uid: 'b' }] }
      : { rowCount: 1, rows: [] })),
    release: jest.fn(),
  });
  return id;
}

const sentFor = (id) => mockUpdates.filter((u) => u.path.includes(`/${id}/command`) && u.payload.startCharging);

beforeEach(() => {
  mockUpdates.length = 0;
});

describe('checkChargingConditions noise control', () => {
  test('sends startCharging for a safe slot with the relay off', async () => {
    const id = givenSlot();
    await checkChargingConditions();
    expect(sentFor(id)).toHaveLength(1);
  });

  test('does not re-send on the next tick (cooldown)', async () => {
    const id = givenSlot();
    await checkChargingConditions();
    await checkChargingConditions();
    await checkChargingConditions();
    expect(sentFor(id)).toHaveLength(1);
  });

  test('overlapping runs (Cloud Run timer bursts) send only once', async () => {
    const id = givenSlot();
    await Promise.all([checkChargingConditions(), checkChargingConditions(), checkChargingConditions()]);
    expect(sentFor(id)).toHaveLength(1);
  });

  test('skips when a startCharging is already pending', async () => {
    const id = givenSlot({ command: { startCharging: true } });
    await checkChargingConditions();
    expect(sentFor(id)).toHaveLength(0);
  });

  test('respects a requested stop (does not fight an admin stopCharging)', async () => {
    const id = givenSlot({ command: { stopCharging: true } });
    await checkChargingConditions();
    expect(sentFor(id)).toHaveLength(0);
  });

  test('skips a fully charged battery', async () => {
    const id = givenSlot({ telemetry: { soc: 100 } });
    await checkChargingConditions();
    expect(sentFor(id)).toHaveLength(0);
  });

  test('skips when the relay is already on', async () => {
    const id = givenSlot({ telemetry: { relayOn: true } });
    await checkChargingConditions();
    expect(sentFor(id)).toHaveLength(0);
  });

  test('skips when the slot is not fully secured', async () => {
    const id = givenSlot({ telemetry: { doorLocked: false } });
    await checkChargingConditions();
    expect(sentFor(id)).toHaveLength(0);
  });

  test('a failed run releases the guard so the next tick still works', async () => {
    mockPool.connect.mockRejectedValueOnce(new Error('pool timeout'));
    await checkChargingConditions();
    const id = givenSlot();
    await checkChargingConditions();
    expect(sentFor(id)).toHaveLength(1);
  });
});
