import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { agentFehlerMeldung } from "./agentRouter";
import { spaltenAenderungNoetig } from "./migrate";
import { bauePlanRechnungPositionen, type PlanEintragFuerRechnung } from "./lib/planRechnung";

const quelle = (...teile: string[]) => readFileSync(path.join(process.cwd(), ...teile), "utf8");
const agent = quelle("api", "agentRouter.ts");
const compose = quelle("src", "pages", "MailVerfassen.tsx");

const produkt = {
  id: 10,
  name: "Procain 2 %",
  preisNetto: "10.00",
  ustSatz: 19,
  einheit: "Ampulle",
};
const eintrag = (datum: string, menge: string, reihenfolge: number, bemerkung: string | null = null): PlanEintragFuerRechnung => ({
  datum,
  leistungId: 10,
  leistungText: null,
  menge,
  reihenfolge,
  bemerkung,
});
const grunddaten = {
  katalog: new Map([[10, produkt]]),
  planId: 5,
  planTitel: "Infusionswoche",
  vonDatum: "2026-11-23",
  bisDatum: "2026-11-27",
};

describe("v1.33.0 — gebündelte Mail- und Plan-Fixes", () => {
  it("hält die Sende-Fußzeile über dem Editor und den Button eigenständig", () => {
    expect(compose).toContain('className="relative z-50 flex shrink-0 items-center justify-between border-t border-neutral-200 bg-white px-3 py-2"');
    expect(compose).toContain('className="relative min-w-28"');
    expect(compose).toContain("onPointerDown={(e) => e.stopPropagation()}");
    expect(compose).toContain("onClick={(e) => { e.stopPropagation(); senden(); }}");
  });

  it("registriert PATCH und nutzt Queue statt alter Hartlöschung", () => {
    expect(agent.split('app.patch("/mail-entwurf/:id"').length - 1).toBe(1);
    expect(agent).toContain("if (e.geloeschtAm)");
    expect(agent).toContain('if (e.status === "gesendet")');
    expect(agent).toContain('audit("mail_entwurf_korrigiert"');
    expect(agent).toContain('const { sendeEntwurf } = await import("./lib/entwurfQueue")');
    expect(agent).toContain('app.post("/mail-entwurf/:id/wiederherstellen"');
  });

  it("meldet die konkrete Datenbankursache statt nur Failed query", () => {
    const fehler = new Error("Failed query: insert into mail_entwuerfe …") as Error & {
      cause?: { sqlMessage?: string };
    };
    fehler.cause = { sqlMessage: "Data too long for column 'anhaenge' at row 1" };
    expect(agentFehlerMeldung(fehler)).toBe("Datenbankfehler: Data too long for column 'anhaenge' at row 1");
    expect(agentFehlerMeldung(new Error("Fachlicher Fehler"))).toBe("Fachlicher Fehler");
  });

  it("migriert TEXT, lässt das manuell gefixte MEDIUMTEXT aber unangetastet", () => {
    expect(spaltenAenderungNoetig("text", "mediumtext")).toBe(true);
    expect(spaltenAenderungNoetig("mediumtext", "mediumtext")).toBe(false);
    expect(spaltenAenderungNoetig(undefined, "mediumtext")).toBe(false);
    expect(quelle("db", "schema.ts")).toContain('anhaenge: mediumtext("anhaenge")');
    expect(quelle("schema.sql")).toContain("`anhaenge` mediumtext COLLATE utf8mb4_unicode_ci,");
    expect(quelle("api", "migrate.ts")).toContain("ALTER TABLE mail_entwuerfe MODIFY COLUMN anhaenge MEDIUMTEXT NULL");
  });

  it("behält die bisherige Leistungsgruppierung als Default", () => {
    const positionen = bauePlanRechnungPositionen({
      ...grunddaten,
      eintraege: [eintrag("2026-11-23", "1", 1), eintrag("2026-11-24", "2", 1)],
      gruppierung: "leistung",
    });
    expect(positionen).toHaveLength(1);
    expect(positionen[0]).toMatchObject({
      bezeichnung: "Procain 2 %",
      menge: "3",
      einzelpreis: "10.00",
      beschreibung: "Therapieplan Infusionswoche · 2026-11-23–2026-11-27",
    });
  });

  it("erzeugt im Tagesmodus chronologische Einzelpositionen mit Datum und Bemerkung", () => {
    const positionen = bauePlanRechnungPositionen({
      ...grunddaten,
      eintraege: [
        eintrag("2026-11-24", "2", 2, "Ampullen nach Verträglichkeit"),
        eintrag("2026-11-23", "1", 2, "Langsame Infusion"),
        eintrag("2026-11-23", "1", 1),
      ],
      gruppierung: "tag",
    });
    expect(positionen).toHaveLength(3);
    expect(positionen.map((p) => p.position)).toEqual([1, 2, 3]);
    expect(positionen[0].beschreibung).toBe("Montag, 23.11.2026");
    expect(positionen[1].beschreibung).toBe("Montag, 23.11.2026 · Langsame Infusion");
    expect(positionen[2].beschreibung).toBe("Dienstag, 24.11.2026 · Ampullen nach Verträglichkeit");
    expect(positionen.map((p) => p.menge)).toEqual(["1", "1", "2"]);
    expect(agent).toContain('gruppierung !== "leistung" && gruppierung !== "tag"');
  });
});
