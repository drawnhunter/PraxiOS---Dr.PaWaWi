import { ErrorMessages, RECHTE, type Recht } from "@contracts/constants";
import { initTRPC, TRPCError } from "@trpc/server";
import superjson from "superjson";
import { eq } from "drizzle-orm";
import { gruppen } from "@db/schema";
import { getDb } from "./queries/connection";
import type { TrpcContext } from "./context";

/** Erkennt DB-Treiberfehler (DrizzleQueryError / MySQL ER_*). Nur diese
 *  werden maskiert — fachliche Fehler (throw new Error/TRPCError mit
 *  verständlicher Meldung) gehen unverändert zum Client. */
export function istTreiberFehler(err: unknown): boolean {
  const e = err as { name?: string; sqlMessage?: string; code?: string; cause?: unknown };
  if (!e || typeof e !== "object") return false;
  if (e.name === "DrizzleQueryError") return true;
  if (typeof e.sqlMessage === "string") return true;
  if (typeof e.code === "string" && (e.code.startsWith("ER_") || e.code === "ECONNREFUSED" || e.code === "PROTOCOL_CONNECTION_LOST")) return true;
  if (e.cause) return istTreiberFehler(e.cause);
  return false;
}

const t = initTRPC.context<TrpcContext>().create({
  transformer: superjson,
  errorFormatter({ shape, error }) {
    // Sicherheit (Handover-Baustelle): NIE Query-Text + Params an den Client —
    // bei DB-Ausfällen landeten sonst Tabellen-/Spaltennamen und Werte (z. B.
    // Benutzernamen) im Browser. Volle Details bleiben im Server-Log.
    if (istTreiberFehler(error.cause ?? error)) {
      console.error("[db-treiberfehler]", error.cause ?? error);
      return {
        ...shape,
        message:
          "Datenbank momentan nicht erreichbar oder Abfrage fehlgeschlagen — bitte erneut versuchen. Details stehen im Server-Log.",
      };
    }
    return shape;
  },
});

export const createRouter = t.router;
export const publicQuery = t.procedure;

const requireAuth = t.middleware(async (opts) => {
  const { ctx, next } = opts;

  if (!ctx.user) {
    throw new TRPCError({
      code: "UNAUTHORIZED",
      message: ErrorMessages.unauthenticated,
    });
  }
  await kanzleiGate(ctx, opts.path);

  return next({ ctx: { ...ctx, user: ctx.user } });
});

function requireRole(role: string) {
  return t.middleware(async (opts) => {
    const { ctx, next } = opts;

    if (!ctx.user || ctx.user.role !== role) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: ErrorMessages.insufficientRole,
      });
    }

    return next({ ctx: { ...ctx, user: ctx.user } });
  });
}

export const authedQuery = t.procedure.use(requireAuth);
export const adminQuery = authedQuery.use(requireRole("admin"));

// ── PraxiOS: Bereichs-Rechte (Gruppen-System) ───────────────────────────────
// admin (Leitung/Arzt) darf alles; andere brauchen das Recht in ihrer Gruppe.
export function rechtQuery(flag: Recht) {
  return authedQuery.use(async ({ ctx, next }) => {
    if (ctx.user.role === "admin") return next();
    if (!ctx.user.gruppeId) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: `Kein Recht für Bereich „${RECHTE[flag]}“ — bitte einer Gruppe zuweisen (Leitung).`,
      });
    }
    const gruppe = await getDb().query.gruppen.findFirst({
      where: eq(gruppen.id, ctx.user.gruppeId),
    });
    const rechte: string[] = gruppe ? JSON.parse(gruppe.rechte) : [];
    if (!rechte.includes(flag)) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: `Kein Recht für Bereich „${RECHTE[flag]}“ (Gruppe „${gruppe?.name ?? "—"}“).`,
      });
    }
    return next();
  });
}

// Kanzlei/Steuerberater: eingeschränkte Lese-Allowlist, keine Patientenakten.
const KANZLEI_ERLAUBT: string[] = [
  "ping", "auth.me", "auth.logout",
  "invoices.list", "invoices.get", "invoices.aktivitaeten",
  "creditNotes.list", "creditNotes.get",
  "einrechnung.list", "einrechnung.get", "einrechnung.xml", "einrechnung.datei",
  "bankTrans.liste", "bankTrans.kontenUebersicht", "bankTrans.offeneZiele",
  "stats.uebersicht", "stats.verlauf", "stats.top", "stats.liquiditaet", "stats.ustva",
  "berichte.katalog", "berichte.bericht", "berichte.pdf", "berichte.konten", "berichte.kontierungen",
  "export.datevBuchungsstapel", "export.stbPaketZip",
  "settings.get", "unternehmen.kennwerte", "unternehmen.belegAuswahl",
  "klaerungen.",
];
const STEUERBERATER_ERLAUBT = KANZLEI_ERLAUBT.filter((p) =>
  !p.startsWith("einrechnung.") &&
  p !== "invoices.aktivitaeten" &&
  p !== "bankTrans.offeneZiele"
);
function pfadErlaubt(pfad: string, liste: string[]): boolean {
  return liste.some((p) => p.endsWith(".") ? pfad === p || pfad.startsWith(p) : pfad === p || pfad.startsWith(`${p}.`));
}

export function kanzleiPfadErlaubt(pfad: string, rechte: string[]): boolean {
  const istStB = rechte.includes("steuerberater");
  const istKanzlei = rechte.includes("kanzlei");
  if (!istStB && !istKanzlei) return true;
  if (istStB && !pfadErlaubt(pfad, STEUERBERATER_ERLAUBT)) return false;
  if (istKanzlei && !pfadErlaubt(pfad, KANZLEI_ERLAUBT)) return false;
  return true;
}

async function gruppenRechte(user: { gruppeId: number | null }): Promise<string[]> {
  if (!user.gruppeId) return [];
  const gruppe = await getDb().query.gruppen.findFirst({ where: eq(gruppen.id, user.gruppeId) });
  return gruppe ? JSON.parse(gruppe.rechte) as string[] : [];
}

export async function istSteuerberater(ctx: { user: { gruppeId: number | null } }): Promise<boolean> {
  return (await gruppenRechte(ctx.user)).includes("steuerberater");
}

export async function istKanzleiOderSteuerberater(ctx: { user: { gruppeId: number | null } }): Promise<boolean> {
  const rechte = await gruppenRechte(ctx.user);
  return rechte.includes("kanzlei") || rechte.includes("steuerberater");
}

async function kanzleiGate(ctx: TrpcContext, pfad: string): Promise<void> {
  if (!ctx.user) return;
  const rechte = await gruppenRechte(ctx.user);
  const istStB = rechte.includes("steuerberater");
  const istKanzlei = rechte.includes("kanzlei");
  if (!istStB && !istKanzlei) return;
  if (!kanzleiPfadErlaubt(pfad, rechte)) {
    const stbVerbot = istStB && !pfadErlaubt(pfad, STEUERBERATER_ERLAUBT);
    throw new TRPCError({
      code: "FORBIDDEN",
      message: stbVerbot
        ? "Steuerberater-Zugang: nur pseudonymisierte Finanzdaten — keine Belegdokumente."
        : "Kanzlei-Zugang: nur Buchhaltung und Klärungen.",
    });
  }
  const { kanzleiLog } = await import("@db/schema");
  const { getDb } = await import("./queries/connection");
  getDb().insert(kanzleiLog)
    .values({ userId: ctx.user.id, benutzername: ctx.user.username, pfad })
    .catch(() => undefined);
}

/** Erlaubt mehrere alternative Bereichsrechte; Kanzlei/Steuerberater nur Allowlist + Audit. */
export function rechtQueryEines(flags: Recht[]) {
  return authedQuery.use(async ({ ctx, next }) => {
    if (ctx.user.role === "admin") return next();
    if (!ctx.user.gruppeId) {
      throw new TRPCError({ code: "FORBIDDEN", message: "Kein Recht für diesen Bereich — bitte einer Gruppe zuweisen (Leitung)." });
    }
    const gruppe = await getDb().query.gruppen.findFirst({ where: eq(gruppen.id, ctx.user.gruppeId) });
    const rechte: string[] = gruppe ? JSON.parse(gruppe.rechte) : [];
    if (!flags.some((flag) => rechte.includes(flag))) {
      throw new TRPCError({ code: "FORBIDDEN", message: `Kein Recht für diesen Bereich (Gruppe „${gruppe?.name ?? "—"}“).` });
    }
    return next();
  });
}
