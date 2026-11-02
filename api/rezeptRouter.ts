// ── PraxiOS: Privat-Rezepte & Atteste — Entwürfe, Versionen, QES-Sperren ────
import { z } from "zod";
import crypto from "node:crypto";
import path from "node:path";
import { mkdirSync } from "node:fs";
import { readFile, unlink, writeFile } from "node:fs/promises";
import { TRPCError } from "@trpc/server";
import { and, asc, desc, eq, inArray, isNull } from "drizzle-orm";
import { createRouter, rechtQuery } from "./middleware";
import { getDb } from "./queries/connection";
import {
  companySettings,
  customers,
  documents,
  loeschprotokoll,
  qesSignierungen,
  rezepte,
  rezeptVersionen,
  type Rezept,
} from "@db/schema";
import { env } from "./lib/env";
import { renderRezeptPdf } from "./rezeptPdf";
import { renderAuPdf } from "./auPdf";
import { icdSuche } from "./lib/icd";
import { schreibeTimeline } from "./lib/timeline";
import type { AttestInhalt, RezeptInhalt } from "@contracts/rezepte";
import {
  auInhaltFuerAusfertigung,
  darfQesSignieren,
  istAuInhalt,
  parseRezeptInhalt,
  qesSperreAktiv,
  rezeptKurztext,
} from "./rezeptLogik";

const medikamentInput = z.object({
  name: z.string().trim().min(1, "Medikament fehlt").max(300),
  staerke: z.string().trim().max(100).optional(),
  menge: z.string().trim().max(100).optional(),
  dosierung: z.string().trim().max(300).optional(),
  pzn: z.string().trim().max(20).optional(),
});
const rezeptInhaltInput = z.object({
  medikamente: z.array(medikamentInput).min(1, "Mindestens ein Medikament").max(10),
  hinweis: z.string().max(1000).optional(),
});
const DATUM_RE = /^\d{2}\.\d{2}\.\d{4}$/;
const attestInhaltInput = z.object({
  art: z.enum(["krankschreibung", "attest"]),
  auVon: z.string().regex(DATUM_RE, "Format TT.MM.JJJJ").optional(),
  auBis: z.string().regex(DATUM_RE, "Format TT.MM.JJJJ").optional(),
  text: z.string().max(4000).default(""),
  feststellungsdatum: z.string().regex(DATUM_RE, "Format TT.MM.JJJJ").optional(),
  erstbescheinigung: z.boolean().optional(),
  feststellungsOrt: z.string().trim().max(120).optional(),
  diagnoseAusweisen: z.boolean().optional(),
  icdCodes: z
    .array(z.object({ code: z.string().trim().min(2).max(10), text: z.string().trim().min(1).max(300) }))
    .max(10)
    .optional(),
  ausfertigung: z.enum(["arbeitgeber", "krankenkasse"]).optional(),
  arbeitsunfall: z.boolean().optional(),
  durchgangsarzt: z.boolean().optional(),
  sonstigerUnfall: z.boolean().optional(),
  versorgungsleiden: z.boolean().optional(),
  reha: z.boolean().optional(),
  wiedereingliederung: z.boolean().optional(),
  krankengeld: z.enum(["7woche", "sonstiger", "endbescheinigung"]).nullable().optional(),
});
const statusInput = z.enum(["entwurf", "finalisiert"]).optional();
const erstellenInput = z.discriminatedUnion("typ", [
  z.object({ typ: z.literal("rezept"), patientId: z.number().int(), inhalt: rezeptInhaltInput, status: statusInput }),
  z.object({ typ: z.literal("praxisbedarf"), inhalt: rezeptInhaltInput, status: statusInput }),
  z.object({ typ: z.literal("attest"), patientId: z.number().int(), inhalt: attestInhaltInput, status: statusInput }),
]);
const vorschauInput = erstellenInput.and(z.object({
  format: z.enum(["a5", "a4"]).optional(),
  entwurf: z.boolean().optional(),
  ausstellungsdatum: z.string().regex(DATUM_RE).optional(),
  version: z.number().int().min(1).optional(),
}));

function heuteDe(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(d.getDate())}.${p(d.getMonth() + 1)}.${d.getFullYear()}`;
}
function isoNachDe(iso: string | null | undefined): string | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso ?? "");
  return m ? `${m[3]}.${m[2]}.${m[1]}` : null;
}
function inhaltFuerTyp(typ: Rezept["typ"], roh: string): RezeptInhalt | AttestInhalt {
  return parseRezeptInhalt(typ, roh);
}

async function ladeGruppe(id: number): Promise<Rezept[]> {
  const db = getDb();
  const r = await db.query.rezepte.findFirst({ where: eq(rezepte.id, id) });
  if (!r) throw new TRPCError({ code: "NOT_FOUND", message: "Rezept/Attest nicht gefunden." });
  if (!r.gruppeId) return [r];
  return db.query.rezepte.findMany({ where: eq(rezepte.gruppeId, r.gruppeId), orderBy: [asc(rezepte.id)] });
}

async function juengsteQes(rezeptId: number) {
  return getDb().query.qesSignierungen.findFirst({
    where: eq(qesSignierungen.rezeptId, rezeptId),
    orderBy: [desc(qesSignierungen.createdAt)],
  });
}
async function assertEditierbar(rezeptId: number): Promise<void> {
  const qes = await juengsteQes(rezeptId);
  if (qesSperreAktiv(qes?.status)) {
    throw new TRPCError({
      code: "CONFLICT",
      message: `Dokument ist durch den QES-Prozess gesperrt (Status: ${qes?.status}).`,
    });
  }
}

interface GerendertesDokument {
  buf: Buffer;
  dateiname: string;
  kategorie: "rezept" | "arztbrief";
  patientId: number | null;
}
async function renderDokument(e: {
  typ: Rezept["typ"];
  patientId: number | null;
  inhalt: RezeptInhalt | AttestInhalt;
  datum: string;
  entwurf: boolean;
  version: number;
  format?: "a5" | "a4";
}): Promise<GerendertesDokument> {
  const db = getDb();
  const patient = e.patientId
    ? await db.query.customers.findFirst({ where: eq(customers.id, e.patientId) })
    : null;
  if (e.typ !== "praxisbedarf" && !patient) {
    throw new TRPCError({ code: "NOT_FOUND", message: "Patient nicht gefunden." });
  }
  const praxis = await db.query.companySettings.findFirst({ where: eq(companySettings.id, 1) });
  if (!praxis) {
    throw new TRPCError({ code: "PRECONDITION_FAILED", message: "Bitte zuerst die Praxisdaten hinterlegen." });
  }
  const istAU = e.typ === "attest" && istAuInhalt(e.inhalt);
  const suffix = e.version > 1 ? ` (v${e.version})` : "";
  const basisName = e.typ === "rezept"
    ? "Privatrezept"
    : e.typ === "praxisbedarf"
      ? "Praxisbedarf"
      : istAU
        ? `Krankschreibung-${(e.inhalt as AttestInhalt).ausfertigung === "krankenkasse" ? "Krankenkasse" : "Arbeitgeber"}`
        : "Attest";
  const pdfInputPraxis = {
    name: praxis.name,
    strasse: praxis.strasse,
    plz: praxis.plz,
    ort: praxis.ort,
    telefon: praxis.telefon,
    email: praxis.email,
    arztNr: praxis.arztNr,
    betriebsstaettenNr: praxis.betriebsstaettenNr,
    fachrichtung: praxis.fachrichtung,
  };
  const buf = istAU
    ? await renderAuPdf({
        inhalt: e.inhalt as AttestInhalt,
        patient: {
          name: patient!.name,
          geburtsdatum: isoNachDe(patient!.geburtsdatum),
          strasse: patient!.strasse,
          plz: patient!.plz,
          ort: patient!.ort,
          krankenkasse: patient!.krankenkasse,
          versichertennummer: patient!.versichertennummer,
        },
        praxis: pdfInputPraxis,
        signaturBild: praxis.signaturBild,
        datum: e.datum,
        entwurf: e.entwurf,
      })
    : await renderRezeptPdf({
        typ: e.typ,
        inhalt: e.inhalt,
        patient: patient
          ? {
              name: patient.name,
              geburtsdatum: isoNachDe(patient.geburtsdatum),
              strasse: patient.strasse,
              plz: patient.plz,
              ort: patient.ort,
            }
          : null,
        praxis: pdfInputPraxis,
        signaturBild: praxis.signaturBild,
        datum: e.datum,
        format: e.format ?? "a5",
        entwurf: e.entwurf,
      });
  return {
    buf,
    dateiname: `${basisName} ${e.datum}${suffix}.pdf`,
    kategorie: e.typ === "attest" ? "arztbrief" : "rezept",
    patientId: patient?.id ?? null,
  };
}

async function speichereNeu(
  db: ReturnType<typeof getDb>,
  g: GerendertesDokument,
  meta: {
    typ: Rezept["typ"];
    inhalt: RezeptInhalt | AttestInhalt;
    status: "entwurf" | "finalisiert";
    gruppeId: string | null;
    createdBy: number;
  },
): Promise<{ id: number; documentId: number }> {
  const intern = `${Date.now()}-${crypto.randomBytes(6).toString("hex")}.pdf`;
  const ordner = g.patientId ? String(g.patientId) : "_praxis";
  const relativerPfad = `${ordner}/${intern}`;
  mkdirSync(path.join(env.uploadDir, ordner), { recursive: true });
  await writeFile(path.join(env.uploadDir, relativerPfad), g.buf);
  const [{ id: documentId }] = await db.insert(documents).values({
    patientId: g.patientId,
    kategorie: g.kategorie,
    dateiname: g.dateiname,
    dateipfad: relativerPfad,
    mimeType: "application/pdf",
    groesse: g.buf.length,
    notiz: meta.status === "entwurf" ? "Entwurf" : "Version 1",
    uploadedBy: meta.createdBy,
  }).$returningId();
  const [{ id }] = await db.insert(rezepte).values({
    patientId: g.patientId,
    typ: meta.typ,
    inhalt: JSON.stringify(meta.inhalt),
    gruppeId: meta.gruppeId,
    status: meta.status,
    aktuelleVersion: 1,
    finalizedAt: meta.status === "finalisiert" ? new Date() : null,
    documentId,
    createdBy: meta.createdBy,
  }).$returningId();
  await db.insert(rezeptVersionen).values({
    rezeptId: id,
    version: 1,
    inhalt: JSON.stringify(meta.inhalt),
    documentId,
    createdBy: meta.createdBy,
  });
  return { id, documentId };
}

/** Entwurf/Finalisierung überschreibt dieselbe Version; finalisierte Änderung legt Version N+1 an. */
async function schreibeVersion(
  r: Rezept,
  inhalt: RezeptInhalt | AttestInhalt,
  userId: number,
  entwurf: boolean,
  erhoehen: boolean,
): Promise<{ id: number; documentId: number; version: number }> {
  const db = getDb();
  const version = r.aktuelleVersion + (erhoehen ? 1 : 0);
  const g = await renderDokument({
    typ: r.typ,
    patientId: r.patientId,
    inhalt,
    datum: r.createdAt.toLocaleDateString("de-DE"),
    entwurf,
    version,
  });
  if (!erhoehen && r.documentId) {
    const dok = await db.query.documents.findFirst({ where: eq(documents.id, r.documentId) });
    if (dok) {
      await writeFile(path.join(env.uploadDir, dok.dateipfad), g.buf);
      await db.update(documents).set({
        dateiname: g.dateiname,
        groesse: g.buf.length,
        notiz: entwurf ? "Entwurf" : `Version ${version}`,
        uploadedBy: userId,
      }).where(eq(documents.id, dok.id));
      await db.update(rezeptVersionen).set({ inhalt: JSON.stringify(inhalt) })
        .where(and(eq(rezeptVersionen.rezeptId, r.id), eq(rezeptVersionen.version, version)));
      await db.update(rezepte).set({ inhalt: JSON.stringify(inhalt), updatedAt: new Date() })
        .where(eq(rezepte.id, r.id));
      return { id: r.id, documentId: dok.id, version };
    }
  }
  const intern = `${Date.now()}-${crypto.randomBytes(6).toString("hex")}.pdf`;
  const ordner = g.patientId ? String(g.patientId) : "_praxis";
  const relativerPfad = `${ordner}/${intern}`;
  mkdirSync(path.join(env.uploadDir, ordner), { recursive: true });
  await writeFile(path.join(env.uploadDir, relativerPfad), g.buf);
  let documentId = 0;
  try {
    await db.transaction(async (tx) => {
      const [{ id }] = await tx.insert(documents).values({
        patientId: g.patientId,
        kategorie: g.kategorie,
        dateiname: g.dateiname,
        dateipfad: relativerPfad,
        mimeType: "application/pdf",
        groesse: g.buf.length,
        notiz: entwurf ? "Entwurf" : `Version ${version}`,
        uploadedBy: userId,
      }).$returningId();
      documentId = id;
      await tx.insert(rezeptVersionen).values({
        rezeptId: r.id,
        version,
        inhalt: JSON.stringify(inhalt),
        documentId,
        createdBy: userId,
      });
      await tx.update(rezepte).set({
        inhalt: JSON.stringify(inhalt),
        aktuelleVersion: version,
        documentId,
        updatedAt: new Date(),
      }).where(eq(rezepte.id, r.id));
    });
  } catch (e) {
    await unlink(path.join(env.uploadDir, relativerPfad)).catch(() => {});
    throw e;
  }
  return { id: r.id, documentId, version };
}

async function gespeicherteDatei(r: Rezept, format: "a5" | "a4") {
  const db = getDb();
  if (format === "a5" && r.documentId) {
    const dok = await db.query.documents.findFirst({ where: eq(documents.id, r.documentId) });
    if (dok) {
      const buf = await readFile(path.join(env.uploadDir, dok.dateipfad));
      return { rezeptId: r.id, dateiname: dok.dateiname, base64: buf.toString("base64") };
    }
  }
  const inhalt = inhaltFuerTyp(r.typ, r.inhalt);
  const g = await renderDokument({
    typ: r.typ,
    patientId: r.patientId,
    inhalt,
    datum: r.createdAt.toLocaleDateString("de-DE"),
    entwurf: r.status === "entwurf",
    version: r.aktuelleVersion,
    format,
  });
  return { rezeptId: r.id, dateiname: g.dateiname, base64: g.buf.toString("base64") };
}

export const rezeptRouter = createRouter({
  icdSuche: rechtQuery("dokumente")
    .input(z.object({ q: z.string().trim().min(2).max(100) }))
    .query(async ({ input }) => icdSuche(input.q)),

  liste: rechtQuery("dokumente")
    .input(z.object({ patientId: z.number().int() }))
    .query(async ({ input }) => {
      const db = getDb();
      const rows = await db.query.rezepte.findMany({
        where: eq(rezepte.patientId, input.patientId),
        orderBy: [desc(rezepte.createdAt)],
        with: { ersteller: { columns: { id: true, name: true, username: true } } },
      });
      const ids = rows.map((r) => r.id);
      const qesRows = ids.length > 0
        ? await db.query.qesSignierungen.findMany({
            where: inArray(qesSignierungen.rezeptId, ids),
            orderBy: [desc(qesSignierungen.createdAt)],
          })
        : [];
      const qesMap = new Map<number, (typeof qesRows)[number]>();
      for (const q of qesRows) if (!qesMap.has(q.rezeptId)) qesMap.set(q.rezeptId, q);
      return rows.map((r) => {
        const qes = qesMap.get(r.id);
        return { ...r, qesStatus: qes?.status ?? null, gesperrt: qesSperreAktiv(qes?.status) };
      });
    }),

  listePraxisbedarf: rechtQuery("dokumente").query(async () => getDb().query.rezepte.findMany({
    where: isNull(rezepte.patientId),
    orderBy: [desc(rezepte.createdAt)],
    with: { ersteller: { columns: { id: true, name: true, username: true } } },
    limit: 100,
  })),

  letzte: rechtQuery("dokumente")
    .input(z.object({ limit: z.number().int().min(1).max(50).default(15) }).optional())
    .query(async ({ input }) => getDb().query.rezepte.findMany({
      orderBy: [desc(rezepte.createdAt)],
      limit: input?.limit ?? 15,
      with: {
        patient: { columns: { id: true, name: true } },
        ersteller: { columns: { id: true, name: true, username: true } },
      },
    })),

  /** Vollregister: Suche und Sortierung serverseitig, AU-Paare bleiben verknüpft. */
  register: rechtQuery("dokumente")
    .input(z.object({
      q: z.string().trim().max(200).optional(),
      typ: z.enum(["rezept", "attest", "praxisbedarf"]).optional(),
      status: z.enum(["entwurf", "finalisiert"]).optional(),
      sort: z.enum(["createdAt", "updatedAt", "typ", "status", "patient", "version", "qes"]).optional(),
      richtung: z.enum(["asc", "desc"]).optional(),
      limit: z.number().int().min(50).max(2000).default(1000).optional(),
    }).optional())
    .query(async ({ input }) => {
      const db = getDb();
      const rows = await db.query.rezepte.findMany({
        orderBy: [desc(rezepte.createdAt), asc(rezepte.id)],
        limit: input?.limit ?? 1000,
        with: {
          patient: { columns: { id: true, name: true } },
          ersteller: { columns: { id: true, name: true, username: true } },
        },
      });
      const ids = rows.map((r) => r.id);
      const qesRows = ids.length > 0
        ? await db.query.qesSignierungen.findMany({
            where: inArray(qesSignierungen.rezeptId, ids),
            orderBy: [desc(qesSignierungen.createdAt)],
          })
        : [];
      const qesMap = new Map<number, (typeof qesRows)[number]>();
      for (const q of qesRows) if (!qesMap.has(q.rezeptId)) qesMap.set(q.rezeptId, q);
      const angereichert = rows.map((r) => {
        const qes = qesMap.get(r.id);
        const inhalt = inhaltFuerTyp(r.typ, r.inhalt);
        return {
          ...r,
          kurztext: rezeptKurztext(r.typ, r.inhalt),
          ausfertigung: r.typ === "attest" && istAuInhalt(inhalt)
            ? (inhalt as AttestInhalt).ausfertigung ?? "arbeitgeber"
            : null,
          qesStatus: qes?.status ?? null,
          qesVersion: qes?.rezeptVersion ?? null,
          gesperrt: qesSperreAktiv(qes?.status),
        };
      });
      const q = input?.q?.toLocaleLowerCase("de");
      const gefiltert = angereichert.filter((r) => {
        if (input?.typ && r.typ !== input.typ) return false;
        if (input?.status && r.status !== input.status) return false;
        if (!q) return true;
        return [r.patient?.name, r.kurztext, r.ersteller?.name, r.ersteller?.username, String(r.id)]
          .filter(Boolean)
          .some((v) => String(v).toLocaleLowerCase("de").includes(q));
      });
      const sort = input?.sort ?? "createdAt";
      const richtung = input?.richtung ?? "desc";
      const wert = (r: (typeof angereichert)[number]): string | number => {
        if (sort === "createdAt") return r.createdAt.getTime();
        if (sort === "updatedAt") return r.updatedAt.getTime();
        if (sort === "typ") return r.typ;
        if (sort === "status") return r.status;
        if (sort === "patient") return r.patient?.name ?? "Zur Anwendung in der Praxis";
        if (sort === "version") return r.aktuelleVersion;
        return r.qesStatus ?? "";
      };
      gefiltert.sort((a, b) => {
        const av = wert(a);
        const bv = wert(b);
        const cmp = typeof av === "number" && typeof bv === "number"
          ? av - bv
          : String(av).localeCompare(String(bv), "de");
        return richtung === "asc" ? cmp : -cmp;
      });
      return gefiltert;
    }),

  byId: rechtQuery("dokumente")
    .input(z.object({ id: z.number().int() }))
    .query(async ({ input }) => {
      const db = getDb();
      const r = await db.query.rezepte.findFirst({
        where: eq(rezepte.id, input.id),
        with: {
          patient: true,
          dokument: true,
          ersteller: { columns: { id: true, name: true, username: true } },
        },
      });
      if (!r) throw new TRPCError({ code: "NOT_FOUND", message: "Rezept/Attest nicht gefunden." });
      const [gruppe, versionen, qes] = await Promise.all([
        ladeGruppe(input.id),
        db.query.rezeptVersionen.findMany({
          where: eq(rezeptVersionen.rezeptId, input.id),
          orderBy: [desc(rezeptVersionen.version)],
          with: {
            dokument: { columns: { id: true, dateiname: true, groesse: true } },
            ersteller: { columns: { id: true, name: true, username: true } },
          },
        }),
        juengsteQes(input.id),
      ]);
      return { ...r, gruppe, versionen, qes: qes ?? null, gesperrt: qesSperreAktiv(qes?.status) };
    }),

  /** Ungespeicherter Formularstand → PDF(s) nur im Speicher, keine Akte/DB. */
  vorschau: rechtQuery("dokumente").input(vorschauInput).mutation(async ({ input }) => {
    const entwurf = input.entwurf ?? true;
    if (input.typ === "attest" && input.inhalt.art === "krankschreibung") {
      const dateien = await Promise.all((["arbeitgeber", "krankenkasse"] as const).map(async (ausfertigung) => {
        const g = await renderDokument({
          typ: input.typ,
          patientId: input.patientId,
          inhalt: auInhaltFuerAusfertigung(input.inhalt, ausfertigung),
          datum: input.ausstellungsdatum ?? heuteDe(),
          entwurf,
          version: input.version ?? 1,
          format: input.format,
        });
        return { ausfertigung, dateiname: g.dateiname, base64: g.buf.toString("base64") };
      }));
      return { dateien };
    }
    const g = await renderDokument({
      typ: input.typ,
      patientId: "patientId" in input ? input.patientId : null,
      inhalt: input.inhalt,
      datum: input.ausstellungsdatum ?? heuteDe(),
      entwurf,
      version: input.version ?? 1,
      format: input.format,
    });
    return { dateien: [{ ausfertigung: null, dateiname: g.dateiname, base64: g.buf.toString("base64") }] };
  }),

  vorschauGespeichert: rechtQuery("dokumente")
    .input(z.object({ id: z.number().int(), format: z.enum(["a5", "a4"]).optional() }))
    .query(async ({ input }) => {
      const gruppe = await ladeGruppe(input.id);
      const dateien = await Promise.all(gruppe.map(async (r) => {
        const datei = await gespeicherteDatei(r, input.format ?? "a5");
        const inhalt = inhaltFuerTyp(r.typ, r.inhalt);
        return {
          ...datei,
          ausfertigung: r.typ === "attest" && istAuInhalt(inhalt)
            ? (inhalt as AttestInhalt).ausfertigung ?? "arbeitgeber"
            : null,
        };
      }));
      return { dateien };
    }),

  erstellen: rechtQuery("dokumente").input(erstellenInput).mutation(async ({ ctx, input }) => {
    const db = getDb();
    const status = input.status ?? "finalisiert"; // Alt-Aufrufe/Agent bleiben sofort final.
    const entwurf = status === "entwurf";
    const datum = heuteDe();
    if (input.typ === "attest" && input.inhalt.art === "krankschreibung") {
      const gruppeId = crypto.randomUUID();
      const exemplare = await Promise.all((["arbeitgeber", "krankenkasse"] as const).map(async (ausfertigung) => ({
        ausfertigung,
        inhalt: auInhaltFuerAusfertigung(input.inhalt, ausfertigung),
      })));
      const ergebnisse = await db.transaction(async (tx) => {
        const out: { id: number; documentId: number }[] = [];
        for (const ex of exemplare) {
          const g = await renderDokument({
            typ: input.typ,
            patientId: input.patientId,
            inhalt: ex.inhalt,
            datum,
            entwurf,
            version: 1,
          });
          out.push(await speichereNeu(tx as unknown as ReturnType<typeof getDb>, g, {
            typ: input.typ,
            inhalt: ex.inhalt,
            status,
            gruppeId,
            createdBy: ctx.user.id,
          }));
        }
        return out;
      });
      await schreibeTimeline({
        patientId: input.patientId,
        typ: "dokument",
        titel: status === "entwurf" ? "AU-Entwurf erstellt (beide Ausfertigungen)" : "Krankschreibung erstellt (beide Ausfertigungen)",
        beschreibung: `AU ${input.inhalt.auVon ?? datum}–${input.inhalt.auBis ?? "?"}`,
        createdBy: ctx.user.id,
      });
      return {
        id: ergebnisse[0].id,
        documentId: ergebnisse[0].documentId,
        ids: ergebnisse.map((e) => e.id),
        status,
        version: 1,
      };
    }
    const g = await renderDokument({
      typ: input.typ,
      patientId: "patientId" in input ? input.patientId : null,
      inhalt: input.inhalt,
      datum,
      entwurf,
      version: 1,
    });
    const erg = await speichereNeu(db, g, {
      typ: input.typ,
      inhalt: input.inhalt,
      status,
      gruppeId: null,
      createdBy: ctx.user.id,
    });
    if (g.patientId) {
      await schreibeTimeline({
        patientId: g.patientId,
        typ: "dokument",
        titel: input.typ === "rezept"
          ? status === "entwurf" ? "Rezept-Entwurf erstellt" : "Privatrezept erstellt"
          : status === "entwurf" ? "Attest-Entwurf erstellt" : "Attest erstellt",
        beschreibung: input.typ === "rezept"
          ? input.inhalt.medikamente.map((m) => [m.name, m.staerke].filter(Boolean).join(" ")).join(", ")
          : null,
        createdBy: ctx.user.id,
      });
    }
    return { ...erg, status, version: 1 };
  }),

  aktualisieren: rechtQuery("dokumente")
    .input(z.object({ id: z.number().int(), inhalt: z.unknown(), basisVersion: z.number().int().optional() }))
    .mutation(async ({ ctx, input }) => {
      const gruppe = await ladeGruppe(input.id);
      for (const r of gruppe) {
        await assertEditierbar(r.id);
        if (input.basisVersion !== undefined && r.aktuelleVersion !== input.basisVersion) {
          throw new TRPCError({ code: "CONFLICT", message: "Das Dokument wurde zwischenzeitlich geändert. Bitte neu laden." });
        }
      }
      const ergebnisse: { id: number; documentId: number; version: number }[] = [];
      for (const r of gruppe) {
        let inhalt = r.typ === "attest"
          ? attestInhaltInput.parse(input.inhalt) as AttestInhalt
          : rezeptInhaltInput.parse(input.inhalt) as RezeptInhalt;
        if (r.typ === "attest" && istAuInhalt(inhalt)) {
          const alt = inhaltFuerTyp(r.typ, r.inhalt) as AttestInhalt;
          inhalt = auInhaltFuerAusfertigung(inhalt as AttestInhalt, alt.ausfertigung ?? "arbeitgeber");
        }
        ergebnisse.push(await schreibeVersion(
          r,
          inhalt,
          ctx.user.id,
          r.status === "entwurf",
          r.status === "finalisiert",
        ));
      }
      const r = gruppe[0];
      if (r.patientId) {
        await schreibeTimeline({
          patientId: r.patientId,
          typ: "dokument",
          titel: r.status === "entwurf" ? "Dokument-Entwurf aktualisiert" : `Dokument aktualisiert (Version ${ergebnisse[0].version})`,
          beschreibung: gruppe.length > 1 ? "Beide AU-Ausfertigungen gemeinsam aktualisiert." : null,
          createdBy: ctx.user.id,
        });
      }
      return { ok: true, id: input.id, ids: ergebnisse.map((e) => e.id), version: ergebnisse[0].version };
    }),

  finalisieren: rechtQuery("dokumente")
    .input(z.object({ id: z.number().int(), basisVersion: z.number().int().optional() }))
    .mutation(async ({ ctx, input }) => {
      const gruppe = await ladeGruppe(input.id);
      for (const r of gruppe) {
        await assertEditierbar(r.id);
        if (input.basisVersion !== undefined && r.aktuelleVersion !== input.basisVersion) {
          throw new TRPCError({ code: "CONFLICT", message: "Das Dokument wurde zwischenzeitlich geändert. Bitte neu laden." });
        }
      }
      const ids: number[] = [];
      for (const r of gruppe) {
        ids.push(r.id);
        if (r.status === "finalisiert") continue;
        const inhalt = r.typ === "attest"
          ? attestInhaltInput.parse(inhaltFuerTyp(r.typ, r.inhalt))
          : rezeptInhaltInput.parse(inhaltFuerTyp(r.typ, r.inhalt));
        await schreibeVersion(r, inhalt, ctx.user.id, false, false);
        await getDb().update(rezepte).set({ status: "finalisiert", finalizedAt: new Date(), updatedAt: new Date() })
          .where(eq(rezepte.id, r.id));
      }
      const r = gruppe[0];
      if (r.patientId && r.status === "entwurf") {
        await schreibeTimeline({
          patientId: r.patientId,
          typ: "dokument",
          titel: gruppe.length > 1 ? "AU finalisiert (beide Ausfertigungen)" : "Dokument finalisiert",
          createdBy: ctx.user.id,
        });
      }
      return { ok: true, ids, version: r.aktuelleVersion };
    }),

  pdf: rechtQuery("dokumente")
    .input(z.object({ id: z.number().int(), format: z.enum(["a5", "a4"]).optional() }))
    .query(async ({ input }) => {
      const r = await getDb().query.rezepte.findFirst({ where: eq(rezepte.id, input.id) });
      if (!r) throw new TRPCError({ code: "NOT_FOUND", message: "PDF nicht gefunden." });
      return gespeicherteDatei(r, input.format ?? "a5");
    }),

  versionPdf: rechtQuery("dokumente")
    .input(z.object({ id: z.number().int(), version: z.number().int(), format: z.enum(["a5", "a4"]).optional() }))
    .query(async ({ input }) => {
      const db = getDb();
      const [r, v] = await Promise.all([
        db.query.rezepte.findFirst({ where: eq(rezepte.id, input.id) }),
        db.query.rezeptVersionen.findFirst({
          where: and(eq(rezeptVersionen.rezeptId, input.id), eq(rezeptVersionen.version, input.version)),
          with: { dokument: true },
        }),
      ]);
      if (!r || !v?.dokument) throw new TRPCError({ code: "NOT_FOUND", message: "Dokumentversion nicht gefunden." });
      if ((input.format ?? "a5") === "a5") {
        const buf = await readFile(path.join(env.uploadDir, v.dokument.dateipfad));
        return { dateiname: v.dokument.dateiname, base64: buf.toString("base64") };
      }
      const g = await renderDokument({
        typ: r.typ,
        patientId: r.patientId,
        inhalt: inhaltFuerTyp(r.typ, v.inhalt),
        datum: r.createdAt.toLocaleDateString("de-DE"),
        entwurf: r.status === "entwurf" && v.version === r.aktuelleVersion,
        version: v.version,
        format: "a4",
      });
      return { dateiname: v.dokument.dateiname, base64: g.buf.toString("base64") };
    }),

  // ── QES: nur finalisierte Rezepte/Praxisbedarf/freie Atteste, niemals AU ──
  qesSignieren: rechtQuery("dokumente")
    .input(z.object({
      id: z.number().int(),
      apothekeEmail: z.string().trim().email().max(320).optional(),
      notiz: z.string().trim().max(500).optional(),
    }))
    .mutation(async ({ ctx, input }) => {
      const db = getDb();
      const r = await db.query.rezepte.findFirst({
        where: eq(rezepte.id, input.id),
        with: { dokument: true, patient: { columns: { id: true, name: true } } },
      });
      if (!r?.dokument) throw new TRPCError({ code: "NOT_FOUND", message: "Dokument/PDF nicht gefunden." });
      const inhalt = inhaltFuerTyp(r.typ, r.inhalt);
      if (!darfQesSignieren(r.typ, inhalt, r.status)) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: r.status === "entwurf"
            ? "Bitte zuerst finalisieren — erst dann kann qualifiziert signiert werden."
            : "QES ist für Rezepte, Praxisbedarf und freie Atteste verfügbar, nicht für AU-Exemplare.",
        });
      }
      await assertEditierbar(input.id);
      const pdf = await readFile(path.join(env.uploadDir, r.dokument.dateipfad));
      const praxis = await db.query.companySettings.findFirst({ where: eq(companySettings.id, 1) });
      const { qesSignaturAuftrag } = await import("./lib/qes");
      const auftrag = await qesSignaturAuftrag({
        pdfBase64: pdf.toString("base64"),
        dateiname: r.dokument.dateiname,
        arztName: praxis?.name ?? "Praxis",
        betreff: `Zur qualifizierten Signatur: ${r.dokument.dateiname}`,
        nachricht: input.notiz,
      });
      const [{ id: signId }] = await db.insert(qesSignierungen).values({
        rezeptId: input.id,
        rezeptVersion: r.aktuelleVersion,
        memberId: auftrag.memberId,
        status: "ausstehend",
        apothekeEmail: input.apothekeEmail ?? null,
        signingUrl: auftrag.signingUrl,
        createdBy: ctx.user.id,
      }).$returningId();
      if (r.patient) {
        await schreibeTimeline({
          patientId: r.patient.id,
          typ: "dokument",
          titel: `QES-Signatur angefordert (Version ${r.aktuelleVersion})`,
          beschreibung: r.dokument.dateiname,
          createdBy: ctx.user.id,
        });
      }
      return { ok: true, signId, memberId: auftrag.memberId, signingUrl: auftrag.signingUrl, version: r.aktuelleVersion };
    }),

  qesStatus: rechtQuery("dokumente")
    .input(z.object({ id: z.number().int() }))
    .query(async ({ input }) => {
      const db = getDb();
      const laufend = await juengsteQes(input.id);
      if (!laufend) return { vorhanden: false as const };
      const { qesStatus } = await import("./lib/qes");
      const status = await qesStatus(laufend.memberId);
      const abgelehnt = ["declined", "rejected", "cancelled", "canceled", "expired"].includes(status.state);
      if (abgelehnt && laufend.status === "ausstehend") {
        await db.update(qesSignierungen).set({ status: "abgelehnt", fertigAm: new Date() })
          .where(eq(qesSignierungen.id, laufend.id));
        laufend.status = "abgelehnt";
      } else if (status.fertig && laufend.status === "ausstehend") {
        await db.update(qesSignierungen).set({ status: "signiert" }).where(eq(qesSignierungen.id, laufend.id));
        laufend.status = "signiert";
      }
      return {
        vorhanden: true as const,
        status: laufend.status,
        state: status.state,
        fertig: status.fertig,
        signingUrl: laufend.signingUrl,
        apothekeEmail: laufend.apothekeEmail,
        signiertesDokumentId: laufend.signiertesDokumentId,
        rezeptVersion: laufend.rezeptVersion ?? 1,
        gesperrt: qesSperreAktiv(laufend.status),
      };
    }),

  qesFertigstellen: rechtQuery("dokumente")
    .input(z.object({
      id: z.number().int(),
      anApothekeSenden: z.boolean().default(false),
      betreff: z.string().trim().max(200).optional(),
      text: z.string().trim().max(2000).optional(),
    }))
    .mutation(async ({ ctx, input }) => {
      const db = getDb();
      const sig = await juengsteQes(input.id);
      if (!sig) throw new TRPCError({ code: "NOT_FOUND", message: "Kein QES-Auftrag für dieses Dokument." });
      if (sig.status === "versandt") throw new TRPCError({ code: "BAD_REQUEST", message: "Bereits versandt." });
      if (sig.status === "abgelehnt") throw new TRPCError({ code: "CONFLICT", message: "Der QES-Auftrag wurde abgelehnt. Bitte neu starten." });
      const r = await db.query.rezepte.findFirst({
        where: eq(rezepte.id, input.id),
        with: { dokument: true, patient: true },
      });
      if (!r?.dokument) throw new TRPCError({ code: "NOT_FOUND", message: "Dokument nicht gefunden." });
      if ((sig.rezeptVersion ?? 1) !== r.aktuelleVersion) {
        throw new TRPCError({ code: "CONFLICT", message: "QES-Version und aktuelle Dokumentversion stimmen nicht überein." });
      }
      const { qesDokument } = await import("./lib/qes");
      const signiertBase64 = await qesDokument(sig.memberId);
      const buf = Buffer.from(signiertBase64, "base64");
      const dateiname = r.dokument.dateiname.replace(/\.pdf$/i, " (QES-signiert).pdf");
      const internerName = `${Date.now()}-${crypto.randomBytes(6).toString("hex")}.pdf`;
      const ordner = String(r.patient?.id ?? "_praxis");
      const relativerPfad = `${ordner}/${internerName}`;
      mkdirSync(path.join(env.uploadDir, ordner), { recursive: true });
      await writeFile(path.join(env.uploadDir, relativerPfad), buf);
      const [{ id: dokumentId }] = await db.insert(documents).values({
        patientId: r.patient?.id ?? null,
        kategorie: r.dokument.kategorie,
        dateiname,
        dateipfad: relativerPfad,
        mimeType: "application/pdf",
        groesse: buf.length,
        notiz: `QES-signiert (eIDAS, Sproof) · Quellversion ${sig.rezeptVersion ?? 1}`,
        uploadedBy: ctx.user.id,
      }).$returningId();

      let versand: { ok: boolean; fehler?: string } | null = null;
      if (input.anApothekeSenden) {
        if (!sig.apothekeEmail) {
          throw new TRPCError({ code: "BAD_REQUEST", message: "Keine Empfänger-E-Mail hinterlegt (beim Signieren angeben)." });
        }
        const { versendeMail } = await import("./lib/mailVersand");
        const praxis = await db.query.companySettings.findFirst({ where: eq(companySettings.id, 1) });
        const dokumentArt = r.typ === "attest" ? "Attest" : r.typ === "praxisbedarf" ? "Praxisbedarf-Bestellung" : "Rezept";
        versand = await versendeMail({
          empfaenger: [sig.apothekeEmail],
          betreff: input.betreff ?? `${dokumentArt} (QES-signiert): ${r.dokument.dateiname}`,
          text: input.text ??
            `Sehr geehrte Damen und Herren,\n\nanbei: ${dokumentArt} (${r.patient?.name ?? "siehe Dokument"}), qualifiziert elektronisch signiert (eIDAS QES).\n\nDie Signatur lässt sich im PDF-Reader prüfen oder unter https://validate.sproof.com.\n\nMit freundlichen Grüßen\n${praxis?.name ?? "Praxis"}`,
          anhaenge: [{ dateiname, base64: signiertBase64, mime: "application/pdf" }],
          mitSignatur: true,
        });
      }
      await db.update(qesSignierungen).set({
        status: versand?.ok ? "versandt" : "signiert",
        signiertesDokumentId: dokumentId,
        fertigAm: new Date(),
      }).where(eq(qesSignierungen.id, sig.id));
      if (r.patient) {
        await schreibeTimeline({
          patientId: r.patient.id,
          typ: "dokument",
          titel: versand?.ok ? "QES-Dokument signiert + versendet" : "QES-Dokument signiert + in Akte abgelegt",
          beschreibung: dateiname,
          createdBy: ctx.user.id,
        });
      }
      return { ok: true, dokumentId, dateiname, versand };
    }),

  loeschen: rechtQuery("dokumente")
    .input(z.object({ id: z.number().int(), grund: z.string().max(500).optional() }))
    .mutation(async ({ ctx, input }) => {
      const db = getDb();
      const gruppe = await ladeGruppe(input.id);
      for (const r of gruppe) await assertEditierbar(r.id);
      const ids = gruppe.map((r) => r.id);
      const versionen = await db.query.rezeptVersionen.findMany({
        where: inArray(rezeptVersionen.rezeptId, ids),
        with: { dokument: true },
      });
      const dokumentIds = [...new Set([
        ...gruppe.map((r) => r.documentId).filter((id): id is number => id !== null),
        ...versionen.map((v) => v.documentId),
      ])];
      const zuLoeschen = dokumentIds.length > 0
        ? await db.query.documents.findMany({ where: inArray(documents.id, dokumentIds) })
        : [];
      for (const dok of zuLoeschen) {
        await unlink(path.join(env.uploadDir, dok.dateipfad)).catch(() => {});
      }
      if (dokumentIds.length > 0) await db.delete(documents).where(inArray(documents.id, dokumentIds));
      await db.delete(rezepte).where(inArray(rezepte.id, ids));
      const r = await db.query.customers.findFirst({ where: eq(customers.id, gruppe[0].patientId ?? -1) });
      await db.insert(loeschprotokoll).values({
        patientenNr: r?.patientenNr ?? null,
        patientKuerzel: r?.name?.slice(0, 20) ?? null,
        umfang: `${gruppe[0].typ} #${ids.join("/#")} · ${gruppe.length} Dokument(e) · ${versionen.length} Version(en)`,
        grund: input.grund ?? "Löschung über Rezepte/Atteste",
        geloeschtVon: ctx.user.name || ctx.user.username || `#${ctx.user.id}`,
      });
      return { ok: true, ids, dokumente: dokumentIds.length };
    }),
});
