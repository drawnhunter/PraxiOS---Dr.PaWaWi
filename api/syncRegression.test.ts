import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { computeTotals } from "@contracts/invoicing";
import { uidAusMoveErgebnis } from "./lib/mailVerschieben";
import { maskiereKundenSnapshot, maskiereKundentext, pseudonymFuerKunde } from "./lib/pseudonym";
import { erzeugeBuchungsstapel } from "./datev";
import { offenerRechnungsbetrag } from "./queries/invoicing";
import { settingsFuerRolle } from "./settingsRouter";
import { offenerRechnungsbetragUi } from "../src/lib/format";

const quelldatei = (...teile: string[]) => readFileSync(path.join(process.cwd(), ...teile), "utf8");
const imap = quelldatei("api", "imapDienst.ts");
const mailVersand = quelldatei("api", "lib", "mailVersand.ts");
const queue = quelldatei("api", "lib", "entwurfQueue.ts");
const mailRouter = quelldatei("api", "mailPostfachRouter.ts");
const exportRouter = quelldatei("api", "exportRouter.ts");
const berichteRouter = quelldatei("api", "berichteRouter.ts");
const migration = quelldatei("api", "migrate.ts");

// Diese Tests sichern die Befunde der unabhängigen v1.32.0-Review ab.
describe("v1.32.0 Sync-Regressionen", () => {
  it("übernimmt ausschließlich gültige Ziel-UIDs aus dem IMAP-Move", () => {
    expect(uidAusMoveErgebnis({ uidMap: new Map([[41, 907]]) }, 41)).toBe(907);
    expect(uidAusMoveErgebnis({ uidMap: new Map([[41, 907]]) }, 42)).toBeNull();
    expect(uidAusMoveErgebnis(false, 41)).toBeNull();
    expect(uidAusMoveErgebnis({ uidMap: new Map([[41, 0]]) }, 41)).toBeNull();
  });

  it("sucht fehlende Ziel-UIDs per Message-ID und nutzt den Verschiebezeitpunkt", () => {
    expect(imap).toContain("ermittleZielUid");
    expect(imap).toContain('header: { "message-id": messageId }');
    expect(imap).toContain("geloeschtAm: verschobenAm");
    expect(imap).toContain("lt(mailMails.geloeschtAm, schwelle)");
    expect(imap).not.toContain("lt(mailMails.createdAt, schwelle)");
  });

  it("verwendet bei Ordneraktionen nur exakte Servernamen", () => {
    expect(imap).toContain("eq(mailMails.ordner, echt)");
    expect(imap).not.toContain("like(mailMails.ordner, `${alt.trim()}%`)");
    expect(imap).not.toContain("like(mailMails.ordner, `${name.trim()}%`)");
  });

  it("archiviert Gesendet-Anhänge als Referenz statt als Base64 im TEXT-Feld", () => {
    expect(mailVersand).toContain("archiviereGesendetAnhaenge");
    expect(mailVersand).toContain('status: "abgelegt"');
    expect(mailVersand).toContain("anhaenge: JSON.stringify(anhaengeMeta)");
    expect(mailVersand).not.toContain("inhalt: a.base64");
  });

  it("versendet weich gelöschte Entwürfe weder direkt noch über die Queue", () => {
    expect(queue).toContain("and(eq(mailEntwuerfe.id, id), isNull(mailEntwuerfe.geloeschtAm))");
    expect(queue).toContain("isNull(mailEntwuerfe.geloeschtAm),");
    expect(queue).toContain('eq(mailEntwuerfe.status, "ausgang")');
  });

  it("wendet Postfachfreigaben auch auf Entwürfe und Papierkorb an", () => {
    expect(mailRouter).toContain("pruefeEntwurfSichtbarkeit");
    expect(mailRouter).toContain("ladeEntwurfSichtbar(input.id, ctx.user)");
    expect(mailRouter).toContain("kontoBedingung(mailEntwuerfe.kontoId, sichtbar)");
    expect(mailRouter).toContain("return ids.length > 0 ? inArray(spalte, ids) : sql`1 = 0`");
  });

  it("pseudonymisiert Patienten und schließt StB-Belegdokumente aus", () => {
    expect(pseudonymFuerKunde({ id: 7, synonym: null })).toBe("P-0007");
    expect(pseudonymFuerKunde({ id: 7, synonym: "P-0042" })).toBe("P-0042");
    expect(exportRouter).toContain("ohneBelegdokumente: stb");
    expect(exportRouter).toContain("patientenPseudonyme: stb");
    expect(exportRouter).toContain("if (!opt?.ohneBelegdokumente)");
    expect(exportRouter).toContain("if (!opt?.ohneBelegdokumente && e.belegBase64)");
  });

  it("maskiert Klarnamen in Snapshots und eingebetteten Banktexten", () => {
    const kunden = [{ id: 7, name: "Max Mustermann", synonym: null }];
    expect(maskiereKundentext("Zahlung von MAX MUSTERMANN, Rechnung 42", kunden)).toBe("Zahlung von P-0007, Rechnung 42");
    const snapshot = maskiereKundenSnapshot({
      kundeName: "Max Mustermann",
      kundeZusatz: "Patient 007",
      kundeStrasse: "Musterweg 1",
      kundePlz: "12345",
      kundeOrt: "Musterstadt",
    }, "P-0007");
    expect(snapshot).toEqual({
      kundeName: "P-0007",
      kundeZusatz: null,
      kundeStrasse: "",
      kundePlz: "",
      kundeOrt: "",
    });
    expect(exportRouter).toContain("maskiereKundentext(t.name, kunden)");
    expect(berichteRouter).toContain("maskiereKundentext(wert, kunden)");
  });

  it("verwendet für Kontierungen denselben rabattgenauen Cent-Rechenkern", () => {
    expect(berichteRouter).toContain("computeTotals(");
    expect(berichteRouter).toContain("rechnung.hauptrabattArt");
    expect(berichteRouter).toContain("rabattWert: it.rabattWert");
    const totals = computeTotals(
      [
        { menge: 1, einzelpreis: 100, ustSatz: 19, rabattArt: "prozent", rabattWert: 10 },
        { menge: 1, einzelpreis: 50, ustSatz: 7 },
      ],
      { art: "festwert", wert: 10 },
    );
    expect(totals.nettoCent).toBe(13_000);
    expect(totals.ustCent).toBe(1_913);
    expect(totals.bruttoCent).toBe(14_913);
  });

  it("gleicht DATEV-Rabatte und negative Gutschriften mit der Kontierung ab", () => {
    expect(exportRouter).toContain("r.hauptrabattArt");
    expect(exportRouter).toContain("rabattWert: it.rabattWert");
    expect(berichteRouter).toContain("const gutschriften = await db.query.creditNotes.findMany");
    expect(berichteRouter).toContain("-u.basisCent / 100");
  });

  it("hält Notfall-Sync, EML und Gesendet-Retry vollständig", () => {
    expect(imap).toContain("ordner === NOTFALL_ORDNER ? new Date() : null");
    expect(imap).toContain("return gueltig.length === 1 ? gueltig[0] : null");
    expect(imap).toContain("zeile.ordner.startsWith(`${echt}${trenner}`)");
    expect(mailRouter).toContain("const nachgeladen = await ladeAnhangInhalt(m.id, index)");
    expect(mailRouter).toContain("der EML-Export wäre unvollständig");
    expect(mailVersand).toContain("vorhanden?.id ?? await erzeugePostEingang");
    expect(mailVersand).toContain("for (let versuch = 1; versuch <= 3; versuch++)");
  });

  it("entfernt Feed-, Hub- und JWT-Secrets für externe Buchhaltung", () => {
    const row = {
      kalenderToken: "kalender-geheim",
      icsToken: "ics-geheim",
      supportSchluessel: "support-geheim",
      jitsiAppSecret: "jwt-geheim",
      ageSecret: "age-geheim",
      smtpPasswortEnc: "smtp-geheim",
      qesTokenEnc: "qes-geheim",
      signaturBild: "bild",
    } as never;
    const extern = settingsFuerRolle(row, true);
    expect(extern.kalenderToken).toBeNull();
    expect(extern.icsToken).toBeNull();
    expect(extern.supportSchluessel).toBeNull();
    expect(extern.jitsiAppSecret).toBeNull();
    expect(extern).not.toHaveProperty("ageSecret");
    expect(extern).not.toHaveProperty("smtpPasswortEnc");
    expect(extern).not.toHaveProperty("qesTokenEnc");
    const intern = settingsFuerRolle(row, false);
    expect(intern.kalenderToken).toBe("kalender-geheim");
    expect(intern.icsToken).toBe("ics-geheim");
  });

  it("exportiert Bankausgaben mit S und Bankeinnahmen mit H", () => {
    const csv = erzeugeBuchungsstapel(
      { beraternummer: "1", mandantennummer: "1", kontenrahmen: "SKR03", erloeskonto19: "8400", erloeskonto7: "8300", erloeskonto0: "8120" },
      "2026-01-01",
      "2026-12-31",
      [
        { debitornummer: 0, belegdatum: "2026-02-01", belegfeld1: "AUS", buchungstext: "Ausgabe", betragCent: 12345, sh: "S", ustSatz: 0, direkt: { konto: "6305", gegenkonto: "1200", bu: "9" } },
        { debitornummer: 0, belegdatum: "2026-02-02", belegfeld1: "EIN", buchungstext: "Einnahme", betragCent: 23456, sh: "H", ustSatz: 0, direkt: { konto: "8400", gegenkonto: "1200", bu: "3" } },
      ],
    );
    const zeilen = csv.trim().split("\r\n").slice(2).map((z) => z.split(";"));
    expect(zeilen[0][0]).toBe("123,45");
    expect(zeilen[0][1]).toBe('"S"');
    expect(zeilen[0][6]).toBe("6305");
    expect(zeilen[1][0]).toBe("234,56");
    expect(zeilen[1][1]).toBe('"H"');
    expect(zeilen[1][6]).toBe("8400");
    expect(exportRouter).toContain('sh: ausgabe ? "S" : "H"');
    expect(exportRouter).toContain("Math.abs(Math.round(Number(t.betrag) * 100))");
  });

  it("zieht finalisierte Teilgutschriften in Backend und UI ab", () => {
    const rechnung = { id: 1, brutto: "100.00", bezahltBetrag: "40.00" };
    expect(offenerRechnungsbetrag(rechnung, new Map([[1, 20]]))).toBe(40);
    expect(offenerRechnungsbetrag(rechnung, new Map([[1, 80]]))).toBe(0);
    expect(offenerRechnungsbetragUi({
      ...rechnung,
      abschlagBetrag: "10.00",
      creditNotes: [
        { status: "finalisiert", brutto: "20.00" },
        { status: "entwurf", brutto: "50.00" },
      ],
    })).toBe(30);
  });

  it("migriert incoming_eindeutig inklusive Belegtyp", () => {
    expect(migration).toContain("incoming_eindeutig um typ erweitern");
    expect(migration).toContain("DROP INDEX incoming_eindeutig, ADD UNIQUE INDEX incoming_eindeutig (lieferant_name, nummer, typ)");
    expect(quelldatei("db", "schema.ts")).toContain('uniqueIndex("incoming_eindeutig").on(t.lieferantName, t.nummer, t.typ)');
    expect(quelldatei("schema.sql")).toContain("UNIQUE KEY `incoming_eindeutig` (`lieferant_name`,`nummer`,`typ`)");
  });
});
