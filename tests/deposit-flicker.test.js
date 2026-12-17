const mockClient = { query: jest.fn(), release: jest.fn() };
let mockFirebaseSlot = null;
const mockGet = jest.fn(async () => ({ exists: () => !!mockFirebaseSlot, val: () => mockFirebaseSlot }));

jest.mock('firebase-admin/database', () => ({
  getDatabase: () => ({ ref: jest.fn(() => ({ get: mockGet, update: jest.fn().mockResolvedValue(undefined) })) }),
}));
jest.mock('../db', () => Promise.resolve({ connect: jest.fn(async () => mockClient) }));
jest.mock('../utils/logger', () => ({
  info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn(),
}));

const { syncSlotState, isBatteryAbsenceConfirmed } = require('../utils/firebaseSync');

const PRESENT = { batteryInserted: true, doorClosed: true, doorLocked: true, plugConnected: true, soc: 60 };
const ABSENT = { batteryInserted: false, doorClosed: true, doorLocked: false, plugConnected: false };
const slot = (telemetry) => ({ status: 'occupied', telemetry });

let n = 0;
const uid = () => `slot${String(++n).padStart(3, '0')}`;

/** @returns {void} Wires the fake client: an occupied slot with id 5. */
function wire() {
  mockClient.query.mockReset();
  mockClient.query.mockImplementation(async (text) => {
    if (text.includes('SELECT bs.id, bs.status')) return { rowCount: 1, rows: [{ id: 5, status: 'occupied', booth_id: 1 }] };
    if (text.includes('telemetry = $5')) return { rowCount: 1, rows: [{ id: 5 }] };
    return { rowCount: 0, rows: [] };
  });
}

const slotUpdate = () => mockClient.query.mock.calls.find(([t]) => t.includes('UPDATE booth_slots') && t.includes('telemetry = $5'));
const orphanSweeps = () => mockClient.query.mock.calls.filter(([t]) => t.includes('battery removed from slot'));

beforeEach(() => {
  jest.useFakeTimers();
  wire();
  mockFirebaseSlot = null;
  mockGet.mockClear();
});
afterEach(() => jest.useRealTimers());

describe('isBatteryAbsenceConfirmed', () => {
  test('is false until the battery has been absent for the full window', () => {
    expect(isBatteryAbsenceConfirmed('k/1', false, 1000)).toBe(false);
    expect(isBatteryAbsenceConfirmed('k/1', false, 10000)).toBe(false);
    expect(isBatteryAbsenceConfirmed('k/1', false, 16000)).toBe(true);
  });

  test('a returning battery restarts the window', () => {
    isBatteryAbsenceConfirmed('k/2', false, 1000);
    isBatteryAbsenceConfirmed('k/2', true, 5000);
    expect(isBatteryAbsenceConfirmed('k/2', false, 20000)).toBe(false);
    expect(isBatteryAbsenceConfirmed('k/2', false, 36000)).toBe(true);
  });
});

describe('syncSlotState flicker handling', () => {
  test('a single "battery absent" sample keeps the slot occupied and fails nothing', async () => {
    await syncSlotState('boothF', uid(), slot(ABSENT), null);
    const update = slotUpdate();
    expect(update[1][0]).toBe('occupied'); // newStatus
    expect(update[1][6]).toBe(false); // batteryCleared
    expect(orphanSweeps()).toHaveLength(0);
  });

  test('absence that persists is applied: slot freed and orphan deposit failed', async () => {
    const id = uid();
    await syncSlotState('boothF', id, slot(ABSENT), null);
    jest.advanceTimersByTime(16000);
    mockClient.query.mockClear();
    await syncSlotState('boothF', id, { ...slot(ABSENT), extra: 1 }, null);
    const update = slotUpdate();
    expect(update[1][0]).toBe('available');
    expect(update[1][6]).toBe(true);
    expect(orphanSweeps()).toHaveLength(1);
  });

  test('flicker: absent then present never frees the slot', async () => {
    const id = uid();
    await syncSlotState('boothF', id, slot(ABSENT), null);
    jest.advanceTimersByTime(5000);
    await syncSlotState('boothF', id, slot(PRESENT), null);
    jest.advanceTimersByTime(20000);
    expect(orphanSweeps()).toHaveLength(0);
    const statuses = mockClient.query.mock.calls.filter(([t]) => t.includes('telemetry = $5')).map(([, p]) => p[0]);
    expect(statuses.every((s) => s === 'occupied')).toBe(true);
  });

  test('with no further telemetry, a delayed re-check applies a genuine removal', async () => {
    const id = uid();
    await syncSlotState('boothF', id, slot(ABSENT), null);
    mockFirebaseSlot = slot(ABSENT); // what Firebase still holds when the timer fires
    mockClient.query.mockClear();
    await jest.advanceTimersByTimeAsync(16000);
    expect(mockGet).toHaveBeenCalledTimes(1);
    const update = slotUpdate();
    expect(update).toBeTruthy();
    expect(update[1][0]).toBe('available');
    expect(orphanSweeps()).toHaveLength(1);
  });

  test('the re-check is a no-op when the battery came back', async () => {
    const id = uid();
    await syncSlotState('boothF', id, slot(ABSENT), null);
    mockFirebaseSlot = slot(PRESENT);
    mockClient.query.mockClear();
    await jest.advanceTimersByTimeAsync(16000);
    expect(orphanSweeps()).toHaveLength(0);
    const update = slotUpdate();
    expect(update[1][0]).toBe('occupied');
  });

  test('only one re-check timer is scheduled per slot however many samples arrive', async () => {
    const id = uid();
    for (let i = 0; i < 4; i += 1) {
      await syncSlotState('boothF', id, slot({ ...ABSENT, soc: i }), null);
    }
    mockFirebaseSlot = slot(PRESENT);
    await jest.advanceTimersByTimeAsync(16000);
    expect(mockGet).toHaveBeenCalledTimes(1);
  });
});

describe('stuck "opening" deposit when the slot is no longer opening', () => {
  const SECURE = { batteryInserted: true, doorClosed: true, doorLocked: true, plugConnected: true, soc: 70 };

  /** @param {boolean} depositMatches - Whether an opening deposit exists for the slot. */
  function wireDeposit(depositMatches) {
    mockClient.query.mockReset();
    mockClient.query.mockImplementation(async (text) => {
      if (text.includes('SELECT bs.id, bs.status')) return { rowCount: 1, rows: [{ id: 5, status: 'occupied', booth_id: 1 }] };
      if (text.includes('telemetry = $5')) return { rowCount: 1, rows: [{ id: 5 }] };
      if (text.includes('initial_charge_level')) {
        return depositMatches ? { rowCount: 1, rows: [{ id: 77, user_id: 'riderD' }] } : { rowCount: 0, rows: [] };
      }
      return { rowCount: 0, rows: [] };
    });
  }
  const completions = () => mockClient.query.mock.calls.filter(([t]) => t.includes('initial_charge_level'));

  test('completes the opening deposit when the rider locks the door on an occupied slot', async () => {
    wireDeposit(true);
    await syncSlotState('boothS', uid(), slot(SECURE), slot({ ...SECURE, doorLocked: false }));
    expect(completions()).toHaveLength(1);
  });

  test('does not query on every tick: only on the rising edge of "secured"', async () => {
    wireDeposit(true);
    const id = uid();
    await syncSlotState('boothS', id, slot({ ...SECURE, soc: 71 }), slot(SECURE));
    await syncSlotState('boothS', id, slot({ ...SECURE, soc: 72 }), slot({ ...SECURE, soc: 71 }));
    expect(completions()).toHaveLength(0);
  });

  test('cancels older opening deposits on the slot once a newer one completes', async () => {
    wireDeposit(true);
    await syncSlotState('boothS', uid(), slot(SECURE), slot({ ...SECURE, doorLocked: false }));
    const stale = mockClient.query.mock.calls.find(([t]) => t.includes("Superseded: deposit #"));
    expect(stale).toBeTruthy();
    expect(stale[0]).toContain("status = 'opening'");
    expect(stale[0]).toContain('id < $2');
    expect(stale[1]).toEqual([5, 77, '77']);
  });
});
