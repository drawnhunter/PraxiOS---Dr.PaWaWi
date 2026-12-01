import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { findeArtikelNachName } from "@contracts/artikel";
import { repariereText } from "./lib/textFix";
import {
  authedQuery,
  createRouter,
  rechtQuery,
} from "./middleware";
import { getDb } from "./queries/connection";
import { products, konditionen } from "@db/schema";
import { eq, like, or, desc, and } from "drizzle-orm";

const productInput = z.object({
  name: z.string().trim().min(1).max(255),
  beschreibung: z.string().nullable().optional(),
  einheit: z.string().min(1).default("Stück"),
  preisNetto: z.string().regex(/^\d+(\.\d{1,2})?$/, "Preis mit max. 2 Dezimalstellen"),
  ekPreisNetto: z.string().regex(/^\d+(\.\d{1,2})?$/, "Preis mit max. 2 Dezimalstellen").nullable().optional(),
  kategorie: z.enum(["leistung", "auslage"]).default("leistung"),
  importNamen: z.string().nullable().optional(),
  artikelnummer: z.string().max(100).nullable().optional(),
  barcode: z.string().max(100).nullable().optional(),
  mindestbestand: z.string().regex(/^\d+(\.\d{1,2})?$/).nullable().optional(),
  lagerAktiv: z.boolean().optional(),
  goaeZiffer: z.string().max(20).nullable().optional(),
  goaeArt: z.enum(["direkt", "analog", "§2"]).nullable().optional(),
  ustSatz: z.number().int().refine((v) => [19, 7, 0].includes(v), "Nur 19 %, 7 % oder 0 %"),
});

export const productRouter = createRouter({
  list: authedQuery
    .input(z.object({ suche: z.string().optional(), inklInaktive: z.boolean().optional() }).optional())
    .query(async ({ input }) => {
      const db = getDb();
      const suche = input?.suche?.trim();
      const rows = await db.query.products.findMany({
        where: suche
          ? or(like(products.name, `%${suche}%`), like(products.beschreibung, `%${suche}%`))
          : undefined,
        orderBy: [desc(products.createdAt)],
      });
      return input?.inklInaktive ? rows : rows.filter((r) => r.aktiv);
    }),

  get: authedQuery.input(z.object({ id: z.number() })).query(async ({ input }) => {
    return getDb().query.products.findFirst({ where: eq(products.id, input.id) });
  }),

  create: rechtQuery("abrechnung").input(productInput).mutation(async ({ input }) => {
    const db = getDb();
    const name = repariereText(input.name) ?? input.name;
    const alle = await db.query.products.findMany();
    const treffer = findeArtikelNachName(alle, name);
    if (treffer && !treffer.aktiv) {
      throw new TRPCError({
        code: "CONFLICT",
        message: `Artikel existiert bereits deaktiviert (#${treffer.id}): ${treffer.name}. Bitte im Produktstamm reaktivieren.`,
      });
    }
    if (treffer) return { id: treffer.id, vorhanden: true as const, produkt: treffer };
    const [{ id }] = await db.insert(products).values({
      ...input,
      name,
      beschreibung: repariereText(input.beschreibung),
      importNamen: repariereText(input.importNamen),
    }).$returningId();
    const produkt = await db.query.products.findFirst({ where: eq(products.id, id) });
    return { id, vorhanden: false as const, produkt };
  }),

  update: rechtQuery("abrechnung")
    .input(z.object({
      id: z.number(), data: productInput,
      version: z.string().optional(), erzwingen: z.boolean().optional(),
    }))
    .mutation(async ({ input }) => {
      const db = getDb();
      const vorhanden = await db.query.products.findFirst({ where: eq(products.id, input.id) });
      if (!vorhanden) throw new Error("Produkt nicht gefunden.");
      const { pruefeVersion } = await import("./lib/konflikt");
      pruefeVersion(vorhanden, input.version, input.erzwingen);
      await db
        .update(products)
        .set(input.data)
        .where(eq(products.id, input.id));
      const frisch = await db.query.products.findFirst({ where: eq(products.id, input.id) });
      return { ok: true, id: input.id, updatedAt: frisch?.updatedAt ?? null };
    }),

  setAktiv: rechtQuery("abrechnung")
    .input(z.object({ id: z.number(), aktiv: z.boolean() }))
    .mutation(async ({ input }) => {
      await getDb()
        .update(products)
        .set({ aktiv: input.aktiv })
        .where(eq(products.id, input.id));
      return { ok: true };
    }),

  // ── Konditionen (Sonderpreise je Kunde/Lieferant + Produkt) ─────────────
  konditionenListe: rechtQuery("abrechnung")
    .input(z.object({ typ: z.enum(["kunde", "lieferant"]), partnerId: z.number() }))
    .query(async ({ input }) => {
      const rows = await getDb()
        .select({
          id: konditionen.id,
          productId: konditionen.productId,
          preisNetto: konditionen.preisNetto,
          produktName: products.name,
          einheit: products.einheit,
        })
        .from(konditionen)
        .innerJoin(products, eq(konditionen.productId, products.id))
        .where(and(eq(konditionen.typ, input.typ), eq(konditionen.partnerId, input.partnerId)));
      return rows;
    }),

  konditionSetzen: rechtQuery("abrechnung")
    .input(
      z.object({
        typ: z.enum(["kunde", "lieferant"]),
        partnerId: z.number(),
        productId: z.number(),
        preisNetto: z.string().regex(/^\d+(\.\d{1,2})?$/, "Preis mit max. 2 Dezimalstellen"),
      }),
    )
    .mutation(async ({ input }) => {
      await getDb()
        .insert(konditionen)
        .values(input)
        .onDuplicateKeyUpdate({ set: { preisNetto: input.preisNetto } });
      return { ok: true };
    }),

  konditionLoeschen: rechtQuery("abrechnung")
    .input(z.object({ id: z.number() }))
    .mutation(async ({ input }) => {
      await getDb().delete(konditionen).where(eq(konditionen.id, input.id));
      return { ok: true };
    }),

  // Preisermittlung fuer Belege: Sonderpreis vor Standard
  // (Kunde -> VK, Lieferant -> EK mit VK-Fallback)
  preisFuer: rechtQuery("abrechnung")
    .input(
      z.object({
        typ: z.enum(["kunde", "lieferant"]),
        partnerId: z.number(),
        productId: z.number(),
      }),
    )
    .query(async ({ input }) => {
      const db = getDb();
      const rows = await db
        .select()
        .from(konditionen)
        .where(
          and(
            eq(konditionen.typ, input.typ),
            eq(konditionen.partnerId, input.partnerId),
            eq(konditionen.productId, input.productId),
          ),
        )
        .limit(1);
      if (rows.length > 0) {
        return { preisNetto: rows[0].preisNetto, quelle: "kondition" as const };
      }
      const p = await db.query.products.findFirst({ where: eq(products.id, input.productId) });
      if (!p) throw new Error("Produkt nicht gefunden.");
      const preis =
        input.typ === "lieferant" && p.ekPreisNetto ? p.ekPreisNetto : p.preisNetto;
      return { preisNetto: preis, quelle: "standard" as const };
    }),
});
