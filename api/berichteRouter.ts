// ── Berichtszentrale (tRPC): Katalog, Bericht als JSON, Bericht als PDF ────
import { z } from "zod";
import { createRouter, istSteuerberater, rechtQueryEines } from "./middleware";
import { BERICHT_KATALOG, baueBericht, type BerichtParams } from "./lib/berichte";
import { getDb } from "./queries/connection";
import { maskiereKundentext } from "./lib/pseudonym";
import { computeTotals } from "@contracts/invoicing";

async function baueRollenBericht(
  id: string,
  params: BerichtParams,
  ctx: { user: { gruppeId: number | null } },
) {
  const bericht = await baueBericht(id, params);
  if (!(await istSteuerberater(ctx))) return bericht;
  const kunden = await getDb().query.customers.findMany();
  bericht.zeilen = bericht.zeilen.map((zeile) => ({
    ...zeile,
    zellen: zeile.zellen.map((wert) =>
      typeof wert === "string" ? maskiereKundentext(wert, kunden) : wert
    ),
  }));
  return bericht;
}

const params = z.object({
  von: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  bis: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  kontoId: z.number().optional(),
  satz: z.number().min(1).max(60).optional(),
});

export const berichteRouter = createRouter({
  katalog: rechtQueryEines(["abrechnung", "kanzlei", "steuerberater"]).query(() => BERICHT_KATALOG),

  bericht: rechtQueryEines(["abrechnung", "kanzlei", "steuerberater"])
    .input(params.extend({ id: z.string() }))
    .query(async ({ input, ctx }) => {
      const { id, ...p } = input;
      return baueRollenBericht(id, p, ctx);
    }),

  pdf: rechtQueryEines(["abrechnung", "kanzlei", "steuerberater"])
    .input(params.extend({ id: z.string() }))
    .query(async ({ input, ctx }) => {
      const { id, ...p } = input;
      const bericht = await baueRollenBericht(id, p, ctx);
      const { renderBerichtPdf } = await import("./lib/berichtPdf");
      const pdf = await renderBerichtPdf(bericht);
      const datei = `${bericht.id}_${bericht.zeitraum.von}_${bericht.zeitraum.bis}.pdf`.replaceAll("—", "-");
      return { dateiname: datei, base64: pdf.toString("base64") };
    }),

  /**
   * Kontierungsübersicht für die Kanzlei: welche SKR-Konten werden im
   * Zeitraum tatsächlich verwendet und mit welchen Summen? Einnahmen aus
   * finalisierten Rechnungen (Erlöskonten nach USt-Satz, ohne Proforma),
   * Ausgaben aus Eingangsrechnungen (konto-Feld der Belege).
   */
  kontierungen: rechtQueryEines(["abrechnung", "kanzlei", "steuerberater"])
    .input(z.object({
      von: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      bis: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    }))
    .query(async ({ input }) => {
      const db = getDb();
      const { invoices, creditNotes, incomingInvoices, companySettings } = await import("@db/schema");
      const { and, eq, gte, lte, ne } = await import("drizzle-orm");

      const settings = await db.query.companySettings.findFirst({ where: eq(companySettings.id, 1) });
      const rahmen = settings?.datevKontenrahmen ?? "SKR03";
      const erloes = {
        19: settings?.erloeskonto19 ?? "8400",
        7: settings?.erloeskonto7 ?? "8300",
        0: settings?.erloeskonto0 ?? "8120",
      } as Record<number, string>;

      const zeilen: { konto: string; typ: "einnahme" | "ausgabe"; anzahl: number; netto: number; ust: number; brutto: number }[] = [];
      const schluessel = new Map<string, (typeof zeilen)[number]>();
      const add = (konto: string | null, typ: "einnahme" | "ausgabe", netto: number, ust: number, brutto: number) => {
        const k = `${typ}|${konto ?? "(ohne Kontierung)"}`;
        if (!schluessel.has(k)) schluessel.set(k, { konto: konto ?? "(ohne Kontierung)", typ, anzahl: 0, netto: 0, ust: 0, brutto: 0 });
        const z = schluessel.get(k)!;
        z.anzahl += 1;
        z.netto = Math.round((z.netto + netto) * 100) / 100;
        z.ust = Math.round((z.ust + ust) * 100) / 100;
        z.brutto = Math.round((z.brutto + brutto) * 100) / 100;
      };

      // Einnahmen: derselbe Cent-Rechenkern wie Rechnung/DATEV — inklusive
      // Positions- und Hauptrabatten sowie gerundeter USt je Steuersatz.
      const ausgaenge = await db.query.invoices.findMany({
        where: and(eq(invoices.status, "finalisiert"), ne(invoices.typ, "proforma"), gte(invoices.rechnungsdatum, input.von), lte(invoices.rechnungsdatum, input.bis)),
        with: { items: true },
      });
      for (const rechnung of ausgaenge) {
        const totals = computeTotals(
          rechnung.items.map((it) => ({
            menge: it.menge,
            einzelpreis: it.einzelpreis,
            ustSatz: it.ustSatz,
            rabattArt: (it.rabattArt as "prozent" | "festwert" | null) ?? null,
            rabattWert: it.rabattWert,
          })),
          rechnung.hauptrabattArt && rechnung.hauptrabattWert !== null
            ? { art: rechnung.hauptrabattArt as "prozent" | "festwert", wert: Number(rechnung.hauptrabattWert) }
            : null,
          rechnung.rabattAddieren ?? false,
        );
        for (const u of totals.ustProSatz) {
          add(
            erloes[u.satz] ?? erloes[19],
            "einnahme",
            u.basisCent / 100,
            u.betragCent / 100,
            (u.basisCent + u.betragCent) / 100,
          );
        }
      }

      // Finalisierte Gutschriften mindern dieselben Erlöskonten. Ihre Positionen
      // enthalten bereits die zu stornierenden Beträge (keine Rabattfelder).
      const gutschriften = await db.query.creditNotes.findMany({
        where: and(eq(creditNotes.status, "finalisiert"), gte(creditNotes.datum, input.von), lte(creditNotes.datum, input.bis)),
        with: { items: true },
      });
      for (const gutschrift of gutschriften) {
        const totals = computeTotals(gutschrift.items.map((it) => ({
          menge: it.menge,
          einzelpreis: it.einzelpreis,
          ustSatz: it.ustSatz,
        })));
        for (const u of totals.ustProSatz) {
          add(
            erloes[u.satz] ?? erloes[19],
            "einnahme",
            -u.basisCent / 100,
            -u.betragCent / 100,
            -(u.basisCent + u.betragCent) / 100,
          );
        }
      }

      // Ausgaben: Eingangsrechnungen nach konto-Feld gruppiert
      const eingaenge = await db
        .select()
        .from(incomingInvoices)
        .where(and(gte(incomingInvoices.rechnungsdatum, input.von), lte(incomingInvoices.rechnungsdatum, input.bis)));
      for (const e of eingaenge) {
        add(e.konto, "ausgabe", Number(e.netto), Number(e.ust), Number(e.brutto));
      }

      return {
        kontenrahmen: rahmen,
        von: input.von,
        bis: input.bis,
        zeilen: zeilen.sort((a, b) => a.typ === b.typ ? a.konto.localeCompare(b.konto) : a.typ === "einnahme" ? -1 : 1),
      };
    }),

  /** Konten für die Kontenblatt-Auswahl. */
  konten: rechtQueryEines(["abrechnung", "kanzlei", "steuerberater"]).query(async () => {
    const { bankAccounts } = await import("@db/schema");
    const rows = await getDb().select().from(bankAccounts);
    return rows.map((k) => ({ id: k.id, bezeichnung: k.bezeichnung, iban: k.iban }));
  }),
});
