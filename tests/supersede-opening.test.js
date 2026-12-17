const mockQuery = jest.fn();
jest.mock('node-cron', () => ({ schedule: jest.fn() }));
jest.mock('firebase-admin/database', () => ({ getDatabase: () => ({ ref: jest.fn() }) }));
jest.mock('../db', () => Promise.resolve({ connect: jest.fn(async () => ({ query: (...a) => mockQuery(...a), release: jest.fn() })) }));
jest.mock('../utils/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../utils/mpesa', () => ({ querySTKStatus: jest.fn() }));
jest.mock('../utils/sessionUtils', () => ({ completePaidWithdrawal: jest.fn(), completePaidRental: jest.fn() }));
jest.mock('../utils/reconciliationWorker', () => ({ runMpesaReconciliation: jest.fn() }));

const { supersedeStaleOpeningDeposits } = require('../utils/cron-functions/hardware-cron');

describe('supersedeStaleOpeningDeposits', () => {
  beforeEach(() => mockQuery.mockReset());

  test('cancels opening deposits superseded by a newer deposit, with NO age limit', async () => {
    mockQuery.mockResolvedValue({ rowCount: 1, rows: [{ id: 29700 }] });
    expect(await supersedeStaleOpeningDeposits()).toBe(1);
    const sql = mockQuery.mock.calls[0][0];
    expect(sql).toContain("d.status = 'opening'");
    expect(sql).toContain('n.id > d.id');
    expect(sql).toContain("n.status IN ('opening', 'in_progress', 'completed')");
    expect(sql).not.toMatch(/INTERVAL/); // riders may lock the door any time
  });

  test('swallows a database error and reports 0', async () => {
    mockQuery.mockRejectedValue(new Error('conn'));
    expect(await supersedeStaleOpeningDeposits()).toBe(0);
  });
});
