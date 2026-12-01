import { repariereText } from "./textFix";

export type PlanGruppierung = "leistung" | "tag";

export interface PlanEintragFuerRechnung {
  datum: string;
  leistungId: number | null;
  leistungText: string | null;
  menge: string | number | null;
  reihenfolge: number;
  bemerkung: string | null;
}

export interface ProduktFuerRechnung {
  id: number;
  name: string;
  preisNetto: string | number;
  ustSatz: number;
  einheit: string;
}

export interface PlanRechnungPosition {
  position: number;
  bezeichnung: string;
  beschreibung: string;
  menge: string;
  einheit: string;
  einzelpreis: string;
  ustSatz: number;
}

function mengeLesen(wert: string | number | null): number {
  const n = Number(wert ?? 1);
  return Number.isFinite(n) ? n : 1;
}

function tageslabel(iso: string): string {
  const datum = new Date(`${iso}T12:00:00Z`);
  if (Number.isNaN(datum.getTime())) return iso;
  return new Intl.DateTimeFormat("de-DE", {
    weekday: "long",
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    timeZone: "Europe/Berlin",
  }).format(datum);
}

/** Gemeinsamer Rechenkern für POST /rechnung-aus-plan. Der bisherige
 *  Leistungsmodus bleibt Default; der Tagesmodus verdichtet nichts über Tage. */
export function bauePlanRechnungPositionen(input: {
  eintraege: PlanEintragFuerRechnung[];
  katalog: ReadonlyMap<number, ProduktFuerRechnung>;
  planId: number;
  planTitel: string | null;
  vonDatum: string;
  bisDatum: string;
  gruppierung: PlanGruppierung;
}): PlanRechnungPosition[] {
  const { eintraege, katalog, planId, planTitel, vonDatum, bisDatum, gruppierung } = input;
  const stammdaten = (e: PlanEintragFuerRechnung) => {
    const p = e.leistungId ? katalog.get(e.leistungId) : undefined;
    const roh = p?.name ?? e.leistungText ?? "Leistung";
    return {
      produkt: p,
      bezeichnung: repariereText(roh) ?? roh,
      preis: p ? Number(p.preisNetto) : 0,
      ustSatz: p?.ustSatz ?? 0,
      einheit: p?.einheit ?? "Stück",
    };
  };

  if (gruppierung === "tag") {
    const chronologisch = eintraege
      .map((eintrag, index) => ({ eintrag, index }))
      .sort((a, b) =>
        a.eintrag.datum.localeCompare(b.eintrag.datum) ||
        (a.eintrag.reihenfolge > 0 ? a.eintrag.reihenfolge : a.index + 1) -
          (b.eintrag.reihenfolge > 0 ? b.eintrag.reihenfolge : b.index + 1) ||
        a.index - b.index
      );
    return chronologisch.map(({ eintrag }, index) => {
      const s = stammdaten(eintrag);
      const bemerkung = repariereText(eintrag.bemerkung)?.trim() ?? "";
      return {
        position: index + 1,
        bezeichnung: s.bezeichnung,
        beschreibung: `${tageslabel(eintrag.datum)}${bemerkung ? ` · ${bemerkung}` : ""}`,
        menge: String(mengeLesen(eintrag.menge)),
        einheit: s.einheit,
        einzelpreis: s.preis.toFixed(2),
        ustSatz: s.ustSatz,
      };
    });
  }

  const gruppen = new Map<string, {
    bezeichnung: string;
    preis: number;
    ustSatz: number;
    einheit: string;
    mengeSum: number;
  }>();
  for (const eintrag of eintraege) {
    const s = stammdaten(eintrag);
    const key = `${s.produkt?.id ?? "frei"}:${s.bezeichnung}`;
    const gruppe = gruppen.get(key) ?? {
      bezeichnung: s.bezeichnung,
      preis: s.preis,
      ustSatz: s.ustSatz,
      einheit: s.einheit,
      mengeSum: 0,
    };
    gruppe.mengeSum += mengeLesen(eintrag.menge);
    gruppen.set(key, gruppe);
  }
  return [...gruppen.values()].map((gruppe, index) => ({
    position: index + 1,
    bezeichnung: gruppe.bezeichnung,
    beschreibung: `Therapieplan ${planTitel ?? planId} · ${vonDatum}–${bisDatum}`,
    menge: String(gruppe.mengeSum),
    einheit: gruppe.einheit,
    einzelpreis: gruppe.preis.toFixed(2),
    ustSatz: gruppe.ustSatz,
  }));
}
