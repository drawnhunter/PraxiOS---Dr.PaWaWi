const nfGeld = new Intl.NumberFormat("de-DE", {
  style: "currency",
  currency: "EUR",
});
const nfZahl = new Intl.NumberFormat("de-DE", {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

/** Decimal-String aus der DB → formatierter EUR-Betrag */
export function geld(decimal: string | number | null | undefined): string {
  if (decimal == null) return "–";
  return nfGeld.format(Number(decimal));
}

export function zahl(decimal: string | number | null | undefined): string {
  if (decimal == null) return "–";
  return nfZahl.format(Number(decimal));
}

export function datum(iso: string | null | undefined): string {
  if (!iso) return "–";
  const [j, m, t] = iso.split("-");
  return `${t}.${m}.${j}`;
}

export function mengeFmt(m: string | number): string {
  return new Intl.NumberFormat("de-DE", { maximumFractionDigits: 3 }).format(Number(m));
}

/** Nutzereingabe "1.234,56" → "1234.56" (API-Format) */
export function parseGeldInput(input: string): string {
  const cleaned = input.trim().replace(/\./g, "").replace(",", ".");
  const n = Number(cleaned);
  if (Number.isNaN(n)) return "0";
  return n.toFixed(2);
}

/** Nutzereingabe Menge "1,5" → "1.5" */
export function parseMengeInput(input: string): string {
  const cleaned = input.trim().replace(",", ".");
  const n = Number(cleaned);
  if (Number.isNaN(n)) return "0";
  return String(n);
}

/** YYYY-MM-DD aus Date (lokale Zeitzone) — für Kalender-/Termin-Logik. */
export function datumLokal(d: Date): string {
  const jahr = d.getFullYear();
  const monat = String(d.getMonth() + 1).padStart(2, "0");
  const tag = String(d.getDate()).padStart(2, "0");
  return `${jahr}-${monat}-${tag}`;
}

/** Heute als YYYY-MM-DD in lokaler Zeitzone. */
export function heuteLokal(): string {
  return datumLokal(new Date());
}

/** Datum um n Tage verschieben (lokal), Ergebnis YYYY-MM-DD. */
export function tagePlus(isoDatum: string, tage: number): string {
  const d = new Date(`${isoDatum}T12:00:00`);
  d.setDate(d.getDate() + tage);
  return datumLokal(d);
}

/** UI-Restbetrag inklusive Abschlag und finalisierter Teilgutschriften. */
export function offenerRechnungsbetragUi(rechnung: {
  brutto: string | number;
  bezahltBetrag: string | number;
  abschlagBetrag?: string | number | null;
  creditNotes?: { status: string; brutto: string | number }[];
}): number {
  const gutschriften = (rechnung.creditNotes ?? [])
    .filter((g) => g.status === "finalisiert")
    .reduce((summe, g) => summe + Number(g.brutto), 0);
  return Math.max(
    0,
    Number(rechnung.brutto) - Number(rechnung.bezahltBetrag) - Number(rechnung.abschlagBetrag ?? 0) - gutschriften,
  );
}
