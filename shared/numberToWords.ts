const ONES = [
  '', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten', 'Eleven', 'Twelve',
  'Thirteen', 'Fourteen', 'Fifteen', 'Sixteen', 'Seventeen', 'Eighteen', 'Nineteen',
];
const TENS = ['', '', 'Twenty', 'Thirty', 'Forty', 'Fifty', 'Sixty', 'Seventy', 'Eighty', 'Ninety'];

function below1000(n: number): string {
  const parts: string[] = [];
  if (n >= 100) {
    parts.push(ONES[Math.floor(n / 100)], 'Hundred');
    n %= 100;
  }
  if (n >= 20) {
    parts.push(TENS[Math.floor(n / 10)]);
    n %= 10;
  }
  if (n > 0) parts.push(ONES[n]);
  return parts.join(' ');
}

/** Indian numbering: Crore / Lakh / Thousand / Hundred. Supports up to 99,99,99,99,999 (99 Arab). */
export function integerToIndianWords(n: number): string {
  if (!Number.isSafeInteger(n) || n < 0) throw new RangeError('Expected a non-negative safe integer');
  if (n === 0) return 'Zero';
  const units: [number, string][] = [
    [10_000_000, 'Crore'],
    [100_000, 'Lakh'],
    [1_000, 'Thousand'],
  ];
  const parts: string[] = [];
  let rest = n;
  for (const [size, name] of units) {
    const count = Math.floor(rest / size);
    if (count > 0) {
      // Crore part itself may exceed 99 (e.g. 100 crore) -> recurse.
      parts.push((size === 10_000_000 ? integerToIndianWords(count) : below1000(count)) + ' ' + name);
      rest %= size;
    }
  }
  if (rest > 0) parts.push(below1000(rest));
  return parts.join(' ');
}

/**
 * 12154000 paise -> "One Lakh Twenty One Thousand Five Hundred Forty Rupees"
 * 12154050 paise -> "... Forty Rupees and Fifty Paise"
 */
export function amountInWords(paise: number, opts: { only?: boolean } = {}): string {
  if (!Number.isSafeInteger(paise) || paise < 0) throw new RangeError('Expected non-negative integer paise');
  const rupees = Math.floor(paise / 100);
  const ps = paise % 100;
  let out = `${integerToIndianWords(rupees)} ${rupees === 1 ? 'Rupee' : 'Rupees'}`;
  if (ps > 0) out += ` and ${integerToIndianWords(ps)} Paise`;
  return opts.only ? `${out} Only` : out;
}
