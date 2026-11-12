// ── Gemeinsame Artikel-Erkennung für Katalogvorschläge und Duplikatschutz ────
import { fuzzyNorm } from "./fuzzy";

export interface ArtikelNamen {
  name: string;
  importNamen?: string | null;
}

/** Hauptname plus gespeicherte Alternativschreibweisen (eine pro Zeile/Strichpunkt). */
export function artikelNamenVarianten(artikel: ArtikelNamen): string[] {
  const alias = (artikel.importNamen ?? "")
    .split(/[\r\n;]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  return [artikel.name, ...alias];
}

/** Exakter Treffer nach technischer Normalisierung, keine unscharfe Neue-Dublette. */
export function findeArtikelNachName<T extends ArtikelNamen>(
  artikel: T[],
  query: string,
): T | undefined {
  const gesucht = fuzzyNorm(query.trim());
  if (!gesucht) return undefined;
  return artikel.find((kandidat) =>
    artikelNamenVarianten(kandidat).some((name) => fuzzyNorm(name) === gesucht),
  );
}
