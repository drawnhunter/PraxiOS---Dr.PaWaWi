import { getDb } from "./connection";
import { numberSequences } from "@db/schema";
import { eq, and } from "drizzle-orm";

export {
  computeTotals,
  centToDecimal,
  type TotalsInput,
  type Totals,
} from "@contracts/invoicing";

// ── Nummernkreise (GoBD: lückenlos, atomar, nur aufsteigend) ───────────────

/** Vergibt die nächste Nummer atomar. Muss in einer Transaktion laufen. */
export async function nextNumber(
  tx: Pick<Parameters<Parameters<ReturnType<typeof getDb>["transaction"]>[0]>[0], "select" | "insert" | "update">,
  typ: string,
  jahr: number,
): Promise<number> {
  // Zeile sicherstellen (Startwert ggf. aus bestehender Sequence)
  await tx
    .insert(numberSequences)
    .values({ typ, jahr, letzteNummer: 0 })
    .onDuplicateKeyUpdate({ set: { typ } });

  const [row] = await tx
    .select()
    .from(numberSequences)
    .where(and(eq(numberSequences.typ, typ), eq(numberSequences.jahr, jahr)))
    .for("update");

  const naechste = row.letzteNummer + 1;
  await tx
    .update(numberSequences)
    .set({ letzteNummer: naechste })
    .where(eq(numberSequences.id, row.id));
  return naechste;
}

// Rechnungsnummern (1.20.2): Präfix konfigurierbar (Einstellungen → Praxis).
// Format: „<PRÄFIX> NN JJJJ" — früher war „RK" (Dr.ReWaWi-Erbe) hart codiert.
export function formatInvoiceNumber(jahr: number, n: number, prefix: string): string {
  const p = (prefix || "R").trim() || "R";
  return `${p} ${String(n).padStart(2, "0")} ${jahr}`;
}

/** Lädt den konfigurierten Rechnungs-Präfix (Fallback „R"). */
export async function ladeRechnungsPrefix(): Promise<string> {
  const { companySettings } = await import("@db/schema");
  const s = await getDb().query.companySettings.findFirst({
    where: eq(companySettings.id, 1),
    columns: { rechnungsPrefix: true },
  });
  return s?.rechnungsPrefix?.trim() || "R";
}

export function formatCreditNoteNumber(n: number): string {
  return `ST/${String(n).padStart(4, "0")}`;
}

/** Summe finalisierter Gutschriften je Ausgangsrechnung (EUR). */
export async function ladeGutschriftSummen(): Promise<Map<number, number>> {
  const { creditNotes } = await import("@db/schema");
  const rows = await getDb()
    .select({ invoiceId: creditNotes.invoiceId, brutto: creditNotes.brutto })
    .from(creditNotes)
    .where(eq(creditNotes.status, "finalisiert"));
  const karte = new Map<number, number>();
  for (const g of rows) karte.set(g.invoiceId, (karte.get(g.invoiceId) ?? 0) + Number(g.brutto));
  return karte;
}

/** Offener Rest nach Zahlungen UND finalisierten Teilgutschriften. */
export function offenerRechnungsbetrag(
  rechnung: { id: number; brutto: string | number; bezahltBetrag: string | number },
  gutschriften: ReadonlyMap<number, number>,
): number {
  return Math.max(0, Number(rechnung.brutto) - Number(rechnung.bezahltBetrag) - (gutschriften.get(rechnung.id) ?? 0));
}
