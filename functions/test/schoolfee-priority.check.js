'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { allocatePayment } = require('../lib/schoolfees/ledger');

test('school priority (rank) is applied first; charges without one keep oldest-first', () => {
  const items = [{ id: 'old', dueAt: 1, balanceMinor: 100 }, { id: 'new', dueAt: 2, balanceMinor: 100 }];
  assert.deepStrictEqual(allocatePayment(items, 100).allocations.map((a) => a.itemId), ['old']);
  assert.deepStrictEqual(allocatePayment([{ ...items[0], rank: 2 }, { ...items[1], rank: 1 }], 100).allocations.map((a) => a.itemId), ['new']);
});

test('a bursar is fee staff only while the school admin approval stands', async () => {
  const { FakeDb, install } = require('./lmm-fake-firestore');
  const pay = new FakeDb(); install(pay);
  const reg = new FakeDb();
  require('../lib/schoolfees/db').setSchoolFeeDbForTests(() => reg);
  const { toStaff } = require('../lib/schoolfees/bot');
  const user = { role: 'bursar', schoolId: 'S1', schoolName: 'S' };
  assert.strictEqual(await toStaff('b1', user, null), null);
  await reg.doc('schoolStaff/S1').set({ bursarUids: ['b1'] });
  const s = await toStaff('b1', user, null);
  assert.deepStrictEqual([s.role, s.bursar], ['schoolAdmin', true]);
  assert.strictEqual(await toStaff('b2', user, null), null);
});
