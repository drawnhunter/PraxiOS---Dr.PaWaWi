import { datumBerlin, heuteBerlin } from "./lib/datum";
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
import { computeTotals, centToDecimal, ladeGutschriftSummen, offenerRechnungsbetrag } from "./queries/invoicing";
import { besterTreffer } from "@contracts/fuzzy";
import { findeArtikelNachName } from "@contracts/artikel";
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

const heute = () => heuteBerlin();

// ── Lesen ──────────────────────────────────────────────────────────────────
app.get("/status", async (c) => {
  return c.json({ produkt: process.env.SUPPORT_PRODUKT || "ReWaWi", version: APP_VERSION, zeit: new Date().toISOString() });
});

app.get("/offene-rechnungen", async (c) => {
  const db = getDb();
  const [rows, gutschriften] = await Promise.all([
    db.select().from(invoices).where(eq(invoices.status, "finalisiert")),
    ladeGutschriftSummen(),
  ]);
  const h = heute();
  const offene = rows
    .filter((r) => offenerRechnungsbetrag(r, gutschriften) > 0.004)
    .map((r) => ({
      id: r.id,
      nummer: r.nummer,
      kunde: r.kundeName,
      kundenId: r.customerId,
      brutto: Number(r.brutto),
      offen: offenerRechnungsbetrag(r, gutschriften),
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
  const schwelle = datumBerlin(new Date(Date.now() - tage * 86400000));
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
  const [alle, alleMahnungen, gutschriften] = await Promise.all([
    db.select().from(invoices).where(eq(invoices.status, "finalisiert")),
    db.select().from(reminders),
    ladeGutschriftSummen(),
  ]);
  const offene = alle.filter((r) => offenerRechnungsbetrag(r, gutschriften) > 0.004 && r.faelligkeitsdatum < h);
  return c.json({
    anzahl: offene.length,
    faellig: offene.map((r) => {
      const stufen = alleMahnungen.filter((m) => m.invoiceId === r.id);
      const hoechste = stufen.reduce((a, m) => Math.max(a, m.stufe), 0);
      return {
        rechnungId: r.id, nummer: r.nummer, kunde: r.kundeName,
        faelligkeitsdatum: r.faelligkeitsdatum,
        offen: offenerRechnungsbetrag(r, gutschriften),
        stufenBisher: stufen.length, naechsteStufe: Math.min(3, hoechste + 1),
      };
    }),
  });
});

// ── Bank: Buchungen, Abgleich, Kontostand ──────────────────────────────────
app.get("/bankbuchungen", async (c) => {
  const tage = Math.max(1, Math.min(365, Number(c.req.query("tage") ?? "30")));
  const seit = datumBerlin(new Date(Date.now() - tage * 86400000));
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
  const gutschriften = await ladeGutschriftSummen();
  const offen = offenerRechnungsbetrag(r, gutschriften);
  if (offen <= 0) return c.json({ fehler: "Die Rechnung ist bereits bezahlt." }, 409);

  const frist = new Date();
  frist.setDate(frist.getDate() + 10);
  const [{ id }] = await db
    .insert(reminders)
    .values({
      invoiceId: r.id,
      stufe,
      datum: heute(),
      zahlungsfrist: body.zahlungsfrist ? String(body.zahlungsfrist) : datumBerlin(frist),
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
  const fmt = (d: Date) => datumBerlin(d);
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

  const [finale, gutschriften] = await Promise.all([
    db.select().from(invoices).where(eq(invoices.status, "finalisiert")),
    ladeGutschriftSummen(),
  ]);
  const ueberfaellig = finale
    .filter((r) => offenerRechnungsbetrag(r, gutschriften) > 0.004 && r.faelligkeitsdatum < h)
    .map((r) => ({ rechnungId: r.id, nummer: r.nummer, kundenId: r.customerId, offen: offenerRechnungsbetrag(r, gutschriften), faelligkeitsdatum: r.faelligkeitsdatum }));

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

  const [finale, gutschriften] = await Promise.all([
    db.select().from(invoices).where(eq(invoices.status, "finalisiert")),
    ladeGutschriftSummen(),
  ]);
  for (const r of finale) {
    const offen = offenerRechnungsbetrag(r, gutschriften);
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
  const [rows, gutschriften] = await Promise.all([
    getDb().query.invoices.findMany({
      where: eq(invoices.customerId, id),
      orderBy: [desc(invoices.rechnungsdatum)],
    }),
    ladeGutschriftSummen(),
  ]);
  return c.json({
    kundenId: id,
    anzahl: rows.length,
    rechnungen: rows.map((r) => ({
      id: r.id, nummer: r.nummer, status: r.status, datum: r.rechnungsdatum,
      brutto: Number(r.brutto), bezahlt: Number(r.bezahltBetrag),
      offen: offenerRechnungsbetrag(r, gutschriften),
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

/** Entwurf korrigieren (#247, Merge wie ReWaWi): nur übergebene Felder ändern. */
app.patch("/mail-entwurf/:id", async (c) => {
  const id = Number(c.req.param("id"));
  if (!Number.isSafeInteger(id) || id <= 0) return c.json({ ok: false, fehler: "Ungültige Entwurfs-ID." }, 400);
  const body = await bodyLesen(c);
  const { mailEntwuerfe } = await import("@db/schema");
  const db = getDb();
  const e = await db.query.mailEntwuerfe.findFirst({ where: eq(mailEntwuerfe.id, id) });
  if (!e) return c.json({ ok: false, fehler: "Entwurf nicht gefunden." }, 404);
  if (e.geloeschtAm) return c.json({ ok: false, fehler: "Der Entwurf liegt im Papierkorb — zuerst wiederherstellen." }, 409);
  if (e.status === "gesendet") return c.json({ ok: false, fehler: "Versendete Entwürfe sind nicht mehr bearbeitbar." }, 409);

  const patch: Record<string, unknown> = {};
  for (const feld of ["empfaenger", "cc", "bcc", "betreff", "text"] as const) {
    if (body[feld] === undefined) continue;
    const wert = Array.isArray(body[feld])
      ? body[feld].map(String).join(", ")
      : String(body[feld] ?? "");
    patch[feld] = repariereText(wert) ?? wert;
  }
  // html ist als Schreib-Alias erlaubt, text hat Vorrang.
  if (body.text === undefined && body.html !== undefined) {
    const wert = String(body.html ?? "");
    patch.text = repariereText(wert) ?? wert;
  }
  if (body.kontoId !== undefined) {
    const kontoId = body.kontoId === null || body.kontoId === "" ? null : Number(body.kontoId);
    if (kontoId !== null && (!Number.isSafeInteger(kontoId) || kontoId <= 0)) {
      return c.json({ ok: false, fehler: "kontoId muss eine positive Zahl oder null sein." }, 400);
    }
    if (kontoId !== null) {
      const { emailKonten } = await import("@db/schema");
      const konto = await db.query.emailKonten.findFirst({ where: eq(emailKonten.id, kontoId), columns: { id: true } });
      if (!konto) return c.json({ ok: false, fehler: `Mail-Konto #${kontoId} nicht gefunden.` }, 400);
    }
    patch.kontoId = kontoId;
  }
  if (Array.isArray(body.anhaenge)) {
    // Wie ReWaWi: das Array ersetzt die Anhangsliste; zum Ergänzen wird die
    // bisherige Liste plus neuer Anhang gesendet. [] räumt die Anhänge ab.
    const liste = (body.anhaenge as { dateiname?: unknown; base64?: unknown; mime?: unknown }[])
      .filter((a) => a?.dateiname && a?.base64)
      .map((a) => ({
        dateiname: String(a.dateiname).slice(0, 255),
        base64: String(a.base64),
        mime: String(a.mime ?? "application/octet-stream").slice(0, 100),
      }));
    patch.anhaenge = liste.length > 0 ? JSON.stringify(liste) : null;
  }
  if (Object.keys(patch).length === 0) {
    return c.json({ ok: false, fehler: "Nichts zu ändern — Felder: empfaenger, cc, bcc, betreff, text/html, kontoId, anhaenge." }, 400);
  }
  await db.update(mailEntwuerfe).set(patch).where(eq(mailEntwuerfe.id, id));
  await audit("mail_entwurf_korrigiert", { id, felder: Object.keys(patch) });
  return c.json({ ok: true, id, aktualisiert: Object.keys(patch) });
});

app.delete("/mail-entwurf/:id", async (c) => {
  const { mailEntwuerfe } = await import("@db/schema");
  const id = Number(c.req.param("id"));
  await getDb().update(mailEntwuerfe).set({ geloeschtAm: new Date() }).where(eq(mailEntwuerfe.id, id));
  await audit("mail_entwurf_verworfen", { id, modus: "papierkorb" });
  return c.json({ ok: true, verworfen: id, papierkorb: true });
});

/** Entwurf aus dem Papierkorb zurückholen. */
app.post("/mail-entwurf/:id/wiederherstellen", async (c) => {
  const { mailEntwuerfe } = await import("@db/schema");
  const id = Number(c.req.param("id"));
  await getDb().update(mailEntwuerfe).set({ geloeschtAm: null }).where(eq(mailEntwuerfe.id, id));
  await audit("mail_entwurf_wiederhergestellt", { id });
  return c.json({ ok: true, id });
});

/** Entwurf direkt senden (Gate: vollautomatik ODER Token-Freigabeliste deckt alle Empfänger). */
app.post("/mail-entwurf/:id/senden", async (c) => {
  const { mailEntwuerfe } = await import("@db/schema");
  const id = Number(c.req.param("id"));
  const db = getDb();
  const e = await db.query.mailEntwuerfe.findFirst({ where: eq(mailEntwuerfe.id, id) });
  if (!e) return c.json({ ok: false, fehler: "Entwurf nicht gefunden." }, 404);
  if (e.status === "gesendet") return c.json({ ok: false, fehler: "Entwurf wurde bereits versendet." }, 409);
  const empfaenger = (e.empfaenger ?? "").split(",").map((x) => x.trim()).filter(Boolean);
  if (empfaenger.length === 0) return c.json({ ok: false, fehler: "Entwurf hat keine Empfänger." }, 400);
  const erlaubnis = await versandErlaubt(c, empfaenger);
  if (!erlaubnis.ok) {
    return c.json({ ok: false, fehler: "Direktversand gesperrt (weder vollautomatik noch Freigabeliste). Der Entwurf bleibt für den Mensch-Review-Weg in der UI." }, 403);
  }
  const { sendeEntwurf } = await import("./lib/entwurfQueue");
  const r = await sendeEntwurf(id);
  if (!r.ok) return c.json({ ok: false, fehler: `Versand fehlgeschlagen: ${r.fehler}` }, 502);
  await audit("mail_entwurf_gesendet", { id, empfaenger, via: erlaubnis.via });
  return c.json({ ok: true, via: erlaubnis.via, gesendetAn: empfaenger, status: "gesendet" });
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
  const r = await verschiebeMail(m.kontoId, m.ordner, m.uid, ziel, m.messageId);
  if (!r.ok) return c.json({ ok: false, fehler: r.fehler }, 502);
  const { verschiebeMailLokal } = await import("./lib/mailVerschieben");
  const lokal = await verschiebeMailLokal(m, ziel, { uid: r.uid ?? null });
  if (!lokal.ok) return c.json({ ok: false, fehler: lokal.fehler }, 500);
  await audit("mail_verschoben", { id, von: m.ordner, nach: ziel });
  return c.json({ ok: true, id, ordner: ziel, synchronisationNoetig: lokal.synchronisationNoetig ?? false });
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
  // Dubletten-Schutz: Hauptname + Alternativschreibweisen, normalisiert.
  const alleProdukte = await db.query.products.findMany();
  const treffer = findeArtikelNachName(alleProdukte, name);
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
  const gruppierung = body.gruppierung ?? "leistung";
  if (gruppierung !== "leistung" && gruppierung !== "tag") {
    return c.json({ fehler: 'gruppierung muss "leistung" (Standard) oder "tag" sein.' }, 400);
  }
  const eintraege = await db.query.planEntries.findMany({
    where: and(eq(planEntries.planId, planId), eq(planEntries.status, "stattgefunden")),
  });
  const nutzbar = grundlage === "alle" || eintraege.length === 0
    ? await db.query.planEntries.findMany({ where: eq(planEntries.planId, planId) })
    : eintraege;
  if (nutzbar.length === 0) return c.json({ fehler: "Der Plan hat keine Einträge." }, 400);

  const katalog = new Map((await db.select().from(products)).map((p) => [p.id, p]));
  const { bauePlanRechnungPositionen } = await import("./lib/planRechnung");
  const positionen = bauePlanRechnungPositionen({
    eintraege: nutzbar,
    katalog,
    planId,
    planTitel: plan.titel,
    vonDatum: plan.vonDatum,
    bisDatum: plan.bisDatum,
    gruppierung,
  });

  const patient = plan.patient;
  const settings = await db.query.companySettings.findFirst({ where: eq(companySettings.id, 1) });
  const zielTage = patient.zahlungszielTage ?? settings?.standardZahlungsziel ?? 14;
  const heuteD = new Date();
  const faellig = new Date(heuteD.getTime() + zielTage * 86400000);
  const fmt = (d: Date) => datumBerlin(d);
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
  await audit("rechnung_aus_plan", { id, planId, positionen: positionen.length, brutto: centToDecimal(totals.bruttoCent), gruppierung });
  return c.json({
    ok: true,
    rechnung: { id, status: "entwurf", brutto: centToDecimal(totals.bruttoCent) },
    positionen: positionen.map((p) => ({ position: p.position, bezeichnung: p.bezeichnung, beschreibung: p.beschreibung, menge: Number(p.menge), einzelpreis: Number(p.einzelpreis) })),
    grundlage,
    gruppierung,
    hinweis: `Entwurf angelegt (Grundlage: ${grundlage === "alle" ? "alle Einträge inkl. geplanter Tage" : "stattgefundene Einträge"}; Gruppierung: ${gruppierung}). Ein Mensch prüft und finalisiert — GoBD.`,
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

// ══════════════════════════════════════════════════════════════════════════
// ── Banking & Belege (ReWaWi-Sync v1.22.6): Kategorien + Regel-Engine, ─────
// ── Eingangsbelege, Bank-Import/Status/Split, Berichte/Steuer/Kanzlei, ─────
// ── Zahlungen & Stammdaten. Aliase per Doppel-Registrierung (kein Redirect, ─
// ── siehe Fix 1.23.2). ReWaWi-Termine/Nachweis sind bewusst NICHT dabei. ───
// ══════════════════════════════════════════════════════════════════════════

// ── Kategorien (Kontierung) anlegen/ändern/löschen ─────────────────────────
app.get("/kategorien", async (c) => {
  const { kategorien } = await import("@db/schema");
  const rows = await getDb().select().from(kategorien);
  return c.json({
    anzahl: rows.length,
    kategorien: rows.map((k) => ({ id: k.id, name: k.name, konto: k.konto, ustSatz: k.ustSatz, typ: k.typ })),
  });
});

const kategorieAnlegenHandler = async (c: Context) => {
  const body = await bodyLesen(c);
  const name = repariereText(String(body.name ?? "").trim()) ?? "";
  if (!name) return c.json({ ok: false, fehler: "name fehlt." }, 400);
  const { kategorien } = await import("@db/schema");
  const db = getDb();
  const maxSort = (await db.query.kategorien.findFirst({ orderBy: (k, { desc: d }) => d(k.sortierung) }))?.sortierung ?? 0;
  const [{ id }] = await db
    .insert(kategorien)
    .values({
      name,
      konto: body.konto ? String(body.konto) : null,
      ustSatz: [19, 7, 0].includes(Number(body.ustSatz)) ? Number(body.ustSatz) : 19,
      typ: body.typ === "einnahme" ? "einnahme" : "ausgabe",
      sortierung: maxSort + 1,
    })
    .$returningId();
  await audit("kategorie_angelegt", { id, name });
  return c.json({ ok: true, id, name });
};
// Doppel-Registrierung: plural (kanonisch) + ReWaWi-Alias (singular)
app.post("/kategorien", kategorieAnlegenHandler);
app.post("/kategorie", kategorieAnlegenHandler);

const kategorieAendernHandler = async (c: Context) => {
  const id = Number(c.req.param("id"));
  const body = await bodyLesen(c);
  const { kategorien } = await import("@db/schema");
  const db = getDb();
  const kat = await db.query.kategorien.findFirst({ where: eq(kategorien.id, id) });
  if (!kat) return c.json({ ok: false, fehler: "Kategorie nicht gefunden." }, 404);
  const patch: Record<string, unknown> = {};
  if (body.name !== undefined) patch.name = repariereText(String(body.name).trim()) ?? "";
  if (body.konto !== undefined) patch.konto = body.konto === null || body.konto === "" ? null : String(body.konto);
  if (body.ustSatz !== undefined) patch.ustSatz = Number(body.ustSatz);
  if (body.typ !== undefined) patch.typ = body.typ === "einnahme" ? "einnahme" : "ausgabe";
  if (Object.keys(patch).length === 0) return c.json({ ok: false, fehler: "Nichts zu ändern (name/konto/ustSatz/typ)." }, 400);
  await db.update(kategorien).set(patch).where(eq(kategorien.id, id));
  await audit("kategorie_geaendert", { id, ...patch });
  return c.json({ ok: true, id });
};
app.patch("/kategorien/:id", kategorieAendernHandler);
app.patch("/kategorie/:id", kategorieAendernHandler);

const kategorieLoeschenHandler = async (c: Context) => {
  const id = Number(c.req.param("id"));
  const { kategorien, bankTransaktionen } = await import("@db/schema");
  const db = getDb();
  const kat = await db.query.kategorien.findFirst({ where: eq(kategorien.id, id) });
  if (!kat) return c.json({ ok: false, fehler: "Kategorie nicht gefunden." }, 404);
  const genutzt = await db.query.bankTransaktionen.findFirst({
    where: eq(bankTransaktionen.kategorieId, id),
    columns: { id: true },
  });
  if (genutzt) return c.json({ ok: false, fehler: "Kategorie ist Bankbuchungen zugeordnet — erst umkategorisieren." }, 409);
  await db.delete(kategorien).where(eq(kategorien.id, id));
  await audit("kategorie_geloescht", { id, name: kat.name });
  return c.json({ ok: true, geloescht: id });
};
app.delete("/kategorien/:id", kategorieLoeschenHandler);
app.delete("/kategorie/:id", kategorieLoeschenHandler);

// ── Buchung kategorisieren (einzeln + Massen) ──────────────────────────────
app.post("/bankbuchung/:id/kategorie", async (c) => {
  const id = Number(c.req.param("id"));
  const body = await bodyLesen(c);
  const kategorieId = Number(body.kategorieId);
  if (!kategorieId) return c.json({ ok: false, fehler: "kategorieId fehlt." }, 400);
  const { bankTransaktionen, kategorien } = await import("@db/schema");
  const db = getDb();
  const t = await db.query.bankTransaktionen.findFirst({ where: eq(bankTransaktionen.id, id) });
  if (!t) return c.json({ ok: false, fehler: "Buchung nicht gefunden." }, 404);
  const kat = await db.query.kategorien.findFirst({ where: eq(kategorien.id, kategorieId) });
  if (!kat) return c.json({ ok: false, fehler: "Kategorie nicht gefunden." }, 404);
  await db
    .update(bankTransaktionen)
    .set({
      kategorieId,
      ...(body.notiz ? { bemerkung: repariereText(String(body.notiz).slice(0, 500)) } : {}),
    })
    .where(eq(bankTransaktionen.id, id));
  await audit("buchung_kategorisiert", { id, kategorieId, kategorie: kat.name });
  return c.json({ ok: true, id, kategorie: kat.name });
});

app.post("/bankbuchungen/kategorisieren", async (c) => {
  const body = await bodyLesen(c);
  const zuordnungen = Array.isArray(body.zuordnungen) ? body.zuordnungen : [];
  if (zuordnungen.length === 0) return c.json({ ok: false, fehler: "zuordnungen fehlt: [{bankbuchungId, kategorieId, notiz?}]" }, 400);
  const { zuordneKategorieIntern } = await import("./bankTransaktionenRouter");
  let ok = 0;
  const fehler: string[] = [];
  for (const z of zuordnungen as Record<string, unknown>[]) {
    try {
      await zuordneKategorieIntern(Number(z.bankbuchungId), Number(z.kategorieId), z.notiz ? String(z.notiz) : null);
      ok++;
    } catch (e) {
      fehler.push(`#${String(z.bankbuchungId)}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  await audit("buchungen_kategorisiert", { ok, fehler: fehler.length });
  return c.json({ ok: true, kategorisiert: ok, fehler });
});

// ── Regel-Engine: Muster → Kategorie ───────────────────────────────────────
app.get("/kategorie-regeln", async (c) => {
  const { bankRegeln, kategorien } = await import("@db/schema");
  const rows = await getDb()
    .select({ r: bankRegeln, kategorieName: kategorien.name })
    .from(bankRegeln)
    .leftJoin(kategorien, eq(bankRegeln.kategorieId, kategorien.id))
    .orderBy(asc(bankRegeln.prio));
  return c.json({ regeln: rows.map((r) => ({ ...r.r, kategorieName: r.kategorieName })) });
});

const kategorieRegelAnlegenHandler = async (c: Context) => {
  const body = await bodyLesen(c);
  const kategorieId = Number(body.kategorieId);
  const pattern = String(body.pattern ?? "").trim();
  if (!kategorieId || !pattern) return c.json({ ok: false, fehler: "kategorieId + pattern nötig (pattern: Text oder A|B|C)." }, 400);
  const { bankRegeln, kategorien } = await import("@db/schema");
  const db = getDb();
  const kat = await db.query.kategorien.findFirst({ where: eq(kategorien.id, kategorieId) });
  if (!kat) return c.json({ ok: false, fehler: "Kategorie nicht gefunden." }, 404);
  const [{ id }] = await db
    .insert(bankRegeln)
    .values({
      kategorieId,
      pattern,
      feld: body.feld === "zweck" ? "zweck" : "name",
      prio: Math.max(1, Math.min(999, Number(body.prio ?? 10))),
    })
    .$returningId();
  await audit("kategorie_regel_angelegt", { id, kategorieId, pattern });
  return c.json({ ok: true, id });
};
app.post("/kategorie-regeln", kategorieRegelAnlegenHandler);
app.post("/kategorie-regel", kategorieRegelAnlegenHandler);

const kategorieRegelLoeschenHandler = async (c: Context) => {
  const id = Number(c.req.param("id"));
  const { bankRegeln } = await import("@db/schema");
  await getDb().delete(bankRegeln).where(eq(bankRegeln.id, id));
  await audit("kategorie_regel_geloescht", { id });
  return c.json({ ok: true, geloescht: id });
};
app.delete("/kategorie-regeln/:id", kategorieRegelLoeschenHandler);
app.delete("/kategorie-regel/:id", kategorieRegelLoeschenHandler);

app.post("/bankbuchungen/auto-kategorisieren", async (c) => {
  const { wendeBankRegelnAn } = await import("./bankTransaktionenRouter");
  const ergebnis = await wendeBankRegelnAn();
  await audit("auto_kategorisieren", ergebnis);
  return c.json({ ok: true, ...ergebnis });
});

// ── Belegkette: Eingangsbelege anlegen/lesen, mit Bank-Verknüpfung ─────────
const belegeListeHandler = async (c: Context) => {
  const { incomingInvoices, kategorien } = await import("@db/schema");
  const { and, desc, isNull, like, or, sql } = await import("drizzle-orm");
  const { ladeSynonymKarte, agentLieferant } = await import("./lib/pseudonym");
  const karte = await ladeSynonymKarte();
  // q durchsucht Lieferant, Nummer UND den persistenten OCR-Text (v1.20.2)
  const q = c.req.query("q")?.trim();
  // v1.21.13 (#95): Restlisten-Filter — ohneBetrag (brutto 0/leer) und unkontiert
  const ohneBetrag = c.req.query("ohneBetrag") === "1";
  const unkontiert = c.req.query("unkontiert") === "1";
  const bedingungen = [];
  if (q) {
    bedingungen.push(or(
      like(incomingInvoices.lieferantName, `%${q}%`),
      like(incomingInvoices.nummer, `%${q}%`),
      like(incomingInvoices.ocrText, `%${q}%`),
    ));
  }
  if (ohneBetrag) bedingungen.push(or(isNull(incomingInvoices.brutto), sql`${incomingInvoices.brutto} = 0`));
  if (unkontiert) bedingungen.push(or(isNull(incomingInvoices.konto), eq(incomingInvoices.konto, "")));
  const filter = bedingungen.length > 0 ? and(...bedingungen) : undefined;
  const rows = await getDb()
    .select({ e: incomingInvoices, kategorieName: kategorien.name })
    .from(incomingInvoices)
    .leftJoin(kategorien, eq(incomingInvoices.kategorieId, kategorien.id))
    .where(filter)
    .orderBy(desc(incomingInvoices.createdAt))
    .limit(200);
  return c.json({
    anzahl: rows.length,
    belege: rows.map((r) => ({
      id: r.e.id, lieferant: agentLieferant(karte, r.e.lieferantName), nummer: r.e.nummer,
      rechnungsdatum: r.e.rechnungsdatum, netto: Number(r.e.netto),
      ust: Number(r.e.ust), brutto: Number(r.e.brutto),
      konto: r.e.konto, kategorieId: r.e.kategorieId, kategorieName: r.kategorieName,
      bezahltAm: r.e.bezahltAm,
      // v1.21.4 (Bus #177): Teilzahlungsstand + offener Rest
      bezahltBetrag: Number(r.e.bezahltBetrag),
      offen: Math.max(0, Math.round((Number(r.e.brutto) - Number(r.e.bezahltBetrag)) * 100) / 100),
      hatDatei: Boolean(r.e.belegBase64),
    })),
  });
};
app.get("/belege", belegeListeHandler);
app.get("/eingangsrechnungen", belegeListeHandler);

const belegAnlegenHandler = async (c: Context) => {
  const body = await bodyLesen(c);
  const lieferant = repariereText(String(body.lieferant ?? "").trim()) ?? "";
  const datum = String(body.datum ?? "");
  if (!lieferant) return c.json({ ok: false, fehler: "lieferant fehlt." }, 400);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(datum)) return c.json({ ok: false, fehler: "datum im Format JJJJ-MM-TT nötig." }, 400);

  const brutto = Number(body.brutto);
  if (!Number.isFinite(brutto) || brutto === 0) return c.json({ ok: false, fehler: "brutto (Zahl, negativ wird intern als Ausgabe behandelt — hier positiv) fehlt." }, 400);
  const ustSatz = Number(body.ustSatz ?? 19);
  const netto = body.netto !== undefined ? Number(body.netto) : Math.round((brutto / (1 + ustSatz / 100)) * 100) / 100;
  const ust = Math.round((brutto - netto) * 100) / 100;
  // v1.19: Typ (Gutschrift) + Fremdwährung
  const typ = body.typ === "gutschrift" ? "gutschrift" : "rechnung";
  const waehrung = body.waehrung ? String(body.waehrung).toUpperCase().slice(0, 3) : "EUR";
  const betragBank = body.betragBank !== undefined && Number.isFinite(Number(body.betragBank)) ? Number(body.betragBank).toFixed(2) : null;

  const db = getDb();
  const { incomingInvoices, kategorien } = await import("@db/schema");

  // Konto: explizit > Kategorie > Standard-Aufwandskonto
  let konto = body.konto ? String(body.konto) : null;
  let kategorieId: number | null = null;
  if (body.kategorieId) {
    const kat = await db.query.kategorien.findFirst({ where: eq(kategorien.id, Number(body.kategorieId)) });
    if (!kat) return c.json({ ok: false, fehler: "Kategorie nicht gefunden." }, 404);
    kategorieId = kat.id;
    if (!konto && kat.konto) konto = kat.konto;
  }
  if (!konto) {
    const s = await db.query.companySettings.findFirst({ where: eq(companySettings.id, 1) });
    konto = s?.aufwandskontoDefault ?? (s?.datevKontenrahmen === "SKR04" ? "6305" : "4900");
  }

  const nummer = String(body.nummer ?? `BELEG-${datum.replaceAll("-", "")}-${Math.random().toString(36).slice(2, 8)}`);
  // Duplikat-Schutz der Unique-Kombination (lieferant_name + nummer) als
  // saubere 409 statt DB-Fehler (Helfer aus lib/einrechnung, dort produktiv).
  const { duplikatEingangsrechnung } = await import("./lib/einrechnung");
  const dup = await duplikatEingangsrechnung(lieferant, nummer);
  if (dup) {
    return c.json({ ok: false, fehler: `„${nummer}“ von ${lieferant} existiert bereits (Beleg #${dup.id}).` }, 409);
  }
  const [{ id }] = await db
    .insert(incomingInvoices)
    .values({
      lieferantName: lieferant,
      lieferantKennung: body.lieferantKennung ? String(body.lieferantKennung) : null,
      nummer,
      rechnungsdatum: datum,
      faelligkeitsdatum: body.faelligkeitsdatum ? String(body.faelligkeitsdatum) : null,
      netto: netto.toFixed(2),
      ust: ust.toFixed(2),
      brutto: brutto.toFixed(2),
      typ,
      waehrung,
      betragBank,
      konto,
      gegenkonto: null,
      kategorieId,
      belegBase64: body.belegBase64 ? String(body.belegBase64) : null,
      belegMime: body.belegMime ? String(body.belegMime) : null,
      bemerkung: body.bemerkung ? repariereText(String(body.bemerkung)) : "Per Agent-API angelegt",
    })
    .$returningId();

  // Optional: direkt mit Bankbuchung verknüpfen (Beleg = bezahlt markiert)
  let verknuepft: number | null = null;
  if (body.bankbuchungId) {
    const { zuordneIntern } = await import("./bankTransaktionenRouter");
    try {
      await zuordneIntern(Number(body.bankbuchungId), "eingang", id);
      verknuepft = Number(body.bankbuchungId);
    } catch (e) {
      await audit("beleg_angelegt_verknuepfung_fehlgeschlagen", { id, bankbuchungId: body.bankbuchungId, fehler: e instanceof Error ? e.message : String(e) });
      return c.json({ ok: true, id, nummer, verknuepft: null, hinweis: `Beleg angelegt, Bank-Verknüpfung fehlgeschlagen: ${e instanceof Error ? e.message : String(e)}` });
    }
  }

  await audit("beleg_angelegt", { id, lieferant, brutto, kategorieId, verknuepft });
  return c.json({ ok: true, id, nummer, lieferant, brutto: brutto.toFixed(2), konto, kategorieId, verknuepft });
};
app.post("/beleg", belegAnlegenHandler);
app.post("/eingangsrechnung", belegAnlegenHandler);

app.get("/beleg/:id/datei", async (c) => {
  const id = Number(c.req.param("id"));
  const { incomingInvoices } = await import("@db/schema");
  const e = await getDb().query.incomingInvoices.findFirst({ where: eq(incomingInvoices.id, id) });
  if (!e) return c.json({ ok: false, fehler: "Beleg nicht gefunden." }, 404);
  if (!e.belegBase64) return c.json({ ok: false, fehler: "Kein Beleg-Dokument hinterlegt." }, 404);
  return c.json({ ok: true, mime: e.belegMime ?? "application/octet-stream", base64: e.belegBase64 });
});

/** Persistenter OCR-Text eines Belegs (gespeichert oder on-demand extrahiert + abgelegt). */
app.get("/beleg/:id/text", async (c) => {
  const id = Number(c.req.param("id"));
  const { incomingInvoices } = await import("@db/schema");
  const db = getDb();
  const r = await db.query.incomingInvoices.findFirst({ where: eq(incomingInvoices.id, id) });
  if (!r) return c.json({ ok: false, fehler: "Eingangsrechnung nicht gefunden." }, 404);
  if (r.ocrText) return c.json({ ok: true, id, text: r.ocrText, quelle: "gespeichert" });
  if (!r.belegBase64 || !r.belegMime) return c.json({ ok: false, fehler: "Kein Beleg-Dateiinhalt vorhanden." }, 404);
  const { extrahiereAnhangText } = await import("./lib/anhangText");
  // v1.22.4 (#215): harte Laufzeitgrenze — defekte/riesige PDFs dürfen den
  // Request nicht endlos hängen lassen; sauberer 408 statt Client-Timeout
  const ergebnis = await Promise.race([
    extrahiereAnhangText(Buffer.from(r.belegBase64, "base64"), r.belegMime),
    new Promise<never>((_, reject) => {
      const fehler = new Error("Textextraktion dauert länger als 25 s — die PDF ist defekt oder zu groß. Bitte Datei prüfen (Seitenzahl/Scanqualität).");
      setTimeout(() => reject(fehler), 25_000);
    }),
  ]).catch((e: unknown) => ({ ok: false as const, methode: "timeout", fehler: e instanceof Error ? e.message : String(e) }));
  if (!ergebnis.ok || !ergebnis.text) {
    return c.json({ ok: false, fehler: ergebnis.fehler ?? "Kein Text lesbar.", methode: ergebnis.methode, scanHinweis: true }, ergebnis.methode === "timeout" ? 408 : 422);
  }
  await db
    .update(incomingInvoices)
    .set({ ocrText: ergebnis.text.slice(0, 2_000_000), ocrStatus: ergebnis.methode === "pdftotext" ? "text" : "ocr" })
    .where(eq(incomingInvoices.id, id));
  return c.json({ ok: true, id, text: ergebnis.text, methode: ergebnis.methode, quelle: "on-demand+gespeichert", scanHinweis: ergebnis.text.trim().length < 150 });
});

/** OCR + strukturierte Extraktion aus einer Datei (Beleg-Vorentwurf). */
app.post("/beleg/extrahieren", async (c) => {
  const body = await bodyLesen(c);
  const base64 = String(body.base64 ?? "");
  const mime = String(body.mime ?? "application/pdf");
  if (!base64) return c.json({ ok: false, fehler: "base64 fehlt." }, 400);
  try {
    const { extrahiereAnhangText } = await import("./lib/anhangText");
    const { extrahiereBelegFelder } = await import("./lib/belegExtraktion");
    const text = await extrahiereAnhangText(Buffer.from(base64, "base64"), mime);
    if (!text.ok || !text.text) {
      return c.json({ ok: false, fehler: text.fehler ?? "Kein Text lesbar.", methode: text.methode, scanHinweis: true }, 422);
    }
    const felder = extrahiereBelegFelder(text.text);
    return c.json({
      ok: true,
      methode: text.methode,
      felder,
      textVorschau: text.text.slice(0, 500),
      scanHinweis: text.text.trim().length < 150,
    });
  } catch (e) {
    // Nie 500: bei jedem Fehler sauber 422 mit Diagnose (z. B. defekte Datei, fehlende OCR-Tools)
    return c.json({
      ok: false,
      fehler: `Extraktion fehlgeschlagen: ${e instanceof Error ? e.message.slice(0, 300) : String(e)}`,
      scanHinweis: true,
    }, 422);
  }
});

// ── Beleg: Datei nachträglich hochladen ────────────────────────────────────
app.post("/beleg/:id/upload", async (c) => {
  const id = Number(c.req.param("id"));
  const body = await bodyLesen(c);
  const { incomingInvoices } = await import("@db/schema");
  const db = getDb();
  const e = await db.query.incomingInvoices.findFirst({ where: eq(incomingInvoices.id, id) });
  if (!e) return c.json({ ok: false, fehler: "Beleg nicht gefunden." }, 404);
  if (!body.belegBase64) return c.json({ ok: false, fehler: "belegBase64 fehlt." }, 400);
  await db
    .update(incomingInvoices)
    .set({
      belegBase64: String(body.belegBase64),
      belegMime: body.belegMime ? String(body.belegMime) : "application/pdf",
    })
    .where(eq(incomingInvoices.id, id));
  await audit("beleg_upload", { id });
  return c.json({ ok: true, id, mime: body.belegMime ?? "application/pdf" });
});

/**
 * Teilzahlung auf einen Eingangsbeleg buchen (Bus #177) — analog /rechnung/:id/zahlung.
 * betrag optional (Default: voller Rest). bezahltAm wird gesetzt, sobald der
 * bezahlte Betrag das Brutto erreicht, und bei Teilzahlung wieder entfernt.
 * Korrektur eines falsch gesetzten Stands: PATCH /beleg/:id.
 */
app.post("/beleg/:id/zahlung", async (c) => {
  const id = Number(c.req.param("id"));
  const body = await bodyLesen(c).catch(() => ({} as Record<string, unknown>));
  const db = getDb();
  const { incomingInvoices } = await import("@db/schema");
  const r = await db.query.incomingInvoices.findFirst({ where: eq(incomingInvoices.id, id) });
  if (!r) return c.json({ ok: false, fehler: "Beleg nicht gefunden." }, 404);
  const brutto = Number(r.brutto);
  // Legacy-Sicherung: bezahltAm ohne bezahltBetrag (vor v1.21.4) = voll bezahlt
  const bisher = Math.max(Number(r.bezahltBetrag ?? 0), r.bezahltAm ? brutto : 0);
  const offen = Math.round((brutto - bisher) * 100) / 100;
  if (offen <= 0.004) {
    return c.json({ ok: false, fehler: `Beleg ${r.nummer} ist bereits vollständig bezahlt — Korrektur per PATCH /beleg/${id} (bezahltBetrag/bezahltAm).` }, 409);
  }
  const betrag = body.betrag !== undefined ? Number(body.betrag) : offen;
  if (!Number.isFinite(betrag) || betrag <= 0) {
    return c.json({ ok: false, fehler: "betrag (positive Zahl) fehlt oder ungültig." }, 400);
  }
  const datum = body.datum && /^\d{4}-\d{2}-\d{2}$/.test(String(body.datum)) ? String(body.datum) : heute();
  const verbucht = Math.min(betrag, offen);
  const neu = Math.round((bisher + verbucht) * 100) / 100;
  const voll = neu + 0.004 >= brutto;
  await db
    .update(incomingInvoices)
    .set({ bezahltBetrag: neu.toFixed(2), bezahltAm: voll ? datum : null })
    .where(eq(incomingInvoices.id, id));
  await audit("beleg_zahlung", { id, betrag: verbucht, datum, voll });
  return c.json({
    ok: true, id, zugebucht: verbucht, bezahltBetrag: neu,
    offen: Math.max(0, Math.round((brutto - neu) * 100) / 100),
    bezahltAm: voll ? datum : null,
  });
});

/**
 * Zahlungsstand eines Eingangsbelegs korrigieren (Bus #177): bezahltBetrag und/oder
 * bezahltAm explizit setzen — für Fälle wie „als bezahlt markiert, aber nur Teil
 * überwiesen". Konsistenz-Regel: erreicht bezahltBetrag das Brutto, wird bezahltAm
 * gesetzt (Default heute); liegt er darunter, wird bezahltAm entfernt.
 * Nebenbei korrigierbar: bemerkung, kategorieId, konto, gegenkonto, faelligkeitsdatum.
 */
app.patch("/beleg/:id", async (c) => {
  const id = Number(c.req.param("id"));
  const body = await bodyLesen(c).catch(() => ({} as Record<string, unknown>));
  const db = getDb();
  const { incomingInvoices } = await import("@db/schema");
  const r = await db.query.incomingInvoices.findFirst({ where: eq(incomingInvoices.id, id) });
  if (!r) return c.json({ ok: false, fehler: "Beleg nicht gefunden." }, 404);

  // v1.21.13: Leer-Body sofort ablehnen — die Konsistenzlogik unten darf NIE
  // allein durch einen bereits bezahlten Bestand ein Update auslösen (ok:true ohne Änderung)
  const FELDER = ["bezahltBetrag", "bezahltAm", "bemerkung", "kategorieId", "konto", "gegenkonto",
    "faelligkeitsdatum", "brutto", "netto", "ust", "lieferantName", "lieferant_name", "nummer"];
  if (!FELDER.some((f) => body[f] !== undefined)) {
    return c.json({ ok: false, fehler: `Keine änderbaren Felder übergeben. Erlaubt: ${FELDER.join(", ")}` }, 400);
  }

  // GoBD-Guard (#95): Beträge/Lieferant/Nummer nur solange der Beleg weder
  // freigegeben noch als bezahlt markiert ist — danach nur noch per Gegenbeleg
  const mengenAenderung = ["brutto", "netto", "ust", "lieferantName", "lieferant_name", "nummer"]
    .some((f) => body[f] !== undefined);
  if (mengenAenderung) {
    if (r.freigabe === "freigegeben") {
      return c.json({ ok: false, fehler: `Beleg ${r.nummer} ist freigegeben — Beträge/Lieferant/Nummer sind GoBD-gesperrt. Korrektur per Gegenbeleg (POST /beleg mit typ: "gutschrift").` }, 409);
    }
    if (r.bezahltAm) {
      return c.json({ ok: false, fehler: `Beleg ${r.nummer} ist als bezahlt markiert — erst Zahlungsstand korrigieren (bezahltBetrag/bezahltAm), danach Beträge ändern ODER Gegenbeleg.` }, 409);
    }
  }

  const set: Record<string, unknown> = {};
  const brutto = Number(r.brutto);
  let neuBetrag = Math.max(Number(r.bezahltBetrag ?? 0), r.bezahltAm ? brutto : 0);

  if (body.bezahltBetrag !== undefined) {
    const b = Number(body.bezahltBetrag);
    if (!Number.isFinite(b) || b < 0 || b > brutto + 0.004) {
      return c.json({ ok: false, fehler: `bezahltBetrag muss zwischen 0 und brutto (${brutto.toFixed(2)}) liegen.` }, 400);
    }
    neuBetrag = Math.round(b * 100) / 100;
    set.bezahltBetrag = neuBetrag.toFixed(2);
  }
  if (body.bezahltAm !== undefined) {
    if (body.bezahltAm === null || body.bezahltAm === "") {
      set.bezahltAm = null;
      // explizites Zurücksetzen ohne Betragsangabe = komplett unbezahlt
      if (body.bezahltBetrag === undefined) { neuBetrag = 0; set.bezahltBetrag = "0.00"; }
    } else if (/^\d{4}-\d{2}-\d{2}$/.test(String(body.bezahltAm))) {
      set.bezahltAm = String(body.bezahltAm);
      // nur Datum ohne Betragsangabe = voll bezahlt (wie das bisherige „als bezahlt markieren")
      if (body.bezahltBetrag === undefined) { neuBetrag = brutto; set.bezahltBetrag = brutto.toFixed(2); }
    } else {
      return c.json({ ok: false, fehler: "bezahltAm im Format JJJJ-MM-TT oder null." }, 400);
    }
  }
  // Konsistenz zwischen Betrag und Datum erzwingen
  const voll = neuBetrag + 0.004 >= brutto;
  if (!voll && set.bezahltAm) {
    return c.json({ ok: false, fehler: `Widerspruch: bezahltAm gesetzt, aber bezahltBetrag (${neuBetrag.toFixed(2)}) < brutto (${brutto.toFixed(2)}). Teilzahlung trägt kein bezahltAm.` }, 400);
  }
  if (voll && set.bezahltAm === undefined) {
    set.bezahltAm = r.bezahltAm ?? heute();
  }
  if (!voll && set.bezahltAm === undefined && r.bezahltAm) {
    set.bezahltAm = null; // Teilzahlung → bisheriges „bezahlt am" aufheben
  }

  for (const feld of ["bemerkung", "konto", "gegenkonto"] as const) {
    if (body[feld] !== undefined) set[feld] = body[feld] === null ? null : String(body[feld]).slice(0, feld === "bemerkung" ? 60000 : 10);
  }
  if (body.kategorieId !== undefined) {
    if (body.kategorieId === null) set.kategorieId = null;
    else {
      const { kategorien } = await import("@db/schema");
      const kat = await db.query.kategorien.findFirst({ where: eq(kategorien.id, Number(body.kategorieId)) });
      if (!kat) return c.json({ ok: false, fehler: "Kategorie nicht gefunden." }, 404);
      set.kategorieId = kat.id;
    }
  }
  if (body.faelligkeitsdatum !== undefined) {
    if (body.faelligkeitsdatum === null) set.faelligkeitsdatum = null;
    else if (/^\d{4}-\d{2}-\d{2}$/.test(String(body.faelligkeitsdatum))) set.faelligkeitsdatum = String(body.faelligkeitsdatum);
    else return c.json({ ok: false, fehler: "faelligkeitsdatum im Format JJJJ-MM-TT oder null." }, 400);
  }

  // ── #95: Beträge (brutto/netto/ust) mit Konsistenzregeln ──
  const hatBrutto = body.brutto !== undefined;
  const hatNetto = body.netto !== undefined;
  const hatUst = body.ust !== undefined;
  if (hatBrutto || hatNetto || hatUst) {
    const b = hatBrutto ? Number(body.brutto) : brutto;
    const n0 = hatNetto ? Number(body.netto) : null;
    const u0 = hatUst ? Number(body.ust) : null;
    if (!Number.isFinite(b) || b < 0 || (n0 !== null && !Number.isFinite(n0)) || (u0 !== null && !Number.isFinite(u0))) {
      return c.json({ ok: false, fehler: "brutto/netto/ust müssen Zahlen sein (brutto ≥ 0)." }, 400);
    }
    let netto: number, ust: number;
    if (n0 !== null && u0 !== null) {
      netto = n0; ust = u0;
      if (Math.abs(netto + ust - b) > 0.02) {
        return c.json({ ok: false, fehler: `Konsistenz: netto (${netto.toFixed(2)}) + ust (${ust.toFixed(2)}) muss brutto (${b.toFixed(2)}) ergeben (Differenz ${Math.abs(netto + ust - b).toFixed(2)}).` }, 400);
      }
    } else if (n0 !== null) {
      netto = n0; ust = Math.round((b - netto) * 100) / 100;
      if (ust < 0) return c.json({ ok: false, fehler: "netto darf nicht größer als brutto sein." }, 400);
    } else if (u0 !== null) {
      ust = u0; netto = Math.round((b - ust) * 100) / 100;
      if (netto < 0) return c.json({ ok: false, fehler: "ust darf nicht größer als brutto sein." }, 400);
    } else {
      // nur brutto: Netto über den bisherigen Steuersatz des Belegs (Default 19 %)
      const satz = Number(r.netto) > 0 ? Number(r.ust) / Number(r.netto) : 0.19;
      netto = Math.round((b / (1 + satz)) * 100) / 100;
      ust = Math.round((b - netto) * 100) / 100;
    }
    set.brutto = b.toFixed(2);
    set.netto = netto.toFixed(2);
    set.ust = ust.toFixed(2);
  }

  // ── #95: Lieferant + Nummer (Duplikat-Schutz der Unique-Kombination) ──
  const neuerLieferant = body.lieferantName !== undefined ? repariereText(String(body.lieferantName).trim())
    : body.lieferant_name !== undefined ? repariereText(String(body.lieferant_name).trim()) : null;
  if (neuerLieferant !== null && !neuerLieferant) {
    return c.json({ ok: false, fehler: "lieferantName darf nicht leer sein." }, 400);
  }
  if (neuerLieferant) set.lieferantName = neuerLieferant;
  if (body.nummer !== undefined) {
    const nr = String(body.nummer).trim();
    if (!nr) return c.json({ ok: false, fehler: "nummer darf nicht leer sein." }, 400);
    const dup = await db.query.incomingInvoices.findFirst({
      where: and(eq(incomingInvoices.lieferantName, neuerLieferant ?? r.lieferantName), eq(incomingInvoices.nummer, nr)),
    });
    if (dup && dup.id !== id) {
      return c.json({ ok: false, fehler: `Kombination Lieferant + Nummer existiert bereits (Beleg #${dup.id}).` }, 409);
    }
    set.nummer = nr;
  }

  if (Object.keys(set).length === 0) return c.json({ ok: false, fehler: "Keine änderbaren Felder übergeben (bezahltBetrag, bezahltAm, bemerkung, kategorieId, konto, gegenkonto, faelligkeitsdatum)." }, 400);
  await db.update(incomingInvoices).set(set).where(eq(incomingInvoices.id, id));
  await audit("beleg_korrigiert", { id, felder: Object.keys(set) });
  const frisch = await db.query.incomingInvoices.findFirst({ where: eq(incomingInvoices.id, id) });
  return c.json({
    ok: true, id,
    bezahltBetrag: Number(frisch!.bezahltBetrag),
    bezahltAm: frisch!.bezahltAm,
    offen: Math.max(0, Math.round((Number(frisch!.brutto) - Number(frisch!.bezahltBetrag)) * 100) / 100),
    brutto: Number(frisch!.brutto), netto: Number(frisch!.netto), ust: Number(frisch!.ust),
    lieferantName: frisch!.lieferantName, nummer: frisch!.nummer,
  });
});

/** Beleg löschen — nur unbezahlte (Test-/Fehlerfassungen). GoBD: Gebuchtes bleibt. */
app.delete("/beleg/:id", async (c) => {
  const id = Number(c.req.param("id"));
  const { incomingInvoices } = await import("@db/schema");
  const db = getDb();
  const r = await db.query.incomingInvoices.findFirst({ where: eq(incomingInvoices.id, id) });
  if (!r) return c.json({ ok: false, fehler: "Eingangsrechnung nicht gefunden." }, 404);
  if (r.bezahltAm) return c.json({ ok: false, fehler: "Bereits bezahlt/gebucht — Löschen wäre GoBD-brüchig. Korrektur per Gegenbeleg (typ: gutschrift)." }, 409);
  await db.delete(incomingInvoices).where(eq(incomingInvoices.id, id));
  await audit("beleg_geloescht", { id, lieferant: r.lieferantName, nummer: r.nummer, brutto: r.brutto });
  return c.json({ ok: true, geloescht: id });
});

/** Bulk-Aktion auf Belege (#217): z. B. medizinische Altbelege bereinigen.
 *  GoBD-Guard gilt pro Beleg (bezahlt/freigegeben → wird nicht gelöscht). */
app.post("/belege/bulk", async (c) => {
  const body = await bodyLesen(c);
  const aktion = String(body.aktion ?? "");
  if (aktion !== "loeschen") return c.json({ ok: false, fehler: "Nur aktion=loeschen unterstützt." }, 400);
  const ids = Array.isArray(body.ids) ? body.ids.map(Number).filter((n) => Number.isFinite(n) && n > 0) : [];
  if (ids.length === 0) return c.json({ ok: false, fehler: "ids (Array von Beleg-IDs) erforderlich." }, 400);
  const { incomingInvoices } = await import("@db/schema");
  const { inArray } = await import("drizzle-orm");
  const db = getDb();
  const rows = await db.select().from(incomingInvoices).where(inArray(incomingInvoices.id, ids));
  const ergebnisse: { id: number; ok: boolean; fehler?: string }[] = [];
  for (const r of rows) {
    if (r.bezahltAm) { ergebnisse.push({ id: r.id, ok: false, fehler: "bereits bezahlt — GoBD" }); continue; }
    if (r.freigabe === "freigegeben") { ergebnisse.push({ id: r.id, ok: false, fehler: "freigegeben — GoBD" }); continue; }
    await db.delete(incomingInvoices).where(eq(incomingInvoices.id, r.id));
    ergebnisse.push({ id: r.id, ok: true });
  }
  await audit("belege_bulk_geloescht", { aktion, ids, ergebnisse });
  return c.json({ ok: true, ergebnisse });
});

/** Beleg-Freigabe setzen (neu/geprueft/freigegeben) — audit-logged, GoBD-nachvollziehbar. */
app.post("/beleg/:id/freigabe", async (c) => {
  const id = Number(c.req.param("id"));
  const body = await bodyLesen(c);
  const zustand = String(body.zustand ?? "");
  if (!["neu", "geprueft", "freigegeben"].includes(zustand)) {
    return c.json({ ok: false, fehler: "zustand muss neu|geprueft|freigegeben sein." }, 400);
  }
  const { incomingInvoices } = await import("@db/schema");
  const db = getDb();
  const r = await db.query.incomingInvoices.findFirst({ where: eq(incomingInvoices.id, id) });
  if (!r) return c.json({ ok: false, fehler: "Eingangsrechnung nicht gefunden." }, 404);
  await db
    .update(incomingInvoices)
    .set({
      freigabe: zustand as "neu" | "geprueft" | "freigegeben",
      freigegebenAm: zustand === "freigegeben" ? new Date() : null,
      freigegebenVon: zustand === "neu" ? null : "agent",
    })
    .where(eq(incomingInvoices.id, id));
  await audit("beleg_freigabe", { id, zustand });
  return c.json({ ok: true, id, zustand });
});

// ── Banking-Cleanup: Löschen, Status, Bearbeiten, Split ────────────────────
app.delete("/bankbuchung/:id", async (c) => {
  const id = Number(c.req.param("id"));
  const { bankTransaktionen } = await import("@db/schema");
  const db = getDb();
  const t = await db.query.bankTransaktionen.findFirst({ where: eq(bankTransaktionen.id, id) });
  if (!t) return c.json({ ok: false, fehler: "Buchung nicht gefunden." }, 404);
  if (t.status === "zugeordnet" || t.invoiceId || t.incomingInvoiceId) {
    return c.json({ ok: false, fehler: "Zugeordnete/verbuchte Buchungen bleiben unangetastet (GoBD) — erst Zuordnung lösen." }, 409);
  }
  await db.delete(bankTransaktionen).where(eq(bankTransaktionen.id, id));
  await audit("buchung_geloescht", { id, name: t.name, betrag: t.betrag });
  return c.json({ ok: true, geloescht: id });
});

app.post("/bankbuchungen/loeschen", async (c) => {
  const body = await bodyLesen(c);
  const ids = Array.isArray(body.ids) ? body.ids.map(Number).filter(Number.isFinite) : [];
  if (ids.length === 0) return c.json({ ok: false, fehler: "ids fehlt: [1,2,3]" }, 400);
  const { bankTransaktionen } = await import("@db/schema");
  const db = getDb();
  let geloescht = 0;
  const uebersprungen: number[] = [];
  for (const id of ids) {
    const t = await db.query.bankTransaktionen.findFirst({ where: eq(bankTransaktionen.id, id) });
    if (!t || t.status === "zugeordnet" || t.invoiceId || t.incomingInvoiceId) {
      uebersprungen.push(id);
      continue;
    }
    await db.delete(bankTransaktionen).where(eq(bankTransaktionen.id, id));
    geloescht++;
  }
  await audit("buchungen_geloescht", { geloescht, uebersprungen });
  return c.json({ ok: true, geloescht, uebersprungen });
});

app.post("/bankbuchung/:id/status", async (c) => {
  const id = Number(c.req.param("id"));
  const body = await bodyLesen(c);
  const status = String(body.status ?? "");
  if (!["offen", "ignoriert"].includes(status)) return c.json({ ok: false, fehler: "status: offen|ignoriert" }, 400);
  const { bankTransaktionen } = await import("@db/schema");
  const db = getDb();
  const t = await db.query.bankTransaktionen.findFirst({ where: eq(bankTransaktionen.id, id) });
  if (!t) return c.json({ ok: false, fehler: "Buchung nicht gefunden." }, 404);
  if (t.status === "zugeordnet") return c.json({ ok: false, fehler: "Zugeordnete Buchung — erst Zuordnung lösen." }, 409);
  await db
    .update(bankTransaktionen)
    .set({ status: status as "offen" | "ignoriert" })
    .where(eq(bankTransaktionen.id, id));
  await audit("buchung_status", { id, status });
  return c.json({ ok: true, id, status });
});

// ── Buchung bearbeiten (Text-Felder; Beträge bleiben unverändert) ──────────
app.put("/bankbuchung/:id", async (c) => {
  const id = Number(c.req.param("id"));
  const body = await bodyLesen(c);
  const { bankTransaktionen } = await import("@db/schema");
  const db = getDb();
  const t = await db.query.bankTransaktionen.findFirst({ where: eq(bankTransaktionen.id, id) });
  if (!t) return c.json({ ok: false, fehler: "Buchung nicht gefunden." }, 404);
  const patch: Record<string, unknown> = {};
  if (body.name !== undefined) patch.name = repariereText(String(body.name).slice(0, 255));
  if (body.zweck !== undefined) patch.zweck = body.zweck === null ? null : repariereText(String(body.zweck));
  if (body.bemerkung !== undefined) patch.bemerkung = body.bemerkung === null ? null : repariereText(String(body.bemerkung).slice(0, 500));
  if (Object.keys(patch).length === 0) return c.json({ ok: false, fehler: "Nichts zu ändern (name/zweck/bemerkung)." }, 400);
  await db.update(bankTransaktionen).set(patch).where(eq(bankTransaktionen.id, id));
  await audit("buchung_bearbeitet", { id, ...patch });
  return c.json({ ok: true, id });
});

// ── Buchung splitten (Teilbeträge einzeln zuordnen/kategorisieren) ─────────
app.post("/bankbuchung/:id/split", async (c) => {
  const id = Number(c.req.param("id"));
  const body = await bodyLesen(c);
  const teile = Array.isArray(body.teile) ? body.teile : [];
  if (teile.length < 2) return c.json({ ok: false, fehler: "teile fehlt (mindestens 2): [{betrag, kategorieId?, name?, bemerkung?}]" }, 400);
  const { bankTransaktionen, kategorien } = await import("@db/schema");
  const db = getDb();
  const t = await db.query.bankTransaktionen.findFirst({ where: eq(bankTransaktionen.id, id) });
  if (!t) return c.json({ ok: false, fehler: "Buchung nicht gefunden." }, 404);
  if (t.status === "zugeordnet") return c.json({ ok: false, fehler: "Zugeordnete Buchung — erst Zuordnung lösen, dann splitten." }, 409);

  const summeTeile = teile.reduce((a: number, x: Record<string, unknown>) => a + Number(x.betrag ?? 0), 0);
  const original = Number(t.betrag);
  if (Math.abs(summeTeile - original) > 0.005) {
    return c.json({ ok: false, fehler: `Teilsumme ${summeTeile.toFixed(2)} ≠ Buchungsbetrag ${original.toFixed(2)} — Teile müssen die Summe exakt decken.` }, 400);
  }
  // Kategorien validieren
  for (const x of teile as Record<string, unknown>[]) {
    if (x.kategorieId) {
      const kat = await db.query.kategorien.findFirst({ where: eq(kategorien.id, Number(x.kategorieId)) });
      if (!kat) return c.json({ ok: false, fehler: `Kategorie ${String(x.kategorieId)} nicht gefunden.` }, 404);
    }
  }

  const neueIds: number[] = [];
  for (const [i, x] of (teile as Record<string, unknown>[]).entries()) {
    const betrag = Number(x.betrag);
    const name = x.name ? String(x.name).slice(0, 255) : `${t.name} (Teil ${i + 1}/${teile.length})`;
    const hash = createHash("sha256")
      .update(`${t.bankAccountId}|split|${id}|${i}|${betrag.toFixed(2)}`)
      .digest("hex")
      .slice(0, 32);
    const [{ id: neuId }] = await db
      .insert(bankTransaktionen)
      .values({
        bankAccountId: t.bankAccountId,
        importId: t.importId,
        datum: t.datum,
        name,
        zweck: t.zweck,
        betrag: betrag.toFixed(2),
        gebuehr: null,
        saldoNach: null,
        hash,
        kategorieId: x.kategorieId ? Number(x.kategorieId) : t.kategorieId,
        bemerkung: x.bemerkung ? String(x.bemerkung).slice(0, 500) : `Split aus #${id}`,
        status: "offen",
      })
      .$returningId();
    neueIds.push(neuId);
  }
  // Original bleibt als ignoriertes Archiv erhalten (Nachvollziehbarkeit)
  await db
    .update(bankTransaktionen)
    .set({ status: "ignoriert", bemerkung: `Gesplittet in ${teile.length} Teile (${neueIds.join(", ")})` })
    .where(eq(bankTransaktionen.id, id));
  await audit("buchung_gesplittet", { id, teile: neueIds });
  return c.json({ ok: true, originalIgnoriert: id, teile: neueIds });
});

// ── Bank-Import: Historie, Löschen (GoBD-Guard), CSV/PDF-Import ────────────
app.get("/bankimporte", async (c) => {
  const kontoId = c.req.query("bankAccountId") ? Number(c.req.query("bankAccountId")) : null;
  const db = getDb();
  const rows = await db
    .select()
    .from(bankImporte)
    .where(kontoId ? eq(bankImporte.bankAccountId, kontoId) : undefined)
    .orderBy(desc(bankImporte.createdAt))
    .limit(50);
  return c.json({
    importe: rows.map((r) => ({
      id: r.id, bankAccountId: r.bankAccountId, dateiname: r.dateiname,
      vorlage: r.vorlage, zeilen: r.zeilen, duplikate: r.duplikate,
      summeEin: r.summeEin ? Number(r.summeEin) : null, summeAus: r.summeAus ? Number(r.summeAus) : null,
      erstelltAm: r.createdAt,
    })),
  });
});

app.delete("/bankimport/:id", async (c) => {
  const id = Number(c.req.param("id"));
  const { bankTransaktionen } = await import("@db/schema");
  const db = getDb();
  const zugeordnet = await db
    .select({ id: bankTransaktionen.id })
    .from(bankTransaktionen)
    .where(and(eq(bankTransaktionen.importId, id), eq(bankTransaktionen.status, "zugeordnet")))
    .limit(1);
  if (zugeordnet.length > 0) {
    return c.json({ ok: false, fehler: "Aus diesem Import sind bereits Zahlungen verbucht — Import bleibt (GoBD)." }, 409);
  }
  await db.delete(bankTransaktionen).where(eq(bankTransaktionen.importId, id));
  await db.delete(bankImporte).where(eq(bankImporte.id, id));
  await audit("import_geloescht", { importId: id });
  return c.json({ ok: true, geloescht: id });
});

const bankImportHandler = async (c: Context) => {
  const body = await bodyLesen(c);
  const bankAccountId = Number(body.bankAccountId);
  if (!bankAccountId) return c.json({ ok: false, fehler: "bankAccountId fehlt." }, 400);
  const dateiname = String(body.dateiname ?? "import");
  const db = getDb();
  const { bankAccounts } = await import("@db/schema");
  const konto = await db.query.bankAccounts.findFirst({ where: eq(bankAccounts.id, bankAccountId) });
  if (!konto) return c.json({ ok: false, fehler: "Bankkonto nicht gefunden." }, 404);

  // PDF (base64) oder CSV (Text) — beide Wege produktionserprobt
  if (body.pdfBase64) {
    const { liesSumUpKontoauszug } = await import("./lib/sumupKontoauszug");
    const { persistiereUndMatche } = await import("./bankTransaktionenRouter");
    const { zeilen, uebersprungen, uebersprungeneZeilen, meta } = await liesSumUpKontoauszug(
      new Uint8Array(Buffer.from(String(body.pdfBase64), "base64")),
    );
    const ergebnis = await persistiereUndMatche(bankAccountId, dateiname, "SumUp Kontoauszug (PDF)", zeilen, uebersprungen);
    await audit("bankimport_pdf", { bankAccountId, importiert: ergebnis.importiert, duplikate: ergebnis.duplikate });
    return c.json({ ok: true, ...ergebnis, uebersprungeneZeilen, auszugMeta: meta });
  }

  // csvBase64: Rohbytes serverseitig dekodieren (UTF-8 strikt, Fallback Windows-1252) —
  // rettet Umlaute aus Excel-/Legacy-Exporten, die als Text schon zerstört wären
  let csvText = String(body.csvText ?? "");
  if (body.csvBase64) {
    const bytes = Buffer.from(String(body.csvBase64), "base64");
    try {
      csvText = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      csvText = new TextDecoder("windows-1252").decode(bytes);
    }
  }
  if (!csvText.trim()) return c.json({ ok: false, fehler: "pdfBase64, csvBase64 oder csvText nötig." }, 400);
  const { parseCsv, errate, parseZeilen, parseSumUpVollZeilen, parseSumUpBerichtZeilen, persistiereUndMatche } = await import("./bankTransaktionenRouter");
  const rows = parseCsv(csvText);
  if (rows.length === 0) return c.json({ ok: false, fehler: "Keine Datenzeilen in der CSV gefunden." }, 400);
  const { vorlage, ...mapping } = errate(Object.keys(rows[0]));
  const istVoll = mapping.betrag === "__sumup_voll__";
  const istBericht = mapping.betrag === "__sumup_bericht__";
  const { zeilen, uebersprungen } = istVoll
    ? parseSumUpVollZeilen(rows)
    : istBericht
      ? parseSumUpBerichtZeilen(rows)
      : { zeilen: parseZeilen(rows, mapping), uebersprungen: 0 };
  const ergebnis = await persistiereUndMatche(bankAccountId, dateiname, vorlage, zeilen, uebersprungen);
  await audit("bankimport_csv", { bankAccountId, vorlage, importiert: ergebnis.importiert, duplikate: ergebnis.duplikate });
  return c.json({ ok: true, vorlage, ...ergebnis });
};
app.post("/bankimport", bankImportHandler);
// Alias (ReWaWi): /bankbuchungen/import führt zum selben Handler
app.post("/bankbuchungen/import", bankImportHandler);

// ── Berichte (Berichtszentrale; Kundennamen pseudonymisiert) ───────────────
app.get("/berichte/katalog", async (c) => {
  const { BERICHT_KATALOG } = await import("./lib/berichte");
  return c.json({ berichte: BERICHT_KATALOG });
});

app.get("/berichte/:id", async (c) => {
  const id = c.req.param("id");
  const heuteS = heute();
  const von = c.req.query("von") ?? `${heuteS.slice(0, 4)}-01-01`;
  const bis = c.req.query("bis") ?? heuteS;
  const kontoId = c.req.query("kontoId") ? Number(c.req.query("kontoId")) : undefined;
  const satz = c.req.query("satz") ? Number(c.req.query("satz")) : undefined;
  const format = c.req.query("format") ?? "json"; // json | csv | pdf
  const { baueBericht } = await import("./lib/berichte");
  try {
    const bericht = await baueBericht(id, { von, bis, kontoId, satz });
    // DSGVO: Kundennamen in Berichten pseudonymisieren (gilt für alle Ausgabeformate)
    const { ladeSynonymKarte, agentName } = await import("./lib/pseudonym");
    const karte = await ladeSynonymKarte();
    if (karte.aktiv && ["debitoren", "zahlungsverhalten", "umsatz-kunden", "zm"].includes(id)) {
      const kunden = await getDb().select().from(customers);
      bericht.zeilen = bericht.zeilen.map((z) => ({
        ...z,
        zellen: z.zellen.map((v) => {
          if (typeof v !== "string") return v;
          const k = kunden.find((x) => x.name === v);
          return k ? agentName(karte, k.id, k.name) : v;
        }),
      }));
    }

    if (format === "csv") {
      const esc = (v: string | number | null) => `"${(v === null || v === undefined ? "" : String(v)).replaceAll('"', '""')}"`;
      const dez = (v: unknown, rechts?: boolean) =>
        typeof v === "number" && rechts ? String(v).replace(".", ",") : v;
      const zeilen = [
        bericht.spalten.map((s) => esc(s.titel)).join(";"),
        ...bericht.zeilen.map((z) => z.zellen.map((v, i) => esc(dez(v, bericht.spalten[i]?.rechts) as string | number | null)).join(";")),
        ...(bericht.summenZeile ? [bericht.summenZeile.map((v, i) => esc(dez(v, bericht.spalten[i]?.rechts) as string | number | null)).join(";")] : []),
      ];
      const csv = "﻿" + zeilen.join("\r\n");
      return c.json({
        ok: true,
        dateiname: `${bericht.id}_${bericht.zeitraum.von}_${bericht.zeitraum.bis}.csv`,
        base64: Buffer.from(csv, "utf8").toString("base64"),
        mime: "text/csv",
      });
    }

    if (format === "pdf") {
      const { renderBerichtPdf } = await import("./lib/berichtPdf");
      const pdf = await renderBerichtPdf(bericht);
      return c.json({
        ok: true,
        dateiname: `${bericht.id}_${bericht.zeitraum.von}_${bericht.zeitraum.bis}.pdf`,
        base64: pdf.toString("base64"),
        mime: "application/pdf",
      });
    }

    return c.json(bericht);
  } catch (e) {
    return c.json({ ok: false, fehler: e instanceof Error ? e.message : String(e) }, 400);
  }
});

// ── Statistik & UStVA ───────────────────────────────────────────────────────
app.get("/statistik/ausgaben", async (c) => {
  const jahr = c.req.query("jahr") ?? new Date().toISOString().slice(0, 4);
  const { incomingInvoices, kategorien } = await import("@db/schema");
  const db = getDb();
  const zeilen = await db
    .select({ e: incomingInvoices, kategorieName: kategorien.name })
    .from(incomingInvoices)
    .leftJoin(kategorien, eq(incomingInvoices.kategorieId, kategorien.id))
    .orderBy(asc(incomingInvoices.rechnungsdatum));
  const imJahr = zeilen.filter((r) => r.e.rechnungsdatum.startsWith(jahr));
  const proMonat = new Map<string, number>();
  const proKategorie = new Map<string, number>();
  for (const r of imJahr) {
    const m = r.e.rechnungsdatum.slice(0, 7);
    proMonat.set(m, (proMonat.get(m) ?? 0) + Number(r.e.brutto));
    const kat = r.kategorieName ?? "(ohne Kategorie)";
    proKategorie.set(kat, (proKategorie.get(kat) ?? 0) + Number(r.e.brutto));
  }

  // Kategorisierte Bank-Ausgaben ohne Belegbezug (Dedup-Regel wie DATEV):
  // werden zusätzlich gezählt — genau dafür ist die Kontierung da.
  const { bankTransaktionen, kategorien: katTabelle } = await import("@db/schema");
  const { and, isNull, lt, sql } = await import("drizzle-orm");
  const bankZeilen = await db
    .select({ betrag: bankTransaktionen.betrag, datum: bankTransaktionen.datum, kategorieName: katTabelle.name })
    .from(bankTransaktionen)
    .leftJoin(katTabelle, eq(bankTransaktionen.kategorieId, katTabelle.id))
    .where(
      and(
        lt(bankTransaktionen.betrag, "0"),
        isNull(bankTransaktionen.invoiceId),
        isNull(bankTransaktionen.incomingInvoiceId),
        sql`${bankTransaktionen.kategorieId} IS NOT NULL`,
      ),
    );
  let bankAnzahl = 0;
  let bankSumme = 0;
  for (const t of bankZeilen) {
    if (!t.datum.startsWith(jahr)) continue;
    bankAnzahl++;
    const wert = Math.abs(Number(t.betrag));
    bankSumme += wert;
    const m = t.datum.slice(0, 7);
    proMonat.set(m, (proMonat.get(m) ?? 0) + wert);
    const kat = t.kategorieName ?? "(ohne Kategorie)";
    proKategorie.set(kat, (proKategorie.get(kat) ?? 0) + wert);
  }
  return c.json({
    jahr,
    gesamtBrutto: imJahr.reduce((a, r) => a + Number(r.e.brutto), 0) + bankSumme,
    anzahl: imJahr.length + bankAnzahl,
    davonBankOhneBeleg: { anzahl: bankAnzahl, brutto: bankSumme },
    proMonat: [...proMonat.entries()].map(([monat, brutto]) => ({ monat, brutto })),
    proKategorie: [...proKategorie.entries()].map(([kategorie, brutto]) => ({ kategorie, brutto })),
  });
});

app.get("/ustva", async (c) => {
  const monat = c.req.query("monat") ?? new Date().toISOString().slice(0, 7);
  if (!/^\d{4}-\d{2}$/.test(monat)) return c.json({ ok: false, fehler: "monat im Format JJJJ-MM nötig." }, 400);
  const { ne } = await import("drizzle-orm");
  const { incomingInvoices } = await import("@db/schema");
  const db = getDb();
  // Proforma-Rechnungen sind keine Buchungsbelege (kein Umsatz, keine USt) —
  // gleiche Filterregel wie statsRouter/exportRouter.
  const [ausgaben, items, eingehende] = await Promise.all([
    db.select().from(invoices).where(and(eq(invoices.status, "finalisiert"), ne(invoices.typ, "proforma"))),
    db.select().from(invoiceItems),
    db.select().from(incomingInvoices),
  ]);
  const imMonat = ausgaben.filter((r) => r.rechnungsdatum.startsWith(monat));
  const ausMap = new Map<number, { basis: number; ust: number }>();
  for (const r of imMonat) {
    const pos = items.filter((it) => it.invoiceId === r.id);
    const saetze = new Set(pos.map((it) => it.ustSatz));
    const satz = saetze.size === 1 ? [...saetze][0] : -1;
    const netto = Number(r.netto);
    const ust = Number(r.brutto) - netto;
    const e = ausMap.get(satz) ?? { basis: 0, ust: 0 };
    e.basis += netto;
    e.ust += ust;
    ausMap.set(satz, e);
  }
  const einMonat = eingehende.filter((r) => r.rechnungsdatum.startsWith(monat));
  const vorMap = new Map<number, { basis: number; ust: number }>();
  for (const r of einMonat) {
    let saetze = new Set<number>();
    try {
      const pos = JSON.parse(r.positionenJson ?? "[]") as { ustSatz: number }[];
      saetze = new Set(pos.map((p) => p.ustSatz));
    } catch { /* egal */ }
    const satz = saetze.size === 1 ? [...saetze][0] : -1;
    const e = vorMap.get(satz) ?? { basis: 0, ust: 0 };
    e.basis += Number(r.netto);
    e.ust += Number(r.ust);
    vorMap.set(satz, e);
  }
  const zuListe = (m: Map<number, { basis: number; ust: number }>) =>
    [...m.entries()].map(([satz, v]) => ({ satz, ...v })).sort((a, b) => b.basis - a.basis);
  const ustGesamt = [...ausMap.values()].reduce((a, v) => a + v.ust, 0);
  const vorGesamt = [...vorMap.values()].reduce((a, v) => a + v.ust, 0);
  return c.json({
    monat,
    ausgangsrechnungen: zuListe(ausMap),
    eingangsrechnungen: zuListe(vorMap),
    umsatzsteuer: ustGesamt,
    vorsteuer: vorGesamt,
    zahllast: ustGesamt - vorGesamt,
  });
});

// ── DATEV-Export per API (+ GET-Alias für einfache Abrufe) ─────────────────
async function datevExportAntwort(c: Context, von: string, bis: string, nurFreigegebene: boolean) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(von) || !/^\d{4}-\d{2}-\d{2}$/.test(bis)) {
    return c.json({ ok: false, fehler: "von/bis im Format JJJJ-MM-TT nötig." }, 400);
  }
  const { baueDatevStapel } = await import("./exportRouter");
  const { pseudonymAktiv } = await import("./lib/pseudonym");
  const r = await baueDatevStapel(von, bis, {
    nurFreigegebene,
    patientenPseudonyme: await pseudonymAktiv(),
  });
  await audit("datev_export", { von, bis, anzahl: r.anzahlBuchungen, belege: r.anzahlBelege });
  return c.json({
    ok: true,
    dateiname: r.dateiname,
    anzahlBuchungen: r.anzahlBuchungen,
    hinweise: r.hinweise,
    csvBase64: Buffer.from(r.csv, "utf8").toString("base64"),
    anzahlBelege: r.anzahlBelege,
    belegeDateiname: r.belegeDateiname ?? null,
    belegeZipBase64: r.belegeZipBase64 ?? null,
  });
}

app.post("/datev-export", async (c) => {
  const body = await bodyLesen(c);
  return datevExportAntwort(c, String(body.von ?? ""), String(body.bis ?? ""), body.nurFreigegebene === true || body.nurFreigegebene === 1);
});

// GET-Alias (ReWaWi-Kompatibilität): Parameter als Query statt Body.
app.get("/export/datev", async (c) => {
  const nf = c.req.query("nurFreigegebene");
  return datevExportAntwort(c, c.req.query("von") ?? "", c.req.query("bis") ?? "", nf === "1" || nf === "true");
});

/** Monatspaket für die Kanzlei (Stapel + Beleg-ZIP + EÜR/OP-Listen-PDFs als Anhang-Satz). */
app.post("/stb-paket", async (c) => {
  const body = await bodyLesen(c);
  const von = String(body.von ?? "");
  const bis = String(body.bis ?? "");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(von) || !/^\d{4}-\d{2}-\d{2}$/.test(bis)) {
    return c.json({ ok: false, fehler: "von/bis im Format JJJJ-MM-TT nötig." }, 400);
  }
  const db = getDb();
  const { pseudonymAktiv } = await import("./lib/pseudonym");
  const { anhaenge } = await (await import("./exportRouter")).baueStbPaketBestandteile(von, bis, {
    patientenPseudonyme: await pseudonymAktiv(),
  });
  const einst = await db.query.companySettings.findFirst();
  await audit("stb_paket", { von, bis, anhaenge: anhaenge.length });
  return c.json({
    ok: true,
    anhaenge,
    kanzleiAdresse: einst?.steuerberaterEmail ?? null,
    hinweis: "Direkt weiterverwendbar als anhaenge in POST /mail/entwurf.",
  });
});

/** Klärungen lesen (offene Rückfragen der Kanzlei an Belege). */
app.get("/klaerungen", async (c) => {
  const { belegKlaerungen, incomingInvoices } = await import("@db/schema");
  const { ne } = await import("drizzle-orm");
  const nurAktive = c.req.query("aktiv") !== "0";
  const rows = await getDb()
    .select({ k: belegKlaerungen, lieferant: incomingInvoices.lieferantName, nummer: incomingInvoices.nummer })
    .from(belegKlaerungen)
    .leftJoin(incomingInvoices, eq(belegKlaerungen.incomingInvoiceId, incomingInvoices.id))
    .where(nurAktive ? ne(belegKlaerungen.status, "geklaert") : undefined)
    .orderBy(desc(belegKlaerungen.updatedAt))
    .limit(200);
  return c.json({
    anzahl: rows.length,
    klaerungen: rows.map((r) => ({
      incomingInvoiceId: r.k.incomingInvoiceId,
      frage: r.k.frage,
      antwort: r.k.antwort,
      status: r.k.status,
      lieferant: r.lieferant,
      nummer: r.nummer,
    })),
  });
});

// ── Zahlungen & Zahlungsstand ───────────────────────────────────────────────
app.get("/rechnung/:id/zahlungen", async (c) => {
  const id = Number(c.req.param("id"));
  const { bankTransaktionen, bankAccounts } = await import("@db/schema");
  const { ladeSynonymKarte, maskiereGegenstelle } = await import("./lib/pseudonym");
  const karte = await ladeSynonymKarte();
  const db = getDb();
  const r = await db.query.invoices.findFirst({ where: eq(invoices.id, id) });
  if (!r) return c.json({ ok: false, fehler: "Rechnung nicht gefunden." }, 404);
  const rows = await db
    .select({ t: bankTransaktionen, konto: bankAccounts.bezeichnung })
    .from(bankTransaktionen)
    .leftJoin(bankAccounts, eq(bankTransaktionen.bankAccountId, bankAccounts.id))
    .where(eq(bankTransaktionen.invoiceId, id))
    .orderBy(asc(bankTransaktionen.datum));
  const summeBuchungen = rows.reduce((a, x) => a + Number(x.t.zugeordneterBetrag ?? x.t.betrag), 0);
  return c.json({
    rechnungId: id,
    nummer: r.nummer,
    brutto: Number(r.brutto),
    bezahltBetrag: Number(r.bezahltBetrag),
    bezahltAm: r.bezahltAm,
    summeZuordnungen: Math.round(summeBuchungen * 100) / 100,
    differenzManuell: Math.round((Number(r.bezahltBetrag) - summeBuchungen) * 100) / 100,
    hinweis: "differenzManuell ≠ 0 = Betrag wurde manuell (ohne Bankzuordnung) gebucht",
    zahlungen: rows.map((x) => ({
      transaktionId: x.t.id,
      datum: x.t.datum,
      betrag: Number(x.t.betrag),
      zugeordneterBetrag: x.t.zugeordneterBetrag ? Number(x.t.zugeordneterBetrag) : null,
      zugeordnetAm: x.t.zugeordnetAm,
      name: maskiereGegenstelle(karte, x.t.name),
      konto: x.konto,
      status: x.t.status,
    })),
  });
});

/**
 * Zahlungsstand korrigieren (v1.21.11, Bus #199): expliziter Wert statt Aufaddieren —
 * für Fälle wie „bezahltBetrag = 2× brutto" durch frühere Doppelbuchung.
 * Erlaubt: 0 ≤ bezahltBetrag ≤ brutto. bezahltAm wird bei 0 entfernt, sonst beibehalten
 * bzw. per Feld gesetzt.
 */
app.patch("/rechnung/:id/zahlungsstand", async (c) => {
  const id = Number(c.req.param("id"));
  const body = await bodyLesen(c);
  const db = getDb();
  const r = await db.query.invoices.findFirst({ where: eq(invoices.id, id) });
  if (!r) return c.json({ ok: false, fehler: "Rechnung nicht gefunden." }, 404);
  if (body.bezahltBetrag === undefined) return c.json({ ok: false, fehler: "bezahltBetrag (Zahl) erforderlich." }, 400);
  const b = Number(body.bezahltBetrag);
  const brutto = Number(r.brutto);
  if (!Number.isFinite(b) || b < 0 || b > brutto + 0.004) {
    return c.json({ ok: false, fehler: `bezahltBetrag muss zwischen 0 und brutto (${brutto.toFixed(2)}) liegen — aktuell ${Number(r.bezahltBetrag).toFixed(2)}.` }, 400);
  }
  const patch: Record<string, unknown> = { bezahltBetrag: b.toFixed(2) };
  if (b <= 0.004) patch.bezahltAm = null;
  else if (body.bezahltAm && /^\d{4}-\d{2}-\d{2}$/.test(String(body.bezahltAm))) patch.bezahltAm = String(body.bezahltAm);
  else if (!r.bezahltAm) patch.bezahltAm = heute();
  await db.update(invoices).set(patch).where(eq(invoices.id, id));
  await audit("rechnung_zahlungsstand_korrigiert", { id, vorher: Number(r.bezahltBetrag), nachher: b });
  return c.json({
    ok: true, id,
    bezahltBetrag: b,
    bezahltAm: patch.bezahltAm !== undefined ? patch.bezahltAm : r.bezahltAm,
    offen: Math.max(0, Math.round((brutto - b) * 100) / 100),
  });
});

/** Entwurf korrigieren: rechnungsdatum/faelligkeitsdatum (nur Entwürfe, GoBD). */
app.patch("/rechnung-entwurf/:id", async (c) => {
  const id = Number(c.req.param("id"));
  const body = await bodyLesen(c);
  const db = getDb();
  const r = await db.query.invoices.findFirst({ where: eq(invoices.id, id) });
  if (!r) return c.json({ ok: false, fehler: "Rechnung nicht gefunden." }, 404);
  if (r.status !== "entwurf") return c.json({ ok: false, fehler: "Nur Entwürfe sind korrigierbar (GoBD)." }, 409);
  const patch: Record<string, unknown> = {};
  if (body.rechnungsdatum && /^\d{4}-\d{2}-\d{2}$/.test(String(body.rechnungsdatum))) patch.rechnungsdatum = String(body.rechnungsdatum);
  if (body.faelligkeitsdatum && /^\d{4}-\d{2}-\d{2}$/.test(String(body.faelligkeitsdatum))) patch.faelligkeitsdatum = String(body.faelligkeitsdatum);
  if (Object.keys(patch).length === 0) return c.json({ ok: false, fehler: "rechnungsdatum und/oder faelligkeitsdatum (JJJJ-MM-TT) angeben." }, 400);
  // #191: fachliche Validierung — Fälligkeit nie vor dem Rechnungsdatum
  const rd = (patch.rechnungsdatum as string | undefined) ?? r.rechnungsdatum;
  const fd = (patch.faelligkeitsdatum as string | undefined) ?? r.faelligkeitsdatum;
  if (fd < rd) {
    return c.json({ ok: false, fehler: `faelligkeitsdatum (${fd}) darf nicht vor rechnungsdatum (${rd}) liegen. Für „sofort zahlbar" beide Daten identisch setzen.` }, 400);
  }
  await db.update(invoices).set(patch).where(eq(invoices.id, id));
  await audit("entwurf_korrigiert", { id, ...patch });
  return c.json({ ok: true, id, rechnungsdatum: rd, faelligkeitsdatum: fd });
});

/** Alle Gutschriften (mit Rechnungsbezug; Kundennamen pseudonymisiert). */
app.get("/gutschriften", async (c) => {
  const { creditNotes } = await import("@db/schema");
  const { ladeSynonymKarte, agentName } = await import("./lib/pseudonym");
  const karte = await ladeSynonymKarte();
  const db = getDb();
  const rows = await db
    .select({ g: creditNotes, rechnungNummer: invoices.nummer })
    .from(creditNotes)
    .leftJoin(invoices, eq(creditNotes.invoiceId, invoices.id))
    .orderBy(desc(creditNotes.datum), desc(creditNotes.id))
    .limit(200);
  const kunden = await db.query.customers.findMany();
  return c.json({
    anzahl: rows.length,
    gutschriften: rows.map((x) => ({
      id: x.g.id,
      nummer: x.g.nummer,
      status: x.g.status,
      datum: x.g.datum,
      rechnung: x.rechnungNummer,
      rechnungId: x.g.invoiceId,
      kunde: agentName(karte, kunden.find((k) => k.name === x.g.kundeName)?.id ?? 0, x.g.kundeName),
      netto: Number(x.g.netto),
      ust: Number(x.g.ust),
      brutto: Number(x.g.brutto),
      grund: x.g.grund,
    })),
  });
});

// ── Unternehmens-Stammdaten (Bus #85): lesen + mergen, schreib-auditiert ────
// Ergänzt GET/PUT /einstellungen (Praxis-Felder) um die Kanzlei-/Bank-Kennwerte.
const UNTERNEHMEN_FELDER = [
  "name", "strasse", "plz", "ort", "land", "email", "telefon", "webseite",
  "ustIdNr", "steuernummer", "handelsregister",
  "eori", "betriebsnummer", "bgMitgliedsnummer", "ihk", "glaeubigerId",
] as const;

app.get("/unternehmen", async (c) => {
  const s = await getDb().query.companySettings.findFirst({ where: eq(companySettings.id, 1) });
  if (!s) return c.json({ ok: false, fehler: "Stammdaten nicht gefunden." }, 404);
  const daten: Record<string, unknown> = {};
  for (const f of UNTERNEHMEN_FELDER) daten[f] = (s as Record<string, unknown>)[f] ?? null;
  return c.json(daten);
});

app.post("/unternehmen", async (c) => {
  const body = await bodyLesen(c);
  const patch: Record<string, unknown> = {};
  for (const f of UNTERNEHMEN_FELDER) {
    if (body[f] !== undefined) {
      const v = String(body[f]).trim();
      patch[f] = v === "" ? null : v.slice(0, 255);
    }
  }
  if (Object.keys(patch).length === 0) {
    return c.json({ ok: false, fehler: `Keine Felder zum Aktualisieren. Erlaubt: ${UNTERNEHMEN_FELDER.join(", ")}` }, 400);
  }
  const db = getDb();
  const bestehend = await db.query.companySettings.findFirst({ where: eq(companySettings.id, 1) });
  if (bestehend) {
    await db.update(companySettings).set(patch).where(eq(companySettings.id, 1));
  } else {
    // Erstbefüllung: Pflichtfelder der Singleton-Zeile mit Platzhaltern füllen
    await db.insert(companySettings).values({
      id: 1, name: "Praxis", strasse: "—", plz: "—", ort: "—", ...patch,
    } as never);
  }
  await audit("unternehmen_aktualisiert", { felder: Object.keys(patch), werte: patch });
  return c.json({ ok: true, aktualisiert: Object.keys(patch) });
});

// ── Posteingang (Postmanager): lesen + Status abhaken ──────────────────────
app.get("/posteingang", async (c) => {
  const { postEingang, suppliers } = await import("@db/schema");
  const status = c.req.query("status"); // neu / gebucht / abgelegt
  const db = getDb();
  const rows = await db
    .select({ p: postEingang, lieferantName: suppliers.name })
    .from(postEingang)
    .leftJoin(suppliers, eq(postEingang.absenderLieferantId, suppliers.id))
    .where(status ? eq(postEingang.status, status as "neu" | "gebucht" | "abgelegt") : undefined)
    .orderBy(desc(postEingang.createdAt))
    .limit(100);
  return c.json({
    anzahl: rows.length,
    eintraege: rows.map((r) => ({
      id: r.p.id,
      typ: r.p.typ,
      status: r.p.status,
      stichwort: r.p.stichwort,
      betrag: r.p.betrag ? Number(r.p.betrag) : null,
      faelligAm: r.p.faelligAm,
      wiedervorlageAm: r.p.wiedervorlageAm,
      lieferant: r.lieferantName ?? r.p.absenderFreitext,
      quelle: r.p.quelle,
      mime: r.p.mime,
      originalname: r.p.originalname,
      erstelltAm: r.p.createdAt,
    })),
  });
});

/** Postmanager-Eintrag abhaken (gebucht/abgelegt) — der fehlende Bearbeitungsweg per API. */
app.post("/posteingang/:id/status", async (c) => {
  const id = Number(c.req.param("id"));
  const body = await bodyLesen(c);
  const status = String(body.status ?? "");
  if (!["neu", "gebucht", "abgelegt"].includes(status)) {
    return c.json({ ok: false, fehler: "status muss neu|gebucht|abgelegt sein." }, 400);
  }
  const { postEingang } = await import("@db/schema");
  const db = getDb();
  const r = await db.query.postEingang.findFirst({ where: eq(postEingang.id, id) });
  if (!r) return c.json({ ok: false, fehler: "Eintrag nicht gefunden." }, 404);
  await db.update(postEingang).set({ status: status as "neu" | "gebucht" | "abgelegt" }).where(eq(postEingang.id, id));
  await audit("posteingang_status", { id, status });
  return c.json({ ok: true, id, status });
});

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

export function agentFehlerMeldung(err: unknown): string {
  let aktuell = err;
  const gesehen = new Set<unknown>();
  while (aktuell && typeof aktuell === "object" && !gesehen.has(aktuell)) {
    gesehen.add(aktuell);
    const sqlMessage = (aktuell as { sqlMessage?: unknown }).sqlMessage;
    if (typeof sqlMessage === "string" && sqlMessage.trim()) {
      return `Datenbankfehler: ${sqlMessage.trim().slice(0, 500)}`;
    }
    aktuell = (aktuell as { cause?: unknown }).cause;
  }
  return err instanceof Error ? err.message : "Interner Fehler.";
}

app.onError((err, c) =>
  c.json({ fehler: agentFehlerMeldung(err) }, 500),
);

export default app;
