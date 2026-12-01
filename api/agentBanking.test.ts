import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const router = readFileSync(path.join(process.cwd(), "api", "agentRouter.ts"), "utf8");

/** Zählt exakte Routen-Registrierungen, z. B. app.post("/beleg", … */
function anzahl(reg: string): number {
  return router.split(reg).length - 1;
}

describe("Agent-Banking/Beleg-Endpunkte (ReWaWi-Sync v1.22.6)", () => {
  it("(a) Kategorien + Regeln: alle Routen registriert", () => {
    expect(anzahl('app.get("/kategorien"')).toBe(1);
    expect(anzahl('app.post("/kategorien"')).toBe(1);
    expect(anzahl('app.patch("/kategorien/:id"')).toBe(1);
    expect(anzahl('app.delete("/kategorien/:id"')).toBe(1);
    // ReWaWi-Aliase (singular) per Doppel-Registrierung
    expect(anzahl('app.post("/kategorie"')).toBe(1);
    expect(anzahl('app.patch("/kategorie/:id"')).toBe(1);
    expect(anzahl('app.delete("/kategorie/:id"')).toBe(1);
    expect(anzahl('app.get("/kategorie-regeln"')).toBe(1);
    expect(anzahl('app.post("/kategorie-regeln"')).toBe(1);
    expect(anzahl('app.delete("/kategorie-regeln/:id"')).toBe(1);
    expect(anzahl('app.post("/kategorie-regel"')).toBe(1);
    expect(anzahl('app.delete("/kategorie-regel/:id"')).toBe(1);
    expect(anzahl('app.post("/bankbuchung/:id/kategorie"')).toBe(1);
    expect(anzahl('app.post("/bankbuchungen/kategorisieren"')).toBe(1);
    expect(anzahl('app.post("/bankbuchungen/auto-kategorisieren"')).toBe(1);
  });

  it("(a) Regel-Engine nutzt produktive Helfer aus bankTransaktionenRouter", () => {
    expect(router).toContain("zuordneKategorieIntern");
    expect(router).toContain("wendeBankRegelnAn");
    expect(router).toContain("zuordneIntern");
  });

  it("(b) Belege: alle Routen inkl. Eingangsrechnung-Aliase registriert", () => {
    expect(anzahl('app.get("/belege"')).toBe(1);
    expect(anzahl('app.get("/eingangsrechnungen"')).toBe(1);
    expect(anzahl('app.post("/beleg"')).toBe(1);
    expect(anzahl('app.post("/eingangsrechnung"')).toBe(1);
    expect(anzahl('app.post("/belege/bulk"')).toBe(1);
    expect(anzahl('app.post("/beleg/extrahieren"')).toBe(1);
    expect(anzahl('app.patch("/beleg/:id"')).toBe(1);
    expect(anzahl('app.delete("/beleg/:id"')).toBe(1);
    expect(anzahl('app.get("/beleg/:id/datei"')).toBe(1);
    expect(anzahl('app.get("/beleg/:id/text"')).toBe(1);
    expect(anzahl('app.post("/beleg/:id/upload"')).toBe(1);
    expect(anzahl('app.post("/beleg/:id/zahlung"')).toBe(1);
    expect(anzahl('app.post("/beleg/:id/freigabe"')).toBe(1);
  });

  it("(b) Belege: GoBD-Guards und Duplikat-Schutz vorhanden", () => {
    // Löschen nur unbezahlter Belege
    expect(router).toContain("Löschen wäre GoBD-brüchig");
    // Freigabe-Sperre für Betrags-/Stammänderungen
    expect(router).toContain("GoBD-gesperrt");
    // Bulk-Löschung prüft bezahlt + freigegeben
    expect(router).toContain('aktion !== "loeschen"');
    // Duplikat-Schutz über lib/einrechnung (statt unlesbarem Unique-Fehler)
    expect(router).toContain("duplikatEingangsrechnung");
    // Extraktion liefert nie 500
    expect(router).toContain("Extraktion fehlgeschlagen");
  });

  it("(c) Bank: Import/Löschen/Status/Split registriert", () => {
    expect(anzahl('app.post("/bankimport"')).toBe(1);
    expect(anzahl('app.post("/bankbuchungen/import"')).toBe(1);
    expect(anzahl('app.post("/bankbuchungen/loeschen"')).toBe(1);
    expect(anzahl('app.put("/bankbuchung/:id"')).toBe(1);
    expect(anzahl('app.delete("/bankbuchung/:id"')).toBe(1);
    expect(anzahl('app.post("/bankbuchung/:id/status"')).toBe(1);
    expect(anzahl('app.post("/bankbuchung/:id/split"')).toBe(1);
    expect(anzahl('app.get("/bankimporte"')).toBe(1);
    expect(anzahl('app.delete("/bankimport/:id"')).toBe(1);
  });

  it("(c) Bank: GoBD-Guards für verbuchte Buchungen und Importe", () => {
    expect(router).toContain("Zugeordnete/verbuchte Buchungen bleiben unangetastet");
    expect(router).toContain("Aus diesem Import sind bereits Zahlungen verbucht");
    // Split muss die Summe exakt decken
    expect(router).toContain("Teile müssen die Summe exakt decken");
    // Import-Pipeline aus dem produktiven tRPC-Router wiederverwendet
    expect(router).toContain("persistiereUndMatche");
    expect(router).toContain("liesSumUpKontoauszug");
  });

  it("(d) Berichte/Steuer/Kanzlei: alle Routen registriert", () => {
    expect(anzahl('app.get("/berichte/katalog"')).toBe(1);
    expect(anzahl('app.get("/berichte/:id"')).toBe(1);
    expect(anzahl('app.get("/ustva"')).toBe(1);
    expect(anzahl('app.get("/statistik/ausgaben"')).toBe(1);
    expect(anzahl('app.post("/datev-export"')).toBe(1);
    expect(anzahl('app.get("/export/datev"')).toBe(1);
    expect(anzahl('app.post("/stb-paket"')).toBe(1);
    expect(anzahl('app.get("/klaerungen"')).toBe(1);
  });

  it("(d) UStVA filtert Proforma-Belege heraus", () => {
    expect(router).toContain('ne(invoices.typ, "proforma")');
  });

  it("(d) DATEV und StB-Paket nutzen die produktiven gemeinsamen Builder", () => {
    expect(router).toContain("baueDatevStapel");
    expect(router).toContain("baueStbPaketBestandteile");
  });

  it("(e) Zahlungen/Stammdaten: alle Routen registriert", () => {
    expect(anzahl('app.get("/rechnung/:id/zahlungen"')).toBe(1);
    expect(anzahl('app.patch("/rechnung/:id/zahlungsstand"')).toBe(1);
    expect(anzahl('app.patch("/rechnung-entwurf/:id"')).toBe(1);
    expect(anzahl('app.get("/gutschriften"')).toBe(1);
    expect(anzahl('app.get("/unternehmen"')).toBe(1);
    expect(anzahl('app.post("/unternehmen"')).toBe(1);
    expect(anzahl('app.get("/posteingang"')).toBe(1);
    expect(anzahl('app.post("/posteingang/:id/status"')).toBe(1);
  });

  it("bestehende PaWaWi-Routen wurden nicht doppelt registriert", () => {
    // Diese Aliase existierten bereits vor dem Sync und dürfen einmalig bleiben
    expect(anzahl('app.post("/rechnung/:id/zahlung"')).toBe(1);
    expect(anzahl('app.post("/rechnung/:id/gutschrift"')).toBe(1);
    expect(anzahl('app.post("/rechnung/:id/stornieren"')).toBe(1);
    expect(anzahl('app.post("/rechnung/:id/finalisieren"')).toBe(1);
    expect(anzahl('app.get("/bankbuchungen"')).toBe(1);
  });

  it("ReWaWi-Termine/Nachweis wurden NICHT portiert", () => {
    // GET /termine existierte in PaWaWi bereits vor dem Sync — bleibt einmalig.
    expect(anzahl('app.get("/termine"')).toBe(1);
    // …aber die ReWaWi-Termin-Schreibwege/Vorschläge wurden NICHT übernommen
    expect(anzahl('app.post("/termin"')).toBe(0);
    expect(router).not.toContain('"/termine/vorschlaege"');
    expect(router).not.toContain('app.patch("/termin/:id"');
    expect(router).not.toContain('app.get("/nachweis"');
    expect(router).not.toContain('app.post("/nachweis"');
  });
  it("Schreib-Endpunkte auditieren und lesen Bodies über bodyLesen", () => {
    for (const aktion of [
      "kategorie_angelegt", "kategorie_geaendert", "kategorie_geloescht",
      "buchung_kategorisiert", "auto_kategorisieren", "beleg_angelegt",
      "beleg_upload", "beleg_zahlung", "beleg_korrigiert", "beleg_geloescht",
      "belege_bulk_geloescht", "beleg_freigabe", "buchung_geloescht",
      "buchungen_geloescht", "buchung_status", "buchung_bearbeitet",
      "buchung_gesplittet", "import_geloescht", "bankimport_csv",
      "bankimport_pdf", "datev_export", "stb_paket",
      "rechnung_zahlungsstand_korrigiert", "entwurf_korrigiert",
      "unternehmen_aktualisiert", "posteingang_status",
    ]) {
      expect(router).toContain(`audit("${aktion}"`);
    }
  });
});
