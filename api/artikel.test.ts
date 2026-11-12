import { describe, expect, it } from "vitest";
import { artikelNamenVarianten, findeArtikelNachName } from "@contracts/artikel";

const katalog = [
  { id: 1, name: "Ringer-Lösung 250 ml", importNamen: "250 ml Ringer\nRinger 250ml" },
  { id: 2, name: "NaCl 0,9 % 500 ml", importNamen: "Kochsalzlösung 500 ml" },
];

describe("Artikel-Erkennung und Alias-Matching", () => {
  it("erkennt Haupt- und Aliasnamen unabhängig von Schreibweise", () => {
    expect(findeArtikelNachName(katalog, "ringer lösung 250 ml")?.id).toBe(1);
    expect(findeArtikelNachName(katalog, "250 ml Ringer")?.id).toBe(1);
    expect(findeArtikelNachName(katalog, "Ringer   250ml")?.id).toBe(1);
    expect(findeArtikelNachName(katalog, "Kochsalzlösung 500 ml")?.id).toBe(2);
  });

  it("foldet Umlaute und Satzzeichen, erzeugt aber keine Fantasietreffer", () => {
    expect(findeArtikelNachName(katalog, "RINGER-LÖSUNG 250 ML")?.id).toBe(1);
    expect(findeArtikelNachName(katalog, "Ringer-Lösung 500 ml")).toBeUndefined();
    expect(findeArtikelNachName(katalog, "Ringer")).toBeUndefined();
    expect(findeArtikelNachName(katalog, "")).toBeUndefined();
  });

  it("liefert Hauptname und getrimmte Aliase", () => {
    expect(artikelNamenVarianten(katalog[0])).toEqual([
      "Ringer-Lösung 250 ml",
      "250 ml Ringer",
      "Ringer 250ml",
    ]);
  });
});
