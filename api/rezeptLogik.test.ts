import { describe, expect, it } from "vitest";
import {
  auInhaltFuerAusfertigung,
  darfQesSignieren,
  parseRezeptInhalt,
  qesSperreAktiv,
  rezeptKurztext,
} from "./rezeptLogik";
import type { AttestInhalt } from "@contracts/rezepte";

describe("QES-Sperre und Dokumentfreigabe (1.30.0)", () => {
  it("sperrt ausstehend, signiert und versandt — abgelehnt gibt frei", () => {
    expect(qesSperreAktiv("ausstehend")).toBe(true);
    expect(qesSperreAktiv("signiert")).toBe(true);
    expect(qesSperreAktiv("versandt")).toBe(true);
    expect(qesSperreAktiv("abgelehnt")).toBe(false);
    expect(qesSperreAktiv(null)).toBe(false);
    expect(qesSperreAktiv(undefined)).toBe(false);
  });

  it("erlaubt QES nur finalisiert und nicht für AU", () => {
    const rezept = { medikamente: [{ name: "Test" }] };
    const attest: AttestInhalt = { art: "attest", text: "Geeignet." };
    const au: AttestInhalt = { art: "krankschreibung", text: "" };
    expect(darfQesSignieren("rezept", rezept, "finalisiert")).toBe(true);
    expect(darfQesSignieren("praxisbedarf", rezept, "finalisiert")).toBe(true);
    expect(darfQesSignieren("attest", attest, "finalisiert")).toBe(true);
    expect(darfQesSignieren("attest", au, "finalisiert")).toBe(false);
    expect(darfQesSignieren("rezept", rezept, "entwurf")).toBe(false);
  });
});

describe("AU-Paar und Registerinhalt", () => {
  const au: AttestInhalt = {
    art: "krankschreibung",
    text: "Zusatz",
    diagnoseAusweisen: true,
    icdCodes: [{ code: "A09", text: "Infektionsgastroenteritis" }],
  };

  it("führt ICD nur im Kassenexemplar", () => {
    const ag = auInhaltFuerAusfertigung(au, "arbeitgeber");
    const kk = auInhaltFuerAusfertigung(au, "krankenkasse");
    expect(ag.diagnoseAusweisen).toBe(false);
    expect(ag.icdCodes).toBeUndefined();
    expect(kk.diagnoseAusweisen).toBe(true);
    expect(kk.icdCodes).toHaveLength(1);
    expect(ag.text).toBe(kk.text);
  });

  it("macht kurze Suchtexte und übersteht defektes JSON kontrolliert", () => {
    expect(rezeptKurztext("rezept", JSON.stringify({ medikamente: [{ name: "Ibuprofen", staerke: "600 mg" }] }))).toBe("Ibuprofen 600 mg");
    expect(rezeptKurztext("attest", JSON.stringify(au))).toContain("AU");
    expect(parseRezeptInhalt("attest", "kaputt")).toMatchObject({ art: "attest" });
  });
});
