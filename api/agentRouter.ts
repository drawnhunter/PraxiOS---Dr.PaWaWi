// ── Agent-API (Kimi Claw) ──────────────────────────────────────────────────
// REST-Endpunkte für externe Agenten unter /api/agent/* — Bearer-Token-Auth
// (sha256 in agent_tokens), Autonomie-Stufe aus company_settings:
//   vorschlag     = Lesen + Entwürfe/Aufgaben/Kunden; kein Versand
//   vollautomatik = zusätzlich Beleg-Versand per E-Mail
// Jede Schreib-Aktion wird in agent_log auditiert (sichtbar in Einstellungen).
import { Hono } from "hono";
import type { Context } from "hono";
import { TRPCError } from "@trpc/server";
import { createHash, randomBytes } from "node:crypto";
import { and, asc, desc, eq, gte, isNull, like, lte } from "drizzle-orm";
import { getDb } from "./queries/connection";
import {
  agentTokens, agentAufgaben, agentLog, companySettings,
  customers, invoices, invoiceItems, planEntries, products, reminders, bankImporte,
  rezepte, qesSignierungen, therapyPlans,
} from "@db/schema";
import { naechstePatientenNr } from "./lib/patientenNr";
import { APP_VERSION } from "./lib/version";
import { computeTotals, centToDecimal } from "./queries/invoicing";
import { besterTreffer } from "@contracts/fuzzy";
import { repariereText } from "./lib/textFix";

const app = new Hono<{ Variables: { agentToken: { freigabeEmpfaenger?: string | null } } }>();

function hashToken(t: string): string {
  return createHash("sha256").update(t).digest("hex");
}

/** Neues Token erzeugen (Klartext nur bei der Anlage sichtbar). */
export function erzeugeAgentToken(): string {
  return `ax_${randomBytes(24).toString("hex")}`;
}
export { hashToken };

// ── Auth-Middleware (+ Token-Kontext + Idempotenz-Keys, 1.14.0) ────────────
app.use("*", async (c, next) => {
  const kopf = c.req.header("authorization") ?? "";
  const token = kopf.startsWith("Bearer ") ? kopf.slice(7).trim() : "";
  if (!token) return c.json({ fehler: "Bearer-Token fehlt (Authorization: Bearer ax_…)" }, 401);
  const treffer = await getDb().query.agentTokens.findFirst({
    where: eq(agentTokens.tokenHash, hashToken(token)),
  });
  if (!treffer || !treffer.aktiv) return c.json({ fehler: "Token ungültig oder deaktiviert." }, 401);
  getDb()
    .update(agentTokens)
    .set({ letzteNutzung: new Date() })
    .where(eq(agentTokens.id, treffer.id))
    .catch(() => undefined);
  c.set("agentToken", treffer);

  // Idempotenz: POST mit Idempotenz-Key → gespeicherte Antwort replayen (Retry-sicher)
  const idemKey = c.req.header("idempotenz-key") ?? c.req.header("idempotency-key");
  if (c.req.method === "POST" && idemKey) {
    const { agentIdempotenz } = await import("@db/schema");
    const db = getDb();
    const bekannt = await db.query.agentIdempotenz.findFirst({
      where: eq(agentIdempotenz.schluessel, idemKey.slice(0, 128)),
    });
    if (bekannt) {
      return new Response(bekannt.antwortJson ?? "{}", {
        status: bekannt.status,
        headers: { "content-type": "application/json", "x-idempotent-replay": "1" },
      });
    }
    await next();
    try {
      const klon = c.res.clone();
      const antwort = await klon.text();
      if (klon.status < 500) {
        await db
          .insert(agentIdempotenz)
          .values({ schluessel: idemKey.slice(0, 128), endpunkt: c.req.path, status: klon.status, antwortJson: antwort })
          .catch(() => undefined);
      }
    } catch { /* Idempotenz darf nie blockieren */ }
    return;
  }
  return next();
});

async function audit(aktion: string, details?: unknown) {
  try {
    await getDb().insert(agentLog).values({
      aktion,
      details: details === undefined ? null : JSON.stringify(details).slice(0, 4000),
    });
  } catch { /* Audit darf nie blockieren */ }
}

async function autonomie(): Promise<"vorschlag" | "vollautomatik"> {
  const s = await getDb().query.companySettings.findFirst({
    where: eq(companySettings.id, 1),
    columns: { agentAutonomie: true },
  });
  return s?.agentAutonomie === "vollautomatik" ? "vollautomatik" : "vorschlag";
}

/** Granulare Autonomie (1.14.0): vollautomatik erlaubt alles; sonst
 *  Token-Freigabeliste (Adresse oder @domain) je Empfänger. */
async function versandErlaubt(c: { get: (k: string) => unknown }, empfaenger: string[]): Promise<{ ok: boolean; via: string }> {
  const stufe = await autonomie();
  if (stufe === "vollautomatik") return { ok: true, via: "vollautomatik" };
  const token = c.get("agentToken") as { freigabeEmpfaenger?: string | null } | undefined;
  let liste: string[] = [];
  try {
    liste = token?.freigabeEmpfaenger ? (JSON.parse(token.freigabeEmpfaenger) as string[]) : [];
  } catch { liste = []; }
  if (liste.length === 0) return { ok: false, via: "gesperrt" };
  const norm = liste.map((x) => x.toLowerCase().trim());
  const alleOk = empfaenger.every((e) => {
    const adr = e.toLowerCase().trim();
    const dom = adr.split("@")[1] ?? "";
    return norm.includes(adr) || norm.includes(`@${dom}`);
  });
  return alleOk ? { ok: true, via: "freigabeliste" } : { ok: false, via: "gesperrt" };
}

/** Webhook feuern (fire-and-forget, 5 s Timeout, Fehlerzähler). */
export async function webhookFeuern(ereignis: string, payload: unknown): Promise<void> {
  try {
    const { webhooks } = await import("@db/schema");
    const db = getDb();
    const ziele = await db.query.webhooks.findMany({
      where: and(eq(webhooks.ereignis, ereignis), eq(webhooks.aktiv, true)),
    });
    for (const z of ziele) {
      fetch(z.url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ereignis, zeit: new Date().toISOString(), daten: payload }),
        signal: AbortSignal.timeout(5000),
      })
        .then((r) => {
          if (!r.ok) throw new Error(String(r.status));
        })
        .catch(() =>
          db.update(webhooks).set({ fehler: z.fehler + 1 }).where(eq(webhooks.id, z.id)).catch(() => undefined),
        );
    }
  } catch { /* Webhooks dürfen nie blockieren */ }
}

const heute = () => new Date().toISOString().slice(0, 10);

// ── Lesen ──────────────────────────────────────────────────────────────────
app.get("/status", async (c) => {
  return c.json({ produkt: process.env.SUPPORT_PRODUKT || "ReWaWi", version: APP_VERSION, zeit: new Date().toISOString() });
});

app.get("/offene-rechnungen", async (c) => {
  const db = getDb();
  const rows = await db.select().from(invoices).where(eq(invoices.status, "finalisiert"));
  const h = heute();
  const offene = rows
    .filter((r) => Number(r.brutto) - Number(r.bezahltBetrag) > 0.004)
    .map((r) => ({
      id: r.id,
      nummer: r.nummer,
      kunde: r.kundeName,
      kundenId: r.customerId,
      brutto: Number(r.brutto),
      offen: Number(r.brutto) - Number(r.bezahltBetrag),
      rechnungsdatum: r.rechnungsdatum,
      faelligkeitsdatum: r.faelligkeitsdatum,
      ueberfaellig: r.faelligkeitsdatum < h,
    }))
    .sort((a, b) => (a.faelligkeitsdatum < b.faelligkeitsdatum ? -1 : 1));
  return c.json({ anzahl: offene.length, ueberfaellig: offene.filter((o) => o.ueberfaellig).length, rechnungen: offene });
});

app.get("/entwuerfe", async (c) => {
  const rows = await getDb().query.invoices.findMany({
    where: eq(invoices.status, "entwurf"),
    orderBy: [desc(invoices.createdAt)],
  });
  return c.json({
    anzahl: rows.length,
    entwuerfe: rows.map((r) => ({
      id: r.id, kunde: r.kundeName, kundenId: r.customerId,
      netto: Number(r.netto), brutto: Number(r.brutto), datum: r.rechnungsdatum,
    })),
  });
});

app.get("/kunden-ohne-rechnung", async (c) => {
  const tage = Math.max(7, Math.min(365, Number(c.req.query("tage") ?? "30")));
  const schwelle = new Date(Date.now() - tage * 86400000).toISOString().slice(0, 10);
  const db = getDb();
  const [alle, finale] = await Promise.all([
    db.select().from(customers),
    db.select().from(invoices).where(eq(invoices.status, "finalisiert")),
  ]);
  const letzteJeKunde = new Map<number, string>();
  for (const r of finale) {
    const bisher = letzteJeKunde.get(r.customerId);
    if (!bisher || r.rechnungsdatum > bisher) letzteJeKunde.set(r.customerId, r.rechnungsdatum);
  }
  const faellig = alle
    .filter((k) => (letzteJeKunde.get(k.id) ?? "0000-00-00") < schwelle)
    .map((k) => ({ id: k.id, name: k.name, email: k.email, letzteRechnung: letzteJeKunde.get(k.id) ?? null }))
    .sort((a, b) => ((a.letzteRechnung ?? "") < (b.letzteRechnung ?? "") ? -1 : 1));
  return c.json({ tage, anzahl: faellig.length, kunden: faellig });
});

app.get("/mahnungen", async (c) => {
  const db = getDb();
  const h = heute();
  const alle = await db.select().from(invoices).where(eq(invoices.status, "finalisiert"));
  const alleMahnungen = await db.select().from(reminders);
  const offene = alle.filter((r) => Number(r.brutto) - Number(r.bezahltBetrag) > 0.004 && r.faelligkeitsdatum < h);
  return c.json({
    anzahl: offene.length,
    faellig: offene.map((r) => {
      const stufen = alleMahnungen.filter((m) => m.invoiceId === r.id);
      const hoechste = stufen.reduce((a, m) => Math.max(a, m.stufe), 0);
      return {
        rechnungId: r.id, nummer: r.nummer, kunde: r.kundeName,
        faelligkeitsdatum: r.faelligkeitsdatum,
        offen: Number(r.brutto) - Number(r.bezahltBetrag),
        stufenBisher: stufen.length, naechsteStufe: Math.min(3, hoechste + 1),
      };
    }),
  });
});

// ── Bank: Buchungen, Abgleich, Kontostand ──────────────────────────────────
app.get("/bankbuchungen", async (c) => {
  const tage = Math.max(1, Math.min(365, Number(c.req.query("tage") ?? "30")));
  const seit = new Date(Date.now() - tage * 86400000).toISOString().slice(0, 10);
  const { bankTransaktionen, bankAccounts } = await import("@db/schema");
  const { gte, asc } = await import("drizzle-orm");
  const rows = await getDb()
    .select({ t: bankTransaktionen, konto: bankAccounts.bezeichnung })
    .from(bankTransaktionen)
    .leftJoin(bankAccounts, eq(bankTransaktionen.bankAccountId, bankAccounts.id))
    .where(gte(bankTransaktionen.datum, seit))
    .orderBy(asc(bankTransaktionen.datum));
  return c.json({
    tage,
    anzahl: rows.length,
    buchungen: rows.map((r) => ({
      id: r.t.id,
      datum: r.t.datum,
      betrag: Number(r.t.betrag),
      name: r.t.name,
      zweck: r.t.zweck,
      konto: r.konto,
      status: r.t.status,
      quellId: r.t.quellId,
      gebuehr: r.t.gebuehr ? Number(r.t.gebuehr) : null,
    })),
  });
});

app.get("/bankbuchung/:id", async (c) => {
  const id = Number(c.req.param("id"));
  const { bankTransaktionen } = await import("@db/schema");
  const t = await getDb().query.bankTransaktionen.findFirst({
    where: eq(bankTransaktionen.id, id),
  });
  if (!t) return c.json({ fehler: "Buchung nicht gefunden." }, 404);
  return c.json(t);
});

app.get("/kontostand", async (c) => {
  const { bankAccounts, bankTransaktionen } = await import("@db/schema");
  const { and, desc, sql } = await import("drizzle-orm");
  const db = getDb();
  const konten = await db.select().from(bankAccounts);
  const aus = [];
  for (const k of konten) {
    const letzteSaldo = await db
      .select({ saldo: bankTransaktionen.saldoNach })
      .from(bankTransaktionen)
      .where(and(eq(bankTransaktionen.bankAccountId, k.id), sql`${bankTransaktionen.saldoNach} IS NOT NULL`))
      .orderBy(desc(bankTransaktionen.datum), desc(bankTransaktionen.id))
      .limit(1);
    const [agg] = await db
      .select({ summe: sql<string>`COALESCE(SUM(${bankTransaktionen.betrag}), 0)` })
      .from(bankTransaktionen)
      .where(eq(bankTransaktionen.bankAccountId, k.id));
    aus.push({
      kontoId: k.id,
      bezeichnung: k.bezeichnung,
      iban: k.iban,
      saldo: letzteSaldo[0]?.saldo !== null && letzteSaldo[0]?.saldo !== undefined
        ? Number(letzteSaldo[0].saldo)
        : Number(agg?.summe ?? 0),
      quelle: letzteSaldo.length > 0 ? "saldoNach" : "summe",
    });
  }
  return c.json({ konten: aus });
});

app.get("/zahlungsabgleich", async (c) => {
  const { autoMatch } = await import("./bankTransaktionenRouter");
  const { bankTransaktionen, bankAccounts } = await import("@db/schema");
  const { asc } = await import("drizzle-orm");
  const db = getDb();
  const offene = await db
    .select({ t: bankTransaktionen, konto: bankAccounts.bezeichnung })
    .from(bankTransaktionen)
    .leftJoin(bankAccounts, eq(bankTransaktionen.bankAccountId, bankAccounts.id))
    .where(eq(bankTransaktionen.status, "offen"))
    .orderBy(asc(bankTransaktionen.datum))
    .limit(60);
  const aus = [];
  for (const r of offene) {
    const vorschlag = await autoMatch({
      datum: r.t.datum,
      betrag: Number(r.t.betrag),
      name: r.t.name,
      zweck: r.t.zweck ?? "",
      gebuehr: r.t.gebuehr ? Number(r.t.gebuehr) : null,
      saldo: r.t.saldoNach ? Number(r.t.saldoNach) : null,
    });
    aus.push({
      transaktionId: r.t.id,
      datum: r.t.datum,
      betrag: Number(r.t.betrag),
      name: r.t.name,
      konto: r.konto,
      vorschlag: vorschlag
        ? {
            typ: vorschlag.typ,
            rechnungOderBeleg: vorschlag.nummer,
            kunde: vorschlag.bezeichner,
            offenBetrag: vorschlag.offenBetrag,
            sicherheit: vorschlag.sicherheit,
          }
        : null,
    });
  }
  return c.json({
    anzahl: aus.length,
    mitVorschlag: aus.filter((a) => a.vorschlag).length,
    buchungen: aus,
  });
});

// ── Kunden & Katalog & Einzelbeleg ─────────────────────────────────────────
app.get("/kunden", async (c) => {
  const rows = await getDb().select().from(customers);
  return c.json({
    anzahl: rows.length,
    kunden: rows.map((k) => ({
      id: k.id, name: k.name, zusatz: k.zusatz, strasse: k.strasse,
      plz: k.plz, ort: k.ort, land: k.land, email: k.email,
      zahlungszielTage: k.zahlungszielTage,
    })),
  });
});

app.get("/leistungskatalog", async (c) => {
  const rows = (await getDb().query.products.findMany()).filter((p) => p.aktiv);
  return c.json({
    anzahl: rows.length,
    produkte: rows.map((p) => ({
      id: p.id, name: p.name, artikelnummer: p.artikelnummer,
      beschreibung: p.beschreibung, einheit: p.einheit,
      preisNetto: Number(p.preisNetto), ustSatz: p.ustSatz, kategorie: p.kategorie,
    })),
  });
});

const rechnungDetailHandler = async (c: Context) => {
  const id = Number(c.req.param("id"));
  const r = await getDb().query.invoices.findFirst({
    where: eq(invoices.id, id),
    with: { items: true },
  });
  if (!r) return c.json({ fehler: "Rechnung nicht gefunden." }, 404);
  r.items.sort((a, b) => a.position - b.position);
  return c.json({
    id: r.id, nummer: r.nummer, status: r.status,
    kunde: r.kundeName, kundenId: r.customerId,
    behandlungszeitraum: r.behandlungszeitraum,
    rechnungsdatum: r.rechnungsdatum, faelligkeitsdatum: r.faelligkeitsdatum,
    netto: Number(r.netto), ust: Number(r.ust), brutto: Number(r.brutto),
    bezahltBetrag: Number(r.bezahltBetrag),
    positionen: r.items.map((it) => ({
      position: it.position, bezeichnung: it.bezeichnung, beschreibung: it.beschreibung,
      menge: Number(it.menge), einheit: it.einheit, einzelpreis: Number(it.einzelpreis), ustSatz: it.ustSatz,
    })),
  });
};
// Doppel-Registrierung (kein Redirect — siehe Fix 1.23.2)
app.get("/rechnung/:id", rechnungDetailHandler);
app.get("/rechnungen/:id", rechnungDetailHandler);

/** Body tolerant lesen: JSON (application/json) ODER Formular (urlencoded). */
async function bodyLesen(c: { req: { json: () => Promise<Record<string, unknown>>; parseBody: () => Promise<Record<string, unknown>> } }): Promise<Record<string, unknown>> {
  try {
    return await c.req.json();
  } catch {
    try {
      return await c.req.parseBody();
    } catch {
      return {};
    }
  }
}

/** Ausgangsrechnung per interner ID ODER Nummer (Agent denkt in Nummern). */
async function rechnungFinden(idOderNummer: number | string) {
  const db = getDb();
  const n = Number(idOderNummer);
  if (Number.isFinite(n) && n > 0 && String(idOderNummer).match(/^\d+$/)) {
    const perId = await db.query.invoices.findFirst({ where: eq(invoices.id, n) });
    if (perId) return perId;
  }
  return db.query.invoices.findFirst({ where: eq(invoices.nummer, String(idOderNummer)) });
}

// ── Zuordnung schreiben/loesen (produktionserprobte Logik mit Reversal) ────
app.post("/bankbuchung/:id/zuordnen", async (c) => {
  const id = Number(c.req.param("id"));
  const body = await bodyLesen(c);
  const rechnungKey = body.rechnungId ?? body.nummer ?? null;
  const eingangsrechnungId = body.eingangsrechnungId ? Number(body.eingangsrechnungId) : null;
  if (!rechnungKey && !eingangsrechnungId) {
    return c.json({ ok: false, fehler: "rechnungId/nummer (Ausgangsrechnung) oder eingangsrechnungId (Eingangsbeleg) angeben." }, 400);
  }
  const { zuordneIntern } = await import("./bankTransaktionenRouter");
  try {
    if (rechnungKey) {
      const r = await rechnungFinden(rechnungKey as number | string);
      if (!r) {
        return c.json({ ok: false, fehler: `Ausgangsrechnung „${rechnungKey}" nicht gefunden — interne ID (z. B. 17) oder Nummer (z. B. 2026-017) angeben.` }, 404);
      }
      await zuordneIntern(id, "ausgang", r.id);
      await audit("buchung_zugeordnet", { transaktionId: id, typ: "ausgang", rechnungId: r.id, nummer: r.nummer });
      return c.json({ ok: true, typ: "ausgang", rechnungId: r.id, nummer: r.nummer });
    }
    await zuordneIntern(id, "eingang", eingangsrechnungId!);
    await audit("buchung_zugeordnet", { transaktionId: id, typ: "eingang", eingangsrechnungId });
    return c.json({ ok: true, typ: "eingang", eingangsrechnungId });
  } catch (e) {
    return c.json({ ok: false, fehler: e instanceof Error ? e.message : String(e) }, 409);
  }
});

app.post("/bankbuchung/:id/loesen", async (c) => {
  const id = Number(c.req.param("id"));
  const { zuordnungLoesenIntern } = await import("./bankTransaktionenRouter");
  try {
    await zuordnungLoesenIntern(id);
    await audit("buchung_zuordnung_geloesen", { transaktionId: id });
    return c.json({ ok: true });
  } catch (e) {
    return c.json({ fehler: e instanceof Error ? e.message : String(e) }, 409);
  }
});

// ── Mahnung anlegen (Vorschlag — Versand bleibt beim Menschen) ─────────────
app.post("/mahnung", async (c) => {
  const body = await bodyLesen(c);
  const rechnungId = Number(body.rechnungId);
  const stufe = Number(body.stufe ?? 1);
  if (!rechnungId || ![1, 2, 3].includes(stufe)) {
    return c.json({ fehler: "rechnungId und stufe (1–3) nötig." }, 400);
  }
  const db = getDb();
  const r = await db.query.invoices.findFirst({ where: eq(invoices.id, rechnungId) });
  if (!r) return c.json({ fehler: "Rechnung nicht gefunden." }, 404);
  if (r.status !== "finalisiert") return c.json({ fehler: "Mahnungen gibt es nur zu finalisierten Rechnungen." }, 409);
  const offen = Number(r.brutto) - Number(r.bezahltBetrag);
  if (offen <= 0) return c.json({ fehler: "Die Rechnung ist bereits bezahlt." }, 409);

  const frist = new Date();
  frist.setDate(frist.getDate() + 10);
  const [{ id }] = await db
    .insert(reminders)
    .values({
      invoiceId: r.id,
      stufe,
      datum: heute(),
      zahlungsfrist: body.zahlungsfrist ? String(body.zahlungsfrist) : frist.toISOString().slice(0, 10),
      offenBetrag: offen.toFixed(2),
      bemerkung: "Per Agent-API (Kimi Claw) angelegt",
    })
    .$returningId();
  await audit("mahnung_angelegt", { id, rechnungId, stufe, nummer: r.nummer });
  return c.json({ ok: true, id, stufe, nummer: r.nummer, hinweis: "Mahnung angelegt — PDF/Versand erfolgt durch einen Menschen." });
});

// ── Entwurf löschen (nur Entwürfe, GoBD) ───────────────────────────────────
app.delete("/entwurf/:id", async (c) => {
  const id = Number(c.req.param("id"));
  const db = getDb();
  const r = await db.query.invoices.findFirst({ where: eq(invoices.id, id) });
  if (!r) return c.json({ fehler: "Rechnung nicht gefunden." }, 404);
  if (r.status !== "entwurf") return c.json({ fehler: "Nur Entwürfe sind löschbar (GoBD). Finalisierte Rechnungen bleiben unveränderbar." }, 409);
  await db.transaction(async (tx) => {
    await tx.delete(invoiceItems).where(eq(invoiceItems.invoiceId, id));
    await tx.delete(invoices).where(eq(invoices.id, id));
  });
  await audit("entwurf_geloescht", { id, kunde: r.kundeName });
  return c.json({ ok: true, geloescht: id, kunde: r.kundeName });
});

app.get("/import-status", async (c) => {
  const rows = await getDb().query.bankImporte.findMany({ orderBy: [desc(bankImporte.createdAt)] });
  const letzter = rows[0];
  const tage = letzter
    ? Math.floor((Date.now() - letzter.createdAt.getTime()) / 86400000)
    : null;
  return c.json({
    letzterImport: letzter ? { datum: letzter.createdAt.toISOString(), dateiname: letzter.dateiname, zeilen: letzter.zeilen } : null,
    tageSeitImport: tage,
    erinnerungFaellig: tage === null || tage >= 5,
  });
});

// ── Aufgabenliste ──────────────────────────────────────────────────────────
app.get("/aufgaben", async (c) => {
  const rows = await getDb().query.agentAufgaben.findMany({ orderBy: [desc(agentAufgaben.createdAt)] });
  return c.json({
    offen: rows.filter((r) => !r.erledigt),
    erledigt: rows.filter((r) => r.erledigt).slice(0, 20),
  });
});

app.post("/aufgaben", async (c) => {
  const body = await bodyLesen(c);
  const text = String(body.text ?? "").trim();
  if (!text || text.length > 500) return c.json({ fehler: "text fehlt (max. 500 Zeichen)." }, 400);
  const faelligAm = body.faelligAm && /^\d{4}-\d{2}-\d{2}$/.test(String(body.faelligAm)) ? String(body.faelligAm) : null;
  const prioritaet = ["niedrig", "normal", "hoch"].includes(String(body.prioritaet)) ? String(body.prioritaet) : "normal";
  let referenzJson: string | null = null;
  if (body.referenz && typeof body.referenz === "object") {
    const r = body.referenz as Record<string, unknown>;
    if (["rechnung", "beleg", "patient", "plan"].includes(String(r.art)) && Number(r.id) > 0) {
      referenzJson = JSON.stringify({ art: String(r.art), id: Number(r.id) });
    }
  }
  const [{ id }] = await getDb()
    .insert(agentAufgaben)
    .values({ text, quelle: "agent", faelligAm, prioritaet, referenzJson })
    .$returningId();
  await audit("aufgabe_angelegt", { id, text, faelligAm, prioritaet });
  return c.json({ ok: true, id });
});

app.post("/aufgaben/:id/erledigt", async (c) => {
  const id = Number(c.req.param("id"));
  const db = getDb();
  const aufgabe = await db.query.agentAufgaben.findFirst({ where: eq(agentAufgaben.id, id) });
  if (!aufgabe) return c.json({ fehler: "Aufgabe nicht gefunden." }, 404);
  await db
    .update(agentAufgaben)
    .set({ erledigt: !aufgabe.erledigt, erledigtAm: aufgabe.erledigt ? null : new Date() })
    .where(eq(agentAufgaben.id, id));
  await audit("aufgabe_erledigt_gewechselt", { id, erledigt: !aufgabe.erledigt });
  return c.json({ ok: true, erledigt: !aufgabe.erledigt });
});

// ── Schreiben ──────────────────────────────────────────────────────────────
app.post("/kunde", async (c) => {
  const body = await bodyLesen(c);
  const name = String(body.name ?? "").trim();
  if (!name) return c.json({ fehler: "name fehlt." }, 400);
  const db = getDb();
  const [{ id }] = await db
    .insert(customers)
    .values({
      name,
      zusatz: body.zusatz ? String(body.zusatz) : null,
      strasse: String(body.strasse ?? "—"),
      plz: String(body.plz ?? "—"),
      ort: String(body.ort ?? "—"),
      land: body.land ? String(body.land) : "Deutschland",
      email: body.email ? String(body.email) : null,
    })
    .$returningId();
  await audit("kunde_angelegt", { id, name });
  return c.json({ ok: true, id, name });
});

// Zwei Pfade, ein Handler: kanonisch + Alias (kein Redirect!)
const rechnungEntwurfHandler = async (c: Context) => {
  const body = await bodyLesen(c);
  const db = getDb();

  // Kunde: per ID oder per Namen (Fuzzy)
  let kunde: typeof customers.$inferSelect | undefined;
  if (body.kundenId) {
    kunde = await db.query.customers.findFirst({ where: eq(customers.id, Number(body.kundenId)) });
  } else if (body.kunde) {
    const alle = await db.select().from(customers);
    const t = besterTreffer(alle, String(body.kunde), (k) => k.name);
    kunde = t?.treffer;
  }
  if (!kunde) return c.json({ fehler: "Kunde nicht gefunden (kundenId oder kunde als Name angeben)." }, 404);

  const items = Array.isArray(body.items) ? body.items : [];
  if (items.length === 0) return c.json({ fehler: "items fehlt: [{bezeichnung, menge?, einzelpreis, ustSatz?}]" }, 400);
  const positionen = items.map((it: Record<string, unknown>, i: number) => ({
    position: i + 1,
    bezeichnung: String(it.bezeichnung ?? "").slice(0, 500),
    beschreibung: it.beschreibung ? String(it.beschreibung) : null,
    menge: String(it.menge ?? "1"),
    einheit: String(it.einheit ?? "Stück"),
    einzelpreis: String(it.einzelpreis ?? "0"),
    ustSatz: [19, 7, 0].includes(Number(it.ustSatz)) ? Number(it.ustSatz) : 19,
  }));
  if (positionen.some((p: { bezeichnung: string }) => !p.bezeichnung)) return c.json({ fehler: "Jede Position braucht eine bezeichnung." }, 400);

  const settings = await db.query.companySettings.findFirst({ where: eq(companySettings.id, 1) });
  const zielTage = kunde.zahlungszielTage ?? settings?.standardZahlungsziel ?? 14;
  const heuteD = new Date();
  const faellig = new Date(heuteD.getTime() + zielTage * 86400000);
  const fmt = (d: Date) => d.toISOString().slice(0, 10);
  const standardBank = await db.query.bankAccounts.findFirst({ where: (b, { eq: e }) => e(b.istStandard, true) });

  const totals = computeTotals(positionen);
  const [{ id }] = await db
    .insert(invoices)
    .values({
      customerId: kunde.id,
      rechnungsdatum: fmt(heuteD),
      faelligkeitsdatum: fmt(faellig),
      bankAccountId: standardBank?.id ?? null,
      kundeName: kunde.name,
      kundeZusatz: kunde.zusatz,
      kundeStrasse: kunde.strasse,
      kundePlz: kunde.plz,
      kundeOrt: kunde.ort,
      kundeLand: kunde.land,
      pdfNotiz: body.pdfNotiz ? String(body.pdfNotiz) : null,
      // Proforma/Vorkasse + Behandlungszeitraum (Agent #110)
      typ: body.typ === "proforma" ? "proforma" : "standard",
      behandlungszeitraum: body.behandlungszeitraum ? String(body.behandlungszeitraum).slice(0, 200) : null,
      bemerkung: "Erstellt per Agent-API (Kimi Claw) — bitte prüfen.",
      netto: centToDecimal(totals.nettoCent),
      ust: centToDecimal(totals.ustCent),
      brutto: centToDecimal(totals.bruttoCent),
    })
    .$returningId();
  await db.insert(invoiceItems).values(
    positionen.map((p) => ({
      invoiceId: id,
      position: p.position,
      bezeichnung: p.bezeichnung,
      beschreibung: p.beschreibung,
      menge: p.menge,
      einheit: p.einheit,
      einzelpreis: p.einzelpreis,
      ustSatz: p.ustSatz,
    })),
  );
  await audit("rechnung_entwurf", { id, kunde: kunde.name, positionen: positionen.length, brutto: centToDecimal(totals.bruttoCent) });
  return c.json({ ok: true, id, kunde: kunde.name, brutto: centToDecimal(totals.bruttoCent), hinweis: "Entwurf angelegt — Freigabe erfolgt durch einen Menschen (oder Vollautomatik in Einstellungen)." });
};
// Doppel-Registrierung: kanonischer Pfad + Alias (kein Redirect — 307 ließ
// bei manchen Clients den Authorization-Header fallen, Feldbericht Axon).
app.post("/rechnung-entwurf", rechnungEntwurfHandler);
app.post("/rechnungen", rechnungEntwurfHandler);

app.post("/rechnung/:id/versenden", async (c) => {
  const id = Number(c.req.param("id"));
  const body = await bodyLesen(c);
  const db = getDb();
  const r = await db.query.invoices.findFirst({ where: eq(invoices.id, id), with: { items: true, bankAccount: true } });
  if (!r) return c.json({ fehler: "Rechnung nicht gefunden." }, 404);
  if (r.status === "entwurf") return c.json({ fehler: "Rechnung ist noch Entwurf — erst finalisieren (bewusst nur per Hand oder späterer Freigabe-Stufe)." }, 409);

  const kundeRow = await db.query.customers.findFirst({ where: eq(customers.id, r.customerId) });
  const empfaenger = String(body.empfaenger ?? kundeRow?.email ?? "").trim();
  if (!empfaenger) return c.json({ fehler: "Keine Empfänger-Adresse (empfaenger angeben oder beim Kunden hinterlegen)." }, 400);

  // Granulare Autonomie (1.14.0): vollautomatik ODER Token-Freigabeliste
  const erlaubnis = await versandErlaubt(c, [empfaenger]);
  if (!erlaubnis.ok) {
    return c.json(
      {
        fehler: "Versand gesperrt: weder Stufe „vollautomatik“ noch Token-Freigabeliste deckt den Empfänger ab. Alternative: GET /rechnung/:id/pdf + Versand durch einen Menschen.",
      },
      403,
    );
  }

  const { ladeRechnungsBeleg } = await import("./pdfBelege");
  const { renderBelegPdf } = await import("./pdf");
  const { ladeSmtp } = await import("./lib/smtp");
  const { ladeDesign, ladeFirmaLive } = await import("./pdfBelege");
  const { mailLog } = await import("@db/schema");

  const { beleg, dateiname } = await ladeRechnungsBeleg(id);
  const pdf = await renderBelegPdf(beleg, await ladeDesign());
  const betreff = String(body.betreff ?? `Rechnung ${r.nummer ?? id}`);
  const text = String(body.text ?? `Anbei Ihre Rechnung ${r.nummer ?? id} als PDF.`);
  const { transporter, absender } = await ladeSmtp();

  let erfolg = true;
  let fehler: string | null = null;
  try {
    await transporter.sendMail({
      from: `"${absender}" <${(await ladeFirmaLive()).email ?? absender}>`,
      to: empfaenger,
      subject: betreff,
      text,
      attachments: [{ filename: `Rechnung ${dateiname}.pdf`, content: pdf, contentType: "application/pdf" }],
    });
  } catch (e) {
    erfolg = false;
    fehler = e instanceof Error ? e.message : String(e);
  }
  await db.insert(mailLog).values({ belegArt: "invoice", belegId: id, empfaenger, betreff, erfolg, fehler });
  await audit("rechnung_versendet", { id, empfaenger, erfolg, fehler });
  if (!erfolg) return c.json({ fehler: `Versand fehlgeschlagen: ${fehler}` }, 502);
  return c.json({ ok: true, empfaenger });
});

// ══════════════════════════════════════════════════════════════════════════
// ── PaWaWi-Domäne (1.13.0): Patienten, Therapiepläne, Termine, Rezepte ─────
// Pseudonymisierung an der API-Grenze: Die KI arbeitet mit P-Nummern,
// Jahrgang und Ort. Klarnamen, volle Adressen, E-Mails und Geburtsdaten
// bleiben im System (Einstellungen → Agent-API, Standard: an).
// ══════════════════════════════════════════════════════════════════════════

async function pseudonymAn(): Promise<boolean> {
  const s = await getDb().query.companySettings.findFirst({
    where: eq(companySettings.id, 1),
    columns: { agentPseudonym: true },
  });
  return s?.agentPseudonym ?? true;
}

type Kunde = typeof customers.$inferSelect;

/** Patient in der Agent-Ansicht: pseudonymisiert ODER voll (je nach Schalter). */
function patientMaske(k: Kunde, pseudo: boolean) {
  if (!pseudo) {
    return {
      id: k.id, pseudonym: k.synonym, name: k.name, geburtsdatum: k.geburtsdatum,
      strasse: k.strasse, plz: k.plz, ort: k.ort, email: k.email, telefon: k.telefon,
      patientenNr: k.patientenNr, krankenkasse: k.krankenkasse, tags: k.tags,
    };
  }
  // Strenger Modus (Gesundheitsdaten): kein Name, keine vollständige Adresse,
  // nur Jahrgang statt Geburtsdatum, keine Kontaktdaten.
  return {
    id: k.id,
    pseudonym: k.synonym,
    jahrgang: k.geburtsdatum ? Number(String(k.geburtsdatum).slice(0, 4)) : null,
    ort: k.ort,
    tags: k.tags,
  };
}

// ── Patienten: suchen, lesen, anlegen (mit Dubletten-Prüfung) ──────────────
app.get("/patienten", async (c) => {
  const pseudo = await pseudonymAn();
  const q = (c.req.query("q") ?? "").trim();
  const limit = Math.max(1, Math.min(100, Number(c.req.query("limit") ?? "50")));
  const db = getDb();
  const rows = q
    ? await db.select().from(customers).where(like(customers.name, `%${q}%`)).limit(limit)
    : await db.select().from(customers).orderBy(asc(customers.name)).limit(limit);
  return c.json({
    anzahl: rows.length,
    pseudonymisiert: pseudo,
    patienten: rows.map((k) => patientMaske(k, pseudo)),
  });
});

app.get("/patient/nach-name/:name", async (c) => {
  const pseudo = await pseudonymAn();
  const name = decodeURIComponent(c.req.param("name") ?? "").trim();
  if (name.length < 2) return c.json({ fehler: "Name zu kurz (min. 2 Zeichen)." }, 400);
  const alle = await getDb().select().from(customers);
  const { fuzzyScore } = await import("@contracts/fuzzy");
  const kandidaten = alle
    .map((k) => ({ k, roh: fuzzyScore(k.name, name) }))
    .filter((x): x is { k: Kunde; roh: number } => x.roh !== null && x.roh >= 40)
    .sort((a, b) => b.roh - a.roh)
    .slice(0, 5)
    .map((x) => ({ k: x.k, score: Math.min(1, Math.round((x.roh / 100) * 100) / 100) }));
  return c.json({
    anzahl: kandidaten.length,
    kandidaten: kandidaten.map((x) => ({ ...patientMaske(x.k, pseudo), score: Math.round(x.score * 100) / 100 })),
  });
});

app.get("/patient/:id", async (c) => {
  const pseudo = await pseudonymAn();
  const id = Number(c.req.param("id"));
  const k = await getDb().query.customers.findFirst({ where: eq(customers.id, id) });
  if (!k) return c.json({ fehler: "Patient nicht gefunden." }, 404);
  return c.json(patientMaske(k, pseudo));
});

app.post("/patient", async (c) => {
  const body = await bodyLesen(c);
  const name = String(body.name ?? "").trim();
  if (!name) return c.json({ fehler: "name fehlt (Format: „Nachname, Vorname“)." }, 400);
  const geb = body.geburtsdatum ? String(body.geburtsdatum).slice(0, 10) : null;
  if (geb && !/^\d{4}-\d{2}-\d{2}$/.test(geb)) {
    return c.json({ fehler: "geburtsdatum im Format JJJJ-MM-TT angeben." }, 400);
  }
  const db = getDb();

  // Dubletten-Prüfung: gleicher Name (case-insensitiv) + gleiches Geburtsdatum
  const namensTreffer = await db.select().from(customers).where(like(customers.name, name));
  const dublette = namensTreffer.find(
    (k) => k.name.toLowerCase() === name.toLowerCase() && (!geb || k.geburtsdatum === geb),
  );
  if (dublette) {
    return c.json({
      ok: false, fehler: "Patient existiert bereits (Name + Geburtsdatum).",
      vorhanden: { id: dublette.id, pseudonym: dublette.synonym },
    }, 409);
  }

  const id = await db.transaction(async (tx) => {
    const patientenNr = await naechstePatientenNr(tx);
    const [{ id: neuId }] = await tx
      .insert(customers)
      .values({
        name,
        geburtsdatum: geb,
        patientenNr,
        strasse: String(body.strasse ?? "—"),
        plz: String(body.plz ?? "—"),
        ort: String(body.ort ?? "—"),
        land: body.land ? String(body.land) : "Deutschland",
        email: body.email ? String(body.email) : null,
        telefon: body.telefon ? String(body.telefon) : null,
        krankenkasse: body.krankenkasse ? String(body.krankenkasse) : null,
      })
      .$returningId();
    await tx.update(customers).set({ synonym: `P-${String(neuId).padStart(4, "0")}` }).where(eq(customers.id, neuId));
    return neuId;
  });
  await audit("patient_angelegt", { id });
  return c.json({ ok: true, id, pseudonym: `P-${String(id).padStart(4, "0")}`, hinweis: "Patient angelegt — Stammdaten bitte in der Akte vervollständigen/prüfen." });
});

// ── Dokumente: Batch-Upload in die Akte (Bus #68, 1.18.0) ─────────────────
// Der Agent kann damit Scans/PDFs selbst ablegen — der bisher letzte
// manuelle Schritt im Workflow „Fotos → Plan → Akte". Optional OCR direkt
// beim Upload, damit der Inhalt später maschinell lesbar ist.
const DOK_TYPEN: Record<string, string> = {
  pdf: "application/pdf", jpg: "image/jpeg", jpeg: "image/jpeg",
  png: "image/png", webp: "image/webp", gif: "image/gif", heic: "image/heic",
  // 1.24.2 (Bus #178): Office-Formate (HKP/Drive-Migration) — OCR greift
  // hier nicht (nur pdf/bild), Datei wird trotzdem sauber abgelegt.
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  doc: "application/msword",
  xls: "application/vnd.ms-excel",
  csv: "text/csv",
};
const DOK_KATEGORIEN = ["befund", "arztbrief", "rezept", "einverstaendnis", "anamnesebogen", "sonstiges"] as const;
// Agenten-Begriffe → Katalog-Enum (labor/extern/therapieplan sind Praxis-Sprech)
const DOK_KATEGORIE_MAP: Record<string, string> = {
  labor: "befund", extern: "sonstiges", therapieplan: "sonstiges", scan: "sonstiges",
};

function mappeKategorie(k: unknown): string {
  const roh = String(k ?? "").trim().toLowerCase();
  if (!roh) return "sonstiges";
  return (DOK_KATEGORIEN as readonly string[]).includes(roh) ? roh : (DOK_KATEGORIE_MAP[roh] ?? "sonstiges");
}

app.post("/patient/:id/dokumente", async (c) => {
  const patientId = Number(c.req.param("id"));
  const body = await bodyLesen(c);
  const dateien = Array.isArray(body.dateien) ? body.dateien : null;
  if (!dateien || dateien.length === 0) {
    return c.json({ fehler: "dateien fehlt — Array aus {dateiname, base64, kategorie?, dokumentdatum?, notiz?}." }, 400);
  }
  if (dateien.length > 25) return c.json({ fehler: "Max. 25 Dateien pro Aufruf (Batch)." }, 400);
  const ocrGewuenscht = body.ocr === true;
  const db = getDb();
  const patient = await db.query.customers.findFirst({ where: eq(customers.id, patientId), columns: { id: true } });
  if (!patient) return c.json({ fehler: "Patient nicht gefunden." }, 404);

  const { documents } = await import("@db/schema");
  const { env } = await import("./lib/env");
  const fsP = await import("node:fs/promises");
  const pathM = await import("node:path");
  const cryptoM = await import("node:crypto");
  const { extrahiereAnhangText } = await import("./lib/anhangText");

  const ergebnisse: Record<string, unknown>[] = [];
  for (const d of dateien as Record<string, unknown>[]) {
    const dateiname = String(d.dateiname ?? "").trim().slice(0, 255);
    const ext = (dateiname.split(".").pop() ?? "").toLowerCase();
    const mime = DOK_TYPEN[ext];
    if (!dateiname || !mime) {
      ergebnisse.push({ ok: false, dateiname: dateiname || "?", fehler: "Typ nicht erlaubt (pdf/jpg/jpeg/png/webp/gif/heic)." });
      continue;
    }
    const buf = Buffer.from(String(d.base64 ?? ""), "base64");
    if (buf.length < 50) {
      ergebnisse.push({ ok: false, dateiname, fehler: "base64 fehlt oder Datei ist leer." });
      continue;
    }
    if (buf.length > 15 * 1024 * 1024) {
      ergebnisse.push({ ok: false, dateiname, fehler: "Datei zu groß (max. 15 MB je Datei)." });
      continue;
    }
    const dokumentdatum = /^\d{4}-\d{2}-\d{2}$/.test(String(d.dokumentdatum ?? ""))
      ? String(d.dokumentdatum) : null;

    // Datei ablegen
    const internerName = `${Date.now()}-${cryptoM.randomBytes(6).toString("hex")}.${ext}`;
    const ordner = String(patientId);
    const relativerPfad = `${ordner}/${internerName}`;
    await fsP.mkdir(pathM.join(env.uploadDir, ordner), { recursive: true });
    await fsP.writeFile(pathM.join(env.uploadDir, relativerPfad), buf);

    // Optional OCR direkt beim Upload (Scans ohne Textebene bleiben sonst blind)
    let ocrStatus: string | null = null;
    let ocrText: string | null = null;
    if (ocrGewuenscht) {
      const erg = await extrahiereAnhangText(buf, mime);
      ocrStatus = !erg.ok ? "keiner" : erg.methode === "pdftotext" ? "text" : "ocr";
      ocrText = erg.ok ? (erg.text ?? null) : null;
    }

    const [{ id }] = await db
      .insert(documents)
      .values({
        patientId,
        kategorie: mappeKategorie(d.kategorie) as "sonstiges",
        dateiname,
        dateipfad: relativerPfad,
        mimeType: mime,
        groesse: buf.length,
        notiz: d.notiz ? String(d.notiz).slice(0, 500) : null,
        dokumentdatum,
        quelle: "agent",
        ocrText,
        ocrStatus,
      })
      .$returningId();
    ergebnisse.push({ ok: true, id, dateiname, kategorie: mappeKategorie(d.kategorie), extraktionsStatus: ocrStatus ?? (ocrGewuenscht ? "keiner" : null) });
  }
  const okAnzahl = ergebnisse.filter((e) => e.ok === true).length;
  await audit("dokumente_hochgeladen", { patientId, anzahl: okAnzahl, gesamt: dateien.length, ocr: ocrGewuenscht });
  return c.json({
    ok: okAnzahl > 0,
    hochgeladen: okAnzahl,
    fehlgeschlagen: dateien.length - okAnzahl,
    ergebnisse,
  }, okAnzahl === 0 ? 400 : 200);
});

// Dokumente einer Akte auflisten (mit Extraktions-Status)
app.get("/patient/:id/dokumente", async (c) => {
  const patientId = Number(c.req.param("id"));
  const rows = await db_queryDocs(patientId);
  return c.json({
    anzahl: rows.length,
    dokumente: rows,
  });
});

async function db_queryDocs(patientId: number) {
  const { documents } = await import("@db/schema");
  const rows = await getDb().query.documents.findMany({
    where: eq(documents.patientId, patientId),
    orderBy: [desc(documents.createdAt)],
    limit: 200,
  });
  return rows.map((r) => ({
    id: r.id, dateiname: r.dateiname, kategorie: r.kategorie, groesse: r.groesse,
    dokumentdatum: r.dokumentdatum, notiz: r.notiz, quelle: r.quelle,
    extraktionsStatus: r.ocrStatus, hochgeladenAm: r.createdAt,
  }));
}

// Text eines Dokuments lesen (aus ocrText oder on-demand Extraktion)
app.get("/dokument/:id/text", async (c) => {
  const id = Number(c.req.param("id"));
  const { documents } = await import("@db/schema");
  const db = getDb();
  const d = await db.query.documents.findFirst({ where: eq(documents.id, id) });
  if (!d) return c.json({ ok: false, fehler: "Dokument nicht gefunden." }, 404);
  if (d.ocrText) {
    return c.json({ ok: true, id, dateiname: d.dateiname, extraktionsStatus: d.ocrStatus, text: d.ocrText });
  }
  // On-demand: jetzt extrahieren und Ergebnis dauerhaft ablegen
  const { env } = await import("./lib/env");
  const { readFile } = await import("node:fs/promises");
  const pathM = await import("node:path");
  const { extrahiereAnhangText } = await import("./lib/anhangText");
  try {
    const buf = await readFile(pathM.join(env.uploadDir, d.dateipfad));
    const erg = await extrahiereAnhangText(buf, d.mimeType ?? "application/pdf");
    const status = !erg.ok ? "keiner" : erg.methode === "pdftotext" ? "text" : "ocr";
    await db.update(documents)
      .set({ ocrText: erg.ok ? (erg.text ?? null) : null, ocrStatus: status })
      .where(eq(documents.id, id));
    if (!erg.ok) return c.json({ ok: false, id, extraktionsStatus: status, fehler: erg.fehler }, 422);
    return c.json({ ok: true, id, dateiname: d.dateiname, extraktionsStatus: status, text: erg.text });
  } catch (e) {
    return c.json({ ok: false, fehler: e instanceof Error ? e.message : String(e) }, 500);
  }
});

// ── Therapiepläne: lesen + Entwurf anlegen ─────────────────────────────────
app.get("/therapieplaene", async (c) => {
  const pseudo = await pseudonymAn();
  const db = getDb();
  const bed = [];
  if (c.req.query("patientId")) bed.push(eq(therapyPlans.patientId, Number(c.req.query("patientId"))));
  if (c.req.query("status")) bed.push(eq(therapyPlans.status, c.req.query("status") as "geplant"));
  bed.push(isNull(therapyPlans.geloeschtAm));
  const plaene = await db.query.therapyPlans.findMany({
    where: bed.length ? and(...bed) : undefined,
    orderBy: [desc(therapyPlans.createdAt)],
    with: { patient: { columns: { id: true, name: true, synonym: true, geburtsdatum: true, ort: true } } },
    limit: 100,
  });
  const zaehler = await db.select({ planId: planEntries.planId, n: planEntries.id }).from(planEntries);
  const anzahlJe = new Map<number, number>();
  for (const z of zaehler) anzahlJe.set(z.planId, (anzahlJe.get(z.planId) ?? 0) + 1);
  return c.json({
    anzahl: plaene.length,
    plaene: plaene.map((p) => ({
      id: p.id,
      patient: p.patient
        ? pseudo
          ? { id: p.patient.id, pseudonym: p.patient.synonym, jahrgang: p.patient.geburtsdatum ? Number(String(p.patient.geburtsdatum).slice(0, 4)) : null, ort: p.patient.ort }
          : { id: p.patient.id, name: p.patient.name, pseudonym: p.patient.synonym }
        : null,
      titel: p.titel,
      vonDatum: p.vonDatum,
      bisDatum: p.bisDatum,
      status: p.status,
      anzahlEintraege: anzahlJe.get(p.id) ?? 0,
    })),
  });
});

app.get("/therapieplan/:id", async (c) => {
  const pseudo = await pseudonymAn();
  const id = Number(c.req.param("id"));
  const p = await getDb().query.therapyPlans.findFirst({
    where: eq(therapyPlans.id, id),
    with: {
      patient: { columns: { id: true, name: true, synonym: true, geburtsdatum: true, ort: true } },
      entries: { orderBy: [asc(planEntries.datum), asc(planEntries.zeitVon), asc(planEntries.reihenfolge)] },
    },
  });
  if (!p) return c.json({ fehler: "Therapieplan nicht gefunden." }, 404);
  return c.json({
    id: p.id,
    patient: p.patient
      ? pseudo
        ? { id: p.patient.id, pseudonym: p.patient.synonym, jahrgang: p.patient.geburtsdatum ? Number(String(p.patient.geburtsdatum).slice(0, 4)) : null, ort: p.patient.ort }
        : { id: p.patient.id, name: p.patient.name, pseudonym: p.patient.synonym }
      : null,
    titel: p.titel,
    vonDatum: p.vonDatum,
    bisDatum: p.bisDatum,
    status: p.status,
    diagnoseZiele: p.diagnoseZiele,
    eintraege: p.entries.map((e) => ({
      id: e.id, datum: e.datum, zeitVon: e.zeitVon, zeitBis: e.zeitBis,
      leistungId: e.leistungId, leistung: e.leistungText,
      menge: Number(e.menge), raum: e.raum, status: e.status,
    })),
  });
});

const DATUM_ISO = /^\d{4}-\d{2}-\d{2}$/;
const ZEIT = /^([01]\d|2[0-3]):[0-5]\d$/;

// Zwei Pfade, ein Handler: kanonisch + Alias (kein Redirect!)
const therapieplanEntwurfHandler = async (c: Context) => {
  const body = await bodyLesen(c);
  const db = getDb();

  // Patient: per ID oder per Namen (Fuzzy)
  let patient: Kunde | undefined;
  if (body.patientId) {
    patient = await db.query.customers.findFirst({ where: eq(customers.id, Number(body.patientId)) });
  } else if (body.patient) {
    const alle = await db.select().from(customers);
    patient = besterTreffer(alle, String(body.patient), (k) => k.name)?.treffer;
  }
  if (!patient) {
    return c.json({ fehler: "Patient nicht gefunden (patientId oder patient als Name; ggf. vorher POST /patient)." }, 404);
  }

  const vonDatum = String(body.vonDatum ?? "");
  const bisDatum = String(body.bisDatum ?? "");
  if (!DATUM_ISO.test(vonDatum) || !DATUM_ISO.test(bisDatum)) {
    return c.json({ fehler: "vonDatum und bisDatum im Format JJJJ-MM-TT nötig." }, 400);
  }
  if (bisDatum < vonDatum) return c.json({ fehler: "bisDatum liegt vor vonDatum." }, 400);

  const eintraege = Array.isArray(body.eintraege) ? body.eintraege : [];
  if (eintraege.length === 0 || eintraege.length > 500) {
    return c.json({ fehler: "eintraege fehlt: [{datum, zeitVon?, leistungText | leistungId, menge?}] (1–500)." }, 400);
  }
  const katalog = new Map((await db.select().from(products)).map((p) => [p.id, p]));
  const sauber: {
    datum: string; zeitVon: string | null; zeitBis: string | null;
    leistungId: number | null; leistungText: string | null; menge: string; raum: string | null;
  }[] = [];
  for (const [i, e] of eintraege.entries()) {
    const r = e as Record<string, unknown>;
    const datum = String(r.datum ?? "");
    if (!DATUM_ISO.test(datum)) return c.json({ fehler: `Eintrag ${i + 1}: datum im Format JJJJ-MM-TT nötig.` }, 400);
    if (datum < vonDatum || datum > bisDatum) return c.json({ fehler: `Eintrag ${i + 1}: datum außerhalb des Plan-Zeitraums.` }, 400);
    const zeitVon = r.zeitVon ? String(r.zeitVon) : null;
    const zeitBis = r.zeitBis ? String(r.zeitBis) : null;
    if (zeitVon && !ZEIT.test(zeitVon)) return c.json({ fehler: `Eintrag ${i + 1}: zeitVon als SS:MM.` }, 400);
    if (zeitBis && !ZEIT.test(zeitBis)) return c.json({ fehler: `Eintrag ${i + 1}: zeitBis als SS:MM.` }, 400);
    let leistungId: number | null = null;
    let leistungText: string | null = r.leistungText ? String(r.leistungText).slice(0, 255) : null;
    if (r.leistungId) {
      const prod = katalog.get(Number(r.leistungId));
      if (!prod) return c.json({ fehler: `Eintrag ${i + 1}: leistungId ${r.leistungId} nicht im Katalog (GET /leistungskatalog).` }, 404);
      leistungId = prod.id;
      if (!leistungText) leistungText = prod.name;
    }
    if (!leistungText && !leistungId) {
      return c.json({ fehler: `Eintrag ${i + 1}: leistungText oder leistungId nötig.` }, 400);
    }
    sauber.push({
      datum, zeitVon, zeitBis, leistungId, leistungText,
      menge: String(r.menge ?? "1"), raum: r.raum ? String(r.raum).slice(0, 100) : null,
    });
  }

  const planId = await db.transaction(async (tx) => {
    const [{ id: neuId }] = await tx
      .insert(therapyPlans)
      .values({
        patientId: patient!.id,
        titel: body.titel ? String(body.titel).slice(0, 255) : `Therapieplan ${vonDatum} – ${bisDatum}`,
        vonDatum,
        bisDatum,
        diagnoseZiele: body.diagnoseZiele ? String(body.diagnoseZiele).slice(0, 4000) : null,
        status: "geplant",
        notizen: "Erstellt per Agent-API (Kimi Claw) — bitte prüfen und aktivieren.",
      })
      .$returningId();
    // Reihenfolge je Tag in der übergebenen Reihenfolge nummerieren
    const zaehlerJeTag = new Map<string, number>();
    await tx.insert(planEntries).values(
      sauber.map((e) => {
        const n = (zaehlerJeTag.get(e.datum) ?? 0) + 1;
        zaehlerJeTag.set(e.datum, n);
        return { ...e, planId: neuId, reihenfolge: n };
      }),
    );
    return neuId;
  });
  await audit("therapieplan_entwurf", { planId, patientId: patient.id, eintraege: sauber.length });
  return c.json({
    ok: true,
    id: planId,
    patient: { id: patient.id, pseudonym: patient.synonym },
    eintraege: sauber.length,
    hinweis: "Plan als „geplant“ angelegt — die Praxis prüft und aktiviert ihn (Status bleibt bewusst beim Menschen).",
  });
};
// Doppel-Registrierung: kanonischer Pfad + Alias (kein Redirect — 307 ließ
// bei manchen Clients den Authorization-Header fallen, Feldbericht Axon).
app.post("/therapieplan-entwurf", therapieplanEntwurfHandler);
app.post("/therapieplan", therapieplanEntwurfHandler);

// ── Export: PDF (Tageskarten für Patienten) + XLSX (Rohdaten) (1.29.0) ────
function planExportFehler(c: Context, e: unknown) {
  let status: 400 | 404 | 409 | 412 | 500 = 500;
  if (e instanceof TRPCError) {
    if (e.code === "BAD_REQUEST") status = 400;
    else if (e.code === "NOT_FOUND") status = 404;
    else if (e.code === "CONFLICT") status = 409;
    else if (e.code === "PRECONDITION_FAILED") status = 412;
  }
  return c.json({ fehler: e instanceof Error ? e.message : String(e) }, status);
}

app.get("/therapieplan/:id/pdf", async (c) => {
  const id = Number(c.req.param("id"));
  try {
    const caller = await rechnungCaller();
    const r = await caller.plaene.pdf({ id });
    await audit("plan_pdf_export", { id });
    return c.json({ ok: true, ...r, mime: "application/pdf" });
  } catch (e) {
    return planExportFehler(c, e);
  }
});

app.get("/therapieplan/:id/xlsx", async (c) => {
  const id = Number(c.req.param("id"));
  try {
    const caller = await rechnungCaller();
    const r = await caller.plaene.xlsx({ id });
    await audit("plan_xlsx_export", { id });
    return c.json({ ok: true, ...r, mime: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" });
  } catch (e) {
    return planExportFehler(c, e);
  }
});

// ── Termine (Kalender = Plan-Einträge mit Datum/Zeit) ──────────────────────
app.get("/termine", async (c) => {
  const pseudo = await pseudonymAn();
  const von = c.req.query("von") ?? heute();
  const bis = c.req.query("bis") ?? von;
  const patientId = c.req.query("patientId") ? Number(c.req.query("patientId")) : null;
  const db = getDb();
  const bed = [gte(planEntries.datum, von), lte(planEntries.datum, bis)];
  const rows = await db
    .select({ e: planEntries, plan: therapyPlans })
    .from(planEntries)
    .innerJoin(therapyPlans, eq(planEntries.planId, therapyPlans.id))
    .where(and(...bed))
    .orderBy(asc(planEntries.datum), asc(planEntries.zeitVon))
    .limit(500);
  const patienten = new Map<number, Kunde>();
  for (const k of await db.select().from(customers)) patienten.set(k.id, k);
  return c.json({
    von, bis,
    anzahl: rows.length,
    termine: rows
      .filter((r) => (patientId ? r.plan.patientId === patientId : true))
      .filter((r) => !r.plan.geloeschtAm)
      .map((r) => {
        const k = patienten.get(r.plan.patientId);
        return {
          eintragId: r.e.id,
          planId: r.plan.id,
          datum: r.e.datum,
          zeitVon: r.e.zeitVon,
          zeitBis: r.e.zeitBis,
          leistung: r.e.leistungText,
          raum: r.e.raum,
          status: r.e.status,
          patient: k ? patientMaske(k, pseudo) : null,
        };
      }),
  });
});

// ── Rezepte/Atteste: nur Metadaten (Inhalte bleiben lokal) ─────────────────
app.get("/rezepte", async (c) => {
  const pseudo = await pseudonymAn();
  const db = getDb();
  const patientId = c.req.query("patientId") ? Number(c.req.query("patientId")) : null;
  const rows = await db.query.rezepte.findMany({
    where: patientId ? eq(rezepte.patientId, patientId) : undefined,
    orderBy: [desc(rezepte.createdAt)],
    limit: 100,
  });
  // 1.21.1 (Bus #117): Auch hochgeladene Rezepte einbeziehen — Dateien mit
  // Kategorie „rezept" (z. B. per /patient/:id/dokumente hochgeladen) waren
  // bisher unsichtbar, die Liste „blieb bei alten Einträgen hängen".
  const { documents } = await import("@db/schema");
  const uploads = await db.query.documents.findMany({
    where: patientId
      ? and(eq(documents.patientId, patientId), eq(documents.kategorie, "rezept"))
      : eq(documents.kategorie, "rezept"),
    orderBy: [desc(documents.createdAt)],
    limit: 100,
  });
  const uploadIds = new Set(rows.map((r) => r.documentId).filter(Boolean));
  const patienten = new Map<number, Kunde>();
  for (const k of await db.select().from(customers)) patienten.set(k.id, k);
  const liste = [
    ...rows.map((r) => ({
      id: r.id,
      quelle: "rezept",
      typ: r.typ,
      status: r.status,
      version: r.aktuelleVersion,
      gruppeId: r.gruppeId,
      erstelltAm: r.createdAt,
      patient: r.patientId ? patientMaske(patienten.get(r.patientId)!, pseudo) : null,
      hinweis: "Nur Metadaten — PDF-Inhalte verlassen den Server nicht (Gesundheitsdaten).",
    })),
    ...uploads
      .filter((u) => !uploadIds.has(u.id))
      .map((u) => ({
        id: u.id,
        quelle: "dokument-upload" as const,
        typ: "rezept" as const,
        dateiname: u.dateiname,
        dokumentdatum: u.dokumentdatum,
        erstelltAm: u.createdAt,
        patient: u.patientId ? patientMaske(patienten.get(u.patientId)!, pseudo) : null,
        hinweis: "Hochgeladene Datei (kein PaWaWi-Rezept-Objekt) — Inhalt verlässt den Server nicht.",
      })),
  ].sort((a, b) => new Date(b.erstelltAm).getTime() - new Date(a.erstelltAm).getTime());
  return c.json({ anzahl: liste.length, rezepte: liste });
});

// ── Rezept erstellen (1.21.1, Bus #117): erstklassiges Objekt statt ───────
// Workaround über Dokument-Upload. Baut exakt das PDF, das die UI erzeugt
// (renderRezeptPdf, Signatur-Stempel), legt Dokument + rezepte-Zeile ab.
app.post("/rezept", async (c) => {
  const body = await bodyLesen(c);
  const db = getDb();
  const status = body.status === "entwurf" ? "entwurf" as const : "finalisiert" as const;

  let patient: Kunde | undefined;
  if (body.patientId) {
    patient = await db.query.customers.findFirst({ where: eq(customers.id, Number(body.patientId)) });
  } else if (body.patient) {
    const alle = await db.select().from(customers);
    const t = besterTreffer(alle, String(body.patient), (k) => k.name);
    patient = t?.treffer;
  }
  if (!patient) return c.json({ fehler: "Patient nicht gefunden (patientId oder patient als Name angeben)." }, 404);

  const positionen = Array.isArray(body.positionen) ? body.positionen : [];
  if (positionen.length === 0) {
    return c.json({ fehler: "positionen fehlt: [{name, staerke?, menge?, dosierung?, pzn?}]" }, 400);
  }
  if (positionen.length > 10) return c.json({ fehler: "Max. 10 Positionen pro Rezept." }, 400);
  const medikamente = positionen.map((p: Record<string, unknown>) => {
    const name = String(p.name ?? "").trim();
    if (!name) throw new Error("Jede Position braucht einen Namen.");
    return {
      name: name.slice(0, 300),
      staerke: p.staerke ? String(p.staerke).slice(0, 100) : undefined,
      menge: p.menge ? String(p.menge).slice(0, 100) : undefined,
      dosierung: p.dosierung ? String(p.dosierung).slice(0, 300) : undefined,
      pzn: p.pzn ? String(p.pzn).slice(0, 20) : undefined,
    };
  });

  const praxis = await db.query.companySettings.findFirst({ where: eq(companySettings.id, 1) });
  if (!praxis) return c.json({ fehler: "Praxisdaten fehlen (Einstellungen hinterlegen)." }, 409);

  const cryptoM = await import("node:crypto");
  const fsP = await import("node:fs/promises");
  const pathM = await import("node:path");
  const { documents, rezeptVersionen } = await import("@db/schema");
  const { env } = await import("./lib/env");
  const { renderRezeptPdf } = await import("./rezeptPdf");

  const heuteDe = new Date().toLocaleDateString("de-DE");
  const isoNachDe = (iso: string | null | undefined) =>
    iso ? iso.split("-").reverse().join(".") : null;
  const pdfBuf = await renderRezeptPdf({
    typ: "rezept",
    inhalt: { medikamente, hinweis: body.notiz ? String(body.notiz).slice(0, 1000) : undefined },
    patient: {
      name: patient.name,
      geburtsdatum: isoNachDe(patient.geburtsdatum),
      strasse: patient.strasse,
      plz: patient.plz,
      ort: patient.ort,
    },
    praxis: {
      name: praxis.name,
      strasse: praxis.strasse,
      plz: praxis.plz,
      ort: praxis.ort,
      telefon: praxis.telefon,
      email: praxis.email,
      arztNr: praxis.arztNr,
      betriebsstaettenNr: praxis.betriebsstaettenNr,
      fachrichtung: praxis.fachrichtung,
    },
    signaturBild: praxis.signaturBild,
    datum: heuteDe,
    entwurf: status === "entwurf",
  });

  const internerName = `${Date.now()}-${cryptoM.randomBytes(6).toString("hex")}.pdf`;
  const relativerPfad = `${patient.id}/${internerName}`;
  await fsP.mkdir(pathM.join(env.uploadDir, String(patient.id)), { recursive: true });
  await fsP.writeFile(pathM.join(env.uploadDir, relativerPfad), pdfBuf);

  const [{ id: documentId }] = await db
    .insert(documents)
    .values({
      patientId: patient.id,
      kategorie: "rezept",
      dateiname: `Privatrezept ${heuteDe}.pdf`,
      dateipfad: relativerPfad,
      mimeType: "application/pdf",
      groesse: pdfBuf.length,
      notiz: status === "entwurf" ? "Entwurf" : "Version 1",
      quelle: "agent",
    })
    .$returningId();

  const [{ id }] = await db
    .insert(rezepte)
    .values({
      patientId: patient.id,
      typ: "rezept",
      inhalt: JSON.stringify({ medikamente, hinweis: body.notiz ?? null }),
      status,
      aktuelleVersion: 1,
      finalizedAt: status === "finalisiert" ? new Date() : null,
      documentId,
    })
    .$returningId();
  await db.insert(rezeptVersionen).values({
    rezeptId: id,
    version: 1,
    inhalt: JSON.stringify({ medikamente, hinweis: body.notiz ?? null }),
    documentId,
  });

  const { schreibeTimeline } = await import("./lib/timeline");
  await schreibeTimeline({
    patientId: patient.id,
    typ: "dokument",
    titel: status === "entwurf" ? "Rezept-Entwurf erstellt (Agent)" : "Privatrezept erstellt (Agent)",
    beschreibung: medikamente.map((m) => m.name).join(", "),
  });
  await audit("rezept_erstellt", { id, patientId: patient.id, positionen: medikamente.length });
  return c.json({
    ok: true,
    id,
    documentId,
    patient: patient.synonym ?? `P-${String(patient.id).padStart(4, "0")}`,
    dateiname: `Privatrezept ${heuteDe}.pdf`,
    format: "a5",
    status,
    version: 1,
    hinweis: status === "entwurf" ? "Entwurf mit Wasserzeichen angelegt. Später per /rezept/:id/finalisieren abschließen." : "Rezept als PDF angelegt (A5, Signatur-Stempel). Nächster Schritt: Versand/Übergabe.",
  });
});

// ── Rezept-/Attest-Editor (1.30.0): lesen, versionieren, finalisieren ──────
function rezeptEditorFehler(c: Context, e: unknown) {
  let status: 400 | 404 | 409 | 412 | 500 = 500;
  if (e instanceof TRPCError) {
    if (e.code === "BAD_REQUEST") status = 400;
    else if (e.code === "NOT_FOUND") status = 404;
    else if (e.code === "CONFLICT") status = 409;
    else if (e.code === "PRECONDITION_FAILED") status = 412;
  }
  return c.json({ fehler: e instanceof Error ? e.message : String(e) }, status);
}

app.get("/rezept/:id", async (c) => {
  const id = Number(c.req.param("id"));
  const db = getDb();
  const r = await db.query.rezepte.findFirst({ where: eq(rezepte.id, id) });
  if (!r) return c.json({ fehler: "Dokument nicht gefunden." }, 404);
  const qes = await db.query.qesSignierungen.findFirst({
    where: eq(qesSignierungen.rezeptId, id),
    orderBy: [desc(qesSignierungen.createdAt)],
  });
  return c.json({
    ok: true,
    id: r.id,
    typ: r.typ,
    patientId: r.patientId,
    inhalt: JSON.parse(r.inhalt),
    gruppeId: r.gruppeId,
    status: r.status,
    version: r.aktuelleVersion,
    documentId: r.documentId,
    qesStatus: qes?.status ?? null,
    qesVersion: qes?.rezeptVersion ?? null,
    gesperrt: qes?.status === "ausstehend" || qes?.status === "signiert" || qes?.status === "versandt",
  });
});

app.put("/rezept/:id", async (c) => {
  const id = Number(c.req.param("id"));
  const body = await bodyLesen(c);
  try {
    const caller = await rechnungCaller();
    const r = await caller.rezepte.aktualisieren({
      id,
      inhalt: body.inhalt,
      basisVersion: body.basisVersion === undefined ? undefined : Number(body.basisVersion),
    });
    await audit("rezept_aktualisiert", { id, version: r.version });
    return c.json(r);
  } catch (e) {
    return rezeptEditorFehler(c, e);
  }
});

app.post("/rezept/:id/finalisieren", async (c) => {
  const id = Number(c.req.param("id"));
  const body = await bodyLesen(c);
  try {
    const caller = await rechnungCaller();
    const r = await caller.rezepte.finalisieren({
      id,
      basisVersion: body.basisVersion === undefined ? undefined : Number(body.basisVersion),
    });
    await audit("rezept_finalisiert", { id, version: r.version });
    return c.json(r);
  } catch (e) {
    return rezeptEditorFehler(c, e);
  }
});

app.get("/rezept/:id/vorschau", async (c) => {
  const id = Number(c.req.param("id"));
  const format = c.req.query("format") === "a4" ? "a4" as const : "a5" as const;
  try {
    const caller = await rechnungCaller();
    const r = await caller.rezepte.vorschauGespeichert({ id, format });
    await audit("rezept_vorschau", { id, format });
    return c.json({ ok: true, ...r, mime: "application/pdf" });
  } catch (e) {
    return rezeptEditorFehler(c, e);
  }
});

app.get("/rezept/:id/versionen", async (c) => {
  const id = Number(c.req.param("id"));
  try {
    const caller = await rechnungCaller();
    const r = await caller.rezepte.byId({ id });
    return c.json({
      ok: true,
      id,
      aktuelleVersion: r.aktuelleVersion,
      versionen: r.versionen.map((v) => ({
        version: v.version,
        dateiname: v.dokument.dateiname,
        groesse: v.dokument.groesse,
        erstelltAm: v.createdAt,
        ersteller: v.ersteller?.name ?? v.ersteller?.username ?? null,
      })),
    });
  } catch (e) {
    return rezeptEditorFehler(c, e);
  }
});

// ══════════════════════════════════════════════════════════════════════════
// ── Agent-API v3 (1.14.0, ReWaWi-Sync v1.17): Transparenz, Briefing, ───────
// ── Kunden-Suite, Rechnungs-Aktionen, Webhooks ─────────────────────────────
// ══════════════════════════════════════════════════════════════════════════

// ── Transparenz: vollständiges Aktions-Log ─────────────────────────────────
app.get("/audit-log", async (c) => {
  const von = c.req.query("von");
  const bis = c.req.query("bis");
  const aktion = c.req.query("aktion");
  const limit = Math.max(1, Math.min(500, Number(c.req.query("limit") ?? "100")));
  const bed = [];
  if (von) bed.push(gte(agentLog.createdAt, new Date(`${von}T00:00:00`)));
  if (bis) bed.push(lte(agentLog.createdAt, new Date(`${bis}T23:59:59`)));
  if (aktion) bed.push(eq(agentLog.aktion, aktion));
  const rows = await getDb().query.agentLog.findMany({
    where: bed.length ? and(...bed) : undefined,
    orderBy: [desc(agentLog.createdAt)],
    limit,
  });
  return c.json({ anzahl: rows.length, eintraege: rows });
});

// ── Morgen-Briefing: ein Call für den Tagesstart ───────────────────────────
app.get("/uebersicht/heute", async (c) => {
  const db = getDb();
  const h = heute();
  const pseudo = await pseudonymAn();
  const { bankTransaktionen } = await import("@db/schema");
  const { sql } = await import("drizzle-orm");

  const termineHeute = await db
    .select({ e: planEntries, plan: therapyPlans })
    .from(planEntries)
    .innerJoin(therapyPlans, eq(planEntries.planId, therapyPlans.id))
    .where(and(eq(planEntries.datum, h), isNull(therapyPlans.geloeschtAm)))
    .orderBy(asc(planEntries.zeitVon));

  const [offenBank] = await db
    .select({ n: sql<number>`COUNT(*)` })
    .from(bankTransaktionen)
    .where(and(eq(bankTransaktionen.status, "offen"), sql`${bankTransaktionen.invoiceId} IS NULL`, sql`${bankTransaktionen.incomingInvoiceId} IS NULL`));

  const aufgabenOffen = await db.select().from(agentAufgaben).where(eq(agentAufgaben.erledigt, false));

  const finale = await db.select().from(invoices).where(eq(invoices.status, "finalisiert"));
  const ueberfaellig = finale
    .filter((r) => Number(r.brutto) - Number(r.bezahltBetrag) > 0.004 && r.faelligkeitsdatum < h)
    .map((r) => ({ rechnungId: r.id, nummer: r.nummer, kundenId: r.customerId, offen: Number(r.brutto) - Number(r.bezahltBetrag), faelligkeitsdatum: r.faelligkeitsdatum }));

  const patienten = new Map<number, Kunde>();
  for (const k of await db.select().from(customers)) patienten.set(k.id, k);

  return c.json({
    datum: h,
    termineHeute: termineHeute.map((r) => ({
      eintragId: r.e.id, planId: r.plan.id, zeitVon: r.e.zeitVon, zeitBis: r.e.zeitBis,
      leistung: r.e.leistungText, raum: r.e.raum, status: r.e.status,
      patient: patienten.get(r.plan.patientId) ? patientMaske(patienten.get(r.plan.patientId)!, pseudo) : null,
    })),
    ueberfaelligeRechnungen: ueberfaellig,
    bankOffenOhneZuordnung: Number(offenBank?.n ?? 0),
    aufgabenOffen: aufgabenOffen.map((a) => ({ id: a.id, text: a.text, prioritaet: a.prioritaet, faelligAm: a.faelligAm })),
  });
});

// ── Zahlungsziele: was ist wann fällig (Mahnungen, offene Rechnungen, Eingang)
app.get("/zahlungsziele", async (c) => {
  const db = getDb();
  const von = c.req.query("von") ?? "2000-01-01";
  const bis = c.req.query("bis") ?? "2100-01-01";
  const h = heute();
  const eintraege: { art: string; datum: string; betrag: number; referenz: string; ueberfaellig: boolean }[] = [];

  const finale = await db.select().from(invoices).where(eq(invoices.status, "finalisiert"));
  for (const r of finale) {
    const offen = Number(r.brutto) - Number(r.bezahltBetrag);
    if (offen > 0.004 && r.faelligkeitsdatum >= von && r.faelligkeitsdatum <= bis) {
      eintraege.push({ art: "ausgangsrechnung", datum: r.faelligkeitsdatum, betrag: offen, referenz: r.nummer ?? `#${r.id}`, ueberfaellig: r.faelligkeitsdatum < h });
    }
  }
  const { incomingInvoices } = await import("@db/schema");
  const eingehend = await db.select().from(incomingInvoices);
  for (const r of eingehend) {
    if (r.bezahltAm) continue;
    const f = r.faelligkeitsdatum ?? r.rechnungsdatum;
    if (f >= von && f <= bis) {
      eintraege.push({ art: "eingangsrechnung", datum: f, betrag: Number(r.brutto), referenz: `${r.lieferantName} ${r.nummer}`, ueberfaellig: f < h });
    }
  }
  const mahnungen = await db.select().from(reminders);
  for (const m of mahnungen) {
    if (m.zahlungsfrist >= von && m.zahlungsfrist <= bis) {
      eintraege.push({ art: "mahnung", datum: m.zahlungsfrist, betrag: Number(m.offenBetrag), referenz: `Stufe ${m.stufe} (Rechnung #${m.invoiceId})`, ueberfaellig: m.zahlungsfrist < h });
    }
  }
  eintraege.sort((a, b) => (a.datum < b.datum ? -1 : 1));
  return c.json({ von, bis, anzahl: eintraege.length, eintraege });
});

// ── Kunden-Suite (ReWaWi-Parität; für Akten-Zwecke /patient* bevorzugen) ────
app.get("/kunde/:id", async (c) => {
  const pseudo = await pseudonymAn();
  const id = Number(c.req.param("id"));
  const k = await getDb().query.customers.findFirst({ where: eq(customers.id, id) });
  if (!k) return c.json({ fehler: "Kunde nicht gefunden." }, 404);
  return c.json(patientMaske(k, pseudo));
});

app.put("/kunde/:id", async (c) => {
  const id = Number(c.req.param("id"));
  const body = await bodyLesen(c);
  const db = getDb();
  const k = await db.query.customers.findFirst({ where: eq(customers.id, id) });
  if (!k) return c.json({ fehler: "Kunde nicht gefunden." }, 404);
  const felder = ["name", "zusatz", "strasse", "plz", "ort", "land", "email", "telefon", "krankenkasse", "geburtsdatum", "tags"] as const;
  const setze: Record<string, unknown> = {};
  for (const f of felder) if (body[f] !== undefined) setze[f] = body[f] === null ? null : String(body[f]);
  if (Object.keys(setze).length === 0) return c.json({ fehler: `Keine Felder zum Aktualisieren (erlaubt: ${felder.join(", ")}).` }, 400);
  await db.update(customers).set(setze).where(eq(customers.id, id));
  await audit("kunde_aktualisiert", { id, felder: Object.keys(setze) });
  return c.json({ ok: true, id, aktualisiert: Object.keys(setze) });
});

app.get("/kunde/nach-email/:email", async (c) => {
  const pseudo = await pseudonymAn();
  const email = decodeURIComponent(c.req.param("email") ?? "").toLowerCase().trim();
  if (!email.includes("@")) return c.json({ fehler: "E-Mail-Adresse angeben." }, 400);
  const alle = await getDb().select().from(customers);
  const treffer = alle.find((k) => k.email?.toLowerCase().trim() === email);
  if (!treffer) return c.json({ gefunden: false });
  return c.json({ gefunden: true, ...patientMaske(treffer, pseudo) });
});

app.get("/kunde/:id/rechnungen", async (c) => {
  const id = Number(c.req.param("id"));
  const rows = await getDb().query.invoices.findMany({
    where: eq(invoices.customerId, id),
    orderBy: [desc(invoices.rechnungsdatum)],
  });
  return c.json({
    kundenId: id,
    anzahl: rows.length,
    rechnungen: rows.map((r) => ({
      id: r.id, nummer: r.nummer, status: r.status, datum: r.rechnungsdatum,
      brutto: Number(r.brutto), bezahlt: Number(r.bezahltBetrag),
      offen: Number(r.brutto) - Number(r.bezahltBetrag),
    })),
  });
});

// ── Rechnungs-Aktionen: PDF, Zahlung, Storno ───────────────────────────────
app.get("/rechnung/:id/pdf", async (c) => {
  const id = Number(c.req.param("id"));
  const r = await getDb().query.invoices.findFirst({ where: eq(invoices.id, id) });
  if (!r) return c.json({ fehler: "Rechnung nicht gefunden." }, 404);
  // 1.28.2 (Bus #189): Auch Entwürfe komplett (Bankblock + Fußtext +
  // ENTWURF-Wasserzeichen) — Agent prüft vor Finalisierung, Mensch sendet.
  const { ladeRechnungsBeleg, ladeDesign } = await import("./pdfBelege");
  const { renderBelegPdf } = await import("./pdf");
  const { beleg, dateiname } = await ladeRechnungsBeleg(id);
  const pdf = await renderBelegPdf(beleg, await ladeDesign());
  return c.json({ ok: true, dateiname: `Rechnung-${dateiname}.pdf`, base64: pdf.toString("base64"), mime: "application/pdf" });
});

app.post("/rechnung/:id/zahlung", async (c) => {
  const id = Number(c.req.param("id"));
  const body = await bodyLesen(c);
  const db = getDb();
  const r = await db.query.invoices.findFirst({ where: eq(invoices.id, id) });
  if (!r) return c.json({ fehler: "Rechnung nicht gefunden." }, 404);
  if (r.status === "entwurf") return c.json({ fehler: "Entwurf muss zuerst finalisiert werden." }, 409);
  const datum = body.datum && /^\d{4}-\d{2}-\d{2}$/.test(String(body.datum)) ? String(body.datum) : heute();
  const betrag = body.betrag !== undefined ? String(Number(body.betrag).toFixed(2)) : r.brutto;
  await db
    .update(invoices)
    .set({ bezahltBetrag: betrag, bezahltAm: datum })
    .where(eq(invoices.id, id));
  await audit("rechnung_zahlung", { id, nummer: r.nummer, betrag, datum });
  return c.json({ ok: true, id, nummer: r.nummer, bezahltBetrag: betrag, bezahltAm: datum, hinweis: "Manuell gebucht — für den Bankabgleich zusätzlich POST /bankbuchung/:id/zuordnen nutzen." });
});

app.post("/rechnung/:id/stornieren", async (c) => {
  const id = Number(c.req.param("id"));
  const body = await bodyLesen(c);
  const db = getDb();
  const r = await db.query.invoices.findFirst({ where: eq(invoices.id, id), with: { items: true } });
  if (!r) return c.json({ fehler: "Rechnung nicht gefunden." }, 404);
  if (r.status === "entwurf") return c.json({ fehler: "Entwürfe löschen statt stornieren (DELETE /entwurf/:id)." }, 409);
  if (r.status === "storniert") return c.json({ fehler: "Rechnung ist bereits storniert." }, 409);
  const { creditNotes, creditNoteItems } = await import("@db/schema");
  const { nextNumber, formatCreditNoteNumber } = await import("./queries/invoicing");

  const nummer = await db.transaction(async (tx) => {
    // Gutschrift-Entwurf mit allen Positionen (Vollstorno)
    const [{ id: gId }] = await tx
      .insert(creditNotes)
      .values({
        invoiceId: r.id,
        datum: heute(),
        grund: body.grund ? String(body.grund).slice(0, 500) : "Storno per Agent-API (Kimi Claw)",
        kundeName: r.kundeName,
        kundeZusatz: r.kundeZusatz,
        kundeStrasse: r.kundeStrasse,
        kundePlz: r.kundePlz,
        kundeOrt: r.kundeOrt,
        kundeLand: r.kundeLand,
        netto: r.netto, ust: r.ust, brutto: r.brutto,
      })
      .$returningId();
    await tx.insert(creditNoteItems).values(
      r.items.map((it) => ({
        creditNoteId: gId,
        position: it.position,
        bezeichnung: it.bezeichnung,
        beschreibung: it.beschreibung,
        menge: it.menge,
        einheit: it.einheit,
        einzelpreis: it.einzelpreis,
        ustSatz: it.ustSatz,
      })),
    );
    // Finalisieren (ST-Nummer + Firmen-Snapshot) + Vollstorno-Buchung
    const settings = await tx.query.companySettings.findFirst({ where: eq(companySettings.id, 1) });
    const firmenSnapshot = JSON.stringify({
      name: settings?.name, strasse: settings?.strasse, plz: settings?.plz, ort: settings?.ort,
      land: settings?.land, handelsregister: settings?.handelsregister, steuernummer: settings?.steuernummer,
      ustIdNr: settings?.ustIdNr, email: settings?.email, telefon: settings?.telefon,
      webseite: settings?.webseite, fussText: settings?.fussText,
    });
    const n = await nextNumber(tx, "credit_note", 0);
    const nr = formatCreditNoteNumber(n);
    await tx
      .update(creditNotes)
      .set({ nummer: nr, status: "finalisiert", finalizedAt: new Date(), firmenSnapshot })
      .where(eq(creditNotes.id, gId));
    await tx.update(invoices).set({ status: "storniert" }).where(eq(invoices.id, r.id));
    return nr;
  });
  await audit("rechnung_storniert", { id, nummer: r.nummer, gutschrift: nummer });
  return c.json({ ok: true, rechnung: r.nummer, gutschrift: nummer, hinweis: "Vollstorno gebucht — GoBD-Gutschrift finalisiert." });
});

// ── Vorschuss/Proforma-Workflow (1.21.0, Agent #110) ───────────────────────
// Die Logik lebt in den tRPC-Prozeduren (GoBD-geprüft) — der Agent ruft sie
// über einen Caller auf, statt sie zu duplizieren.

/** Ruft den App-Router mit einem Admin-Kontext auf (Erster Admin der Instanz). */
async function rechnungCaller() {
  const { users } = await import("@db/schema");
  const admin = await getDb().query.users.findFirst({ where: eq(users.role, "admin") });
  if (!admin) throw new Error("Kein Admin-Nutzer in der Instanz gefunden.");
  const { appRouter } = await import("./router");
  return appRouter.createCaller({
    req: new Request("http://localhost/agent-bridge"),
    resHeaders: new Headers(),
    user: admin,
  });
}

app.post("/rechnung/:id/finalisieren", async (c) => {
  const id = Number(c.req.param("id"));
  try {
    const caller = await rechnungCaller();
    const r = await caller.invoices.finalize({ id });
    await audit("rechnung_finalisiert", { id, nummer: r.nummer });
    return c.json({ ok: true, ...r });
  } catch (e) {
    return c.json({ fehler: e instanceof Error ? e.message : String(e) }, 409);
  }
});

app.post("/rechnung/:id/vorkasse-setzen", async (c) => {
  const id = Number(c.req.param("id"));
  const body = await bodyLesen(c);
  const proformaId = body.proformaId === null || body.proformaId === undefined ? null : Number(body.proformaId);
  try {
    const caller = await rechnungCaller();
    await caller.invoices.vorkasseSetzen({ id, proformaId });
    await audit("vorkasse_gesetzt", { id, proformaId });
    return c.json({ ok: true, id, proformaId, hinweis: proformaId === null ? "Vorkassen-Verknüpfung entfernt." : "Vorkasse verrechnet (Abschlag = gezahlter Vorschuss)." });
  } catch (e) {
    return c.json({ fehler: e instanceof Error ? e.message : String(e) }, 409);
  }
});

app.post("/rechnung/:id/in-rechnung-umwandeln", async (c) => {
  const id = Number(c.req.param("id"));
  try {
    const caller = await rechnungCaller();
    const r = await caller.invoices.inRechnungUmwandeln({ id });
    await audit("proforma_umgewandelt", { id, neueId: r.id });
    return c.json({ ok: true, proformaId: id, rechnungId: r.id });
  } catch (e) {
    return c.json({ fehler: e instanceof Error ? e.message : String(e) }, 409);
  }
});

app.post("/rechnung/:id/gutschrift", async (c) => {
  const id = Number(c.req.param("id"));
  const body = await bodyLesen(c);
  const betrag = body.betrag !== undefined && body.betrag !== null ? Number(body.betrag) : null;
  try {
    if (betrag !== null && (!Number.isFinite(betrag) || betrag <= 0)) {
      return c.json({ fehler: "betrag muss eine positive Zahl sein (oder weglassen für Vollstorno)." }, 400);
    }
    const r = await getDb().query.invoices.findFirst({ where: eq(invoices.id, id) });
    if (!r) return c.json({ fehler: "Rechnung nicht gefunden." }, 404);
    const brutto = Number(r.brutto);
    if (betrag === null || Math.abs(betrag - brutto) < 0.005) {
      // Vollstorno: bestehende GoBD-Logik (finalisierte Gutschrift)
      const caller = await rechnungCaller();
      await caller.invoices.createCreditNote({ invoiceId: id, grund: body.grund ? String(body.grund) : undefined });
      await audit("gutschrift_voll", { id, nummer: r.nummer });
      return c.json({ ok: true, id, nummer: r.nummer, art: "vollstorno", hinweis: "GoBD-Gutschrift finalisiert." });
    }
    // Teilkorrektur: Gutschrift-ENTWURF mit einer Korrekturposition (0 % USt)
    const { creditNotes, creditNoteItems } = await import("@db/schema");
    const db = getDb();
    const [{ id: gId }] = await db
      .insert(creditNotes)
      .values({
        invoiceId: id,
        datum: heute(),
        grund: (body.grund ? String(body.grund) : "Teilkorrektur") + " (Agent-API)",
        kundeName: r.kundeName,
        kundeZusatz: r.kundeZusatz,
        kundeStrasse: r.kundeStrasse,
        kundePlz: r.kundePlz,
        kundeOrt: r.kundeOrt,
        kundeLand: r.kundeLand,
        netto: betrag.toFixed(2),
        ust: "0.00",
        brutto: betrag.toFixed(2),
        status: "entwurf",
      })
      .$returningId();
    await db.insert(creditNoteItems).values({
      creditNoteId: gId,
      position: 1,
      bezeichnung: "Korrektur (Teilgutschrift)",
      menge: "1",
      einheit: "Stück",
      einzelpreis: betrag.toFixed(2),
      ustSatz: 0,
    });
    await audit("gutschrift_teil_entwurf", { id, gutschriftId: gId, betrag });
    return c.json({ ok: true, id, gutschriftId: gId, betrag: betrag.toFixed(2), art: "teilgutschrift_entwurf", hinweis: "Teilgutschrift als ENTWURF angelegt — Finalisierung erfolgt durch einen Menschen (GoBD)." });
  } catch (e) {
    return c.json({ fehler: e instanceof Error ? e.message : String(e) }, 409);
  }
});

// ── Webhooks verwalten ─────────────────────────────────────────────────────
app.get("/webhooks", async (c) => {
  const { webhooks } = await import("@db/schema");
  return c.json({ webhooks: await getDb().select().from(webhooks) });
});

app.post("/webhooks", async (c) => {
  const body = await bodyLesen(c);
  const ereignis = String(body.ereignis ?? "").trim();
  const url = String(body.url ?? "").trim();
  if (!["bankbuchung.neu"].includes(ereignis)) {
    return c.json({ fehler: "ereignis unbekannt — derzeit: bankbuchung.neu (mail.neu folgt mit dem Mail-Modul)." }, 400);
  }
  if (!/^https?:\/\//.test(url)) return c.json({ fehler: "url muss mit http(s):// beginnen." }, 400);
  const { webhooks } = await import("@db/schema");
  const [{ id }] = await getDb().insert(webhooks).values({ ereignis, url }).$returningId();
  await audit("webhook_registriert", { id, ereignis, url });
  return c.json({ ok: true, id });
});

app.delete("/webhooks/:id", async (c) => {
  const id = Number(c.req.param("id"));
  const { webhooks } = await import("@db/schema");
  const w = await getDb().query.webhooks.findFirst({ where: eq(webhooks.id, id) });
  if (!w) return c.json({ fehler: "Webhook nicht gefunden." }, 404);
  await getDb().delete(webhooks).where(eq(webhooks.id, id));
  await audit("webhook_geloescht", { id, ereignis: w.ereignis });
  return c.json({ ok: true });
});


// ══════════════════════════════════════════════════════════════════════════
// ── Mail-Modul (1.15.0, ReWaWi-Sync v1.15–v1.17): Postfach, Entwürfe, ─────
// ── Versand, Belege, Kontakte — pseudonymisiert wie gehabt ────────────────
// ══════════════════════════════════════════════════════════════════════════
app.get("/mails", async (c) => {
  const { mailMails } = await import("@db/schema");
  const { and, desc, eq, gte, lte, like: driLike, or, sql } = await import("drizzle-orm");
  const { ladeSynonymKarte, maskiereGegenstelle } = await import("./lib/pseudonym");
  const karte = await ladeSynonymKarte();
  const q = c.req.query("q")?.trim();
  const ordner = c.req.query("ordner");
  const limit = Math.min(100, Number(c.req.query("limit") ?? 40));
  const offset = Math.max(0, Number(c.req.query("offset") ?? 0) || 0);
  const von = c.req.query("von")?.trim();
  const bis = c.req.query("bis")?.trim();
  const bedingungen = [];
  if (ordner) bedingungen.push(eq(mailMails.ordner, ordner));
  if (c.req.query("nurUngelesene") === "1" || c.req.query("nurUngelesene") === "true") {
    bedingungen.push(eq(mailMails.gelesen, false));
  }
  if (c.req.query("nurMitAnhang") === "1" || c.req.query("nurMitAnhang") === "true") {
    bedingungen.push(sql`JSON_LENGTH(${mailMails.anhaenge}) > 0`);
  }
  if (von && /^\d{4}-\d{2}-\d{2}$/.test(von)) bedingungen.push(gte(mailMails.datum, new Date(`${von}T00:00:00`)));
  if (bis && /^\d{4}-\d{2}-\d{2}$/.test(bis)) bedingungen.push(lte(mailMails.datum, new Date(`${bis}T23:59:59`)));
  if (q) {
    const muster = `%${q}%`;
    bedingungen.push(
      or(
        driLike(mailMails.betreff, muster),
        driLike(mailMails.absenderName, muster),
        driLike(mailMails.absenderAdresse, muster),
        driLike(mailMails.textPlain, muster),
      ),
    );
  }
  const rows = await getDb()
    .select()
    .from(mailMails)
    .where(bedingungen.length ? and(...bedingungen) : undefined)
    .orderBy(desc(mailMails.datum), desc(mailMails.id))
    .limit(limit)
    .offset(offset);
  return c.json({
    anzahl: rows.length,
    offset,
    mails: rows.map((m) => ({
      id: m.id, ordner: m.ordner, betreff: m.betreff,
      absender: maskiereGegenstelle(karte, m.absenderName ?? m.absenderAdresse ?? ""),
      datum: m.datum, gelesen: m.gelesen,
      anzahlAnhaenge: m.anhaenge ? (JSON.parse(m.anhaenge) as unknown[]).length : 0,
    })),
  });
});

/** Sofort-Sync (optional gezielt: {kontoId?, ordner?} im Body). Wasserzeichen-Backfill läuft dabei weiter Richtung Vergangenheit. */
app.post("/mails/sync", async (c) => {
  const { emailKonten } = await import("@db/schema");
  const { synchronisiereKonto } = await import("./imapDienst");
  let kontoFilter: number | null = null;
  let ordnerFilter: string | null = null;
  try {
    const body = await bodyLesen(c);
    kontoFilter = body.kontoId ? Number(body.kontoId) : null;
    ordnerFilter = body.ordner ? String(body.ordner) : null;
  } catch { /* leerer Body = alle Konten */ }
  const konten = await getDb().select({ id: emailKonten.id }).from(emailKonten);
  const ergebnisse = [];
  for (const k of konten) {
    if (kontoFilter && k.id !== kontoFilter) continue;
    ergebnisse.push({ kontoId: k.id, ...(await synchronisiereKonto(k.id, ordnerFilter)) });
  }
  await audit("mails_sync", { kontoFilter, ordnerFilter, ergebnisse });
  return c.json({ ok: true, konten: ergebnisse });
});

/** Mails ohne Datum: Datum aus dem IMAP-Envelope nachpflegen (Fallback: created_at). */
app.post("/mails/datum-heilen", async (c) => {
  const { heileMailDaten } = await import("./imapDienst");
  const ergebnis = await heileMailDaten();
  await audit("mails_datum_heilung", ergebnis);
  return c.json({ ok: true, ...ergebnis });
});

/** Ordner-Übersicht: welche Fächer existieren (je Konto) und wie viele Mails darin liegen. */
app.get("/mail-ordner", async (c) => {
  const { mailMails } = await import("@db/schema");
  const { asc, sql } = await import("drizzle-orm");
  const rows = await getDb()
    .select({ ordner: mailMails.ordner, kontoId: mailMails.kontoId, anzahl: sql<number>`COUNT(*)` })
    .from(mailMails)
    .groupBy(mailMails.kontoId, mailMails.ordner)
    .orderBy(asc(mailMails.kontoId), asc(mailMails.ordner));
  return c.json({
    ordner: rows.map((r) => ({ kontoId: r.kontoId, ordner: r.ordner, anzahl: Number(r.anzahl) })),
    gesamt: rows.reduce((s, r) => s + Number(r.anzahl), 0),
  });
});

app.get("/mail/:id", async (c) => {
  const id = Number(c.req.param("id"));
  const { mailMails } = await import("@db/schema");
  const { ladeSynonymKarte, maskiereGegenstelle } = await import("./lib/pseudonym");
  const karte = await ladeSynonymKarte();
  const m = await getDb().query.mailMails.findFirst({ where: eq(mailMails.id, id) });
  if (!m) return c.json({ ok: false, fehler: "Mail nicht gefunden." }, 404);
  let anhaenge: unknown[] = [];
  try {
    anhaenge = m.anhaenge ? (JSON.parse(m.anhaenge) as unknown[]) : [];
  } catch { /* egal */ }
  const basis = {
    id: m.id, ordner: m.ordner, betreff: m.betreff,
    absender: maskiereGegenstelle(karte, m.absenderName ?? ""),
    absenderAdresse: m.absenderAdresse,
    datum: m.datum, gelesen: m.gelesen, markiert: m.markiert,
  };
  // kurz=1: ohne textHtml (Newsletter-Blobs sind 100–600 KB) — Plaintext + Metadaten reichen
  if (c.req.query("kurz") === "1" || c.req.query("kurz") === "true") {
    return c.json({
      ...basis, textPlain: m.textPlain, anhaenge,
      htmlVorhanden: Boolean(m.textHtml), htmlLaenge: m.textHtml?.length ?? 0,
    });
  }
  return c.json({ ...basis, textPlain: m.textPlain, textHtml: m.textHtml, anhaenge });
});

app.get("/mail/:id/anhang/:index", async (c) => {
  const mailId = Number(c.req.param("id"));
  const index = Number(c.req.param("index"));
  const { mailMails, postEingang } = await import("@db/schema");
  const { metaLesen } = await import("./lib/mailBeleg");
  const db = getDb();
  const m = await db.query.mailMails.findFirst({ where: eq(mailMails.id, mailId) });
  if (!m) return c.json({ ok: false, fehler: "Mail nicht gefunden." }, 404);
  const meta = metaLesen(m.anhaenge)[index];
  if (!meta) return c.json({ ok: false, fehler: "Anhang nicht gefunden." }, 404);
  if (!meta.postEingangId) return c.json({ ok: false, fehler: "Anhangtyp nur als Metadaten (kein Download)." }, 404);
  const beleg = await db.query.postEingang.findFirst({ where: eq(postEingang.id, meta.postEingangId) });
  if (!beleg?.dateiInhalt) return c.json({ ok: false, fehler: "Anhang-Datei nicht vorhanden." }, 404);
  return c.json({ ok: true, dateiname: beleg.originalname, mime: beleg.mime, base64: beleg.dateiInhalt });
});

app.post("/mail/versenden", async (c) => {
  const body = await bodyLesen(c);
  const empfaenger = Array.isArray(body.empfaenger)
    ? body.empfaenger.map(String)
    : String(body.empfaenger ?? "").split(",").map((x) => x.trim());
  if (empfaenger.filter(Boolean).length === 0) return c.json({ ok: false, fehler: "empfaenger fehlt (Array oder kommagetrennt)." }, 400);
  const erlaubnis = await versandErlaubt(c, empfaenger);
  if (!erlaubnis.ok) {
    return c.json({ ok: false, fehler: "Direktversand gesperrt: weder Stufe „vollautomatik“ noch Token-Freigabeliste deckt alle Empfänger ab. Tipp: POST /mail/entwurf für den Mensch-Review-Weg." }, 403);
  }
  const betreff = String(body.betreff ?? "").trim();
  const text = String(body.text ?? "");
  if (!betreff || !text) return c.json({ ok: false, fehler: "betreff + text nötig." }, 400);
  const anhaenge = Array.isArray(body.anhaenge)
    ? (body.anhaenge as { dateiname?: unknown; base64?: unknown; mime?: unknown }[])
        .filter((a) => a?.dateiname && a?.base64)
        .map((a) => ({ dateiname: String(a.dateiname), base64: String(a.base64), mime: String(a.mime ?? "application/octet-stream") }))
    : undefined;
  const { versendeMail } = await import("./lib/mailVersand");
  const r = await versendeMail({
    kontoId: body.kontoId ? Number(body.kontoId) : undefined,
    empfaenger,
    cc: Array.isArray(body.cc) ? body.cc.map(String) : undefined,
    bcc: Array.isArray(body.bcc) ? body.bcc.map(String) : undefined,
    betreff,
    text,
    html: body.html ? String(body.html) : undefined,
    anhaenge,
    inReplyTo: body.inReplyTo ? String(body.inReplyTo) : null,
    references: body.references ? String(body.references) : null,
    mitSignatur: body.mitSignatur !== false,
  });
  await audit("mail_versendet", { empfaenger, betreff, via: erlaubnis.via, erfolg: r.ok, fehler: r.fehler });
  if (!r.ok) return c.json({ ok: false, fehler: `Versand fehlgeschlagen: ${r.fehler}` }, 502);
  return c.json({ ok: true, via: erlaubnis.via });
});

// ── Mail-Entwürfe (Agent legt vor, Mensch prüft & sendet in der UI) ────────
app.post("/mail/entwurf", async (c) => {
  const body = await bodyLesen(c);
  const empfaenger = Array.isArray(body.empfaenger)
    ? body.empfaenger.map(String).join(", ")
    : String(body.empfaenger ?? "").trim();
  const betreff = String(body.betreff ?? "").trim();
  const text = String(body.text ?? body.html ?? "");
  if (!empfaenger || !betreff || !text) return c.json({ ok: false, fehler: "empfaenger + betreff + text nötig." }, 400);
  const { mailEntwuerfe } = await import("@db/schema");
  const anhaenge = Array.isArray(body.anhaenge)
    ? (body.anhaenge as { dateiname?: unknown; base64?: unknown; mime?: unknown }[])
        .filter((a) => a?.dateiname && a?.base64)
        .map((a) => ({ dateiname: String(a.dateiname), base64: String(a.base64), mime: String(a.mime ?? "application/octet-stream") }))
    : null;
  const [{ id }] = await getDb()
    .insert(mailEntwuerfe)
    .values({
      empfaenger,
      cc: Array.isArray(body.cc) ? body.cc.map(String).join(", ") : body.cc ? String(body.cc) : null,
      bcc: Array.isArray(body.bcc) ? body.bcc.map(String).join(", ") : body.bcc ? String(body.bcc) : null,
      kontoId: body.kontoId ? Number(body.kontoId) : null,
      betreff,
      text,
      anhaenge: anhaenge ? JSON.stringify(anhaenge) : null,
      inReplyTo: body.inReplyTo ? String(body.inReplyTo) : null,
      referenzen: body.references ? String(body.references) : null,
      quelle: "agent",
    })
    .$returningId();
  await audit("mail_entwurf_angelegt", { id, empfaenger, betreff, anhaenge: anhaenge?.length ?? 0 });
  return c.json({ ok: true, id, hinweis: "Entwurf liegt im Verfassen-Tab (Entwürfe-Liste) — der Mensch prüft und sendet." });
});

app.get("/mail-entwuerfe", async (c) => {
  const { mailEntwuerfe } = await import("@db/schema");
  const { desc, eq } = await import("drizzle-orm");
  const kontoId = c.req.query("kontoId") ? Number(c.req.query("kontoId")) : null;
  const rows = await getDb()
    .select()
    .from(mailEntwuerfe)
    .where(kontoId ? eq(mailEntwuerfe.kontoId, kontoId) : undefined)
    .orderBy(desc(mailEntwuerfe.updatedAt))
    .limit(100);
  return c.json({
    anzahl: rows.length,
    entwuerfe: rows.map((e) => ({
      id: e.id, empfaenger: e.empfaenger, cc: e.cc, bcc: e.bcc, kontoId: e.kontoId,
      betreff: e.betreff, text: e.text,
      anhaenge: e.anhaenge ? (JSON.parse(e.anhaenge) as { dateiname: string }[]).map((a) => a.dateiname) : [],
      quelle: e.quelle, aktualisiert: e.updatedAt,
    })),
  });
});

app.delete("/mail-entwurf/:id", async (c) => {
  const { mailEntwuerfe } = await import("@db/schema");
  const id = Number(c.req.param("id"));
  await getDb().delete(mailEntwuerfe).where(eq(mailEntwuerfe.id, id));
  await audit("mail_entwurf_verworfen", { id });
  return c.json({ ok: true, verworfen: id });
});

/** Entwurf direkt senden (Gate: vollautomatik ODER Token-Freigabeliste deckt alle Empfänger). */
app.post("/mail-entwurf/:id/senden", async (c) => {
  const { mailEntwuerfe } = await import("@db/schema");
  const id = Number(c.req.param("id"));
  const db = getDb();
  const e = await db.query.mailEntwuerfe.findFirst({ where: eq(mailEntwuerfe.id, id) });
  if (!e) return c.json({ ok: false, fehler: "Entwurf nicht gefunden." }, 404);
  const empfaenger = (e.empfaenger ?? "").split(",").map((x) => x.trim()).filter(Boolean);
  if (empfaenger.length === 0) return c.json({ ok: false, fehler: "Entwurf hat keine Empfänger." }, 400);
  const erlaubnis = await versandErlaubt(c, empfaenger);
  if (!erlaubnis.ok) {
    return c.json({ ok: false, fehler: "Direktversand gesperrt (weder vollautomatik noch Freigabeliste). Der Entwurf bleibt für den Mensch-Review-Weg in der UI." }, 403);
  }
  const { versendeMail } = await import("./lib/mailVersand");
  const text = e.text ?? "";
  const r = await versendeMail({
    kontoId: e.kontoId ?? undefined,
    empfaenger,
    cc: e.cc ? e.cc.split(",").map((x) => x.trim()).filter(Boolean) : undefined,
    bcc: e.bcc ? e.bcc.split(",").map((x) => x.trim()).filter(Boolean) : undefined,
    betreff: e.betreff ?? "(kein Betreff)",
    text: text.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim() || text,
    html: text.startsWith("<") ? text : undefined,
    anhaenge: e.anhaenge ? (JSON.parse(e.anhaenge) as { dateiname: string; base64: string; mime: string }[]) : undefined,
    inReplyTo: e.inReplyTo ?? null,
    mitSignatur: true,
  });
  if (!r.ok) return c.json({ ok: false, fehler: `Versand fehlgeschlagen: ${r.fehler}` }, 502);
  await db.delete(mailEntwuerfe).where(eq(mailEntwuerfe.id, id));
  await audit("mail_entwurf_gesendet", { id, empfaenger, via: erlaubnis.via });
  return c.json({ ok: true, via: erlaubnis.via, gesendetAn: empfaenger });
});

/** Aus einer vorhandenen Mail einen Antwort-/Weiterleiten-Entwurf bauen (Anhänge optional mitnehmen). */
app.post("/mail/:id/als-entwurf", async (c) => {
  const mailId = Number(c.req.param("id"));
  const body = await bodyLesen(c);
  const { mailMails } = await import("@db/schema");
  const m = await getDb().query.mailMails.findFirst({ where: eq(mailMails.id, mailId) });
  if (!m) return c.json({ ok: false, fehler: "Mail nicht gefunden." }, 404);
  const empfaenger = String(body.empfaenger ?? m.absenderAdresse ?? "").trim();
  if (!empfaenger) return c.json({ ok: false, fehler: "empfaenger fehlt (Original-Absender unbekannt)." }, 400);
  const betreff = String(body.betreff ?? `Re: ${m.betreff ?? ""}`).trim();
  const text = String(body.text ?? "");
  if (!text) return c.json({ ok: false, fehler: "text fehlt (Entwurfs-Inhalt)." }, 400);

  // Anhänge der Originalmail optional übernehmen (aus post_eingang)
  let anhaenge: { dateiname: string; base64: string; mime: string }[] = [];
  if (body.mitAnhaengen === true || body.mitAnhaengen === 1) {
    const { metaLesen } = await import("./lib/mailBeleg");
    const { postEingang } = await import("@db/schema");
    for (const meta of metaLesen(m.anhaenge)) {
      if (!meta.postEingangId) continue;
      const p = await getDb().query.postEingang.findFirst({ where: eq(postEingang.id, meta.postEingangId) });
      if (p?.dateiInhalt) anhaenge.push({ dateiname: p.originalname, base64: p.dateiInhalt, mime: p.mime ?? "application/octet-stream" });
    }
  }
  const { mailEntwuerfe } = await import("@db/schema");
  const [{ id }] = await getDb()
    .insert(mailEntwuerfe)
    .values({
      empfaenger,
      kontoId: m.kontoId,
      betreff,
      text,
      anhaenge: anhaenge.length ? JSON.stringify(anhaenge) : null,
      inReplyTo: m.messageId ?? null,
      quelle: "agent",
    })
    .$returningId();
  await audit("mail_als_entwurf", { mailId, entwurfId: id, anhaenge: anhaenge.length });
  return c.json({ ok: true, id, empfaenger, betreff, anhaengeUebernommen: anhaenge.length });
});

app.post("/mail/:id/als-beleg", async (c) => {
  const mailId = Number(c.req.param("id"));
  const body = await bodyLesen(c);
  const anhangIndex = body.anhangIndex !== undefined ? Number(body.anhangIndex) : undefined;
  const { alsBelegIntern } = await import("./lib/mailBeleg");
  try {
    const r = await alsBelegIntern(mailId, anhangIndex);
    await audit("mail_als_beleg", { mailId, anhangIndex, belegId: r.belegId });
    return c.json({ ok: true, ...r });
  } catch (e) {
    return c.json({ ok: false, fehler: e instanceof Error ? e.message : String(e) }, 409);
  }
});

// ── Kontakte-Kartei (Agenten-Pipeline: extrahieren → kuratieren → übernehmen)
app.get("/kontakte", async (c) => {
  const { kontakte } = await import("@db/schema");
  const { asc, like, or } = await import("drizzle-orm");
  const q = c.req.query("q")?.trim();
  const rows = await getDb()
    .select()
    .from(kontakte)
    .where(
      q
        ? or(
            like(kontakte.name, `%${q}%`),
            like(kontakte.email, `%${q}%`),
            like(kontakte.firma, `%${q}%`),
          )
        : undefined,
    )
    .orderBy(asc(kontakte.name));
  return c.json({
    anzahl: rows.length,
    kontakte: rows.map((k) => ({
      id: k.id, name: k.name, email: k.email, telefon: k.telefon,
      firma: k.firma, notiz: k.notiz, quelle: k.quelle, erstelltVon: k.erstelltVon,
    })),
  });
});

app.get("/mail/:id/anhang/:index/text", async (c) => {
  const mailId = Number(c.req.param("id"));
  const index = Number(c.req.param("index"));
  const { mailMails, postEingang } = await import("@db/schema");
  const { metaLesen } = await import("./lib/mailBeleg");
  const db = getDb();
  const m = await db.query.mailMails.findFirst({ where: eq(mailMails.id, mailId) });
  if (!m) return c.json({ ok: false, fehler: "Mail nicht gefunden." }, 404);
  const meta = metaLesen(m.anhaenge)[index];
  if (!meta) return c.json({ ok: false, fehler: "Anhang nicht gefunden." }, 404);
  if (!meta.postEingangId) return c.json({ ok: false, fehler: "Anhangtyp nur als Metadaten (kein Inhalt verfügbar)." }, 404);
  const beleg = await db.query.postEingang.findFirst({ where: eq(postEingang.id, meta.postEingangId) });
  if (!beleg?.dateiInhalt) return c.json({ ok: false, fehler: "Anhang-Datei nicht vorhanden." }, 404);
  const { extrahiereAnhangText } = await import("./lib/anhangText");
  const ergebnis = await extrahiereAnhangText(Buffer.from(beleg.dateiInhalt, "base64"), beleg.mime);
  if (!ergebnis.ok) return c.json({ ok: false, methode: ergebnis.methode, fehler: ergebnis.fehler }, 422);
  return c.json({
    ok: true,
    methode: ergebnis.methode,
    dateiname: beleg.originalname,
    mime: beleg.mime,
    text: ergebnis.text,
  });
});

// (Kalender: /termine existiert PaWaWi-nativ auf plan_entries weiter oben —
// die ReWaWi-Variante verweist auf eine Tabelle, die es hier nicht gibt.)

app.post("/mail/:id/gelesen", async (c) => {
  const id = Number(c.req.param("id"));
  const body = await bodyLesen(c);
  const status = body.status === true || body.status === 1 || body.status === "1" || body.status === "true";
  const { mailMails } = await import("@db/schema");
  await getDb().update(mailMails).set({ gelesen: status }).where(eq(mailMails.id, id));
  await audit("mail_gelesen", { id, status });
  return c.json({ ok: true, id, gelesen: status });
});

/** Mail-Markierung (Brain-Flag, z. B. Follow-up). */
app.post("/mail/:id/markierung", async (c) => {
  const id = Number(c.req.param("id"));
  const body = await bodyLesen(c);
  const status = body.status === true || body.status === 1 || body.status === "1" || body.status === "true";
  const { mailMails } = await import("@db/schema");
  await getDb().update(mailMails).set({ markiert: status }).where(eq(mailMails.id, id));
  await audit("mail_markierung", { id, status });
  return c.json({ ok: true, id, markiert: status });
});

/** Mail in anderen IMAP-Ordner verschieben (Server-Move + lokale Aktualisierung). */
app.post("/mail/:id/verschieben", async (c) => {
  const id = Number(c.req.param("id"));
  const body = await bodyLesen(c);
  const ziel = String(body.ordner ?? "").trim();
  if (!ziel) return c.json({ ok: false, fehler: "ordner (Ziel) fehlt." }, 400);
  const { mailMails } = await import("@db/schema");
  const db = getDb();
  const m = await db.query.mailMails.findFirst({ where: eq(mailMails.id, id) });
  if (!m) return c.json({ ok: false, fehler: "Mail nicht gefunden." }, 404);
  const { verschiebeMail } = await import("./imapDienst");
  const r = await verschiebeMail(m.kontoId, m.ordner, m.uid, ziel);
  if (!r.ok) return c.json({ ok: false, fehler: r.fehler }, 502);
  await db.update(mailMails).set({ ordner: ziel }).where(eq(mailMails.id, id));
  await audit("mail_verschoben", { id, von: m.ordner, nach: ziel });
  return c.json({ ok: true, id, ordner: ziel });
});

/** Versand-Log: was ging (automatisch) raus — mail_log der letzten 200 Sendungen. */
app.get("/versand-log", async (c) => {
  const { mailLog } = await import("@db/schema");
  const rows = await getDb().select().from(mailLog).orderBy(desc(mailLog.gesendetAm)).limit(200);
  return c.json({
    anzahl: rows.length,
    sendungen: rows.map((r) => ({
      id: r.id, belegArt: r.belegArt, belegId: r.belegId, empfaenger: r.empfaenger,
      betreff: r.betreff, erfolg: r.erfolg, fehler: r.fehler, gesendetAm: r.gesendetAm,
    })),
  });
});

// ══════════════════════════════════════════════════════════════════════════
// ── Abrechnungs-Workflow (1.22.0, Bus #165): Leistungskatalog, ────────────
// ── Therapieplan-Schreiben, Waren/Lager-Abgleich, Rechnungen ──────────────
// ══════════════════════════════════════════════════════════════════════════

/** Leistungskatalog als Agent-Form (id↔name↔preis). Aliase für Robustheit. */
async function ladeLeistungen(q?: string) {
  const rows = (await getDb().query.products.findMany()).filter((p) => p.aktiv);
  const qn = q?.trim().toLowerCase();
  return rows
    .filter((p) => !qn || p.name.toLowerCase().includes(qn) || (p.artikelnummer ?? "").toLowerCase().includes(qn))
    .map((p) => ({
      leistungId: p.id,
      name: p.name,
      preis: Number(p.preisNetto),
      ustSatz: p.ustSatz,
      kategorie: p.kategorie,
      einheit: p.einheit,
      artikelnummer: p.artikelnummer,
    }));
}
app.get("/leistungen", async (c) => {
  const liste = await ladeLeistungen(c.req.query("q"));
  return c.json({ anzahl: liste.length, leistungen: liste });
});

// ── Waren/Lager (Vetter ↔ Kühnel-Abgleich): Sortiment + Bestand ───────────
app.get("/produkte", async (c) => {
  const db = getDb();
  const qn = c.req.query("q")?.trim().toLowerCase();
  const { lagerBewegungen, kategorien } = await import("@db/schema");
  const rows = await db.query.products.findMany();
  const bew = await db.select().from(lagerBewegungen);
  const bestand = new Map<number, number>();
  for (const b of bew) {
    const delta = b.typ === "zugang" ? Number(b.menge) : b.typ === "abgang" ? -Number(b.menge) : Number(b.menge) * 0; // korrektur/inventur: 0-Netto (Siehe Lager)
    bestand.set(b.productId, (bestand.get(b.productId) ?? 0) + delta);
  }
  const katNamen = new Map((await db.select().from(kategorien)).map((k) => [k.name, k.id]));
  const liste = rows
    .filter((p) => !qn || p.name.toLowerCase().includes(qn) || (p.artikelnummer ?? "").toLowerCase().includes(qn))
    .map((p) => ({
      id: p.id,
      name: p.name,
      artikelnummer: p.artikelnummer,
      barcode: p.barcode,
      einheit: p.einheit,
      preisNetto: Number(p.preisNetto),
      ekPreisNetto: p.ekPreisNetto ? Number(p.ekPreisNetto) : null,
      ustSatz: p.ustSatz,
      kategorie: p.kategorie,
      kategorieId: p.kategorie ? (katNamen.get(p.kategorie) ?? null) : null,
      aktiv: p.aktiv,
      lagerAktiv: p.lagerAktiv,
      lagerbestand: p.lagerAktiv ? (bestand.get(p.id) ?? 0) : null,
      mindestbestand: p.mindestbestand ? Number(p.mindestbestand) : null,
    }));
  return c.json({ anzahl: liste.length, produkte: liste });
});
// Alias: Axon hatte /waren zuerst geraten — beide Wege führen ans Ziel.
app.get("/waren", async (c) => {
  const liste = await ladeLeistungen(c.req.query("q"));
  return c.json({ anzahl: liste.length, produkte: liste, hinweis: "Für Bestände inkl. EK/Lager: GET /produkte (vollständiger)." });
});

app.get("/warengruppen", async (c) => {
  const { kategorien } = await import("@db/schema");
  const rows = await getDb().select().from(kategorien);
  return c.json({
    anzahl: rows.length,
    warengruppen: rows.map((k) => ({ id: k.id, name: k.name, konto: k.konto, ustSatz: k.ustSatz, sortierung: k.sortierung })),
  });
});

// ── Rechnungen: Liste + Alias-Anlage ──────────────────────────────────────
app.get("/rechnungen", async (c) => {
  const db = getDb();
  const patientId = c.req.query("patientId") ? Number(c.req.query("patientId")) : null;
  const von = c.req.query("von");
  const bis = c.req.query("bis");
  const status = c.req.query("status");
  const q = c.req.query("q")?.trim().toLowerCase();
  const rows = await db.query.invoices.findMany({
    orderBy: [desc(invoices.rechnungsdatum)],
    limit: 200,
  });
  const liste = rows
    .filter((r) => (patientId ? r.customerId === patientId : true))
    .filter((r) => (von ? r.rechnungsdatum >= von : true))
    .filter((r) => (bis ? r.rechnungsdatum <= bis : true))
    .filter((r) => (status ? r.status === status : true))
    .filter((r) => !q || r.nummer?.toLowerCase().includes(q) || r.kundeName.toLowerCase().includes(q))
    .map((r) => ({
      id: r.id,
      nummer: r.nummer,
      typ: r.typ,
      status: r.status,
      patientId: r.customerId,
      patientName: r.kundeName,
      datum: r.rechnungsdatum,
      faelligAm: r.faelligkeitsdatum,
      netto: Number(r.netto),
      ust: Number(r.ust),
      brutto: Number(r.brutto),
      abschlag: r.abschlagBetrag ? Number(r.abschlagBetrag) : null,
      bezahlt: r.bezahltAm ? { betrag: Number(r.bezahltBetrag), am: r.bezahltAm } : null,
      behandlungszeitraum: r.behandlungszeitraum,
    }));
  return c.json({ anzahl: liste.length, rechnungen: liste });
});
// Alias für Anlage: POST /rechnungen == POST /rechnung-entwurf (siehe
// Doppel-Registrierung am Handler — Redirects (307) lassen bei manchen
// Clients den Authorization-Header fallen → leere 401 (Feldbericht Axon).


// ── Therapieplan: Anlage-Alias + Eintrags-CRUD ────────────────────────────
// POST /therapieplan = POST /therapieplan-entwurf (Alias per
// Doppel-Registrierung am Handler — kein Redirect, siehe Kommentar unten).


async function ladePlan(planId: number) {
  const p = await getDb().query.therapyPlans.findFirst({
    where: eq(therapyPlans.id, planId),
  });
  return p && !p.geloeschtAm ? p : null;
}

app.post("/therapieplan/:id/eintraege", async (c) => {
  const planId = Number(c.req.param("id"));
  const body = await bodyLesen(c);
  const db = getDb();
  const plan = await ladePlan(planId);
  if (!plan) return c.json({ fehler: "Therapieplan nicht gefunden (oder gelöscht)." }, 404);

  // Tolerant: {eintraege:[…]}, Einzel-Felder ODER rohes Array (Feldbericht Axon)
  const eintraege = Array.isArray(body)
    ? body
    : Array.isArray(body.eintraege)
      ? body.eintraege
      : body.datum
        ? [body]
        : null;
  if (!eintraege || eintraege.length === 0) {
    return c.json({ fehler: "eintraege fehlt: [{datum, leistungId|leistungText, menge?, zeitVon?, zeitBis?, raum?}] oder Einzelfelder direkt." }, 400);
  }
  const katalog = new Map((await db.select().from(products)).map((p) => [p.id, p]));
  const eingefuegt: number[] = [];
  for (const [i, e] of eintraege.entries()) {
    const r = e as Record<string, unknown>;
    const datum = String(r.datum ?? "");
    if (!DATUM_ISO.test(datum)) return c.json({ fehler: `Eintrag ${i + 1}: datum im Format JJJJ-MM-TT nötig.` }, 400);
    if (datum < plan.vonDatum || datum > plan.bisDatum) {
      return c.json({ fehler: `Eintrag ${i + 1}: ${datum} außerhalb des Plan-Zeitraums (${plan.vonDatum}–${plan.bisDatum}).` }, 400);
    }
    const leistungId = r.leistungId ? Number(r.leistungId) : null;
    const leistungText = r.leistungText ? repariereText(String(r.leistungText).slice(0, 255)) : null;
    if (leistungId && !katalog.has(leistungId)) {
      return c.json({ fehler: `Eintrag ${i + 1}: leistungId ${leistungId} nicht im Katalog (GET /leistungen).` }, 400);
    }
    if (!leistungId && !leistungText) return c.json({ fehler: `Eintrag ${i + 1}: leistungId oder leistungText nötig.` }, 400);
    const zeitVon = r.zeitVon ? String(r.zeitVon) : null;
    const zeitBis = r.zeitBis ? String(r.zeitBis) : null;
    if (zeitVon && !ZEIT.test(zeitVon)) return c.json({ fehler: `Eintrag ${i + 1}: zeitVon als SS:MM.` }, 400);
    if (zeitBis && !ZEIT.test(zeitBis)) return c.json({ fehler: `Eintrag ${i + 1}: zeitBis als SS:MM.` }, 400);
    // Reihenfolge: ans Tagesende (max+1) — Tagessortierung bleibt beim Bestand
    const tag = await db.query.planEntries.findMany({
      where: and(eq(planEntries.planId, planId), eq(planEntries.datum, datum)),
      columns: { reihenfolge: true },
    });
    const maxReihenfolge = tag.reduce((m, t) => Math.max(m, t.reihenfolge ?? 0), 0);
    const [{ id }] = await db
      .insert(planEntries)
      .values({
        planId,
        datum,
        zeitVon,
        zeitBis,
        leistungId,
        leistungText: leistungText ?? (leistungId ? (katalog.get(leistungId)?.name ?? null) : null),
        menge: String(r.menge ?? "1"),
        raum: r.raum ? String(r.raum).slice(0, 100) : null,
        status: "geplant",
        reihenfolge: maxReihenfolge + 1,
      })
      .$returningId();
    eingefuegt.push(id);
  }
  await audit("plan_eintraege_angelegt", { planId, anzahl: eingefuegt.length });
  return c.json({ ok: true, planId, eingefuegt, hinweis: "Einträge angelegt (Status: geplant). Kalender/Sync aktualisiert sich automatisch." });
});

app.put("/therapieplan/:id/eintraege/:eintragId", async (c) => {
  const planId = Number(c.req.param("id"));
  const eintragId = Number(c.req.param("eintragId"));
  const body = await bodyLesen(c);
  const db = getDb();
  const plan = await ladePlan(planId);
  if (!plan) return c.json({ fehler: "Therapieplan nicht gefunden (oder gelöscht)." }, 404);
  const e = await db.query.planEntries.findFirst({
    where: and(eq(planEntries.id, eintragId), eq(planEntries.planId, planId)),
  });
  if (!e) return c.json({ fehler: "Eintrag nicht gefunden (falsche ID/Plan)." }, 404);
  if (e.status === "stattgefunden") return c.json({ fehler: "Stattgefundene Einträge sind medizinische Dokumentation — nur Status-Historie, kein Edit." }, 409);

  const setze: Record<string, unknown> = {};
  if (body.datum !== undefined) {
    const d = String(body.datum);
    if (!DATUM_ISO.test(d)) return c.json({ fehler: "datum im Format JJJJ-MM-TT nötig." }, 400);
    if (d < plan.vonDatum || d > plan.bisDatum) return c.json({ fehler: `datum außerhalb des Plan-Zeitraums (${plan.vonDatum}–${plan.bisDatum}).` }, 400);
    setze.datum = d;
  }
  if (body.zeitVon !== undefined) {
    const z = body.zeitVon === null ? null : String(body.zeitVon);
    if (z && !ZEIT.test(z)) return c.json({ fehler: "zeitVon als SS:MM." }, 400);
    setze.zeitVon = z;
  }
  if (body.zeitBis !== undefined) {
    const z = body.zeitBis === null ? null : String(body.zeitBis);
    if (z && !ZEIT.test(z)) return c.json({ fehler: "zeitBis als SS:MM." }, 400);
    setze.zeitBis = z;
  }
  if (body.menge !== undefined) setze.menge = String(body.menge);
  if (body.raum !== undefined) setze.raum = body.raum === null ? null : String(body.raum).slice(0, 100);
  if (body.leistungId !== undefined) {
    const lid = body.leistungId === null ? null : Number(body.leistungId);
    if (lid) {
      const p = await db.query.products.findFirst({ where: eq(products.id, lid) });
      if (!p) return c.json({ fehler: `leistungId ${lid} nicht im Katalog.` }, 400);
      setze.leistungId = lid;
      setze.leistungText = p.name;
    } else {
      setze.leistungId = null;
    }
  }
  if (body.leistungText !== undefined) setze.leistungText = body.leistungText === null ? null : repariereText(String(body.leistungText).slice(0, 255));
  if (Object.keys(setze).length === 0) return c.json({ fehler: "Keine Felder zum Ändern (datum, zeitVon, zeitBis, menge, raum, leistungId, leistungText)." }, 400);
  await db.update(planEntries).set(setze).where(eq(planEntries.id, eintragId));
  await audit("plan_eintrag_geaendert", { planId, eintragId, felder: Object.keys(setze) });
  return c.json({ ok: true, eintragId, geaendert: Object.keys(setze) });
});

app.delete("/therapieplan/:id/eintraege/:eintragId", async (c) => {
  const planId = Number(c.req.param("id"));
  const eintragId = Number(c.req.param("eintragId"));
  const db = getDb();
  const e = await db.query.planEntries.findFirst({
    where: and(eq(planEntries.id, eintragId), eq(planEntries.planId, planId)),
  });
  if (!e) return c.json({ fehler: "Eintrag nicht gefunden (falsche ID/Plan)." }, 404);
  if (e.status === "stattgefunden") return c.json({ fehler: "Stattgefundene Einträge sind medizinische Dokumentation — Löschen nicht erlaubt." }, 409);
  await db.delete(planEntries).where(eq(planEntries.id, eintragId));
  await audit("plan_eintrag_geloescht", { planId, eintragId, datum: e.datum, leistung: e.leistungText ?? e.leistungId });
  return c.json({ ok: true, eintragId, geloescht: true });
});

// ── Produkte/Leistungen schreiben (1.23.0, Bus #165-Nachtrag) ─────────────
// Stammdaten per Agent: anlegen, ändern, entfernen. GoBD: Wer schon an einer
// Rechnung/einem Plan hängt, wird nicht hart gelöscht — sondern deaktiviert.

const PRODUKT_FELDER = ["name", "beschreibung", "einheit", "artikelnummer", "barcode", "importNamen"] as const;

const produktAnlegenHandler = async (c: Context) => {
  const body = await bodyLesen(c);
  const db = getDb();
  const name = repariereText(String(body.name ?? "").trim().slice(0, 255)) ?? "";
  if (!name) return c.json({ fehler: "name fehlt." }, 400);
  const preisNetto = Number(body.preisNetto ?? body.preis ?? NaN);
  if (!Number.isFinite(preisNetto) || preisNetto < 0) {
    return c.json({ fehler: "preisNetto fehlt oder ungültig (>= 0, Zahl)." }, 400);
  }
  const ustSatz = body.ustSatz !== undefined ? Number(body.ustSatz) : 19;
  if (![0, 7, 19].includes(ustSatz)) return c.json({ fehler: "ustSatz muss 0, 7 oder 19 sein." }, 400);
  // Dubletten-Schutz: gleicher Name (case-insensitiv)
  const vorhanden = await db.query.products.findFirst({
    where: (p, { eq: e }) => e(p.name, name),
  });
  const treffer = vorhanden && vorhanden.name.toLowerCase() === name.toLowerCase() ? vorhanden : null;
  if (treffer) {
    return c.json({
      ok: false,
      fehler: "Produkt mit diesem Namen existiert bereits.",
      vorhanden: { id: treffer.id, aktiv: treffer.aktiv },
      hinweis: treffer.aktiv ? "PUT /produkt/:id zum Ändern nutzen." : "Das Produkt ist deaktiviert — PUT /produkt/:id {aktiv: true} reaktiviert es.",
    }, 409);
  }
  const [{ id }] = await db
    .insert(products)
    .values({
      name,
      beschreibung: body.beschreibung ? String(body.beschreibung) : null,
      einheit: body.einheit ? String(body.einheit).slice(0, 30) : "Stück",
      preisNetto: preisNetto.toFixed(2),
      ekPreisNetto: body.ekPreisNetto !== undefined && body.ekPreisNetto !== null ? Number(body.ekPreisNetto).toFixed(2) : null,
      ustSatz,
      artikelnummer: body.artikelnummer ? String(body.artikelnummer).slice(0, 100) : null,
      barcode: body.barcode ? String(body.barcode).slice(0, 100) : null,
      importNamen: body.importNamen ? String(body.importNamen) : null,
      kategorie: body.kategorie === "auslage" ? "auslage" : "leistung",
      lagerAktiv: body.lagerAktiv === true,
      mindestbestand: body.mindestbestand !== undefined && body.mindestbestand !== null ? String(Number(body.mindestbestand)) : null,
      goaeZiffer: body.goaeZiffer ? String(body.goaeZiffer).slice(0, 20) : null,
      goaeArt: body.goaeArt === "analog" || body.goaeArt === "§2" ? body.goaeArt : body.goaeArt === "direkt" ? "direkt" : null,
    })
    .$returningId();
  await audit("produkt_angelegt", { id, name, preisNetto });
  return c.json({ ok: true, id, name });
};
// Doppel-Registrierung (kein Redirect — siehe Fix 1.23.2)
app.post("/produkte", produktAnlegenHandler);
app.post("/leistungen", produktAnlegenHandler);

const produktAendernHandler = async (c: Context) => {
  const id = Number(c.req.param("id"));
  const body = await bodyLesen(c);
  const db = getDb();
  const p = await db.query.products.findFirst({ where: eq(products.id, id) });
  if (!p) return c.json({ fehler: "Produkt nicht gefunden." }, 404);
  const setze: Record<string, unknown> = {};
  for (const f of PRODUKT_FELDER) {
    if (body[f] !== undefined) setze[f] = body[f] === null ? null : String(body[f]).slice(0, 500);
  }
  if (body.preisNetto !== undefined) {
    const v = Number(body.preisNetto);
    if (!Number.isFinite(v) || v < 0) return c.json({ fehler: "preisNetto ungültig." }, 400);
    setze.preisNetto = v.toFixed(2);
  }
  if (body.ekPreisNetto !== undefined) {
    setze.ekPreisNetto = body.ekPreisNetto === null ? null : Number(body.ekPreisNetto).toFixed(2);
  }
  if (body.ustSatz !== undefined) {
    if (![0, 7, 19].includes(Number(body.ustSatz))) return c.json({ fehler: "ustSatz muss 0, 7 oder 19 sein." }, 400);
    setze.ustSatz = Number(body.ustSatz);
  }
  if (body.aktiv !== undefined) setze.aktiv = Boolean(body.aktiv);
  if (body.lagerAktiv !== undefined) setze.lagerAktiv = Boolean(body.lagerAktiv);
  if (body.mindestbestand !== undefined) {
    setze.mindestbestand = body.mindestbestand === null ? null : String(Number(body.mindestbestand));
  }
  if (body.kategorie !== undefined) {
    if (!["leistung", "auslage"].includes(String(body.kategorie))) return c.json({ fehler: "kategorie muss leistung|auslage sein." }, 400);
    setze.kategorie = String(body.kategorie);
  }
  if (body.goaeZiffer !== undefined) setze.goaeZiffer = body.goaeZiffer === null ? null : String(body.goaeZiffer).slice(0, 20);
  if (body.goaeArt !== undefined) {
    const g = body.goaeArt;
    setze.goaeArt = g === null ? null : ["direkt", "analog", "§2"].includes(String(g)) ? String(g) : p.goaeArt;
  }
  if (Object.keys(setze).length === 0) {
    return c.json({ fehler: `Keine Felder zum Ändern (${[...PRODUKT_FELDER, "preisNetto", "ekPreisNetto", "ustSatz", "aktiv", "lagerAktiv", "mindestbestand", "kategorie", "goaeZiffer", "goaeArt"].join(", ")}).` }, 400);
  }
  await db.update(products).set(setze).where(eq(products.id, id));
  await audit("produkt_geaendert", { id, felder: Object.keys(setze) });
  return c.json({ ok: true, id, geaendert: Object.keys(setze) });
};
// Doppel-Registrierung (kein Redirect — Fix 1.23.2): PUT + PATCH, beide Pfade
app.put("/produkt/:id", produktAendernHandler);
app.patch("/produkt/:id", produktAendernHandler);
app.put("/leistungen/:id", produktAendernHandler);
app.patch("/leistungen/:id", produktAendernHandler);

const produktLoeschenHandler = async (c: Context) => {
  const id = Number(c.req.param("id"));
  const db = getDb();
  const p = await db.query.products.findFirst({ where: eq(products.id, id) });
  if (!p) return c.json({ fehler: "Produkt nicht gefunden." }, 404);
  // GoBD/Referenzen: Produkte, die an Plänen oder Lagerbewegungen hängen,
  // werden nicht hart gelöscht — sondern deaktiviert. (Rechnungspositionen
  // sind Text-Snapshots ohne FK — die bleiben bei Umbenennung/Löschung korrekt.)
  const { lagerBewegungen } = await import("@db/schema");
  const [aufPlan] = await db.select({ id: planEntries.id }).from(planEntries).where(eq(planEntries.leistungId, id)).limit(1);
  const [aufBewegung] = await db.select({ id: lagerBewegungen.id }).from(lagerBewegungen).where(eq(lagerBewegungen.productId, id)).limit(1);
  if (aufPlan || aufBewegung) {
    await db.update(products).set({ aktiv: false }).where(eq(products.id, id));
    await audit("produkt_deaktiviert", { id, name: p.name, grund: "Referenzen vorhanden (Beleg/Plan/Lager)" });
    return c.json({
      ok: true,
      id,
      deaktiviert: true,
      geloescht: false,
      hinweis: "Produkt hängt an Therapieplänen oder Lagerbewegungen — wurde DEAKTIVIERT statt gelöscht (GoBD). Aus Katalog-Listen verschwindet es.",
    });
  }
  await db.delete(products).where(eq(products.id, id));
  await audit("produkt_geloescht", { id, name: p.name });
  return c.json({ ok: true, id, geloescht: true });
};
app.delete("/produkt/:id", produktLoeschenHandler);
app.delete("/leistungen/:id", produktLoeschenHandler);

// ── Rechnungsentwurf aus Therapieplan (1.24.0, Bus #167) ──────────────────
// Positionen = Plan-Einträge, gruppiert nach Leistung (Name+Preis aus dem
// Katalog), Menge = Anzahl Einträge × menge. Status: Entwurf — ein Mensch
// prüft und finalisiert (GoBD).
app.post("/rechnung-aus-plan", async (c) => {
  const body = await bodyLesen(c);
  const planId = Number(body.therapieplanId ?? body.planId);
  if (!planId) return c.json({ fehler: "therapieplanId fehlt." }, 400);
  const db = getDb();
  const plan = await db.query.therapyPlans.findFirst({
    where: eq(therapyPlans.id, planId),
    with: { patient: true },
  });
  if (!plan || plan.geloeschtAm) return c.json({ fehler: "Therapieplan nicht gefunden (oder gelöscht)." }, 404);

  // Grundlage wählbar (Bus #167 Nachtrag): "stattgefunden" (Standard) oder
  // "alle" — für Vorschau-Entwürfe über die ganze Woche inkl. geplanter Tage
  const grundlage = body.grundlage === "alle" ? "alle" : "stattgefunden";
  const eintraege = await db.query.planEntries.findMany({
    where: and(eq(planEntries.planId, planId), eq(planEntries.status, "stattgefunden")),
  });
  const nutzbar = grundlage === "alle" || eintraege.length === 0
    ? await db.query.planEntries.findMany({ where: eq(planEntries.planId, planId) })
    : eintraege;
  if (nutzbar.length === 0) return c.json({ fehler: "Der Plan hat keine Einträge." }, 400);

  const katalog = new Map((await db.select().from(products)).map((p) => [p.id, p]));
  const { repariereText } = await import("./lib/textFix");
  // Gruppieren: je Leistung (Katalog oder Freitext) → eine Position mit Gesamt-Menge
  const gruppen = new Map<string, { bezeichnung: string; preis: number; ustSatz: number; einheit: string; anzahl: number; mengeSum: number }>();
  for (const e of nutzbar) {
    const p = e.leistungId ? katalog.get(e.leistungId) : null;
    const name = p?.name ?? e.leistungText ?? "Leistung";
    const key = `${p?.id ?? "frei"}:${repariereText(name)}`;
    const g = gruppen.get(key) ?? {
      bezeichnung: repariereText(name) ?? name,
      preis: p ? Number(p.preisNetto) : 0,
      ustSatz: p?.ustSatz ?? 0,
      einheit: p?.einheit ?? "Stück",
      anzahl: 0,
      mengeSum: 0,
    };
    g.anzahl += 1;
    g.mengeSum += Number(e.menge ?? 1);
    gruppen.set(key, g);
  }
  const positionen = [...gruppen.values()].map((g, i) => ({
    position: i + 1,
    bezeichnung: g.bezeichnung,
    beschreibung: `Therapieplan ${plan.titel ?? planId} · ${plan.vonDatum}–${plan.bisDatum}`,
    menge: String(g.mengeSum),
    einheit: g.einheit,
    einzelpreis: g.preis.toFixed(2),
    ustSatz: g.ustSatz,
  }));

  const patient = plan.patient;
  const settings = await db.query.companySettings.findFirst({ where: eq(companySettings.id, 1) });
  const zielTage = patient.zahlungszielTage ?? settings?.standardZahlungsziel ?? 14;
  const heuteD = new Date();
  const faellig = new Date(heuteD.getTime() + zielTage * 86400000);
  const fmt = (d: Date) => d.toISOString().slice(0, 10);
  const standardBank = await db.query.bankAccounts.findFirst({ where: (b, { eq: e }) => e(b.istStandard, true) });
  const { computeTotals, centToDecimal } = await import("./queries/invoicing");
  const totals = computeTotals(positionen);

  const [{ id }] = await db
    .insert(invoices)
    .values({
      customerId: patient.id,
      rechnungsdatum: fmt(heuteD),
      faelligkeitsdatum: fmt(faellig),
      bankAccountId: standardBank?.id ?? null,
      kundeName: patient.name,
      kundeZusatz: patient.zusatz,
      kundeStrasse: patient.strasse,
      kundePlz: patient.plz,
      kundeOrt: patient.ort,
      kundeLand: patient.land,
      pdfNotiz: body.pdfNotiz ? String(body.pdfNotiz) : null,
      behandlungszeitraum: body.behandlungszeitraum
        ? String(body.behandlungszeitraum).slice(0, 200)
        : `${plan.vonDatum}–${plan.bisDatum}`,
      bemerkung: `Aus Therapieplan #${planId} per Agent-API (Kimi Claw) — bitte prüfen.`,
      netto: centToDecimal(totals.nettoCent),
      ust: centToDecimal(totals.ustCent),
      brutto: centToDecimal(totals.bruttoCent),
    })
    .$returningId();
  await db.insert(invoiceItems).values(
    positionen.map((p) => ({
      invoiceId: id,
      position: p.position,
      bezeichnung: p.bezeichnung,
      beschreibung: p.beschreibung,
      menge: p.menge,
      einheit: p.einheit,
      einzelpreis: p.einzelpreis,
      ustSatz: p.ustSatz,
    })),
  );
  await audit("rechnung_aus_plan", { id, planId, positionen: positionen.length, brutto: centToDecimal(totals.bruttoCent) });
  return c.json({
    ok: true,
    rechnung: { id, status: "entwurf", brutto: centToDecimal(totals.bruttoCent) },
    positionen: positionen.map((p) => ({ bezeichnung: p.bezeichnung, menge: Number(p.menge), einzelpreis: Number(p.einzelpreis) })),
    grundlage,
    hinweis: `Entwurf angelegt (Grundlage: ${grundlage === "alle" ? "alle Einträge inkl. geplanter Tage" : "stattgefundene Einträge"}). Ein Mensch prüft und finalisiert — GoBD.`,
  });
});

// ── Rechnungsentwurf löschen (1.24.1, Bus #167 Nachtrag) ──────────────────
// NUR Entwürfe — finalisierte Rechnungen sind GoBD-unantastbar (dort gilt
// Storno per Gutschrift, siehe POST /rechnung/:id/stornieren).
async function rechnungEntwurfLoeschen(c: Context, id: number) {
  const db = getDb();
  const r = await db.query.invoices.findFirst({
    where: eq(invoices.id, id),
    with: { items: true },
  });
  if (!r) return c.json({ fehler: "Rechnung nicht gefunden." }, 404);
  if (r.status !== "entwurf") {
    return c.json({
      fehler: `Nur Entwürfe sind löschbar (Status: ${r.status}). Finalisierte Rechnungen sind GoBD-unantastbar — Storno per POST /rechnung/:id/stornieren.`,
    }, 409);
  }
  await db.delete(invoiceItems).where(eq(invoiceItems.invoiceId, id));
  await db.delete(invoices).where(eq(invoices.id, id));
  await audit("rechnung_entwurf_geloescht", { id, nummer: r.nummer, positionen: r.items.length });
  return c.json({ ok: true, id, geloescht: true, positionen: r.items.length });
}
app.delete("/rechnung/:id", async (c) => rechnungEntwurfLoeschen(c, Number(c.req.param("id"))));
app.delete("/rechnungen/:id", async (c) => rechnungEntwurfLoeschen(c, Number(c.req.param("id"))));

// ── Kostenpläne / HKP (1.25.0, Bus #178) — Agent-Schiene ──────────────────
// CRUD + PDF/DOCX-Erzeugung + Ablage in der Akte. Logik via tRPC-Caller —
// keine duplizierte Geschäftsregeln.
app.get("/kostenplaene", async (c) => {
  const patientId = c.req.query("patientId") ? Number(c.req.query("patientId")) : null;
  const caller = await rechnungCaller();
  const liste = await caller.kostenplaene.liste(patientId ? { patientId } : undefined);
  return c.json({
    anzahl: liste.length,
    kostenplaene: liste.map((p) => ({
      id: p.id, titel: p.titel, nummer: p.nummer, status: p.status,
      patientId: p.patientId, patientName: p.patient?.name ?? null,
      zeitraumVon: p.zeitraumVon, zeitraumBis: p.zeitraumBis,
      erstelltAm: p.createdAt, finalisiertAm: p.finalizedAt, dokumentId: p.documentId,
    })),
  });
});

app.get("/kostenplan/:id", async (c) => {
  const id = Number(c.req.param("id"));
  try {
    const caller = await rechnungCaller();
    const p = await caller.kostenplaene.byId({ id });
    return c.json({
      id: p.id, titel: p.titel, nummer: p.nummer, status: p.status,
      patient: { id: p.patientId, name: p.patient?.name },
      zeitraum: [p.zeitraumVon, p.zeitraumBis].filter(Boolean).join("–") || null,
      diagnosen: p.diagnosenJson ? JSON.parse(p.diagnosenJson) : [],
      begruendung: p.begruendung, klartextNote: p.klartextNote,
      positionen: p.positionen.map((x) => ({
        id: x.id, position: x.position, gruppe: x.gruppe, leistungId: x.leistungId,
        bezeichnung: x.bezeichnung, beschreibung: x.beschreibung,
        menge: Number(x.menge), einheit: x.einheit, einzelpreis: Number(x.einzelpreis),
        ustSatz: x.ustSatz, goaeText: x.goaeText,
      })),
      dokumentId: p.documentId,
    });
  } catch (e) {
    return c.json({ fehler: e instanceof Error ? e.message : String(e) }, 404);
  }
});

app.post("/kostenplan", async (c) => {
  const body = await bodyLesen(c);
  try {
    // Patient per ID oder fuzzy-Name
    let patientId = body.patientId ? Number(body.patientId) : null;
    if (!patientId && body.patient) {
      const alle = await getDb().select().from(customers);
      const t = besterTreffer(alle, String(body.patient), (k) => k.name)?.treffer;
      patientId = t?.id ?? null;
    }
    if (!patientId) return c.json({ fehler: "patientId oder patient (Name) fehlt." }, 400);
    const positionen = Array.isArray(body.positionen) ? body.positionen : [];
    if (positionen.length === 0) return c.json({ fehler: "positionen fehlt: [{bezeichnung, einzelpreis, menge?, einheit?, ustSatz?, gruppe?, goaeText?}]" }, 400);
    const caller = await rechnungCaller();
    const r = await caller.kostenplaene.erstellen({
      patientId,
      titel: body.titel ? String(body.titel).slice(0, 255) : "Heil- und Kostenplan",
      zeitraumVon: body.zeitraumVon ? String(body.zeitraumVon) : null,
      zeitraumBis: body.zeitraumBis ? String(body.zeitraumBis) : null,
      diagnosen: Array.isArray(body.diagnosen) ? body.diagnosen : undefined,
      begruendung: body.begruendung ? String(body.begruendung) : undefined,
      klartextNote: body.klartextNote ? String(body.klartextNote) : undefined,
      positionen: positionen.map((p: Record<string, unknown>) => ({
        gruppe: p.gruppe ? String(p.gruppe) : undefined,
        leistungId: p.leistungId ? Number(p.leistungId) : null,
        bezeichnung: String(p.bezeichnung ?? ""),
        beschreibung: p.beschreibung ? String(p.beschreibung) : undefined,
        menge: String(p.menge ?? "1"),
        einheit: p.einheit ? String(p.einheit) : "Stück",
        einzelpreis: String(p.einzelpreis ?? "0"),
        ustSatz: p.ustSatz !== undefined ? Number(p.ustSatz) : 0,
        goaeText: p.goaeText ? String(p.goaeText) : undefined,
      })),
    });
    await audit("kostenplan_erstellt", { id: r.id, patientId, positionen: positionen.length });
    return c.json({ ok: true, id: r.id, hinweis: "Entwurf angelegt — finalisieren per POST /kostenplan/:id/finalisieren (PDF liegt dann in der Akte)." });
  } catch (e) {
    return c.json({ fehler: e instanceof Error ? e.message : String(e) }, 409);
  }
});

app.put("/kostenplan/:id", async (c) => {
  const id = Number(c.req.param("id"));
  const body = await bodyLesen(c);
  try {
    const caller = await rechnungCaller();
    await caller.kostenplaene.aktualisieren({
      id,
      ...(body.titel !== undefined ? { titel: String(body.titel) } : {}),
      ...(body.zeitraumVon !== undefined ? { zeitraumVon: body.zeitraumVon ? String(body.zeitraumVon) : null } : {}),
      ...(body.zeitraumBis !== undefined ? { zeitraumBis: body.zeitraumBis ? String(body.zeitraumBis) : null } : {}),
      ...(body.diagnosen !== undefined
        ? { diagnosen: Array.isArray(body.diagnosen) ? body.diagnosen : undefined }
        : {}),
      ...(body.begruendung !== undefined ? { begruendung: String(body.begruendung) } : {}),
      ...(body.klartextNote !== undefined ? { klartextNote: String(body.klartextNote) } : {}),
      ...(Array.isArray(body.positionen) ? { positionen: body.positionen } : {}),
    });
    await audit("kostenplan_geaendert", { id });
    return c.json({ ok: true, id });
  } catch (e) {
    return c.json({ fehler: e instanceof Error ? e.message : String(e) }, 409);
  }
});

app.post("/kostenplan/:id/finalisieren", async (c) => {
  const id = Number(c.req.param("id"));
  try {
    const caller = await rechnungCaller();
    const r = await caller.kostenplaene.finalisieren({ id });
    await audit("kostenplan_finalisiert", { id, nummer: r.nummer });
    return c.json({ ...r, hinweis: "Finalisiert — PDF liegt in der Akte (dokumentId)." });
  } catch (e) {
    return c.json({ fehler: e instanceof Error ? e.message : String(e) }, 409);
  }
});

app.post("/kostenplan/:id/duplizieren", async (c) => {
  const id = Number(c.req.param("id"));
  try {
    const caller = await rechnungCaller();
    const r = await caller.kostenplaene.duplizieren({ id });
    await audit("kostenplan_dupliziert", { von: id, neu: r.id });
    return c.json({ ok: true, id: r.id, hinweis: "Duplikat als Entwurf angelegt — bearbeiten per PUT /kostenplan/:id." });
  } catch (e) {
    return c.json({ fehler: e instanceof Error ? e.message : String(e) }, 409);
  }
});

app.delete("/kostenplan/:id", async (c) => {
  const id = Number(c.req.param("id"));
  try {
    const caller = await rechnungCaller();
    await caller.kostenplaene.loeschen({ id });
    await audit("kostenplan_geloescht", { id });
    return c.json({ ok: true, id, geloescht: true });
  } catch (e) {
    return c.json({ fehler: e instanceof Error ? e.message : String(e) }, 409);
  }
});

app.get("/kostenplan/:id/pdf", async (c) => {
  const id = Number(c.req.param("id"));
  try {
    const caller = await rechnungCaller();
    const r = await caller.kostenplaene.pdf({ id });
    await audit("kostenplan_pdf", { id });
    return c.json({ ok: true, ...r });
  } catch (e) {
    return c.json({ fehler: e instanceof Error ? e.message : String(e) }, 404);
  }
});

app.get("/kostenplan/:id/docx", async (c) => {
  const id = Number(c.req.param("id"));
  try {
    const caller = await rechnungCaller();
    const r = await caller.kostenplaene.docx({ id });
    await audit("kostenplan_docx", { id });
    return c.json({ ok: true, ...r, mime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" });
  } catch (e) {
    return c.json({ fehler: e instanceof Error ? e.message : String(e) }, 404);
  }
});

// ── Dokument-Raw-Download (1.27.0, Bus #184) ──────────────────────────────
// Analog ReWaWi /beleg/:id/datei — die Datei selbst (base64), nicht nur Text.
app.get("/dokument/:id/datei", async (c) => {
  const id = Number(c.req.param("id"));
  const { documents } = await import("@db/schema");
  const d = await getDb().query.documents.findFirst({ where: eq(documents.id, id) });
  if (!d) return c.json({ fehler: "Dokument nicht gefunden." }, 404);
  const { env } = await import("./lib/env");
  const { readFile } = await import("node:fs/promises");
  const pathM = await import("node:path");
  try {
    const buf = await readFile(pathM.join(env.uploadDir, d.dateipfad));
    await audit("dokument_datei", { id, dateiname: d.dateiname });
    return c.json({ ok: true, id, dateiname: d.dateiname, mime: d.mimeType ?? "application/pdf", groesse: buf.length, base64: buf.toString("base64") });
  } catch (e) {
    return c.json({ fehler: e instanceof Error ? e.message : String(e) }, 500);
  }
});

// ── QES-Signatur für Rezepte (1.28.0, Sproof/eIDAS) ───────────────────────
app.post("/rezept/:id/qes-signieren", async (c) => {
  const id = Number(c.req.param("id"));
  const body = await bodyLesen(c);
  try {
    const caller = await rechnungCaller();
    const r = await caller.rezepte.qesSignieren({
      id,
      apothekeEmail: body.apothekeEmail ? String(body.apothekeEmail) : undefined,
      notiz: body.notiz ? String(body.notiz) : undefined,
    });
    await audit("qes_signatur_angefordert", { id, signId: r.signId });
    return c.json(r);
  } catch (e) {
    return c.json({ fehler: e instanceof Error ? e.message : String(e) }, 409);
  }
});

app.get("/rezept/:id/qes-status", async (c) => {
  const id = Number(c.req.param("id"));
  try {
    const caller = await rechnungCaller();
    return c.json(await caller.rezepte.qesStatus({ id }));
  } catch (e) {
    return c.json({ fehler: e instanceof Error ? e.message : String(e) }, 404);
  }
});

app.post("/rezept/:id/qes-fertigstellen", async (c) => {
  const id = Number(c.req.param("id"));
  const body = await bodyLesen(c);
  try {
    const caller = await rechnungCaller();
    const r = await caller.rezepte.qesFertigstellen({
      id,
      anApothekeSenden: body.anApothekeSenden === true,
      betreff: body.betreff ? String(body.betreff) : undefined,
      text: body.text ? String(body.text) : undefined,
    });
    await audit("qes_fertiggestellt", { id, versandt: r.versand?.ok === true });
    return c.json(r);
  } catch (e) {
    return c.json({ fehler: e instanceof Error ? e.message : String(e) }, 409);
  }
});

// ── Settings-API (1.28.2, Bus #189): Firma lesen + gezielt ändern ─────────
// Keine Secrets (kein SMTP-Passwort, kein QES-Token, kein age-Secret).
const EINSTELLUNGEN_FELDER = [
  "name", "strasse", "plz", "ort", "land", "handelsregister", "steuernummer",
  "ustIdNr", "email", "telefon", "webseite", "standardZahlungsziel", "fussText",
  "arztNr", "betriebsstaettenNr", "fachrichtung", "rechnungsPrefix",
  "oeffentlicheUrl", "jitsiBaseUrl", "jitsiAppId", "waehrung", "monatsBudget",
] as const;

async function ladeEinstellungen() {
  const s = await getDb().query.companySettings.findFirst({ where: eq(companySettings.id, 1) });
  if (!s) return null;
  const out: Record<string, unknown> = {};
  for (const f of EINSTELLUNGEN_FELDER) out[f] = s[f];
  return out;
}

app.get("/einstellungen", async (c) => {
  const out = await ladeEinstellungen();
  if (!out) return c.json({ fehler: "Noch keine Praxisdaten hinterlegt." }, 404);
  return c.json(out);
});
app.get("/firma", async (c) => {
  const out = await ladeEinstellungen();
  if (!out) return c.json({ fehler: "Noch keine Praxisdaten hinterlegt." }, 404);
  return c.json(out);
});

async function einstellungenSetzen(c: Context) {
  const body = await bodyLesen(c);
  const setze: Record<string, unknown> = {};
  for (const f of EINSTELLUNGEN_FELDER) {
    if (body[f] !== undefined) setze[f] = body[f] === null ? null : String(body[f]);
  }
  if (Object.keys(setze).length === 0) {
    return c.json({ fehler: `Keine bekannten Felder zum Ändern (erlaubt: ${EINSTELLUNGEN_FELDER.join(", ")}).` }, 400);
  }
  await getDb().update(companySettings).set(setze).where(eq(companySettings.id, 1));
  await audit("einstellungen_geaendert", { felder: Object.keys(setze) });
  return c.json({ ok: true, geaendert: Object.keys(setze) });
}
app.put("/einstellungen", einstellungenSetzen);
app.put("/firma", einstellungenSetzen);

// Unbekannte Pfade: JSON statt leerem Body (Bus #167 — Agenten raten sonst — Agenten raten sonst
// das Schema). Immer zuletzt registrieren.
app.notFound((c) =>
  c.json(
    {
      fehler: `Endpunkt nicht gefunden: ${c.req.method} ${c.req.path}`,
      hinweis: "Kanonischer Katalog: docs/agent-api.md im Repo (main). Instanz-Version: GET /api/agent/status.",
    },
    404,
  ),
);

app.onError((err, c) =>
  c.json({ fehler: err instanceof Error ? err.message : "Interner Fehler." }, 500),
);

export default app;
