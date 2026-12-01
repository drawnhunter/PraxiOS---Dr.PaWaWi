// ── Mail-Übersetzung via selbst-gehostetem LibreTranslate (ReWaWi v1.22.1/#241) ─
// PaWaWi-Anpassung: Die PaWaWi-Translate-Infrastruktur hat Vorrang — erst
// TRANSLATE_URL (Umgebung, Standard: http://translate:5000), dann die in den
// Einstellungen persistierte Adresse, dann die bekannten Container-Namen.
// Ergebnisse werden zusätzlich in translation_cache gecacht (PaWaWi-Modul,
// siehe lib/translate.ts). Kein Mailtext verlässt das Haus.
import crypto from "node:crypto";

/** Sehr einfache Sprachheuristik: Stopwort-Verhältnis Deutsch vs. Englisch. */
export function erkenneSprache(text: string): "de" | "en" | "unbekannt" {
  const w = text.toLowerCase().slice(0, 8000);
  const zaehle = (liste: string[]) => liste.reduce((a, wort) => a + (w.match(new RegExp(`\\b${wort}\\b`, "g"))?.length ?? 0), 0);
  const de = zaehle(["der", "die", "das", "und", "ist", "mit", "für", "eine", "einer", "nicht", "sehr", "geehrte", "danke", "bitte", "auf", "von", "zu"]);
  const en = zaehle(["the", "and", "is", "are", "with", "for", "hello", "thanks", "please", "this", "that", "have", "you", "your", "we", "not"]);
  if (de >= 4 && de > en * 1.5) return "de";
  if (en >= 4 && en > de * 1.5) return "en";
  return "unbekannt";
}

/** HTML zu lesbarem Text (Absatzstruktur bleibt erhalten). */
export function htmlZuLesetext(html: string): string {
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, "")
    .replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/<\/(p|div|li|tr|h[1-6])>/gi, "\n")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export interface UebersetzungsErgebnis {
  ok: boolean;
  text?: string;
  fehler?: string;
}

/** Absatz-Chunking (#241): Text in Blöcke ≤ maxZeichen zerlegen — langsame
 *  Instanzen (4-Core) schaffen so auch lange Mails in Minuten statt Timeout.
 *  Absätze bleiben intakt; übergroße Absätze werden hart geteilt. */
export function chunkAbsaetze(text: string, maxZeichen = 1200): string[] {
  const absaetze = text.split(/\n{2,}/).filter((a) => a.trim().length > 0);
  const chunks: string[] = [];
  let aktuell = "";
  const push = () => { if (aktuell.trim()) chunks.push(aktuell.trim()); aktuell = ""; };
  for (const absatz of absaetze) {
    if (absatz.length > maxZeichen) {
      push();
      for (let i = 0; i < absatz.length; i += maxZeichen) {
        chunks.push(absatz.slice(i, i + maxZeichen).trim());
      }
      continue;
    }
    if (aktuell.length + absatz.length + 2 > maxZeichen) push();
    aktuell = aktuell ? `${aktuell}\n\n${absatz}` : absatz;
  }
  push();
  return chunks;
}

// Cache-Schlüssel wie in lib/translate.ts (translation_cache): sha256(ziel|quelle)
function cacheHash(quelle: string, ziel: string): string {
  return crypto.createHash("sha256").update(`${ziel}|${quelle}`).digest("hex").slice(0, 32);
}

/** Übersetzt Text über die lokale LibreTranslate-Instanz.
 *  Reihenfolge (PaWaWi zuerst): TRANSLATE_URL → persistierte Einstellung →
 *  Container-Namen/Docker-Gateway (Compose-Netzwerk-Trennung abfangen).
 *  Die erste funktionierende Adresse wird in den Einstellungen persistiert.
 *  #241: 300 s Timeout — langsame Hardware braucht für lange Texte Minuten. */
export async function uebersetzeText(text: string, ziel = "de", quelle = "auto"): Promise<UebersetzungsErgebnis> {
  const { companySettings, translationCache } = await import("@db/schema");
  const { getDb } = await import("../queries/connection");
  const { eq, and } = await import("drizzle-orm");
  const db = getDb();

  // translation_cache zuerst: identischer Text wurde evtl. schon einmal übersetzt
  const hash = cacheHash(text, ziel);
  try {
    const gecacht = await db.query.translationCache.findFirst({
      where: and(eq(translationCache.hash, hash), eq(translationCache.zielSprache, ziel)),
    });
    if (gecacht) return { ok: true, text: gecacht.ziel };
  } catch { /* Cache ist optional — im Zweifel frisch übersetzen */ }

  const settings = await db.query.companySettings.findFirst({ where: eq(companySettings.id, 1) });
  const kandidaten = [
    process.env.TRANSLATE_URL || null,
    settings?.libretranslateUrl || null,
    "http://translate:5000",
    "http://praxiswerk-translate:5000",
    "http://host.docker.internal:5000",
  ].filter((u): u is string => Boolean(u));

  const fehler: string[] = [];
  for (const basisRoh of [...new Set(kandidaten)]) {
    const basis = basisRoh.replace(/\/$/, "");
    const url = `${basis}/translate`;
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 300000);
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ q: text.slice(0, 15000), source: quelle, target: ziel, format: "text" }),
        signal: controller.signal,
      });
      clearTimeout(timeout);
      if (!res.ok) { fehler.push(`${basis}: HTTP ${res.status}`); continue; }
      const json = (await res.json()) as { translatedText?: string; error?: string };
      if (json.error) { fehler.push(`${basis}: ${json.error}`); continue; }
      if (!json.translatedText) { fehler.push(`${basis}: leere Antwort`); continue; }
      // funktionierende Adresse merken — nächste Aufrufe gehen direkt dorthin
      if (settings?.libretranslateUrl !== basis) {
        await db.update(companySettings).set({ libretranslateUrl: basis }).where(eq(companySettings.id, 1)).catch(() => undefined);
      }
      // Ergebnis im PaWaWi-Cache ablegen (best effort)
      await db
        .insert(translationCache)
        .values({ hash, quelle: text.slice(0, 15000), zielSprache: ziel, ziel: json.translatedText })
        .onDuplicateKeyUpdate({ set: { ziel: json.translatedText } })
        .catch(() => undefined);
      return { ok: true, text: json.translatedText };
    } catch (e) {
      fehler.push(`${basis}: ${e instanceof Error && e.name === "AbortError" ? "Zeitüberschreitung (300 s)" : "nicht erreichbar"}`);
    }
  }
  return {
    ok: false,
    fehler: `LibreTranslate auf keiner Adresse erreichbar — ${fehler.join(" · ")}. Bitte Container prüfen (docker ps | grep translate) und ob Port 5000 erreichbar ist (getrennte Compose-Netzwerke).`,
  };
}
