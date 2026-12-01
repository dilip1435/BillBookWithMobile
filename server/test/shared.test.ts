import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatINR, rupeesToPaise, lineAmountPaise, qtyToMilli } from '../../shared/money.ts';
import { amountInWords, integerToIndianWords } from '../../shared/numberToWords.ts';
import { computeTotals } from '../../shared/gst.ts';
import { isValidGstin, isValidPan } from '../../shared/gstin.ts';

test('formatINR uses Indian grouping', () => {
  assert.equal(formatINR(10300000), '1,03,000.00');
  assert.equal(formatINR(12345), '123.45');
  assert.equal(formatINR(99999900, { decimals: false }), '9,99,999');
  assert.equal(formatINR(1234567890100), '12,34,56,78,901.00');
  assert.equal(formatINR(-5050), '-50.50');
  assert.equal(formatINR(0), '0.00');
});

test('rupeesToPaise is exact', () => {
  assert.equal(rupeesToPaise('1030.5'), 103050);
  assert.equal(rupeesToPaise('0.30'), 30);
  assert.throws(() => rupeesToPaise('1.234'));
});

test('amount in Indian words', () => {
  assert.equal(amountInWords(12154000), 'One Lakh Twenty One Thousand Five Hundred Forty Rupees');
  assert.equal(amountInWords(10300000), 'One Lakh Three Thousand Rupees');
  assert.equal(amountInWords(12154050), 'One Lakh Twenty One Thousand Five Hundred Forty Rupees and Fifty Paise');
  assert.equal(amountInWords(0), 'Zero Rupees');
  assert.equal(amountInWords(100, { only: true }), 'One Rupee Only');
  assert.equal(integerToIndianWords(100_00_00_000), 'One Hundred Crore');
  assert.equal(integerToIndianWords(12_34_56_789), 'Twelve Crore Thirty Four Lakh Fifty Six Thousand Seven Hundred Eighty Nine');
  assert.equal(integerToIndianWords(1000), 'One Thousand');
  assert.equal(integerToIndianWords(100000), 'One Lakh');
});

test('line amount = qty x rate with half-up rounding in paise', () => {
  assert.equal(lineAmountPaise(qtyToMilli(2.5), 10000), 25000);
  assert.equal(lineAmountPaise(qtyToMilli(0.333), 100), 33); // 33.3 -> 33
  assert.equal(lineAmountPaise(qtyToMilli(0.335), 100), 34); // 33.5 -> 34
  assert.throws(() => qtyToMilli(1.2345));
});

const item = (qtyMilli: number, ratePaise: number, gstRateBp: number, hsnSac: string) => ({ qtyMilli, ratePaise, gstRateBp, hsnSac });

test('intra-state splits CGST/SGST equally', () => {
  const t = computeTotals([item(1000, 100000, 1800, '8471')], '27', '27');
  assert.equal(t.isInterState, false);
  assert.deepEqual([t.subtotalPaise, t.cgstPaise, t.sgstPaise, t.igstPaise], [100000, 9000, 9000, 0]);
  assert.equal(t.grandTotalPaise, 118000);
  assert.equal(t.roundOffPaise, 0);
});

test('inter-state applies IGST', () => {
  const t = computeTotals([item(1000, 100000, 1800, '8471')], '27', '29');
  assert.equal(t.isInterState, true);
  assert.deepEqual([t.cgstPaise, t.sgstPaise, t.igstPaise], [0, 0, 18000]);
});

test('HSN summary groups by (hsn, rate) and reconciles with totals; round-off to rupee', () => {
  const t = computeTotals(
    [item(3000, 3333, 1800, '8471'), item(1000, 1001, 1800, '8471'), item(1000, 5050, 500, '9983')],
    '27', '27',
  );
  assert.equal(t.taxSummary.length, 2);
  const [a, b] = t.taxSummary;
  assert.equal(a.hsnSac, '8471');
  assert.equal(a.taxablePaise, 9999 + 1001);
  assert.equal(b.taxablePaise, 5050);
  assert.equal(t.cgstPaise, a.cgstPaise + b.cgstPaise);
  assert.equal(t.totalTaxPaise, t.taxSummary.reduce((s, r) => s + r.totalTaxPaise, 0));
  assert.equal(t.grandTotalPaise % 100, 0);
  assert.equal(t.grandTotalPaise, t.subtotalPaise + t.totalTaxPaise + t.roundOffPaise);
  assert.ok(Math.abs(t.roundOffPaise) <= 50);
});

test('GSTIN / PAN validation', () => {
  assert.equal(isValidGstin('27AAPFU0939F1ZV'), true);
  assert.equal(isValidGstin('27AAPFU0939F1ZX'), false); // bad checksum
  assert.equal(isValidGstin('99ZZZZZ0000Z1Z1'), false);
  assert.equal(isValidPan('AAPFU0939F'), true);
  assert.equal(isValidPan('1234567890'), false);
});
