const mockClient = { query: jest.fn(), release: jest.fn() };
const mockCommandUpdate = jest.fn().mockResolvedValue(undefined);

jest.mock('firebase-admin/database', () => ({
  getDatabase: () => ({ ref: jest.fn(() => ({ update: mockCommandUpdate })) }),
}));
jest.mock('../db', () => Promise.resolve({ connect: jest.fn(async () => mockClient) }));
jest.mock('../utils/logger', () => ({
  info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn(),
}));

const { syncSlotState, shouldHandleAck, markAckHandled } = require('../utils/firebaseSync');

const telemetry = { batteryInserted: true, doorClosed: true, doorLocked: true, plugConnected: true, soc: 50 };
const slotWith = (ack, extra = {}) => ({ status: 'occupied', telemetry: { ...telemetry, ...extra }, command: { ack } });

let n = 0;
const uniqueSlot = () => `slot${String(++n).padStart(3, '0')}`;

/**
 * Wires the fake pg client; `failCollection` makes the collection handler throw.
 * @param {{failCollection?: boolean}} [opts] - Behavior flags.
 * @returns {void}
 */
function wireClient({ failCollection = false } = {}) {
  mockClient.query.mockReset();
  mockClient.query.mockImplementation(async (text) => {
    if (text.includes('SELECT bs.id, bs.status')) return { rowCount: 1, rows: [{ id: 5, status: 'occupied', booth_id: 1 }] };
    if (failCollection && text.includes("session_type = 'rental'")) throw new Error('db timeout');
    if (failCollection && text.includes('WITH selected AS')) throw new Error('db timeout');
    return { rowCount: 1, rows: [{ id: 5 }] };
  });
}

const isChargingWrites = () =>
  mockClient.query.mock.calls.filter(([t]) => t.includes('UPDATE booth_slots SET is_charging = true'));

beforeEach(() => {
  mockCommandUpdate.mockClear();
  wireClient();
});

describe('shouldHandleAck / markAckHandled', () => {
  test('first sight of an ACK is handled', () => {
    expect(shouldHandleAck('b/a1', 'collection_complete', 1000)).toBe(true);
  });

  test('a replay inside the window is ignored, outside it is handled again', () => {
    markAckHandled('b/a2', 'collection_complete', 1000);
    expect(shouldHandleAck('b/a2', 'collection_complete', 5000)).toBe(false);
    expect(shouldHandleAck('b/a2', 'collection_complete', 12000)).toBe(true);
  });

  test('a different ACK is never treated as a replay', () => {
    markAckHandled('b/a3', 'collection_complete', 1000);
    expect(shouldHandleAck('b/a3', 'deposit_accepted', 1500)).toBe(true);
  });

  test('a cleared (empty) ACK resets the memory so an identical new ACK is fresh', () => {
    markAckHandled('b/a4', 'collection_complete', Date.now());
    expect(shouldHandleAck('b/a4', '')).toBe(false);
    expect(shouldHandleAck('b/a4', 'collection_complete')).toBe(true);
  });

  test('ACKs are tracked per slot', () => {
    markAckHandled('b/a5', 'collection_complete', 1000);
    expect(shouldHandleAck('b/a6', 'collection_complete', 1500)).toBe(true);
  });
});

describe('syncSlotState replays', () => {
  test('a replayed ACK from queued stale snapshots is handled once', async () => {
    const slot = uniqueSlot();
    // Three queued booth events, each carrying the same stale ACK plus fresh telemetry.
    const first = slotWith('charging_resumed', { soc: 50 });
    await syncSlotState('boothR', slot, first, first); // already secured: no rising edge
    await syncSlotState('boothR', slot, slotWith('charging_resumed', { soc: 51 }), first);
    await syncSlotState('boothR', slot, slotWith('charging_resumed', { soc: 52 }), first);
    expect(isChargingWrites()).toHaveLength(1);
    expect(mockCommandUpdate).toHaveBeenCalledTimes(1); // ack cleared once, not three times
  });

  test('after the ACK is cleared, the same ACK later is handled again', async () => {
    const slot = uniqueSlot();
    await syncSlotState('boothR', slot, slotWith('charging_resumed', { soc: 50 }), null);
    await syncSlotState('boothR', slot, slotWith('', { soc: 51 }), null);
    await syncSlotState('boothR', slot, slotWith('charging_resumed', { soc: 52 }), null);
    expect(isChargingWrites()).toHaveLength(2);
  });

  test('a handler that fails is retried by the next event, not swallowed', async () => {
    const slot = uniqueSlot();
    wireClient({ failCollection: true });
    await syncSlotState('boothR', slot, slotWith('collection_complete', { soc: 50 }), null);
    wireClient();
    await syncSlotState('boothR', slot, slotWith('collection_complete', { soc: 51 }), null);
    const finalizeRuns = mockClient.query.mock.calls.filter(([t]) => t.includes('WITH selected AS'));
    expect(finalizeRuns.length).toBeGreaterThanOrEqual(1);
    // and once it succeeded, a further replay is suppressed
    mockClient.query.mockClear();
    await syncSlotState('boothR', slot, slotWith('collection_complete', { soc: 52 }), null);
    expect(mockClient.query.mock.calls.filter(([t]) => t.includes('WITH selected AS'))).toHaveLength(0);
  });
});

describe('hardware cancellation is recorded for later recovery', () => {
  test('a deposit_timeout ACK cancels the opening deposit with the ACK name in its notes', async () => {
    const slot = uniqueSlot();
    await syncSlotState('boothC', slot, slotWith('deposit_timeout', { batteryInserted: false }), null);
    const cancel = mockClient.query.mock.calls.find(([t]) => t.includes("SET status = 'cancelled'"));
    expect(cancel).toBeTruthy();
    expect(cancel[0]).toContain('Cancelled by hardware ACK: ');
    expect(cancel[1]).toEqual([5, 'deposit_timeout']);
  });
});
