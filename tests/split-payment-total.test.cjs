const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createRuntime } = require('./helpers/runtime.cjs');

const { context: { receiptFeature, receiptInternals } } = createRuntime(process.env.RECEIPT_TEST_ROOT);
const header = 'ヤオコー東大和店\n2026年12月12日\n緑茶 ¥300\n歯ブラシ ¥200';
const parts = 'ポイント利用 50P\n楽天ペイ ¥300\nクレジット ¥150';
const parse = body => receiptFeature.parseReceiptText(header + '\n' + body, '2026-12-12');

for (const body of [
  parts,
  '小計 2点 ¥500\n' + parts,
  'ポイント充当 ¥50\n楽天ペイ支払額 ¥300\nクレジットお支払額 ¥150',
  '利用ポイント 50P\n現金 ¥400\nお釣り ¥100\nクレジット ¥150',
  '利用P 50\nPayPay ¥450',
  '合計 50P\nPayPay ¥300\nd払い ¥150',
  parts + '\n支払 ¥150',
  parts + '\nお支払額 ¥450',
  '税込小計 ¥550\n値引 ¥50\n' + parts,
  parts + '\n合計 ¥500\n合計 ¥550',
  parts + '\n小計 税込 ¥500\n合計 ¥550'
]) {
  test('require manual total: ' + body.replaceAll('\n', ' / '), () => {
    const parsed = parse(body);
    assert.equal(parsed.amount, 0);
    assert.equal(parsed.amountConfidence, 'low');
    assert.equal(parsed.amountReviewRequired, true);
    assert.equal(parsed.paymentCandidate, '');
    assert.equal(parsed.itemSetComplete, false);
    assert.equal(parsed.splitRows.length, 0);
  });
}

for (const body of [
  '合計 ¥500\n' + parts,
  parts + '\nお買上額 ¥500',
  '税込小計 2点 ¥500\n' + parts,
  '税抜小計 2点 ¥460\n消費税額 ¥40\n' + parts
]) {
  test('use independently printed accounting: ' + body.replaceAll('\n', ' / '), () => {
    const parsed = parse(body);
    assert.equal(parsed.amount, 500);
    assert.equal(parsed.amountReviewRequired, false);
    assert.equal(parsed.paymentCandidate, '');
  });
}

test('ordinary single-method payment still supplies a total in the presence of earned points', () => {
  const parsed = parse('獲得ポイント 50P\n楽天ペイ ¥500');
  assert.equal(parsed.amount, 500);
  assert.equal(parsed.paymentCandidate, 'rakutenpay');
});

test('generic barcode label and its single named QR service are not two methods', () => {
  const parsed = parse('獲得ポイント 50P\nバーコード決済 ¥500\nPayPay ¥500');
  assert.equal(parsed.amount, 500);
  assert.equal(parsed.combinedPayment, false);
});

test('two different payment methods also need a total when no points were used', () => {
  const parsed = parse('楽天ペイ ¥300\nクレジット ¥200');
  assert.equal(parsed.amount, 0);
  assert.equal(parsed.amountReviewRequired, true);
});

test('verified items on a combined receipt cannot create a one-account split plan', () => {
  const parsed = parse('税込小計 2点 ¥500\n合計 ¥500\n' + parts);
  assert.equal(parsed.amount, 500);
  assert.equal(parsed.itemSetComplete, true);
  assert.equal(parsed.splitRows.length, 0);
});

test('repeated recognitions never promote a payment portion to the total', () => {
  const text = header + '\n' + parts;
  const parsed = receiptFeature.parseReceiptText({ text, whole: text, sections: { bottom: parts }, paymentText: parts }, '2026-12-12');
  assert.equal(parsed.amount, 0);
  assert.equal(parsed.amountReviewRequired, true);
});

test('do not assemble a subtotal and a tax amount from separate OCR fragments to confirm a total', () => {
  const text = header + '\n税抜小計 2点 ¥460\n' + parts;
  const parsed = receiptFeature.parseReceiptText({ text, whole: text, sections: { bottom: '消費税額 ¥40' }, paymentText: parts }, '2026-12-12');
  assert.equal(parsed.amount, 0);
  assert.equal(parsed.amountReviewRequired, true);
});

test('a point amount of zero does not disable a single-method receipt', () => {
  assert.equal(parse('ポイント利用 0P\n楽天ペイ ¥500').amount, 500);
});

test('bare accounting fragments are insufficient to confirm a combined-payment total', () => {
  const result = receiptInternals.analyzeAmount('税抜小計 2点 ¥460\n' + parts, '消費税額 ¥40');
  assert.equal(result.amount, 0);
});

test('points printed only in the payment crop still make the payment portion ambiguous', () => {
  const text = header + '\n楽天ペイ ¥450';
  const parsed = receiptFeature.parseReceiptText({ text, whole: text, paymentText: 'ポイント使用 50P' }, '2026-12-12');
  assert.equal(parsed.amount, 0);
  assert.equal(parsed.amountReviewRequired, true);
});

test('use a total read on a labeled amount crop while ignoring numeric-only OCR', () => {
  const text = header + '\n' + parts;
  const diagnostics = [
    { label: '全体', text },
    { label: '右端金額列・数字', text: '合計 ¥450' },
    { label: '金額行・全幅グレー', text: '合計 ¥500' }
  ];
  assert.equal(receiptFeature.parseReceiptText({ text, whole: text, diagnostics }, '2026-12-12').amount, 500);
});
