import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { chunkAbsaetze, erkenneSprache, htmlZuLesetext } from "./uebersetzen";

describe("Mail-Übersetzung (#241/#242)", () => {
  it("zerlegt lange Absätze in Blöcke bis 1200 Zeichen", () => {
    const chunks = chunkAbsaetze("a".repeat(5000), 1200);
    expect(chunks).toHaveLength(5);
    expect(chunks.every((c) => c.length <= 1200)).toBe(true);
    expect(chunks.every((c) => c.length > 0)).toBe(true);
  });

  it("bündelt kurze Absätze ohne leere Blöcke", () => {
    const chunks = chunkAbsaetze("Erster Absatz\n\nZweiter\n\n\n\nDritter", 20);
    expect(chunks).toEqual(["Erster Absatz", "Zweiter\n\nDritter"]);
  });

  it("übergroße Einzelabsätze werden hart geteilt", () => {
    const chunks = chunkAbsaetze("x".repeat(1201), 1200);
    expect(chunks).toEqual(["x".repeat(1200), "x"]);
  });

  it("Plain-Text behält Absatzstruktur und Sprachheuristik", () => {
    expect(htmlZuLesetext("<p>Hallo<br>Welt</p><p>Absatz zwei</p>")).toBe("Hallo\nWelt\nAbsatz zwei");
    expect(erkenneSprache("Hello this is your invoice and thanks for your time")).toBe("en");
    expect(erkenneSprache("Sehr geehrte Damen und Herren, vielen Dank für Ihre Mühe")).toBe("de");
  });

  it("legt translation_cache auch auf Bestandsdatenbanken an", () => {
    const migrate = readFileSync(path.join(process.cwd(), "api", "migrate.ts"), "utf8");
    const schema = readFileSync(path.join(process.cwd(), "schema.sql"), "utf8");
    expect(migrate).toContain('tabelle: "translation_cache"');
    expect(migrate).toContain("CREATE TABLE IF NOT EXISTS translation_cache");
    expect(schema).toContain("CREATE TABLE `translation_cache`");
  });
});
