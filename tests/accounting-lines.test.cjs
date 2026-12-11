const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createRuntime } = require('./helpers/runtime.cjs');

const { context: { receiptFeature, receiptInternals } } = createRuntime(process.env.RECEIPT_TEST_ROOT);
const items = '緑茶 ¥300\n歯ブラシ ¥200';
const paid = '小計 2点 ¥500\n合計 ¥500\n楽天ペイ ¥500';
const parse = (body, shop = 'テスト商店') => receiptFeature.parseReceiptText(
  [shop, '2026年12月12日', body].join('\n'), '2026-12-12'
);

for (const label of ['割引小計', '値引額小計', '値下額合計', '値下げ額合計', '合 計 値引']) {
  test(`${label} corroborates an item discount and cannot supply the subtotal or paid amount`, () => {
    const summary = `${label} -¥100`;
    const result = parse([
      '緑茶 ¥300', '商品値引 -¥100', '歯ブラシ ¥200', summary,
      '小計 2点 ¥400', '消費税 ¥40', '合計 ¥440'
    ].join('\n'), 'ヤオコー東大和店');
    assert.equal(receiptInternals.analyzeAmount(summary, '').amount, 0);
    assert.equal(result.subtotal, 400);
    assert.equal(result.amount, 440);
    assert.equal(result.discount, 100);
    assert.equal(result.discountAttributionConfirmed, true);
    assert.equal(result.itemSetComplete, true);
    assert.deepEqual(Array.from(result.splitRows, row => [row.name, row.discount, row.gross]),
      [['緑茶', 100, 220], ['歯ブラシ', 0, 220]]);
  });
}

for (const row of ['合計 120P', '合 計 １２０Ｐ', 'バーコード決済 ポイント利用 ¥100', 'バーコード決済 通常P ¥30']) {
  test(`${row} alone provides no paid amount`, () => {
    assert.equal(receiptInternals.analyzeAmount(row, '').amount, 0);
    const result = parse(`${items}\n${paid}\n${row}`);
    assert.equal(result.amount, 500);
    assert.equal(result.discount, 0);
    assert.equal(result.itemSetComplete, true);
  });
}

test('a point-only barcode label does not establish context for a detached payment line', () => {
  assert.equal(receiptInternals.analyzeAmount('バーコード決済 ポイント利用\n支払 ¥80', '').amount, 0);
  assert.equal(receiptInternals.analyzeAmount('バーコード決済\n支払 ¥80', '').amount, 80);
});

test('payment method is determined from the cash row when the barcode row refers to points', () => {
  const result = parse('緑茶 ¥500\n小計 1点 ¥500\n合計 ¥500\n現金 ¥500\nバーコード決済 ポイント利用 ¥100');
  assert.equal(result.amount, 500);
  assert.equal(result.paymentCandidate, 'wallet');
});

test('a detached P amount cannot be read as a tax amount', () => {
  const result = receiptInternals.analyzeAmount('小計 ¥400\n消費税額\n¥40P', '');
  assert.equal(result.tax, 0);
  assert.equal(result.amount, 400);
});

test('point metadata cannot supply a cash tender amount', () => {
  const result = parse('緑茶 ¥500\n小計 1点 ¥500\n合計 ¥500\n現金ポイント ¥900\n現金 ¥600\nお釣り ¥100');
  assert.equal(result.amount, 500);
  assert.equal(result.tendered, 600);
  assert.equal(receiptInternals.analyzeAmount('現金ポイント ¥900\nお釣り ¥100', '').amount, 0);
});

test('point abbreviations are excluded from product extraction while a pack size ending in P is preserved', () => {
  const rows = receiptInternals.itemRowsFromText('獲得P ¥100\n利用P ¥100\nネジ替わりピン4 P ¥100');
  assert.deepEqual(Array.from(rows, row => [row.name, row.total]), [['ネジ替わりピン4 P', 100]]);
});

for (const row of ['ポイント値引 100P', 'クーポン割引 100 p', 'ポイント割引 100ポイント']) {
  test(`${row} does not turn points into yen or block a verified basket`, () => {
    const result = parse(`${items}\n${paid}\n${row}`);
    assert.equal(receiptInternals.receiptDiscountAmount(row), 0);
    assert.equal(result.discount, 0);
    assert.equal(result.discountReviewRequired, false);
    assert.equal(result.itemSetComplete, true);
  });
}

test('an explicitly yen-denominated point discount still reconciles with the merchandise subtotal', () => {
  const result = parse(`${items}\nポイント値引 ¥100\n小計 2点 ¥400\n合計 ¥400`);
  assert.equal(result.amount, 400);
  assert.equal(result.discount, 100);
  assert.equal(result.itemSetComplete, true);
});

test('contradictory discount details and summary do not confirm the discount', () => {
  const result = parse('緑茶 ¥300\n商品値引 ¥100\n歯ブラシ ¥200\n割引小計 ¥90\n小計 2点 ¥400\n合計 ¥400');
  assert.equal(result.amount, 400);
  assert.equal(result.subtotal, 400);
  assert.equal(result.discount, 0);
  assert.equal(result.discountAttributionConfirmed, false);
  assert.equal(result.discountReviewRequired, true);
});

test('an explicit post-discount subtotal and total retain their accounting roles', () => {
  const result = parse(`${items}\n割引前合計 ¥500\n値引 ¥100\n値引後小計 2点 ¥400\n値引後合計 ¥440\n消費税 ¥40`);
  assert.equal(result.subtotal, 400);
  assert.equal(result.amount, 440);
  assert.equal(result.discount, 100);
  assert.equal(result.itemSetComplete, true);
});

test('a subtotal qualified by a trailing post-discount label is still a subtotal', () => {
  const result = parse(items + '\n値引 ¥100\n小計 値引後 ¥400\n合計 ¥440\n消費税 ¥40');
  assert.equal(result.subtotal, 400);
  assert.equal(result.amount, 440);
  assert.equal(result.discount, 100);
  assert.equal(result.itemSetComplete, true);
});
