// All money is integer PAISE (1 rupee = 100 paise). Never use floats for amounts.

/** Round-half-up integer division for non-negative numerator/denominator (BigInt-safe). */
export function divRound(numerator: bigint, denominator: bigint): bigint {
  if (denominator <= 0n) throw new RangeError('denominator must be positive');
  const neg = numerator < 0n;
  const n = neg ? -numerator : numerator;
  const q = (2n * n + denominator) / (2n * denominator);
  return neg ? -q : q;
}

/** qty is stored in thousandths (qty_milli), rate in paise => amount in paise. */
export function lineAmountPaise(qtyMilli: number, ratePaise: number): number {
  return Number(divRound(BigInt(qtyMilli) * BigInt(ratePaise), 1000n));
}

/** Convert a decimal quantity (max 3 dp) to thousandths. */
export function qtyToMilli(qty: number): number {
  const milli = Math.round(qty * 1000);
  if (Math.abs(qty * 1000 - milli) > 1e-6) throw new RangeError('Quantity supports at most 3 decimal places');
  return milli;
}

/** 10300000 -> "1,03,000.00" (Indian digit grouping). */
export function formatINR(paise: number, opts: { symbol?: boolean; decimals?: boolean } = {}): string {
  const { symbol = false, decimals = true } = opts;
  const neg = paise < 0;
  const abs = BigInt(Math.abs(paise));
  const rupees = (abs / 100n).toString();
  const frac = (abs % 100n).toString().padStart(2, '0');
  let grouped: string;
  if (rupees.length <= 3) grouped = rupees;
  else grouped = rupees.slice(0, -3).replace(/\B(?=(\d{2})+(?!\d))/g, ',') + ',' + rupees.slice(-3);
  return `${neg ? '-' : ''}${symbol ? '₹' : ''}${grouped}${decimals ? '.' + frac : ''}`;
}

/** "1234.50" / 1234.5 -> 123450. Rejects more than 2 decimals. */
export function rupeesToPaise(value: string | number): number {
  const s = String(value).trim();
  if (!/^-?\d+(\.\d{1,2})?$/.test(s)) throw new RangeError(`Invalid rupee amount: ${s}`);
  const [r, f = ''] = s.split('.');
  const sign = r.startsWith('-') ? -1 : 1;
  return sign * (Math.abs(Number(r)) * 100 + Number(f.padEnd(2, '0')));
}
