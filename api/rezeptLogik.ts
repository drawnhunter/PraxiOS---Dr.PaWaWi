// ── Rezept-/Attest-Lebenszyklus: reine, DB-unabhängige Regeln (1.30.0) ─────
import type { AttestInhalt, RezeptInhalt } from "@contracts/rezepte";

export type RezeptDokumentTyp = "rezept" | "attest" | "praxisbedarf";
export type RezeptStatus = "entwurf" | "finalisiert";
export type QesStatus = "ausstehend" | "signiert" | "abgelehnt" | "versandt";

/** Ausstehend/signiert/versandt sperren; abgelehnt gibt wieder frei. */
export function qesSperreAktiv(status: string | null | undefined): boolean {
  return status === "ausstehend" || status === "signiert" || status === "versandt";
}

/** QES für Rezept/Praxisbedarf/freies Attest — niemals für AU und nie im Entwurf. */
export function darfQesSignieren(
  typ: RezeptDokumentTyp,
  inhalt: RezeptInhalt | AttestInhalt,
  status: RezeptStatus,
): boolean {
  if (status !== "finalisiert") return false;
  if (typ === "rezept" || typ === "praxisbedarf") return true;
  return (inhalt as AttestInhalt).art === "attest";
}

export function istAuInhalt(inhalt: RezeptInhalt | AttestInhalt): boolean {
  return "art" in inhalt && inhalt.art === "krankschreibung";
}

/** AU-Paar: gemeinsame Daten, aber Diagnose ausschließlich im Kassenexemplar. */
export function auInhaltFuerAusfertigung(
  inhalt: AttestInhalt,
  ausfertigung: "arbeitgeber" | "krankenkasse",
): AttestInhalt {
  return {
    ...inhalt,
    ausfertigung,
    diagnoseAusweisen: ausfertigung === "krankenkasse" ? inhalt.diagnoseAusweisen : false,
    icdCodes: ausfertigung === "krankenkasse" ? inhalt.icdCodes : undefined,
  };
}

export function parseRezeptInhalt(typ: RezeptDokumentTyp, roh: string): RezeptInhalt | AttestInhalt {
  try {
    return JSON.parse(roh) as RezeptInhalt | AttestInhalt;
  } catch {
    return typ === "attest"
      ? { art: "attest", text: "Inhalt konnte nicht gelesen werden." }
      : { medikamente: [], hinweis: "Inhalt konnte nicht gelesen werden." };
  }
}

/** Such- und tabellentaugliche Kurzdarstellung ohne weitere Gesundheitsdaten. */
export function rezeptKurztext(typ: RezeptDokumentTyp, roh: string): string {
  const inhalt = parseRezeptInhalt(typ, roh);
  if (typ === "rezept" || typ === "praxisbedarf") {
    const medikamente = (inhalt as RezeptInhalt).medikamente ?? [];
    return medikamente.map((m) => [m.name, m.staerke].filter(Boolean).join(" ")).join(", ") || "Ohne Verordnung";
  }
  const a = inhalt as AttestInhalt;
  if (a.art === "krankschreibung") {
    return `AU ${a.auVon ?? "offen"}–${a.auBis ?? "offen"}`;
  }
  return a.text.trim() || "Ärztliches Attest";
}
