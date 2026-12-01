import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { kanzleiPfadErlaubt } from "./middleware";

const middleware = readFileSync(path.join(process.cwd(), "api", "middleware.ts"), "utf8");

describe("Kanzlei- und Steuerberater-Allowlist", () => {
  it("schließt Patienten-/Praxisdaten aus", () => {
    expect(middleware).toContain('const KANZLEI_ERLAUBT');
    expect(middleware).not.toContain('"customers.list"');
    expect(middleware).not.toContain('"customers.get"');
    expect(middleware).toContain('"klaerungen."');
    expect(middleware).toContain('"invoices.list"');
    expect(middleware).toContain('"berichte.katalog"');
  });

  it("entfernt Belegdokumente für Steuerberater", () => {
    expect(kanzleiPfadErlaubt("einrechnung.list", ["kanzlei"])).toBe(true);
    expect(kanzleiPfadErlaubt("einrechnung.list", ["steuerberater"])).toBe(false);
    expect(kanzleiPfadErlaubt("einrechnung.datei", ["steuerberater"])).toBe(false);
  });

  it("protokolliert zugelassene Kanzlei-Zugriffe in kanzlei_log", () => {
    expect(middleware).toContain(".insert(kanzleiLog)");
  });

  it("lässt Gutschriften nur lesen und blockiert Mutationen für beide Rollen", () => {
    for (const rechte of [["kanzlei"], ["steuerberater"]]) {
      expect(kanzleiPfadErlaubt("creditNotes.list", rechte)).toBe(true);
      expect(kanzleiPfadErlaubt("creditNotes.get", rechte)).toBe(true);
      expect(kanzleiPfadErlaubt("creditNotes.updateDraft", rechte)).toBe(false);
      expect(kanzleiPfadErlaubt("creditNotes.finalize", rechte)).toBe(false);
      expect(kanzleiPfadErlaubt("creditNotes.delete", rechte)).toBe(false);
    }
  });

  it("entfernt Mail-Log und Bankzuordnung nur für Steuerberater", () => {
    expect(kanzleiPfadErlaubt("invoices.aktivitaeten", ["kanzlei"])).toBe(true);
    expect(kanzleiPfadErlaubt("invoices.aktivitaeten", ["steuerberater"])).toBe(false);
    expect(kanzleiPfadErlaubt("bankTrans.offeneZiele", ["kanzlei"])).toBe(true);
    expect(kanzleiPfadErlaubt("bankTrans.offeneZiele", ["steuerberater"])).toBe(false);
  });
});
