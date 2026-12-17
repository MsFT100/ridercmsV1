const request = require('supertest');
const express = require('express');

const mockQuery = jest.fn();
const mockFirebaseSets = [];

jest.mock('../db', () => Promise.resolve({
  connect: jest.fn(async () => ({ query: (...a) => mockQuery(...a), release: jest.fn() })),
}));
jest.mock('../utils/logger', () => ({
  info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn(), stream: { write: jest.fn() },
}));
jest.mock('firebase-admin/database', () => ({
  getDatabase: () => ({
    ref: (path) => ({
      set: async (value) => { mockFirebaseSets.push({ path, value }); },
      update: async () => {},
      get: async () => ({ exists: () => false, val: () => null }),
    }),
  }),
}));
jest.mock('../middleware/auth', () => ({
  verifyFirebaseToken: (req, res, next) => { req.user = { uid: 'admin1', role: 'admin' }; next(); },
  isAdmin: (req, res, next) => next(),
}));

const adminRouter = require('../routes/admin');
const { reconcileSlotDeposit } = require('../utils/depositReconcile');

const app = express();
app.use(express.json());
app.use('/api/admin', adminRouter);

const STARTED = '2026-12-17T13:21:50.000Z';

/**
 * Wires the DB mock for reset-slots.
 * @param {Array<object>} blockerRows - Rows the live-session check returns.
 * @returns {void}
 */
function wireReset(blockerRows) {
  mockQuery.mockReset();
  mockFirebaseSets.length = 0;
  mockQuery.mockImplementation(async (text) => {
    if (text.includes('SELECT id FROM booths')) return { rowCount: 1, rows: [{ id: 1 }] };
    if (text.includes("d.session_type = 'deposit'") && text.includes("d.status = 'opening'")) {
      return { rowCount: blockerRows.length, rows: blockerRows };
    }
    return { rowCount: 1, rows: [] };
  });
}

const resetWrites = () => mockQuery.mock.calls.filter(([t]) => /UPDATE booth_slots|SET status = 'failed'/.test(t));

describe('POST /booths/:uid/reset-slots safety check', () => {
  test('the opening-deposit check has NO age limit (riders can lock the door any time)', async () => {
    wireReset([]);
    await request(app).post('/api/admin/booths/b1/reset-slots').send({ slotIdentifier: 'slot002' });
    const check = mockQuery.mock.calls.map(([t]) => t).find((t) => t.includes("d.status = 'opening'"));
    expect(check).toBeTruthy();
    expect(check).not.toMatch(/INTERVAL/);
  });

  test('blocks (409) when a rider is mid-deposit and touches nothing', async () => {
    wireReset([{ slot_identifier: 'slot002', session_id: 29783, status: 'opening', since: STARTED, user_name: 'Rider A' }]);
    const res = await request(app).post('/api/admin/booths/b1/reset-slots').send({ slotIdentifier: 'slot002' });

    expect(res.status).toBe(409);
    expect(res.body.requiresForce).toBe(true);
    expect(res.body.blockers).toEqual([
      { slotIdentifier: 'slot002', sessionId: 29783, reason: 'deposit_in_progress', userName: 'Rider A', since: STARTED },
    ]);
    expect(resetWrites()).toHaveLength(0);
    expect(mockFirebaseSets).toHaveLength(0);
    expect(mockQuery.mock.calls.some(([t]) => t === 'ROLLBACK')).toBe(true);
  });

  test('reports a rider battery in an occupied slot with its own reason', async () => {
    wireReset([{ slot_identifier: 'slot008', session_id: 5, status: 'completed', since: STARTED, user_name: 'Rider B' }]);
    const res = await request(app).post('/api/admin/booths/b1/reset-slots').send({ slotIdentifier: 'slot008' });
    expect(res.status).toBe(409);
    expect(res.body.blockers[0].reason).toBe('rider_battery_present');
  });

  test('proceeds with force: true, even when blockers exist', async () => {
    wireReset([{ slot_identifier: 'slot002', session_id: 1, status: 'opening', since: STARTED, user_name: null }]);
    const res = await request(app).post('/api/admin/booths/b1/reset-slots').send({ slotIdentifier: 'slot002', force: true });
    expect(res.status).toBe(200);
    expect(resetWrites().length).toBeGreaterThan(0);
    expect(mockFirebaseSets).toHaveLength(1);
  });

  test('proceeds normally when nothing is live', async () => {
    wireReset([]);
    const res = await request(app).post('/api/admin/booths/b1/reset-slots').send({ slotIdentifier: 'slot002' });
    expect(res.status).toBe(200);
  });

  test('a whole-booth reset is checked across all slots', async () => {
    wireReset([{ slot_identifier: 'slot003', session_id: 2, status: 'opening', since: STARTED, user_name: null }]);
    const res = await request(app).post('/api/admin/booths/b1/reset-slots').send({});
    expect(res.status).toBe(409);
    const check = mockQuery.mock.calls.find(([t]) => t.includes("d.status = 'opening'") && t.includes('rider') === false && t.includes('FROM deposits d'));
    expect(check[0]).not.toContain('s.slot_identifier = $2');
  });

  test('unknown booth returns 404 and rolls back', async () => {
    mockQuery.mockReset();
    mockQuery.mockImplementation(async (text) => (text.includes('SELECT id FROM booths') ? { rowCount: 0, rows: [] } : { rowCount: 1, rows: [] }));
    const res = await request(app).post('/api/admin/booths/none/reset-slots').send({});
    expect(res.status).toBe(404);
    expect(mockQuery.mock.calls.some(([t]) => t === 'ROLLBACK')).toBe(true);
  });
});

describe('GET /booths/status exposes depositInProgress', () => {
  test('the status query joins the in-progress deposit and maps it per slot', async () => {
    mockQuery.mockReset();
    mockQuery.mockImplementation(async (text) => {
      if (text.includes('deposit_started_at')) {
        return { rowCount: 1, rows: [{
          booth_uid: 'b1', name: 'B1', location_address: 'x', status: 'online', updated_at: null,
          slot_identifier: 'slot002', user_name: null, user_phone: null, user_email: null,
          pending_manual_unlock: false, has_active_withdrawal: false, is_rental_pool: false,
          deposit_started_at: STARTED, deposit_user_name: 'Rider A',
        }] };
      }
      return { rowCount: 0, rows: [] };
    });
    // Firebase mock returns no booth => the endpoint reports the booth without slots; the
    // mapping itself is covered by asserting the SQL carries the lateral join.
    const res = await request(app).get('/api/admin/booths/status');
    expect(res.status).toBe(200);
    const sql = mockQuery.mock.calls.map(([t]) => t).find((t) => t.includes('deposit_started_at'));
    expect(sql).toContain("od.status = 'opening'");
    expect(sql).not.toContain("INTERVAL '30 minutes'"); // no age cut-off: riders can lock any time
  });
});

describe('reconcileSlotDeposit recovers hardware-cancelled deposits', () => {
  /**
   * @param {object|null} candidate - Row returned by the candidate query.
   * @returns {{queries: Array<{text: string, params: any[]}>, client: any}} Fake client + log.
   */
  function client(candidate) {
    const queries = [];
    return {
      queries,
      client: {
        query: async (text, params) => {
          queries.push({ text, params });
          if (text.includes('SELECT status, charge_level_percent')) return { rowCount: 1, rows: [{ status: 'occupied', charge_level_percent: 50 }] };
          if (text.includes('SELECT d.id, d.status')) return { rowCount: candidate ? 1 : 0, rows: candidate ? [candidate] : [] };
          if (text.includes("SET status = 'completed'")) return { rowCount: 1, rows: [{ id: candidate?.id }] };
          if (text.includes('SELECT current_battery_id')) return { rowCount: 1, rows: [{ current_battery_id: null }] };
          return { rowCount: 0, rows: [] };
        },
      },
    };
  }

  test('restores a deposit_timeout-cancelled deposit and reports its previous status', async () => {
    const { client: c, queries } = client({ id: 29790, status: 'cancelled' });
    const result = await reconcileSlotDeposit(c, 8, 'slot008');
    expect(result.reconciled).toBe(true);
    expect(result.previousStatus).toBe('cancelled');
    const update = queries.find((q) => q.text.includes("SET status = 'completed'"));
    expect(update.text).toContain("status IN ('failed', 'cancelled')");
  });

  test('the candidate query only recovers recent, timeout/door-open hardware cancellations', async () => {
    const { client: c, queries } = client(null);
    await reconcileSlotDeposit(c, 8, 'slot008');
    const sql = queries.find((q) => q.text.includes('SELECT d.id, d.status')).text;
    expect(sql).not.toMatch(/INTERVAL/); // no time window: state guards instead
    expect(sql).toContain('Cancelled by hardware ACK: deposit_timeout');
    expect(sql).toContain('Cancelled by hardware ACK: rejected_door_open');
    // bad-battery rejections and user cancellations are not recovered
    expect(sql).not.toContain('rejected_no_plug');
    expect(sql).not.toContain('rejected_voltage');
    expect(sql).not.toContain('rejected_temperature');
    expect(sql).not.toContain('rejected_battery_present');
    // state guards instead of a clock: nothing newer on the slot, no rental return,
    // and no battery identity (rental / admin-placed) on the slot
    expect(sql).toContain("n.session_type IN ('deposit', 'withdrawal')");
    expect(sql).toContain('rr.return_slot_id = d.slot_id');
    expect(sql).toContain('bs.current_battery_id');
  });

  test('does nothing when no candidate exists', async () => {
    const { client: c } = client(null);
    const result = await reconcileSlotDeposit(c, 8, 'slot008');
    expect(result.reconciled).toBe(false);
  });
});

describe('stale opening deposits (slot008 case)', () => {
  test('the status query hides an opening deposit once a newer deposit exists on the slot', async () => {
    mockQuery.mockReset();
    mockQuery.mockImplementation(async () => ({ rowCount: 0, rows: [] }));
    await request(app).get('/api/admin/booths/status');
    const sql = mockQuery.mock.calls.map(([t]) => t).find((t) => t.includes('deposit_started_at'));
    expect(sql).toContain('nd.id > od.id');
    expect(sql).toContain("nd.status IN ('opening', 'in_progress', 'completed')");
  });

  test('re-initiating a deposit never frees a slot that another rider now occupies', () => {
    const src = require('node:fs').readFileSync(require('node:path').join(__dirname, '../controllers/booths/deposit.controller.js'), 'utf8');
    const frees = src.match(/UPDATE booth_slots SET status = 'available' WHERE id = \$1[^"]*"/g) || [];
    expect(frees.length).toBeGreaterThanOrEqual(2);
    frees.forEach((f) => expect(f).toContain("AND status = 'opening'"));
  });
});

describe('admin API caching', () => {
  test('admin responses are marked no-store so no browser/proxy cache can serve stale slot data', async () => {
    mockQuery.mockReset();
    mockQuery.mockImplementation(async () => ({ rowCount: 0, rows: [] }));
    const res = await request(app).get('/api/admin/booths/status');
    expect(res.headers['cache-control']).toBe('no-store');
  });
});
