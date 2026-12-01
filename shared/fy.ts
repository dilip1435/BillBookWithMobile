// Indian financial year: 1 April – 31 March, labelled "2025-26".

export function fyOf(isoDate: string): string {
  const [y, m] = isoDate.split('-').map(Number);
  const start = m >= 4 ? y : y - 1;
  return fyLabel(start);
}

export const fyLabel = (startYear: number): string => `${startYear}-${String((startYear + 1) % 100).padStart(2, '0')}`;

export function isValidFy(fy: string): boolean {
  const m = /^(\d{4})-(\d{2})$/.exec(fy);
  return !!m && Number(m[2]) === (Number(m[1]) + 1) % 100;
}

export function fyRange(fy: string): { from: string; to: string } {
  if (!isValidFy(fy)) throw new RangeError(`Invalid financial year: ${fy}`);
  const start = Number(fy.slice(0, 4));
  return { from: `${start}-04-01`, to: `${start + 1}-03-31` };
}

/** The 12 "YYYY-MM" keys of a financial year, April first. */
export function fyMonths(fy: string): string[] {
  const start = Number(fy.slice(0, 4));
  return Array.from({ length: 12 }, (_, i) => {
    const m = ((i + 3) % 12) + 1;
    return `${m >= 4 ? start : start + 1}-${String(m).padStart(2, '0')}`;
  });
}
