import { divRound, lineAmountPaise } from './money.ts';

export interface GstLineInput {
  qtyMilli: number;
  ratePaise: number;
  gstRateBp: number; // GST rate in basis points: 18% = 1800, 0.25% = 25
  hsnSac: string;
}

export interface GstLine extends GstLineInput {
  amountPaise: number;
}

export interface TaxSummaryRow {
  hsnSac: string;
  gstRateBp: number;
  taxablePaise: number;
  cgstPaise: number;
  sgstPaise: number;
  igstPaise: number;
  totalTaxPaise: number;
}

export interface DocumentTotals {
  isInterState: boolean;
  lines: GstLine[];
  taxSummary: TaxSummaryRow[];
  subtotalPaise: number;
  cgstPaise: number;
  sgstPaise: number;
  igstPaise: number;
  totalTaxPaise: number;
  roundOffPaise: number;
  grandTotalPaise: number;
}

export const MAX_DOCUMENT_PAISE = 1e15; // keeps every sum inside Number.MAX_SAFE_INTEGER (9.007e15)

export const isInterState = (sellerStateCode: string, placeOfSupplyStateCode: string): boolean =>
  sellerStateCode !== placeOfSupplyStateCode;

/**
 * Tax is computed per (HSN, rate) group on the summed taxable value — the way GST returns
 * aggregate — so the HSN table, the CGST/SGST rows and the grand total always reconcile to the paisa.
 * Intra-state: CGST = SGST = taxable × rate / 2 (each rounded half-up). Inter-state: IGST = taxable × rate.
 * The grand total is rounded to the nearest rupee; the difference is exposed as roundOffPaise.
 */
export function computeTotals(
  items: GstLineInput[],
  sellerStateCode: string,
  placeOfSupplyStateCode: string,
): DocumentTotals {
  const inter = isInterState(sellerStateCode, placeOfSupplyStateCode);
  const lines: GstLine[] = items.map((it) => ({ ...it, amountPaise: lineAmountPaise(it.qtyMilli, it.ratePaise) }));

  const groups = new Map<string, { hsnSac: string; gstRateBp: number; taxable: number }>();
  for (const l of lines) {
    const key = `${l.hsnSac}|${l.gstRateBp}`;
    const g = groups.get(key) ?? { hsnSac: l.hsnSac, gstRateBp: l.gstRateBp, taxable: 0 };
    g.taxable += l.amountPaise;
    groups.set(key, g);
  }

  const taxSummary: TaxSummaryRow[] = [...groups.values()]
    .sort((a, b) => a.hsnSac.localeCompare(b.hsnSac) || a.gstRateBp - b.gstRateBp)
    .map((g) => {
      const base = BigInt(g.taxable) * BigInt(g.gstRateBp);
      if (inter) {
        const igst = Number(divRound(base, 10_000n));
        return { hsnSac: g.hsnSac, gstRateBp: g.gstRateBp, taxablePaise: g.taxable, cgstPaise: 0, sgstPaise: 0, igstPaise: igst, totalTaxPaise: igst };
      }
      const half = Number(divRound(base, 20_000n));
      return { hsnSac: g.hsnSac, gstRateBp: g.gstRateBp, taxablePaise: g.taxable, cgstPaise: half, sgstPaise: half, igstPaise: 0, totalTaxPaise: half * 2 };
    });

  const sum = (f: (r: TaxSummaryRow) => number) => taxSummary.reduce((a, r) => a + f(r), 0);
  const subtotalPaise = lines.reduce((a, l) => a + l.amountPaise, 0);
  const cgstPaise = sum((r) => r.cgstPaise);
  const sgstPaise = sum((r) => r.sgstPaise);
  const igstPaise = sum((r) => r.igstPaise);
  const totalTaxPaise = cgstPaise + sgstPaise + igstPaise;
  const exact = subtotalPaise + totalTaxPaise;
  if (exact > MAX_DOCUMENT_PAISE) throw new RangeError('Document total exceeds the supported maximum');
  const grandTotalPaise = Number(divRound(BigInt(exact), 100n)) * 100;

  return {
    isInterState: inter, lines, taxSummary, subtotalPaise, cgstPaise, sgstPaise, igstPaise, totalTaxPaise,
    roundOffPaise: grandTotalPaise - exact, grandTotalPaise,
  };
}
