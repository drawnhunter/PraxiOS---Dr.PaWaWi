// ── Geteilter Mail-Versand (Postfach + Agent-API) ──────────────────────────
import { getDb } from "../queries/connection";
import { mailLog } from "@db/schema";
import { sql } from "drizzle-orm";
import { ladeFirmaLive } from "../pdfBelege";
import { createHash } from "node:crypto";

/** Wandelt Text ohne Block-Tags in saubere <p>-Absätze (Doppel-Newline = Absatz, einfache = <br>). */
function normalisiereHtml(html: string): string {
  if (/<(p|div|table|ul|ol|blockquote|h[1-6])\b/i.test(html)) return html; // schon strukturiert
  const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  return html
    .split(/\r?\n\s*\r?\n/)
    .map((absatz) => `<p>${esc(absatz.trim()).replace(/\r?\n/g, "<br>")}</p>`)
    .join("");
}

/** Anrede-Formatierung (Lea): nach der Begrüßungszeile gehört eine Leerzeile —
 *  wird bei einzeiliger Anrede ohne Leerzeile automatisch ergänzt. */
export function anredeFormatieren(text: string): string {
  return text.replace(
    /^(\s*(?:Sehr geehrte[r|n]?[^,\n]*|Hallo[^,\n]*|Liebe[r|n]?[^,\n]*|Guten Tag[^,\n]*|Dear[^,\n]*|Hi[^,\n]*|Hello[^,\n]*),\s*)\n(?!\s*\n)(?=\S)/i,
    "$1\n\n",
  );
}

export interface VersandEingabe {
  empfaenger: string[]; // E-Mail-Adressen
  cc?: string[];
  bcc?: string[];
  /** HTML-Inhalt (wenn gesetzt: multipart text+html, text wird als Plain-Version generiert) */
  html?: string;
  betreff: string;
  text: string;
  anhaenge?: { dateiname: string; base64: string; mime: string }[];
  inReplyTo?: string | null;
  references?: string | null;
  mitSignatur?: boolean;
}

/** Sendet eine Mail — kontobezogen (kontoId) oder Firmen-SMTP (Signatur optional). */
export async function versendeMail(e: VersandEingabe & { kontoId?: number }): Promise<{ ok: boolean; fehler?: string }> {
  const { ladeSmtpKonto } = await import("./smtp");
  const { transporter, absender, kontoName } = await ladeSmtpKonto(e.kontoId);
  const firma = await ladeFirmaLive();
  const settings = await getDb().query.companySettings.findFirst();
  // Signatur: Pro-Konto (neu vs. Antwort) schlägt die globale Firmen-Signatur
  let signaturQuelle = settings?.signatur ?? null;
  let position = "unten";
  if (e.kontoId) {
    const { emailKonten } = await import("@db/schema");
    const { eq } = await import("drizzle-orm");
    const konto = await getDb().query.emailKonten.findFirst({ where: eq(emailKonten.id, e.kontoId) });
    // v1.22.0: Konto-Toggle an/aus + Platzierung (unten/über Zitat)
    if (konto?.signaturAktiv === false) signaturQuelle = null;
    else {
      const kontoSignatur = e.inReplyTo ? konto?.signaturAntwort : konto?.signaturNeu;
      if (kontoSignatur?.trim()) signaturQuelle = kontoSignatur;
      if (konto?.signaturPosition === "oben") position = "oben";
    }
  }
  const signatur = e.mitSignatur !== false && signaturQuelle ? signaturQuelle : "";
  const text = signatur
    ? (position === "oben" ? `${signatur}\n\n${anredeFormatieren(e.text)}` : `${anredeFormatieren(e.text)}\n\n${signatur}`)
    : anredeFormatieren(e.text);
  // Plain-Text-„HTML" (KI-Entwürfe ohne Block-Tags) in saubere Absätze wandeln,
  // Tabs/Leerzeichen-Layout bricht sonst in der Anzeige aus (s. Screenshot-Feedback)
  const htmlRoh = e.html ? normalisiereHtml(e.html) : undefined;
  const sigHtml = signatur ? `<p data-signatur="1" style="color:#6b7280">${signatur.replace(/\n/g, "<br>")}</p>` : "";
  const htmlBody = htmlRoh
    ? (position === "oben" ? `${sigHtml}${htmlRoh}` : `${htmlRoh}${sigHtml}`)
    : undefined;

  const empfaengerListe = e.empfaenger.map((x) => x.trim()).filter(Boolean);
  if (empfaengerListe.length === 0) return { ok: false, fehler: "Kein Empfänger angegeben." };

  // Doppelversand-Schutz: identische Mail (Empfänger + Betreff) wurde in den
  // letzten 120 s erfolgreich versendet → blockieren (Race/Sync-Verzögerung).
  try {
    const { gte, and, eq: eqD } = await import("drizzle-orm");
    const seit = new Date(Date.now() - 120_000);
    const [{ n }] = await getDb()
      .select({ n: sql`COUNT(*)` })
      .from(mailLog)
      .where(and(
        eqD(mailLog.betreff, e.betreff),
        gte(mailLog.gesendetAm, seit),
        eqD(mailLog.erfolg, true),
        sql`${mailLog.empfaenger} LIKE ${"%" + empfaengerListe[0] + "%"}`,
      ));
    if (Number(n) > 0) {
      return { ok: false, fehler: `Doppelversand-Schutz: identische Mail (an ${empfaengerListe[0]}, gleicher Betreff) wurde vor weniger als 2 Minuten erfolgreich versendet.` };
    }
  } catch { /* Schutz darf den Versand nicht blockieren */ }

  const mailDaten = {
    // #119: Die Klammer-Adresse ist die KONTO-Adresse (Reply-To-Routing + SPF/DKIM-Alignment).
    // firma.email nur als Fallback im Firmen-SMTP-Pfad (Belege/Support ohne Konto).
    from: `"${absender}" <${e.kontoId ? absender : (firma.email ?? absender)}>`,
    to: empfaengerListe.join(", "),
    cc: e.cc?.map((x) => x.trim()).filter(Boolean).join(", ") || undefined,
    bcc: e.bcc?.map((x) => x.trim()).filter(Boolean).join(", ") || undefined,
    subject: e.betreff,
    text,
    html: htmlBody,
    inReplyTo: e.inReplyTo ?? undefined,
    references: e.references ?? undefined,
    attachments: (e.anhaenge ?? []).map((a) => ({
      filename: a.dateiname,
      content: Buffer.from(a.base64, "base64"),
      contentType: a.mime,
    })),
  };

  let ok = true;
  let fehler: string | undefined;
  let messageId: string | undefined;
  try {
    const gesendet = await transporter.sendMail(mailDaten);
    messageId = gesendet.messageId;
  } catch (err) {
    ok = false;
    fehler = err instanceof Error ? err.message : String(err);
  }

  // Gesendet-Ablage: per IMAP in den Gesendet-Ordner des Kontos appenden
  // (viele Provider machen das NICHT selbst — sonst bleibt „Gesendet" leer).
  // v1.22.4 (#213): APPEND-Fehler darf NIE still sein — lokale Rückfallsicherung
  // mit sichtbarer Markierung statt nur console.error.
  if (ok && e.kontoId) {
    try {
      await legeInGesendetAb(e.kontoId, mailDaten, messageId, e.anhaenge ?? []);
    } catch (err) {
      const fehlerText = err instanceof Error ? err.message : String(err);
      console.error(`[mail] Gesendet-Ablage fehlgeschlagen — sichere lokal ab: ${fehlerText}`);
      try {
        await gesendetLokalSichern(e.kontoId as number, mailDaten, messageId, e.anhaenge ?? [], fehlerText);
      } catch (err2) {
        console.error(`[mail] Auch lokale Gesendet-Sicherung fehlgeschlagen: ${err2 instanceof Error ? err2.message : err2}`);
      }
    }
  }

  await getDb().insert(mailLog).values({
    belegArt: "mail",
    belegId: 0,
    empfaenger: `${kontoName} → ${empfaengerListe.join(", ")}`,
    betreff: e.betreff,
    erfolg: ok,
    fehler: fehler ?? null,
  });

  return { ok, fehler };
}

/** MIME-Rohmessage bauen (nodemailer MailComposer steckt in der Dependency). */
async function baueRoheNachricht(daten: Record<string, unknown>): Promise<Buffer> {
  const MailComposer = (await import("nodemailer/lib/mail-composer/index.js")).default;
  const mail = new MailComposer(daten as ConstructorParameters<typeof MailComposer>[0]);
  return new Promise<Buffer>((resolve, reject) => {
    mail.compile().build((err: Error | null, message: Buffer) => (err ? reject(err) : resolve(message)));
  });
}

type GesendeterAnhang = { dateiname: string; base64: string; mime: string };
type GesendeteAnhangMeta = { name: string; mime: string; groesse: number; postEingangId: number };

/** Dateiinhalte gehören in das MEDIUMTEXT-Archiv des Posteingangs, nicht in das
 *  TEXT-Metadatenfeld mail_mails.anhaenge. Dort bliebe sonst alles >64 KiB liegen. */
async function archiviereGesendetAnhaenge(
  kontoName: string,
  anhaenge: GesendeterAnhang[],
  mailSchluessel: string,
): Promise<GesendeteAnhangMeta[]> {
  const { erzeugePostEingang } = await import("./posteingang");
  const { postEingang } = await import("@db/schema");
  const { and, eq } = await import("drizzle-orm");
  const meta: GesendeteAnhangMeta[] = [];
  for (const a of anhaenge) {
    const puffer = Buffer.from(a.base64, "base64");
    const dateiHash = createHash("sha256").update(puffer).digest("hex").slice(0, 16);
    const quelle = `Gesendet · ${kontoName.slice(0, 40)} · ${mailSchluessel.slice(0, 32)} · ${dateiHash}`;
    const vorhanden = await getDb().query.postEingang.findFirst({
      where: and(eq(postEingang.quelle, quelle), eq(postEingang.originalname, a.dateiname.slice(0, 255))),
      columns: { id: true },
    });
    const postEingangId = vorhanden?.id ?? await erzeugePostEingang({
      originalname: a.dateiname,
      mime: a.mime,
      puffer,
      typ: "sonstiges",
      status: "abgelegt",
      quelle,
    });
    meta.push({ name: a.dateiname, mime: a.mime, groesse: puffer.length, postEingangId });
  }
  return meta;
}

function gesendetSchluessel(mailDaten: Record<string, unknown>, messageId: string | undefined): string {
  if (messageId) return messageId;
  return createHash("sha256")
    .update([mailDaten.from, mailDaten.to, mailDaten.cc, mailDaten.subject, mailDaten.text].map(String).join("\0"))
    .digest("hex")
    .slice(0, 32);
}

/**
 * Gesendete Mail in den IMAP-Gesendet-Ordner appenden + lokal sofort sichtbar machen.
 * UID kommt vom Server (UIDPLUS); ohne UID übernimmt der nächste Wasserzeichen-Sync.
 */
async function legeInGesendetAb(
  kontoId: number,
  mailDaten: Record<string, unknown>,
  messageId: string | undefined,
  anhaenge: { dateiname: string; base64: string; mime: string }[],
): Promise<void> {
  const { emailKonten, mailMails } = await import("@db/schema");
  const { eq } = await import("drizzle-orm");
  const { ImapFlow } = await import("imapflow");
  const { entschluesseln } = await import("./secrets");
  const db = getDb();
  const konto = await db.query.emailKonten.findFirst({ where: eq(emailKonten.id, kontoId) });
  if (!konto) return;
  const passwort = entschluesseln(konto.passwortEnc);
  if (!passwort) return;
  // Zuerst idempotent archivieren: Schlägt dieser Schritt fehl, wurde noch kein
  // IMAP-APPEND ausgeführt und die lokale Rückfallsicherung kann nahtlos übernehmen.
  const anhaengeMeta = await archiviereGesendetAnhaenge(
    konto.name,
    anhaenge,
    gesendetSchluessel(mailDaten, messageId),
  );

  // Gesendet-Ordner finden (Bekannte aus ordner_liste, sonst übliche Namen)
  const liste: string[] = konto.ordnerListe ? (JSON.parse(konto.ordnerListe) as string[]) : [];
  const treffer =
    liste.find((o) => /^gesendet$/i.test(o)) ??
    liste.find((o) => /gesendet|sent/i.test(o)) ??
    liste.find((o) => /gesendete objekte/i.test(o)) ??
    "Sent";

  const roh = await baueRoheNachricht(mailDaten);
  const client = new ImapFlow({
    host: konto.host, port: konto.port, secure: konto.tls,
    auth: { user: konto.benutzer, pass: passwort },
    logger: false, socketTimeout: 25000, greetingTimeout: 12000,
  });
  let uid: number | null = null;
  let zielOrdner = treffer;
  try {
    await client.connect();
    // v1.22.4 (#213): Special-Use-Ordner bevorzugen + 1 Retry mit Backoff
    try {
      const boxen = await client.list();
      const spezial = boxen.find((b) => b.specialUse && /sent|gesendet/i.test(b.path));
      if (spezial) zielOrdner = spezial.path;
      else {
        const exakt = boxen.find((b) => /^gesendet$/i.test(b.path)) ?? boxen.find((b) => /gesendete objekte/i.test(b.path));
        if (exakt) zielOrdner = exakt.path;
      }
    } catch { /* Liste optional — Namenspräferenz reicht */ }
    let res: unknown = null;
    for (let versuch = 1; versuch <= 2; versuch++) {
      try {
        res = await client.append(zielOrdner, roh, ["\\Seen"]);
        break;
      } catch (e) {
        if (versuch === 2) throw e;
        await new Promise((r) => setTimeout(r, 1500));
      }
    }
    uid = res && typeof res === "object" && "uid" in res ? (res.uid as number) : null;
    await client.logout();
  } catch (e) {
    try { await client.logout(); } catch { /* ok */ }
    throw e;
  }

  // Sofort lokal sichtbar (nur mit echter UID — der Sync dedupt darüber sauber)
  if (uid) {
    const vonAdresse = String(mailDaten.from ?? "");
    const vonMatch = vonAdresse.match(/^"?([^"<]+)"?\s*<([^>]+)>$/);
    await db.insert(mailMails).values({
      kontoId,
      ordner: zielOrdner,
      uid,
      messageId: messageId ?? null,
      betreff: String(mailDaten.subject ?? ""),
      absenderName: vonMatch ? vonMatch[1].trim() : konto.name,
      absenderAdresse: vonMatch ? vonMatch[2].trim() : (konto.smtpBenutzer ?? konto.benutzer),
      empfaenger: String(mailDaten.to ?? ""),
      datum: new Date(),
      textPlain: String(mailDaten.text ?? "").slice(0, 4_000_000),
      textHtml: typeof mailDaten.html === "string" ? mailDaten.html.slice(0, 4_000_000) : null,
      anhaenge: JSON.stringify(anhaengeMeta),
      gelesen: true,
    }).catch(() => undefined); // Kollision (UID doch schon da) → Sync regelt
  }
}

/**
 * Rückfallsicherung (#213): Wenn die IMAP-Gesendet-Ablage scheitert, wird die Mail
 * LOKAL in mail_mails gespeichert — mit sichtbarem ablageFehler in der Mail-Ansicht.
 * So geht eine gesendete Mail NIE spurlos verloren.
 */
async function gesendetLokalSichern(
  kontoId: number,
  mailDaten: Record<string, unknown>,
  messageId: string | undefined,
  anhaenge: { dateiname: string; base64: string; mime: string }[],
  fehlerText: string,
): Promise<void> {
  const { emailKonten, mailMails } = await import("@db/schema");
  const { eq } = await import("drizzle-orm");
  const db = getDb();
  const konto = await db.query.emailKonten.findFirst({ where: eq(emailKonten.id, kontoId) });
  const vonAdresse = String(mailDaten.from ?? "");
  const vonMatch = vonAdresse.match(/^"?([^"<]+)"?\s*<([^>]+)>$/);
  const anhaengeMeta = await archiviereGesendetAnhaenge(
    konto?.name ?? "lokal",
    anhaenge,
    gesendetSchluessel(mailDaten, messageId),
  );
  // Auch eine theoretische Zufalls-UID-Kollision darf die lokale Kopie nicht
  // kosten: mit neuer UID erneut versuchen, andere Fehler nach drei Versuchen melden.
  for (let versuch = 1; versuch <= 3; versuch++) {
    const uid = 2_000_000_000 + Math.floor(Math.random() * 1_000_000_000);
    try {
      await db.insert(mailMails).values({
        kontoId,
        ordner: "Gesendet (lokal)",
        uid,
        messageId: messageId ?? null,
        betreff: String(mailDaten.subject ?? ""),
        absenderName: vonMatch ? vonMatch[1].trim() : (konto?.name ?? "Ich"),
        absenderAdresse: vonMatch ? vonMatch[2].trim() : (konto?.smtpBenutzer ?? konto?.benutzer ?? ""),
        empfaenger: String(mailDaten.to ?? ""),
        datum: new Date(),
        textPlain: String(mailDaten.text ?? "").slice(0, 4_000_000),
        textHtml: typeof mailDaten.html === "string" ? mailDaten.html.slice(0, 4_000_000) : null,
        anhaenge: JSON.stringify(anhaengeMeta),
        gelesen: true,
        ablageFehler: fehlerText.slice(0, 1000),
      });
      return;
    } catch (e) {
      if (versuch === 3) throw e;
    }
  }
}
