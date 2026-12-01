import {
  mysqlTable,
  mysqlEnum,
  serial,
  bigint,
  varchar,
  text,
  int,
  decimal,
  boolean,
  timestamp,
  date,
  index,
  unique,
  uniqueIndex,
  mediumtext,
} from "drizzle-orm/mysql-core";

// ── Firmen-Einstellungen (Singleton, id = 1) ────────────────────────────────
export const companySettings = mysqlTable("company_settings", {
  id: serial("id").primaryKey(),
  name: varchar("name", { length: 255 }).notNull(),
  strasse: varchar("strasse", { length: 255 }).notNull(),
  plz: varchar("plz", { length: 20 }).notNull(),
  ort: varchar("ort", { length: 100 }).notNull(),
  land: varchar("land", { length: 100 }).notNull().default("Deutschland"),
  handelsregister: varchar("handelsregister", { length: 100 }),
  steuernummer: varchar("steuernummer", { length: 50 }),
  ustIdNr: varchar("ust_id_nr", { length: 50 }),
  // Liquiditätsplanung (ReWaWi v1.9): Anzeige-Währung + Monatsbudget
  waehrung: varchar("waehrung", { length: 10 }).notNull().default("€"),
  monatsBudget: decimal("monats_budget", { precision: 12, scale: 2 }),
  email: varchar("email", { length: 320 }),
  telefon: varchar("telefon", { length: 50 }),
  webseite: varchar("webseite", { length: 255 }),
  // AU-Formular (1.16.0): Arzt-Nr. (LANR), Betriebsstätten-Nr. (BSNR), Fachrichtung
  arztNr: varchar("arzt_nr", { length: 20 }),
  betriebsstaettenNr: varchar("betriebsstaetten_nr", { length: 20 }),
  fachrichtung: varchar("fachrichtung", { length: 120 }),
  // Öffentliche Basis-URL (1.17.0): für Patienten-Links (Portal, Bögen, ICS) —
  // die LAN-IP taugt nicht für WhatsApp/Empfänger außerhalb des Netzwerks.
  oeffentlicheUrl: varchar("oeffentliche_url", { length: 255 }),
  // Online-Termine (1.19.0): Jitsi-Basis (Standard meet.jit.si; eigener Server
  // später per Eintrag, z. B. https://jitsi.praxis.example.de)
  jitsiBaseUrl: varchar("jitsi_base_url", { length: 255 }),
  // Jitsi-JWT (1.19.2): Rollen serverseitig signieren — Praxis = Moderator,
  // Patient/Gast = Teilnehmer. Kein „Wer leitet die Sitzung?"-Prompt mehr.
  jitsiAppId: varchar("jitsi_app_id", { length: 60 }),
  jitsiAppSecret: varchar("jitsi_app_secret", { length: 255 }),
  // QES-Signatur (1.28.0, Sproof Sign): API-Token verschlüsselt + Signierer
  qesTokenEnc: varchar("qes_token_enc", { length: 500 }),
  qesSignerEmail: varchar("qes_signer_email", { length: 320 }),
  // Mail-Pro (1.20.0): Typo-Autokorrektur + Undo-Send-Fenster (Sekunden)
  typoKorrektur: boolean("typo_korrektur").notNull().default(true),
  undoSendeSekunden: int("undo_sende_sekunden").notNull().default(0),
  // Notfall-Löschordner (ReWaWi v1.20.5, Bus #104): gelöschte Mails wandern erst hierhin
  notfallOrdnerAktiv: boolean("notfall_ordner_aktiv").notNull().default(true),
  notfallStunden: int("notfall_stunden").notNull().default(24),
  // Papierkorb-Aufbewahrung in Tagen (ReWaWi v1.21.7) — danach automatisch endgültig löschen
  papierkorbTage: int("papierkorb_tage").notNull().default(14),
  // Übersetzungs-Engine (ReWaWi v1.22.1): selbst-gehostetes LibreTranslate
  // (PaWaWi: TRANSLATE_URL aus der Umgebung hat Vorrang, siehe api/lib/uebersetzen.ts)
  libretranslateUrl: varchar("libretranslate_url", { length: 255 }),
  // DSGVO-Blockliste für den Beleg-Import (ReWaWi #217): kommagetrennte Stichworte
  belegBlockliste: text("beleg_blockliste"),
  // Standard-Absenderkonto (ReWaWi v1.21.2, Bus #172): getrennt vom E-Rechnungs-Empfangskonto
  standardKontoId: bigint("standard_konto_id", { mode: "number", unsigned: true }),
  // Kanzlei / Bank
  steuerberaterEmail: varchar("steuerberater_email", { length: 320 }),
  bankKonto: varchar("bank_konto", { length: 10 }),
  // Rechnungsnummern-Präfix (1.20.2): war „RK" hart codiert (Dr.ReWaWi-Erbe).
  // Format bleibt „<PRÄFIX> NN JJJJ"; GoBD: Änderung wirkt nur auf NEUE Rechnungen.
  rechnungsPrefix: varchar("rechnungs_prefix", { length: 20 }).notNull().default("R"),
  standardZahlungsziel: int("standard_zahlungsziel").notNull().default(14),
  fussText: text("fuss_text"),
  // DATEV-Export (Buchungsstapel)
  datevBeraternummer: varchar("datev_beraternummer", { length: 20 }),
  datevMandantennummer: varchar("datev_mandantennummer", { length: 20 }),
  datevKontenrahmen: varchar("datev_kontenrahmen", { length: 10 }).notNull().default("SKR03"),
  erloeskonto19: varchar("erloeskonto_19", { length: 10 }).notNull().default("8400"),
  erloeskonto7: varchar("erloeskonto_7", { length: 10 }).notNull().default("8300"),
  erloeskonto0: varchar("erloeskonto_0", { length: 10 }).notNull().default("8120"),
  debitorStartnummer: int("debitor_startnummer").notNull().default(10000),
  kreditorStartnummer: int("kreditor_startnummer").notNull().default(70000),
  aufwandskontoDefault: varchar("aufwandskonto_default", { length: 10 }),
  // Company Control (ReWaWi v1.6): weitere registrierte Kennnummern
  eori: varchar("eori", { length: 30 }),
  betriebsnummer: varchar("betriebsnummer", { length: 30 }), // Agentur fuer Arbeit
  bgMitgliedsnummer: varchar("bg_mitgliedsnummer", { length: 50 }), // Berufsgenossenschaft
  ihk: varchar("ihk", { length: 60 }), // IHK/HWK-Mitgliedsnummer
  glaeubigerId: varchar("glaeubiger_id", { length: 30 }), // SEPA-Lastschrift
  // ICS-Abo für Zahlungsziele-Kalender (geheime URL)
  icsToken: varchar("ics_token", { length: 48 }),
  // Design
  akzentfarbe: varchar("akzentfarbe", { length: 30 }).notNull().default("petrol"),
  pdfLayout: varchar("pdf_layout", { length: 30 }).notNull().default("klassisch"),
  // SMTP (E-Mail-Versand von Belegen, Passwort verschlüsselt abgelegt)
  smtpHost: varchar("smtp_host", { length: 255 }),
  smtpPort: int("smtp_port").notNull().default(587),
  smtpUser: varchar("smtp_user", { length: 255 }),
  smtpPasswortEnc: varchar("smtp_passwort_enc", { length: 500 }),
  smtpAbsender: varchar("smtp_absender", { length: 255 }),
  // Mail-Signatur (1.15.0): wird an verfasste Mails angehängt
  signatur: varchar("signatur", { length: 2000 }),
  // PraxiOS: Arzt-zu-Arzt-Austausch (age-Verschlüsselung)
  // Öffentlicher Schlüssel (wird an Kollegen gegeben)
  ageRecipient: varchar("age_recipient", { length: 100 }),
  // Terminerinnerungen per E-Mail an Patienten
  erinnerungAktiv: boolean("erinnerung_aktiv").notNull().default(false),
  erinnerungTageVorher: int("erinnerung_tage_vorher").notNull().default(1),
  // Shared-Secret für den ICS-Kalender-Feed (/api/ics/<token>.ics)
  kalenderToken: varchar("kalender_token", { length: 64 }),
  // Geheimer Schlüssel — verlässt den Server NIE (wird in der API nicht ausgeliefert)
  ageSecret: varchar("age_secret", { length: 100 }),
  // SupportHub-Verbindung: Support-Schlüssel des Kunden (ps_…)
  supportSchluessel: varchar("support_schluessel", { length: 80 }),
  // Agent-API: Autonomie-Stufe (vorschlag | vollautomatik)
  agentAutonomie: varchar("agent_autonomie", { length: 20 }).notNull().default("vorschlag"),
  // Agent-API: Pseudonymisierung an der API-Grenze (1.13.0) — KI sieht
  // P-Nummern/Jahrgang/Ort, Klarnamen & volle Adressen bleiben im System.
  agentPseudonym: boolean("agent_pseudonym").notNull().default(true),
  // Modul-System: aktive/deaktivierte Module (JSON)
  modulKonfig: text("modul_konfig"),
  // Patienten-Portal: aktiv + sichtbare Bereiche (JSON)
  portalAktiv: boolean("portal_aktiv").notNull().default(true),
  portalBereiche: text("portal_bereiche"),
  // Backup-Erinnerung: Zeitpunkt der letzten bestätigten Sicherung
  backupZuletztAm: timestamp("backup_zuletzt_am"),
  // Patientennummern-Nummernkreis: Startzahl + optionaler freier Präfix
  patientenNrStart: int("patienten_nr_start").notNull().default(1),
  patientenNrPrefixAktiv: boolean("patienten_nr_prefix_aktiv").notNull().default(false),
  patientenNrPrefix: varchar("patienten_nr_prefix", { length: 20 }).notNull().default("P"),
  // Unterschrift des Arztes (base64-Data-URL, PNG/JPG) — wird auf Rezepte/
  // Atteste gestempelt. Wird in settings.get NICHT ausgeliefert (nur Flag).
  signaturBild: mediumtext("signatur_bild"),
  updatedAt: timestamp("updated_at").notNull().defaultNow().onUpdateNow(),
});

// ── Privat-Rezepte & Atteste ────────────────────────────────────────────────
// Erstellte Verordnungen/Bescheinigungen. Das gerenderte PDF liegt als
// Dokument (kategorie rezept/arztbrief) in der Akte; inhalt = JSON
// (Medikamenten-Zeilen bzw. Attest-Text/Zeitraum).
export const rezepte = mysqlTable(
  "rezepte",
  {
    id: serial("id").primaryKey(),
    // NULL bei Praxisbedarf-Bestellungen (zur Anwendung in der Praxis) —
    // die gehören zu keinem Patienten (1.12.0).
    patientId: bigint("patient_id", { mode: "number", unsigned: true }).references(
      () => customers.id,
      { onDelete: "cascade" },
    ),
    typ: mysqlEnum("typ", ["rezept", "attest", "praxisbedarf"]).notNull(),
    inhalt: text("inhalt").notNull(), // JSON: RezeptInhalt | AttestInhalt
    /** Gemeinsame ID der beiden AU-Ausfertigungen; sonst null. */
    gruppeId: varchar("gruppe_id", { length: 36 }),
    /** Entwürfe bleiben ohne Versionszuwachs editierbar; Finalisiertes versioniert. */
    status: mysqlEnum("status", ["entwurf", "finalisiert"]).notNull().default("finalisiert"),
    aktuelleVersion: int("aktuelle_version").notNull().default(1),
    finalizedAt: timestamp("finalized_at"),
    documentId: bigint("document_id", { mode: "number", unsigned: true }).references(
      () => documents.id,
      { onDelete: "set null" },
    ),
    createdBy: bigint("created_by", { mode: "number", unsigned: true }).references(
      () => users.id,
      { onDelete: "set null" },
    ),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow().onUpdateNow(),
  },
  (t) => [index("rezepte_patient_idx").on(t.patientId), index("rezepte_gruppe_idx").on(t.gruppeId)],
);
export type Rezept = typeof rezepte.$inferSelect;

/** PDF-/Inhaltsversionen eines Rezepts oder Attests (1.30.0). */
export const rezeptVersionen = mysqlTable(
  "rezept_versionen",
  {
    id: serial("id").primaryKey(),
    rezeptId: bigint("rezept_id", { mode: "number", unsigned: true })
      .notNull()
      .references(() => rezepte.id, { onDelete: "cascade" }),
    version: int("version").notNull(),
    inhalt: text("inhalt").notNull(),
    documentId: bigint("document_id", { mode: "number", unsigned: true })
      .notNull()
      .references(() => documents.id, { onDelete: "cascade" }),
    createdBy: bigint("created_by", { mode: "number", unsigned: true }).references(
      () => users.id,
      { onDelete: "set null" },
    ),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("rezept_version_eindeutig").on(t.rezeptId, t.version),
    index("rezept_version_dokument_idx").on(t.documentId),
  ],
);
export type RezeptVersion = typeof rezeptVersionen.$inferSelect;

// ── QES-Signierungen (1.28.0): qualifizierte elektronische Signatur (eIDAS,
// Sproof) — Rezepte digital signieren + an die Apotheke senden ─────────────
export const qesSignierungen = mysqlTable("qes_signierungen", {
  id: serial("id").primaryKey(),
  rezeptId: bigint("rezept_id", { mode: "number", unsigned: true })
    .notNull()
    .references(() => rezepte.id, { onDelete: "cascade" }),
  /** Exakte Inhalts-/PDF-Version, die bei Sproof vorgelegt wurde (1.30.0). */
  rezeptVersion: int("rezept_version"),
  /** Sproof memberId (dient zum Status-Abruf + Download) */
  memberId: varchar("member_id", { length: 100 }).notNull(),
  status: mysqlEnum("status", ["ausstehend", "signiert", "abgelehnt", "versandt"])
    .notNull()
    .default("ausstehend"),
  apothekeEmail: varchar("apotheke_email", { length: 320 }),
  signiertesDokumentId: bigint("signiertes_dokument_id", { mode: "number", unsigned: true }).references(
    () => documents.id,
    { onDelete: "set null" },
  ),
  signingUrl: varchar("signing_url", { length: 500 }),
  createdBy: bigint("created_by", { mode: "number", unsigned: true }).references(
    () => users.id,
    { onDelete: "set null" },
  ),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  fertigAm: timestamp("fertig_am"),
});
export type QesSignierung = typeof qesSignierungen.$inferSelect;

// ── Kostenpläne / Heil- und Kostenpläne (HKP, 1.25.0) ─────────────────────
// Kein GoBD-Beleg (kein Nummernkreis) — Status: entwurf ↔ finalisiert.
// Inhalt: Diagnosen (ICD) + pathophysiologische Begründung + Positionen in
// Gruppen (je mit optionaler GOÄ-Einordnung). Ausgabe PDF + DOCX.
export const kostenplaene = mysqlTable("kostenplaene", {
  id: serial("id").primaryKey(),
  patientId: bigint("patient_id", { mode: "number", unsigned: true })
    .notNull()
    .references(() => customers.id, { onDelete: "cascade" }),
  titel: varchar("titel", { length: 255 }).notNull().default("Heil- und Kostenplan"),
  zeitraumVon: date("zeitraum_von", { mode: "string" }),
  zeitraumBis: date("zeitraum_bis", { mode: "string" }),
  /** JSON: [{code, text, kurzbegruendung?}] — ICD-10-Diagnosen */
  diagnosenJson: text("diagnosen_json"),
  /** Pathophysiologische Begründung (Freitext) */
  begruendung: text("begruendung"),
  /** KV-/Klärungs-Textbaustein (Freitext, unten auf dem Dokument) */
  klartextNote: text("klartext_note"),
  nummer: varchar("nummer", { length: 30 }), // bei Finalisierung: HKP-<id>-<JJJJ>
  status: mysqlEnum("status", ["entwurf", "finalisiert"]).notNull().default("entwurf"),
  finalizedAt: timestamp("finalized_at"),
  documentId: bigint("document_id", { mode: "number", unsigned: true }).references(
    () => documents.id,
    { onDelete: "set null" },
  ),
  createdBy: bigint("created_by", { mode: "number", unsigned: true }).references(
    () => users.id,
    { onDelete: "set null" },
  ),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow().onUpdateNow(),
});
export type Kostenplan = typeof kostenplaene.$inferSelect;

export const kostenplanPositionen = mysqlTable("kostenplan_positionen", {
  id: serial("id").primaryKey(),
  planId: bigint("plan_id", { mode: "number", unsigned: true })
    .notNull()
    .references(() => kostenplaene.id, { onDelete: "cascade" }),
  position: int("position").notNull(),
  /** Gruppe der Kostenaufstellung (z. B. „Therapie KW 41", „Infusionen") */
  gruppe: varchar("gruppe", { length: 120 }),
  leistungId: bigint("leistung_id", { mode: "number", unsigned: true }).references(
    () => products.id,
    { onDelete: "set null" },
  ),
  bezeichnung: varchar("bezeichnung", { length: 500 }).notNull(),
  beschreibung: text("beschreibung"),
  menge: decimal("menge", { precision: 10, scale: 3 }).notNull().default("1"),
  einheit: varchar("einheit", { length: 30 }).notNull().default("Stück"),
  einzelpreis: decimal("einzelpreis", { precision: 12, scale: 2 }).notNull(),
  ustSatz: int("ust_satz").notNull().default(0),
  /** GOÄ-Einordnung je Position (optional, z. B. „analog GOÄ 755") */
  goaeText: varchar("goae_text", { length: 120 }),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});
export type KostenplanPosition = typeof kostenplanPositionen.$inferSelect;

// ── Behandlungsprotokolle (Block-Baukasten + Vorlagen) ─────────────────────
// Protokolle sind 48 h nach Anlage editierbar und werden danach automatisch
// gesperrt (medizinische Dokumentation); Nachträge bleiben append-only möglich.
export const protokollVorlagen = mysqlTable("protokoll_vorlagen", {
  id: serial("id").primaryKey(),
  titel: varchar("titel", { length: 255 }).notNull(),
  beschreibung: text("beschreibung"),
  schemaJson: text("schema_json").notNull(), // ProtokollBlock[] (nur Struktur)
  createdBy: bigint("created_by", { mode: "number", unsigned: true }).references(
    () => users.id,
    { onDelete: "set null" },
  ),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow().onUpdateNow(),
});
export type ProtokollVorlage = typeof protokollVorlagen.$inferSelect;

export const protokolle = mysqlTable(
  "protokolle",
  {
    id: serial("id").primaryKey(),
    patientId: bigint("patient_id", { mode: "number", unsigned: true })
      .notNull()
      .references(() => customers.id, { onDelete: "cascade" }),
    vorlageId: bigint("vorlage_id", { mode: "number", unsigned: true }).references(
      () => protokollVorlagen.id,
      { onDelete: "set null" },
    ),
    titel: varchar("titel", { length: 255 }).notNull(),
    schemaJson: text("schema_json").notNull(), // ProtokollBlock[] mit Werten
    // JSON: ProtokollNachtrag[] — append-only, auch nach Sperrung
    nachtraege: text("nachtraege"),
    createdBy: bigint("created_by", { mode: "number", unsigned: true }).references(
      () => users.id,
      { onDelete: "set null" },
    ),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow().onUpdateNow(),
  },
  (t) => [index("protokolle_patient_idx").on(t.patientId)],
);
export type Protokoll = typeof protokolle.$inferSelect;

// ── Kollegen-Praxen (Empfänger für den Akten-Export) ────────────────────────
export const kollegen = mysqlTable("kollegen", {
  id: serial("id").primaryKey(),
  name: varchar("name", { length: 255 }).notNull(), // z. B. „Praxis Dr. Kühnel, Potsdam"
  ageRecipient: varchar("age_recipient", { length: 100 }).notNull(), // age1...
  notiz: varchar("notiz", { length: 500 }),
  aktiv: boolean("aktiv").notNull().default(true),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

// ── Export-Protokoll (Nachvollziehbarkeit des Datentransfers, DSGVO) ────────
export const aktenExporte = mysqlTable("akten_exporte", {
  id: serial("id").primaryKey(),
  patientId: bigint("patient_id", { mode: "number", unsigned: true }).notNull(),
  kollegeId: bigint("kollege_id", { mode: "number", unsigned: true }).notNull(),
  einverstaendnisDocId: bigint("einverstaendnis_doc_id", { mode: "number", unsigned: true }),
  dateiname: varchar("dateiname", { length: 255 }).notNull(),
  umfang: varchar("umfang", { length: 255 }), // „N Dokumente, N Pläne, N Kontakte"
  createdBy: bigint("created_by", { mode: "number", unsigned: true }).references(
    () => users.id,
    { onDelete: "set null" },
  ),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

// ── Bankkonten ──────────────────────────────────────────────────────────────
export const bankAccounts = mysqlTable("bank_accounts", {
  id: serial("id").primaryKey(),
  bezeichnung: varchar("bezeichnung", { length: 100 }).notNull(),
  bankName: varchar("bank_name", { length: 255 }).notNull(),
  kontoinhaber: varchar("kontoinhaber", { length: 255 }).notNull(),
  iban: varchar("iban", { length: 40 }).notNull(),
  bic: varchar("bic", { length: 15 }),
  istStandard: boolean("ist_standard").notNull().default(false),
  aktiv: boolean("aktiv").notNull().default(true),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

// ── Kunden ──────────────────────────────────────────────────────────────────
export const customers = mysqlTable(
  "customers",
  {
    id: serial("id").primaryKey(),
    name: varchar("name", { length: 255 }).notNull(),
    zusatz: varchar("zusatz", { length: 255 }),
    strasse: varchar("strasse", { length: 255 }).notNull(),
    plz: varchar("plz", { length: 20 }).notNull(),
    ort: varchar("ort", { length: 100 }).notNull(),
    land: varchar("land", { length: 100 }).notNull().default("Deutschland"),
    email: varchar("email", { length: 320 }),
    telefon: varchar("telefon", { length: 50 }),
    // PraxisWerk: Patienten-Felder (Kunden = Patienten)
    geburtsdatum: date("geburtsdatum", { mode: "string" }),
    patientenNr: varchar("patienten_nr", { length: 50 }),
    krankenkasse: varchar("krankenkasse", { length: 255 }),
    versichertennummer: varchar("versichertennummer", { length: 50 }),
    aerztlicherAnsprechpartner: varchar("aerztlicher_ansprechpartner", { length: 255 }),
    tags: varchar("tags", { length: 500 }), // kommagetrennt, z. B. "borreliose,apherese"
    // Agent-API-Pseudonym (1.13.0): „P-0001" — die KI arbeitet mit Pseudonymen,
    // Klarnamen bleiben im System (Backfill per Migration).
    synonym: varchar("synonym", { length: 20 }),
    ustIdNr: varchar("ust_id_nr", { length: 50 }),
    zahlungszielTage: int("zahlungsziel_tage"),
    debitornummer: int("debitornummer"),
    notizen: text("notizen"),
    archiviert: boolean("archiviert").notNull().default(false),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => ({
    nameIdx: index("customers_name_idx").on(t.name),
    patientenNrUnique: uniqueIndex("customers_patienten_nr_unique").on(t.patientenNr),
  }),
);

// ── Produkte / Leistungen ───────────────────────────────────────────────────
export const products = mysqlTable("products", {
  id: serial("id").primaryKey(),
  name: varchar("name", { length: 255 }).notNull(),
  beschreibung: text("beschreibung"),
  einheit: varchar("einheit", { length: 30 }).notNull().default("Stück"),
  preisNetto: decimal("preis_netto", { precision: 12, scale: 2 }).notNull(),
  ekPreisNetto: decimal("ek_preis_netto", { precision: 12, scale: 2 }),
  // Lager (WAWIPROS 1.0-Port): Artikelnummer/Barcode/Mindestbestand/Aktiv-Flag
  artikelnummer: varchar("artikelnummer", { length: 100 }),
  barcode: varchar("barcode", { length: 100 }),
  mindestbestand: decimal("mindestbestand", { precision: 12, scale: 2 }),
  lagerAktiv: boolean("lager_aktiv").notNull().default(false),
  // GOÄ-Bezug (Praxis-Mapping, kein amtlicher Katalogtext):
  // ziffer = Ziffern-Referenz (Fakt), art = direkt | analog (entspr.) | § 2
  goaeZiffer: varchar("goae_ziffer", { length: 20 }),
  goaeArt: mysqlEnum("goae_art", ["direkt", "analog", "§2"]),
  // Dr.ReWaWi: "leistung" = ärztliche Leistung (GOÄ, VK-Preis) /
  // "auslage" = Auslage § 10 GOÄ (wird zum EK-Preis durchgereicht)
  kategorie: mysqlEnum("kategorie", ["leistung", "auslage"]).notNull().default("leistung"),
  // Alternative Schreibweisen aus dem Therapieplan (eine pro Zeile),
  // z. B. "250 ml Ringer" -> "Ringer-Lösung 250 ml"
  importNamen: text("import_namen"),
  ustSatz: int("ust_satz").notNull().default(19),
  aktiv: boolean("aktiv").notNull().default(true),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow().onUpdateNow(),
});

// Sonderpreise: abweichender VK (Kunde) bzw. EK (Lieferant) je Produkt
export const konditionen = mysqlTable(
  "konditionen",
  {
    id: serial("id").primaryKey(),
    typ: mysqlEnum("typ", ["kunde", "lieferant"]).notNull(),
    partnerId: bigint("partner_id", { mode: "number", unsigned: true }).notNull(),
    productId: bigint("product_id", { mode: "number", unsigned: true })
      .notNull()
      .references(() => products.id, { onDelete: "cascade" }),
    preisNetto: decimal("preis_netto", { precision: 12, scale: 2 }).notNull(),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => [uniqueIndex("konditionen_eindeutig").on(t.typ, t.partnerId, t.productId)],
);

// ── Nummernkreise (GoBD: lückenlos, nur hochzählen) ────────────────────────
// typ: "invoice" | "credit_note" | "delivery_note" | "purchase_order"
export const numberSequences = mysqlTable(
  "number_sequences",
  {
    id: serial("id").primaryKey(),
    typ: varchar("typ", { length: 30 }).notNull(),
    jahr: int("jahr").notNull(),
    letzteNummer: int("letzte_nummer").notNull().default(0),
  },
  (t) => ({
    uniqTypJahr: unique("uniq_typ_jahr").on(t.typ, t.jahr),
  }),
);

// ── Rechnungen ──────────────────────────────────────────────────────────────
export const invoices = mysqlTable(
  "invoices",
  {
    id: serial("id").primaryKey(),
    // Nummer wird erst bei Finalisierung vergeben (Entwürfe haben keine);
    // Proforma bekommt NIE eine Nummer (kein GoBD-Beleg, nur Zahlungsaufforderung)
    nummer: varchar("nummer", { length: 20 }).unique(),
    typ: mysqlEnum("typ", ["standard", "proforma"]).notNull().default("standard"),
    // Behandlungszeitraum (1.21.0, Agent #110): Text, erscheint als Notizzeile
    // auf dem Beleg-PDF (Proforma/Vorkasse-Vorlage)
    behandlungszeitraum: varchar("behandlungszeitraum", { length: 200 }),
    status: mysqlEnum("status", ["entwurf", "finalisiert", "storniert"])
      .notNull()
      .default("entwurf"),
    // Therapiedepot: auf der Schlussrechnung abgezogene Abschlagszahlung
    abschlagBetrag: decimal("abschlag_betrag", { precision: 12, scale: 2 }),
    // Schlussrechnung → verrechnete Proforma (gegen Doppel-Verrechnung geprüft)
    proformaVonId: bigint("proforma_von_id", { mode: "number", unsigned: true }),
    // Herkunft: Rechnung wurde aus diesem Therapieplan erzeugt (für Rücksetzung
    // des Plan-Status, wenn der Entwurf gelöscht wird)
    therapieplanId: bigint("therapieplan_id", { mode: "number", unsigned: true }),
    customerId: bigint("customer_id", { mode: "number", unsigned: true }).notNull(),
    rechnungsdatum: date("rechnungsdatum", { mode: "string" }).notNull(),
    faelligkeitsdatum: date("faelligkeitsdatum", { mode: "string" }).notNull(),
    leistungsdatum: varchar("leistungsdatum", { length: 120 }),
    bankAccountId: bigint("bank_account_id", { mode: "number", unsigned: true }),
    // Kunden-Snapshot (wird beim Anlegen aus dem Kunden kopiert, danach editierbar)
    kundeName: varchar("kunde_name", { length: 255 }).notNull(),
    kundeZusatz: varchar("kunde_zusatz", { length: 255 }),
    kundeStrasse: varchar("kunde_strasse", { length: 255 }).notNull(),
    kundePlz: varchar("kunde_plz", { length: 20 }).notNull(),
    kundeOrt: varchar("kunde_ort", { length: 100 }).notNull(),
    kundeLand: varchar("kunde_land", { length: 100 }).notNull().default("Deutschland"),
    // Firmen- und Bank-Snapshot bei Finalisierung (JSON)
    firmenSnapshot: text("firmen_snapshot"),
    bankSnapshot: text("bank_snapshot"),
    // Summen (serverseitig berechnet)
    netto: decimal("netto", { precision: 12, scale: 2 }).notNull().default("0"),
    ust: decimal("ust", { precision: 12, scale: 2 }).notNull().default("0"),
    brutto: decimal("brutto", { precision: 12, scale: 2 }).notNull().default("0"),
    // Hauptrabatt auf Belegebene (ReWaWi v1.9): Prozent/Festwert, optional additiv
    hauptrabattArt: varchar("hauptrabatt_art", { length: 10 }),
    hauptrabattWert: decimal("hauptrabatt_wert", { precision: 12, scale: 2 }),
    rabattAddieren: boolean("rabatt_addieren").notNull().default(false),
    bezahltBetrag: decimal("bezahlt_betrag", { precision: 12, scale: 2 })
      .notNull()
      .default("0"),
    bezahltAm: date("bezahlt_am", { mode: "string" }),
    bereitsBezahlt: boolean("bereits_bezahlt").notNull().default(false),
    // ReWaWi-Sync (1.5): Archivieren statt Löschen (GoBD-sicher)
    archiviert: boolean("archiviert").notNull().default(false),
    pdfNotiz: text("pdf_notiz"),
    bemerkung: text("bemerkung"),
    finalizedAt: timestamp("finalized_at"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow().onUpdateNow(),
  },
  (t) => ({
    statusIdx: index("invoices_status_idx").on(t.status),
    datumIdx: index("invoices_datum_idx").on(t.rechnungsdatum),
  }),
);

export const invoiceItems = mysqlTable(
  "invoice_items",
  {
    id: serial("id").primaryKey(),
    invoiceId: bigint("invoice_id", { mode: "number", unsigned: true }).notNull(),
    position: int("position").notNull(),
    bezeichnung: varchar("bezeichnung", { length: 500 }).notNull(),
    beschreibung: text("beschreibung"),
    menge: decimal("menge", { precision: 10, scale: 3 }).notNull().default("1"),
    einheit: varchar("einheit", { length: 30 }).notNull().default("Stück"),
    einzelpreis: decimal("einzelpreis", { precision: 12, scale: 2 }).notNull(),
    ustSatz: int("ust_satz").notNull().default(19),
    // Rabatt je Position (ReWaWi v1.9): prozent | festwert + Wert
    rabattArt: varchar("rabatt_art", { length: 10 }),
    rabattWert: decimal("rabatt_wert", { precision: 12, scale: 2 }),
  },
  (t) => ({
    invoiceIdx: index("invoice_items_invoice_idx").on(t.invoiceId),
  }),
);

// ── Gutschriften (Storno) ───────────────────────────────────────────────────
export const creditNotes = mysqlTable(
  "credit_notes",
  {
    id: serial("id").primaryKey(),
    nummer: varchar("nummer", { length: 20 }).unique(),
    status: mysqlEnum("status", ["entwurf", "finalisiert"])
      .notNull()
      .default("entwurf"),
    invoiceId: bigint("invoice_id", { mode: "number", unsigned: true }).notNull(),
    datum: date("datum", { mode: "string" }).notNull(),
    grund: text("grund"),
    bankAccountId: bigint("bank_account_id", { mode: "number", unsigned: true }),
    // Kunden-Snapshot
    kundeName: varchar("kunde_name", { length: 255 }).notNull(),
    kundeZusatz: varchar("kunde_zusatz", { length: 255 }),
    kundeStrasse: varchar("kunde_strasse", { length: 255 }).notNull(),
    kundePlz: varchar("kunde_plz", { length: 20 }).notNull(),
    kundeOrt: varchar("kunde_ort", { length: 100 }).notNull(),
    kundeLand: varchar("kunde_land", { length: 100 }).notNull().default("Deutschland"),
    firmenSnapshot: text("firmen_snapshot"),
    netto: decimal("netto", { precision: 12, scale: 2 }).notNull().default("0"),
    ust: decimal("ust", { precision: 12, scale: 2 }).notNull().default("0"),
    brutto: decimal("brutto", { precision: 12, scale: 2 }).notNull().default("0"),
    finalizedAt: timestamp("finalized_at"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow().onUpdateNow(),
  },
  (t) => ({
    invoiceIdx: index("credit_notes_invoice_idx").on(t.invoiceId),
  }),
);

export const creditNoteItems = mysqlTable(
  "credit_note_items",
  {
    id: serial("id").primaryKey(),
    creditNoteId: bigint("credit_note_id", { mode: "number", unsigned: true }).notNull(),
    position: int("position").notNull(),
    bezeichnung: varchar("bezeichnung", { length: 500 }).notNull(),
    beschreibung: text("beschreibung"),
    menge: decimal("menge", { precision: 10, scale: 3 }).notNull().default("1"),
    einheit: varchar("einheit", { length: 30 }).notNull().default("Stück"),
    einzelpreis: decimal("einzelpreis", { precision: 12, scale: 2 }).notNull(),
    ustSatz: int("ust_satz").notNull().default(19),
  },
  (t) => ({
    creditIdx: index("credit_note_items_credit_idx").on(t.creditNoteId),
  }),
);

// ── Types ───────────────────────────────────────────────────────────────────
export type CompanySettings = typeof companySettings.$inferSelect;
export type BankAccount = typeof bankAccounts.$inferSelect;
export type Customer = typeof customers.$inferSelect;
// PraxisWerk: Kunde = Patient (vereinigtes Modell)
export type Patient = Customer;
export type Product = typeof products.$inferSelect;
export type Invoice = typeof invoices.$inferSelect;
export type InvoiceItem = typeof invoiceItems.$inferSelect;
export type CreditNote = typeof creditNotes.$inferSelect;
export type CreditNoteItem = typeof creditNoteItems.$inferSelect;

// ── Lieferanten ─────────────────────────────────────────────────────────────
export const suppliers = mysqlTable(
  "suppliers",
  {
    id: serial("id").primaryKey(),
    name: varchar("name", { length: 255 }).notNull(),
    zusatz: varchar("zusatz", { length: 255 }),
    strasse: varchar("strasse", { length: 255 }).notNull(),
    plz: varchar("plz", { length: 20 }).notNull(),
    ort: varchar("ort", { length: 100 }).notNull(),
    land: varchar("land", { length: 100 }).notNull().default("Deutschland"),
    email: varchar("email", { length: 320 }),
    telefon: varchar("telefon", { length: 50 }),
    ustIdNr: varchar("ust_id_nr", { length: 50 }),
    notizen: text("notizen"),
    archiviert: boolean("archiviert").notNull().default(false),
    // Regelwerk (ReWaWi v1.6): Standard-Kategorie -> Konto/USt-Vorschlag im Post Manager
    kategorieId: bigint("kategorie_id", { mode: "number", unsigned: true }).references(
      () => kategorien.id,
      { onDelete: "set null" },
    ),
    // Agent-Pseudonym (1.15.0): „L-0001" — Bank-Gegenstellen-Auflösung
    synonym: varchar("synonym", { length: 20 }),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => ({
    nameIdx: index("suppliers_name_idx").on(t.name),
  }),
);

// ── Bestellungen (Einkauf) ──────────────────────────────────────────────────
export const purchaseOrders = mysqlTable(
  "purchase_orders",
  {
    id: serial("id").primaryKey(),
    nummer: varchar("nummer", { length: 20 }).unique(),
    status: mysqlEnum("status", [
      "entwurf",
      "bestellt",
      "teilgeliefert",
      "geliefert",
      "storniert",
    ])
      .notNull()
      .default("entwurf"),
    supplierId: bigint("supplier_id", { mode: "number", unsigned: true }).notNull(),
    bestelldatum: date("bestelldatum", { mode: "string" }).notNull(),
    lieferdatum: date("lieferdatum", { mode: "string" }),
    // Lieferanten-Snapshot
    lieferantName: varchar("lieferant_name", { length: 255 }).notNull(),
    lieferantZusatz: varchar("lieferant_zusatz", { length: 255 }),
    lieferantStrasse: varchar("lieferant_strasse", { length: 255 }).notNull(),
    lieferantPlz: varchar("lieferant_plz", { length: 20 }).notNull(),
    lieferantOrt: varchar("lieferant_ort", { length: 100 }).notNull(),
    lieferantLand: varchar("lieferant_land", { length: 100 })
      .notNull()
      .default("Deutschland"),
    firmenSnapshot: text("firmen_snapshot"),
    pdfNotiz: text("pdf_notiz"),
    bemerkung: text("bemerkung"),
    netto: decimal("netto", { precision: 12, scale: 2 }).notNull().default("0"),
    ust: decimal("ust", { precision: 12, scale: 2 }).notNull().default("0"),
    brutto: decimal("brutto", { precision: 12, scale: 2 }).notNull().default("0"),
    bestelltAt: timestamp("bestellt_at"),
    geliefertAm: date("geliefert_am", { mode: "string" }),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow().onUpdateNow(),
  },
  (t) => ({
    statusIdx: index("po_status_idx").on(t.status),
    supplierIdx: index("po_supplier_idx").on(t.supplierId),
  }),
);

export const purchaseOrderItems = mysqlTable(
  "purchase_order_items",
  {
    id: serial("id").primaryKey(),
    purchaseOrderId: bigint("purchase_order_id", {
      mode: "number",
      unsigned: true,
    }).notNull(),
    position: int("position").notNull(),
    bezeichnung: varchar("bezeichnung", { length: 500 }).notNull(),
    beschreibung: text("beschreibung"),
    menge: decimal("menge", { precision: 10, scale: 3 }).notNull().default("1"),
    einheit: varchar("einheit", { length: 30 }).notNull().default("Stück"),
    einzelpreis: decimal("einzelpreis", { precision: 12, scale: 2 }).notNull(),
    ustSatz: int("ust_satz").notNull().default(19),
  },
  (t) => ({
    poIdx: index("po_items_po_idx").on(t.purchaseOrderId),
  }),
);

// ── Lieferscheine (Verkauf, ohne Preise) ────────────────────────────────────
export const deliveryNotes = mysqlTable(
  "delivery_notes",
  {
    id: serial("id").primaryKey(),
    nummer: varchar("nummer", { length: 20 }).unique(),
    status: mysqlEnum("status", ["entwurf", "finalisiert", "storniert"])
      .notNull()
      .default("entwurf"),
    customerId: bigint("customer_id", { mode: "number", unsigned: true }).notNull(),
    invoiceId: bigint("invoice_id", { mode: "number", unsigned: true }),
    datum: date("datum", { mode: "string" }).notNull(),
    // Kunden-Snapshot
    kundeName: varchar("kunde_name", { length: 255 }).notNull(),
    kundeZusatz: varchar("kunde_zusatz", { length: 255 }),
    kundeStrasse: varchar("kunde_strasse", { length: 255 }).notNull(),
    kundePlz: varchar("kunde_plz", { length: 20 }).notNull(),
    kundeOrt: varchar("kunde_ort", { length: 100 }).notNull(),
    kundeLand: varchar("kunde_land", { length: 100 }).notNull().default("Deutschland"),
    firmenSnapshot: text("firmen_snapshot"),
    pdfNotiz: text("pdf_notiz"),
    bemerkung: text("bemerkung"),
    finalizedAt: timestamp("finalized_at"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow().onUpdateNow(),
  },
  (t) => ({
    customerIdx: index("dn_customer_idx").on(t.customerId),
    invoiceIdx: index("dn_invoice_idx").on(t.invoiceId),
  }),
);

export const deliveryNoteItems = mysqlTable(
  "delivery_note_items",
  {
    id: serial("id").primaryKey(),
    deliveryNoteId: bigint("delivery_note_id", {
      mode: "number",
      unsigned: true,
    }).notNull(),
    position: int("position").notNull(),
    bezeichnung: varchar("bezeichnung", { length: 500 }).notNull(),
    beschreibung: text("beschreibung"),
    menge: decimal("menge", { precision: 10, scale: 3 }).notNull().default("1"),
    einheit: varchar("einheit", { length: 30 }).notNull().default("Stück"),
  },
  (t) => ({
    dnIdx: index("dn_items_dn_idx").on(t.deliveryNoteId),
  }),
);

export type Supplier = typeof suppliers.$inferSelect;
export type PurchaseOrder = typeof purchaseOrders.$inferSelect;
export type PurchaseOrderItem = typeof purchaseOrderItems.$inferSelect;
export type DeliveryNote = typeof deliveryNotes.$inferSelect;
export type DeliveryNoteItem = typeof deliveryNoteItems.$inferSelect;

export const users = mysqlTable("users", {
  id: serial("id").primaryKey(),
  unionId: varchar("unionId", { length: 255 }).notNull().unique(),
  username: varchar("username", { length: 100 }).unique(),
  passwordHash: varchar("passwordHash", { length: 255 }),
  name: varchar("name", { length: 255 }),
  email: varchar("email", { length: 320 }),
  avatar: text("avatar"),
  role: mysqlEnum("role", ["user", "admin"]).default("user").notNull(),
  // Farbe des Therapeuten im Kalender (z. B. "#0F766E")
  kalenderFarbe: varchar("kalenderFarbe", { length: 20 }),
  // Rechte-Gruppe (Med./Kaufm. Personal oder eigene Gruppe); admin braucht keine
  gruppeId: bigint("gruppe_id", { mode: "number", unsigned: true }),
  // Mail-Postfächer (1.15.0): JSON [kontoId,…] — null = alle Konten sichtbar
  mailKontoIds: text("mail_konto_ids"),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
  updatedAt: timestamp("updatedAt")
    .defaultNow()
    .notNull()
    .$onUpdate(() => new Date()),
  lastSignInAt: timestamp("lastSignInAt").defaultNow().notNull(),
});

export type User = typeof users.$inferSelect;
export type InsertUser = typeof users.$inferInsert;

// ── Rechte-Gruppen (PraxiOS Rollen-System) ──────────────────────────────────
export const gruppen = mysqlTable("gruppen", {
  id: serial("id").primaryKey(),
  name: varchar("name", { length: 100 }).notNull(),
  rechte: text("rechte").notNull(), // JSON: Recht[] (s. contracts/constants RECHTE)
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

// ── Mahnwesen (Zahlungserinnerungen/Mahnungen zu Rechnungen) ────────────────
export const reminders = mysqlTable(
  "reminders",
  {
    id: serial("id").primaryKey(),
    invoiceId: bigint("invoice_id", { mode: "number", unsigned: true }).notNull(),
    stufe: int("stufe").notNull(), // 1 = Zahlungserinnerung, 2 = 1. Mahnung, 3 = 2. Mahnung
    datum: date("datum", { mode: "string" }).notNull(),
    zahlungsfrist: date("zahlungsfrist", { mode: "string" }).notNull(),
    offenBetrag: decimal("offen_betrag", { precision: 12, scale: 2 }).notNull(),
    bemerkung: text("bemerkung"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => ({
    reIdx: index("reminders_invoice_idx").on(t.invoiceId),
  }),
);

// ── Angebote ────────────────────────────────────────────────────────────────
export const offers = mysqlTable(
  "offers",
  {
    id: serial("id").primaryKey(),
    nummer: varchar("nummer", { length: 20 }).unique(),
    status: mysqlEnum("status", ["entwurf", "offen", "bestaetigt", "abgelehnt", "umgewandelt", "storniert"])
      .notNull()
      .default("entwurf"),
    customerId: bigint("customer_id", { mode: "number", unsigned: true }).notNull(),
    datum: date("datum", { mode: "string" }).notNull(),
    gueltigBis: date("gueltig_bis", { mode: "string" }),
    kundeName: varchar("kunde_name", { length: 255 }).notNull(),
    kundeZusatz: varchar("kunde_zusatz", { length: 255 }),
    kundeStrasse: varchar("kunde_strasse", { length: 255 }).notNull(),
    kundePlz: varchar("kunde_plz", { length: 20 }).notNull(),
    kundeOrt: varchar("kunde_ort", { length: 100 }).notNull(),
    kundeLand: varchar("kunde_land", { length: 100 }).notNull().default("Deutschland"),
    firmenSnapshot: text("firmen_snapshot"),
    netto: decimal("netto", { precision: 12, scale: 2 }).notNull().default("0"),
    ust: decimal("ust", { precision: 12, scale: 2 }).notNull().default("0"),
    brutto: decimal("brutto", { precision: 12, scale: 2 }).notNull().default("0"),
    pdfNotiz: text("pdf_notiz"),
    bemerkung: text("bemerkung"),
    convertedInvoiceId: bigint("converted_invoice_id", { mode: "number", unsigned: true }),
    finalizedAt: timestamp("finalized_at"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow().onUpdateNow(),
  },
  (t) => ({
    statusIdx: index("offers_status_idx").on(t.status),
  }),
);

export const offerItems = mysqlTable(
  "offer_items",
  {
    id: serial("id").primaryKey(),
    offerId: bigint("offer_id", { mode: "number", unsigned: true }).notNull(),
    position: int("position").notNull(),
    bezeichnung: varchar("bezeichnung", { length: 255 }).notNull(),
    beschreibung: text("beschreibung"),
    menge: decimal("menge", { precision: 12, scale: 3 }).notNull(),
    einheit: varchar("einheit", { length: 30 }).notNull().default("Stück"),
    einzelpreis: decimal("einzelpreis", { precision: 12, scale: 2 }).notNull(),
    ustSatz: int("ust_satz").notNull().default(19),
  },
  (t) => ({
    angebotIdx: index("offer_items_offer_idx").on(t.offerId),
  }),
);

export type Reminder = typeof reminders.$inferSelect;
export type Offer = typeof offers.$inferSelect;
export type OfferItem = typeof offerItems.$inferSelect;

// ── Dr.ReWaWi: Abgerechnete Therapiewochen (Duplikatsschutz) ───────────────────
// Pro Patient (customerId) und Kalenderwoche max. eine Rechnung —
// gilt auch für Entwürfe, damit ein erneuter Import nicht doppelt anlegt.
export const invoiceTherapieWochen = mysqlTable(
  "invoice_therapie_wochen",
  {
    id: serial("id").primaryKey(),
    invoiceId: bigint("invoice_id", { mode: "number", unsigned: true }).notNull(),
    customerId: bigint("customer_id", { mode: "number", unsigned: true }).notNull(),
    jahr: int("jahr").notNull(),
    kw: int("kw").notNull(),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("therapie_woche_eindeutig").on(t.customerId, t.jahr, t.kw),
    index("therapie_woche_invoice_idx").on(t.invoiceId),
  ],
);

// ── Dr.ReWaWi: Protokoll der Therapieplan-Importe (Audit + Report-Nachdownload) ─
export const therapyImports = mysqlTable("therapy_imports", {
  id: serial("id").primaryKey(),
  dateiname: varchar("dateiname", { length: 255 }).notNull(),
  jahr: int("jahr").notNull(),
  sheets: text("sheets").notNull(), // JSON: string[]
  ergebnis: text("ergebnis").notNull(), // JSON: ImportErgebnis (s. contracts/therapy.ts)
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

export type InvoiceTherapieWoche = typeof invoiceTherapieWochen.$inferSelect;
export type TherapyImport = typeof therapyImports.$inferSelect;

// ── PraxisWerk: Patientenakte (aus PraxisAkte; patientId = customers.id) ────
export const patientContacts = mysqlTable("patient_contacts", {
  id: serial("id").primaryKey(),
  patientId: bigint("patient_id", { mode: "number", unsigned: true })
    .notNull()
    .references(() => customers.id, { onDelete: "cascade" }),
  name: varchar("name", { length: 255 }).notNull(),
  verhaeltnis: varchar("verhaeltnis", { length: 100 }),
  telefon: varchar("telefon", { length: 50 }),
  email: varchar("email", { length: 320 }),
  adresse: varchar("adresse", { length: 500 }),
  istRechnungsempfaenger: boolean("ist_rechnungsempfaenger").notNull().default(false),
  notiz: varchar("notiz", { length: 500 }),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

export const therapyPlans = mysqlTable(
  "therapy_plans",
  {
    id: serial("id").primaryKey(),
    patientId: bigint("patient_id", { mode: "number", unsigned: true })
      .notNull()
      .references(() => customers.id, { onDelete: "cascade" }),
    titel: varchar("titel", { length: 255 }),
    vonDatum: date("von_datum", { mode: "string" }).notNull(),
    bisDatum: date("bis_datum", { mode: "string" }).notNull(),
    diagnoseZiele: text("diagnose_ziele"),
    status: mysqlEnum("status", ["geplant", "aktiv", "dokumentiert", "abgerechnet"])
      .notNull()
      .default("geplant"),
    rechnungsempfaengerAbweichend: boolean("rechnungsempfaenger_abweichend")
      .notNull()
      .default(false),
    abweichenderEmpfaenger: text("abweichender_empfaenger"),
    notizen: text("notizen"),
    // Papierkorb: Soft-Delete (48 h Wiederherstellung), abgerechnet nie löschbar
    geloeschtAm: timestamp("geloescht_am"),
    createdBy: bigint("created_by", { mode: "number", unsigned: true }).references(
      () => users.id,
      { onDelete: "set null" },
    ),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow().onUpdateNow(),
  },
  (t) => [
    index("therapy_plans_patient_idx").on(t.patientId),
    index("therapy_plans_status_idx").on(t.status),
  ],
);

export const planEntries = mysqlTable(
  "plan_entries",
  {
    id: serial("id").primaryKey(),
    planId: bigint("plan_id", { mode: "number", unsigned: true })
      .notNull()
      .references(() => therapyPlans.id, { onDelete: "cascade" }),
    datum: date("datum", { mode: "string" }).notNull(),
    zeitVon: varchar("zeit_von", { length: 5 }),
    zeitBis: varchar("zeit_bis", { length: 5 }),
    leistungId: bigint("leistung_id", { mode: "number", unsigned: true }).references(
      () => products.id,
      { onDelete: "set null" },
    ),
    leistungText: varchar("leistung_text", { length: 255 }),
    menge: decimal("menge", { precision: 6, scale: 1 }).notNull().default("1"),
    therapeutId: bigint("therapeut_id", { mode: "number", unsigned: true }).references(
      () => users.id,
      { onDelete: "set null" },
    ),
    raum: varchar("raum", { length: 100 }),
    // Manuelle Reihenfolge innerhalb des Tages (hoch/runter); 0 = noch nicht sortiert
    reihenfolge: int("reihenfolge").notNull().default(0),
    status: mysqlEnum("status", ["geplant", "stattgefunden", "abgesagt", "ausgefallen"])
      .notNull()
      .default("geplant"),
    bemerkung: varchar("bemerkung", { length: 500 }),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow().onUpdateNow(),
  },
  (t) => [
    index("plan_entries_datum_idx").on(t.datum),
    index("plan_entries_plan_idx").on(t.planId),
  ],
);

export const documents = mysqlTable(
  "documents",
  {
    id: serial("id").primaryKey(),
    // NULL bei praxisweiten Dokumenten ohne Patientenbezug (z. B.
    // Praxisbedarf-Bestellungen, 1.12.0).
    patientId: bigint("patient_id", { mode: "number", unsigned: true }).references(
      () => customers.id,
      { onDelete: "cascade" },
    ),
    planId: bigint("plan_id", { mode: "number", unsigned: true }).references(
      () => therapyPlans.id,
      { onDelete: "set null" },
    ),
    kategorie: mysqlEnum("kategorie", [
      "befund",
      "arztbrief",
      "rezept",
      "einverstaendnis",
      "anamnesebogen",
      "sonstiges",
    ])
      .notNull()
      .default("sonstiges"),
    dateiname: varchar("dateiname", { length: 255 }).notNull(),
    dateipfad: varchar("dateipfad", { length: 500 }).notNull(),
    mimeType: varchar("mime_type", { length: 100 }),
    groesse: int("groesse", { unsigned: true }),
    notiz: varchar("notiz", { length: 500 }),
    // Agenten-Upload (1.18.0): fachliches Datum + Herkunft + Text-Extraktion
    dokumentdatum: date("dokumentdatum", { mode: "string" }),
    quelle: varchar("quelle", { length: 20 }), // agent / mensch / portal (null = mensch)
    ocrText: mediumtext("ocr_text"),
    ocrStatus: varchar("ocr_status", { length: 10 }), // text / ocr / keiner
    uploadedBy: bigint("uploaded_by", { mode: "number", unsigned: true }).references(
      () => users.id,
      { onDelete: "set null" },
    ),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => [index("documents_patient_idx").on(t.patientId)],
);

export const timelineEvents = mysqlTable(
  "timeline_events",
  {
    id: serial("id").primaryKey(),
    patientId: bigint("patient_id", { mode: "number", unsigned: true })
      .notNull()
      .references(() => customers.id, { onDelete: "cascade" }),
    typ: mysqlEnum("typ", ["plan", "termin", "dokument", "notiz", "status"]).notNull(),
    titel: varchar("titel", { length: 255 }).notNull(),
    beschreibung: text("beschreibung"),
    datum: date("datum", { mode: "string" }).notNull(),
    createdBy: bigint("created_by", { mode: "number", unsigned: true }).references(
      () => users.id,
      { onDelete: "set null" },
    ),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => [index("timeline_patient_datum_idx").on(t.patientId, t.datum)],
);

export const loeschprotokoll = mysqlTable("loeschprotokoll", {
  id: serial("id").primaryKey(),
  patientenNr: varchar("patienten_nr", { length: 50 }),
  patientKuerzel: varchar("patient_kuerzel", { length: 20 }),
  umfang: varchar("umfang", { length: 255 }),
  grund: varchar("grund", { length: 500 }),
  geloeschtVon: varchar("geloescht_von", { length: 255 }),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

export type PatientContact = typeof patientContacts.$inferSelect;
export type TherapyPlan = typeof therapyPlans.$inferSelect;
export type PlanEntry = typeof planEntries.$inferSelect;
export type Dokument = typeof documents.$inferSelect;
export type TimelineEvent = typeof timelineEvents.$inferSelect;
export type LoeschprotokollEintrag = typeof loeschprotokoll.$inferSelect;

// ── PraxiOS: Anamnesebögen (Fragebogen-Creator + Magic-Links) ───────────────
// Wiederverwendbarer Block-Katalog (Blocksystem)
export const anamnesisBlocks = mysqlTable("anamnesis_blocks", {
  id: serial("id").primaryKey(),
  // typ: checkboxen | textfeld | textfeld_schreibfeld | skala_1_10 | haeufigkeit
  typ: varchar("typ", { length: 30 }).notNull(),
  titel: varchar("titel", { length: 255 }).notNull(),
  config: text("config").notNull(), // JSON, je nach typ (s. contracts/anamnese.ts)
  createdBy: bigint("created_by", { mode: "number", unsigned: true }).references(
    () => users.id,
    { onDelete: "set null" },
  ),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

// Bögen = Kopfbogen (Pflicht-Stammdaten, fix) + geordnete Blockliste (JSON)
export const anamnesisForms = mysqlTable("anamnesis_forms", {
  id: serial("id").primaryKey(),
  titel: varchar("titel", { length: 255 }).notNull(),
  beschreibung: text("beschreibung"),
  schemaJson: text("schema_json").notNull(), // JSON: FormBlock[] (s. contracts)
  aktiv: boolean("aktiv").notNull().default(true),
  createdBy: bigint("created_by", { mode: "number", unsigned: true }).references(
    () => users.id,
    { onDelete: "set null" },
  ),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow().onUpdateNow(),
});

export const anamnesisLinks = mysqlTable(
  "anamnesis_links",
  {
    id: serial("id").primaryKey(),
    formId: bigint("form_id", { mode: "number", unsigned: true })
      .notNull()
      .references(() => anamnesisForms.id, { onDelete: "cascade" }),
    // Optionaler vorbestimmter Patient (Vorausfüllung + Update statt Neuanlage)
    patientId: bigint("patient_id", { mode: "number", unsigned: true }).references(
      () => customers.id,
      { onDelete: "set null" },
    ),
    token: varchar("token", { length: 64 }).notNull(),
    notiz: varchar("notiz", { length: 255 }), // z. B. „für Frau M. (WhatsApp)"
    status: mysqlEnum("status", ["offen", "eingereicht", "abgelaufen"])
      .notNull()
      .default("offen"),
    laeuftAbAm: timestamp("laeuft_ab_am").notNull(),
    eingereichtAm: timestamp("eingereicht_am"),
    createdBy: bigint("created_by", { mode: "number", unsigned: true }).references(
      () => users.id,
      { onDelete: "set null" },
    ),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("anamnesis_links_token_unique").on(t.token),
    index("anamnesis_links_form_idx").on(t.formId),
  ],
);

export const anamnesisSubmissions = mysqlTable(
  "anamnesis_submissions",
  {
    id: serial("id").primaryKey(),
    linkId: bigint("link_id", { mode: "number", unsigned: true })
      .notNull()
      .references(() => anamnesisLinks.id, { onDelete: "cascade" }),
    formId: bigint("form_id", { mode: "number", unsigned: true })
      .notNull()
      .references(() => anamnesisForms.id, { onDelete: "cascade" }),
    patientId: bigint("patient_id", { mode: "number", unsigned: true })
      .notNull()
      .references(() => customers.id, { onDelete: "cascade" }),
    sprache: varchar("sprache", { length: 8 }).notNull().default("de"),
    daten: text("daten").notNull(), // JSON: Kopfbogen + Antworten (Original, Patientensprache)
    datenDe: text("daten_de"), // JSON: deutsche Rückübersetzung (bei sprache != de)
    unterschriftName: varchar("unterschrift_name", { length: 255 }).notNull(),
    datenschutzZugestimmt: boolean("datenschutz_zugestimmt").notNull().default(false),
    documentId: bigint("document_id", { mode: "number", unsigned: true }).references(
      () => documents.id,
      { onDelete: "set null" },
    ),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => [index("anamnesis_sub_patient_idx").on(t.patientId)],
);

// Übersetzungs-Cache (LibreTranslate, persistent)
export const translationCache = mysqlTable("translation_cache", {
  hash: varchar("hash", { length: 32 }).primaryKey(),
  quelle: text("quelle").notNull(),
  zielSprache: varchar("ziel_sprache", { length: 8 }).notNull(),
  ziel: text("ziel").notNull(),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

// Gesendete Terminerinnerungen (Duplikatsschutz je Eintrag)
export const terminErinnerungen = mysqlTable("termin_erinnerungen", {
  id: serial("id").primaryKey(),
  entryId: bigint("entry_id", { mode: "number", unsigned: true }).notNull(),
  gesendetAn: varchar("gesendet_an", { length: 320 }).notNull(),
  gesendetAm: timestamp("gesendet_am").notNull().defaultNow(),
});

export type AnamnesisBlock = typeof anamnesisBlocks.$inferSelect;
export type AnamnesisForm = typeof anamnesisForms.$inferSelect;
export type AnamnesisLink = typeof anamnesisLinks.$inferSelect;
export type AnamnesisSubmission = typeof anamnesisSubmissions.$inferSelect;
// ── WAWIPROS 1.0-Port: E-Mail-Protokoll, E-Rechnung-Empfang, Lager, Serien ──
export const mailLog = mysqlTable("mail_log", {
  id: serial("id").primaryKey(),
  belegArt: varchar("beleg_art", { length: 30 }).notNull(),
  belegId: bigint("beleg_id", { mode: "number", unsigned: true }).notNull(),
  empfaenger: varchar("empfaenger", { length: 320 }).notNull(),
  betreff: varchar("betreff", { length: 500 }).notNull(),
  erfolg: boolean("erfolg").notNull(),
  fehler: text("fehler"),
  gesendetAm: timestamp("gesendet_am").notNull().defaultNow(),
});

export const incomingInvoices = mysqlTable(
  "incoming_invoices",
  {
    id: serial("id").primaryKey(),
    lieferantName: varchar("lieferant_name", { length: 255 }).notNull(),
    lieferantKennung: varchar("lieferant_kennung", { length: 255 }),
    nummer: varchar("nummer", { length: 100 }).notNull(),
    rechnungsdatum: date("rechnungsdatum", { mode: "string" }).notNull(),
    faelligkeitsdatum: date("faelligkeitsdatum", { mode: "string" }),
    netto: decimal("netto", { precision: 12, scale: 2 }).notNull(),
    ust: decimal("ust", { precision: 12, scale: 2 }).notNull(),
    brutto: decimal("brutto", { precision: 12, scale: 2 }).notNull(),
    waehrung: varchar("waehrung", { length: 10 }).notNull().default("EUR"),
    typ: varchar("typ", { length: 20 }).notNull().default("rechnung"), // rechnung / gutschrift
    betragBank: decimal("betrag_bank", { precision: 12, scale: 2 }), // EUR-Ist bei Fremdwährung
    // Teilzahlung: Summe der zugebuchten Zahlungen; bezahltAm gilt nur,
    // wenn bezahltBetrag >= brutto
    bezahltBetrag: decimal("bezahlt_betrag", { precision: 12, scale: 2 }).notNull().default("0"),
    // Beleg-Freigabe light: neu → geprueft → freigegeben
    freigabe: varchar("freigabe", { length: 20 }).notNull().default("neu"),
    freigegebenAm: timestamp("freigegeben_am"),
    freigegebenVon: varchar("freigegeben_von", { length: 100 }),
    // Kontierung (DATEV Eingangsseite): Aufwandskonto + Gegenkonto (Kreditor)
    konto: varchar("konto", { length: 10 }),
    gegenkonto: varchar("gegenkonto", { length: 10 }),
    bezahltAm: date("bezahlt_am", { mode: "string" }),
    positionenJson: text("positionen_json"),
    originalXml: text("original_xml"),
    bemerkung: text("bemerkung"),
    // Mail→Beleg (1.15.0): Kategorie + Beleg-Datei direkt an der Eingangsrechnung
    kategorieId: bigint("kategorie_id", { mode: "number", unsigned: true }),
    belegBase64: text("beleg_base64"), // Beleg-Datei (PDF/JPG) als base64 — GoBD-Archiv in der DB
    belegMime: varchar("beleg_mime", { length: 60 }),
    // Persistenter OCR-Text (ReWaWi v1.20.2, PaWaWi-Modell documents.ocr_*):
    // einmal extrahiert, dauerhaft suchbar — kein Re-OCR pro Anfrage
    ocrText: text("ocr_text"),
    ocrStatus: varchar("ocr_status", { length: 10 }), // text / ocr / keiner
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => [uniqueIndex("incoming_eindeutig").on(t.lieferantName, t.nummer, t.typ)],
);

// ── Klärungen am Beleg (Kanzlei-Arbeitsplatz): Rückfrage der Kanzlei,
// Antwort des Mandanten, Status offen → beantwortet → geklaert
export const belegKlaerungen = mysqlTable("beleg_klaerungen", {
  id: serial("id").primaryKey(),
  incomingInvoiceId: bigint("incoming_invoice_id", { mode: "number", unsigned: true }).notNull()
    .references(() => incomingInvoices.id, { onDelete: "cascade" }),
  frage: text("frage").notNull(),
  antwort: text("antwort"),
  status: varchar("status", { length: 20 }).notNull().default("offen"),
  frageVon: varchar("frage_von", { length: 100 }).notNull(),
  antwortVon: varchar("antwort_von", { length: 100 }),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow().onUpdateNow(),
});

// ── Kanzlei-Zugriffsprotokoll (GoBD): jeder lesende Zugriff der Rolle kanzlei ─
export const kanzleiLog = mysqlTable("kanzlei_log", {
  id: serial("id").primaryKey(),
  userId: bigint("user_id", { mode: "number", unsigned: true }).references(() => users.id, { onDelete: "set null" }),
  benutzername: varchar("benutzername", { length: 100 }),
  pfad: varchar("pfad", { length: 255 }).notNull(),
  erstelltAm: timestamp("erstellt_am").notNull().defaultNow(),
});

export const lagerBewegungen = mysqlTable("lager_bewegungen", {
  id: serial("id").primaryKey(),
  productId: bigint("product_id", { mode: "number", unsigned: true })
    .notNull()
    .references(() => products.id, { onDelete: "cascade" }),
  typ: mysqlEnum("typ", ["zugang", "abgang", "korrektur", "inventur"]).notNull(),
  menge: decimal("menge", { precision: 12, scale: 2 }).notNull(),
  datum: date("datum", { mode: "string" }).notNull(),
  bemerkung: varchar("bemerkung", { length: 500 }),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

export const invoiceSeries = mysqlTable("invoice_series", {
  id: serial("id").primaryKey(),
  customerId: bigint("customer_id", { mode: "number", unsigned: true })
    .notNull()
    .references(() => customers.id, { onDelete: "cascade" }),
  titel: varchar("titel", { length: 255 }).notNull(),
  intervallTage: int("intervall_tage").notNull().default(30),
  naechsteFaellig: date("naechste_faellig", { mode: "string" }).notNull(),
  itemsJson: text("items_json").notNull(),
  bemerkung: text("bemerkung"),
  aktiv: boolean("aktiv").notNull().default(true),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

export type MailLog = typeof mailLog.$inferSelect;
export type IncomingInvoice = typeof incomingInvoices.$inferSelect;
export type LagerBewegung = typeof lagerBewegungen.$inferSelect;
export type InvoiceSeries = typeof invoiceSeries.$inferSelect;

export type Kollege = typeof kollegen.$inferSelect;
export type AktenExport = typeof aktenExporte.$inferSelect;
export type Gruppe = typeof gruppen.$inferSelect;

// ── Kontenrahmen SKR03/SKR04 (Basisdaten MIT-lizenziert, seed via skr-data) ──
export const kontenrahmen = mysqlTable(
  "kontenrahmen",
  {
    id: serial("id").primaryKey(),
    rahmen: mysqlEnum("rahmen", ["SKR03", "SKR04"]).notNull(),
    konto: varchar("konto", { length: 10 }).notNull(),
    bezeichnung: varchar("bezeichnung", { length: 255 }).notNull(),
    klasse: int("klasse").notNull(),
    gruppe: varchar("gruppe", { length: 120 }),
  },
  (t) => [uniqueIndex("kontenrahmen_eindeutig").on(t.rahmen, t.konto)],
);

// ── Kategorien: Schnellauswahl mit Konto-Mapping für den Post Manager ───────
export const kategorien = mysqlTable("kategorien", {
  id: serial("id").primaryKey(),
  name: varchar("name", { length: 100 }).notNull(),
  typ: varchar("typ", { length: 10 }).notNull().default("ausgabe"),
  konto: varchar("konto", { length: 10 }),
  ustSatz: int("ust_satz").notNull().default(19),
  sortierung: int("sortierung").notNull().default(0),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

// ── E-Mail-Konten (IMAP-Eingang, v1.3-Geplant; Passwort verschlüsselt) ──────
export const emailKonten = mysqlTable("email_konten", {
  id: serial("id").primaryKey(),
  name: varchar("name", { length: 100 }).notNull(),
  host: varchar("host", { length: 255 }).notNull(),
  port: int("port").notNull().default(993),
  tls: boolean("tls").notNull().default(true),
  benutzer: varchar("benutzer", { length: 255 }).notNull(),
  passwortEnc: varchar("passwort_enc", { length: 500 }).notNull(),
  ordner: varchar("ordner", { length: 100 }).notNull().default("INBOX"),
  ordnerListe: text("ordner_liste"), // JSON: entdeckte Fächer (auto beim ersten Sync)
  uidvaliditaet: text("uidvaliditaet"), // JSON {ordner: uidValidity} — bei Server-Wechsel Cache-Invalidierung (ReWaWi v1.20.4, #98)
  smtpHost: varchar("smtp_host", { length: 255 }),
  smtpPort: int("smtp_port"),
  smtpBenutzer: varchar("smtp_benutzer", { length: 255 }),
  smtpPasswortEnc: varchar("smtp_passwort_enc", { length: 500 }),
  smtpAbsender: varchar("smtp_absender", { length: 255 }),
  route: mysqlEnum("route", ["rechnung", "sonstiges"]).notNull().default("rechnung"),
  // Pro-Konto-Signaturen (1.20.0, Sync ReWaWi): schlagen die globale Signatur
  signaturNeu: text("signatur_neu"),
  signaturAntwort: text("signatur_antwort"),
  // Signatur-Steuerung (ReWaWi v1.22.0): pro Konto an/aus + Platzierung unten/über Zitat
  signaturAktiv: boolean("signatur_aktiv").notNull().default(true),
  signaturPosition: varchar("signatur_position", { length: 10 }).notNull().default("unten"),
  // Abwesenheitsnotiz (1.20.0): serverseitig, Frequenz-Limit 1×/4 Tage je Absender
  abwesenheitAktiv: boolean("abwesenheit_aktiv").notNull().default(false),
  abwesenheitVon: varchar("abwesenheit_von", { length: 10 }),
  abwesenheitBis: varchar("abwesenheit_bis", { length: 10 }),
  abwesenheitText: text("abwesenheit_text"),
  abwesenheitNurKontakte: boolean("abwesenheit_nur_kontakte").notNull().default(false),
  intervallMinuten: int("intervall_minuten").notNull().default(10),
  aktiv: boolean("aktiv").notNull().default(true),
  letzterAbruf: timestamp("letzter_abruf"),
  letzterFehler: varchar("letzter_fehler", { length: 500 }),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

// ── Mail-Postfach: empfangene Mails (IMAP-Abruf legt sie hier ab) ──────────
export const mailMails = mysqlTable(
  "mail_mails",
  {
    id: serial("id").primaryKey(),
    kontoId: bigint("konto_id", { mode: "number", unsigned: true })
      .notNull()
      .references(() => emailKonten.id, { onDelete: "cascade" }),
    ordner: varchar("ordner", { length: 100 }).notNull().default("INBOX"),
    uid: bigint("uid", { mode: "number", unsigned: true }).notNull(),
    messageId: varchar("message_id", { length: 255 }),
    betreff: varchar("betreff", { length: 500 }),
    absenderName: varchar("absender_name", { length: 255 }),
    absenderAdresse: varchar("absender_adresse", { length: 320 }),
    empfaenger: text("empfaenger"),
    datum: timestamp("datum"),
    textPlain: text("text_plain"),
    textHtml: text("text_html"),
    anhaenge: text("anhaenge"), // JSON: [{name, mime, groesse, postEingangId?}]
    gelesen: boolean("gelesen").notNull().default(false),
    markiert: boolean("markiert").notNull().default(false),
    // Papierkorb (ReWaWi v1.21.7): weiches Löschen — gesetzt = im Papierkorb, NULL = aktiv
    geloeschtAm: timestamp("geloescht_am"),
    // Übersetzung (ReWaWi v1.22.1): gecachte deutsche Übersetzung des Mailtexts
    uebersetzungDeutsch: text("uebersetzung_deutsch"),
    uebersetzungAm: timestamp("uebersetzung_am"),
    // ReWaWi #213: Fehler der IMAP-Gesendet-Ablage (sichtbar in der Mail-Ansicht, nie still)
    ablageFehler: text("ablage_fehler"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("mail_eindeutig").on(t.kontoId, t.ordner, t.uid),
    index("mail_datum_idx").on(t.datum),
  ],
);

// ── Mail-Regeln: Auto-Routing eingehender Mails (Absender/Betreff-Muster) ──
export const mailRegeln = mysqlTable("mail_regeln", {
  id: serial("id").primaryKey(),
  pattern: varchar("pattern", { length: 500 }).notNull(),
  feld: mysqlEnum("feld", ["absender", "betreff"]).notNull().default("absender"),
  postTyp: mysqlEnum("post_typ", ["rechnung", "sonstiges"]).notNull().default("rechnung"),
  kategorieId: bigint("kategorie_id", { mode: "number", unsigned: true }),
  prio: int("prio").notNull().default(10),
  aktiv: boolean("aktiv").notNull().default(true),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

// ── Mail-Entwürfe (beim Verfassen speichern) ───────────────────────────────
export const mailEntwuerfe = mysqlTable("mail_entwuerfe", {
  id: serial("id").primaryKey(),
  empfaenger: varchar("empfaenger", { length: 500 }),
  cc: varchar("cc", { length: 500 }),
  bcc: varchar("bcc", { length: 500 }),
  kontoId: bigint("konto_id", { mode: "number", unsigned: true }),
  betreff: varchar("betreff", { length: 500 }),
  text: text("text"),
  anhaenge: mediumtext("anhaenge"), // JSON [{dateiname, base64, mime}] + Antwort-Verknüpfung
  inReplyTo: varchar("in_reply_to", { length: 500 }),
  referenzen: varchar("referenzen", { length: 1000 }),
  quelle: varchar("quelle", { length: 20 }).notNull().default("mensch"), // mensch / agent
  // Ausgang-Zwischenpforte (1.20.0): entwurf = in der Entwürfe-Liste,
  // ausgang = Versand läuft/fehlgeschlagen (gegen Doppelklick + Verlust)
  status: varchar("status", { length: 20 }).notNull().default("entwurf"),
  versandVersuchAm: timestamp("versand_versuch_am"),
  versandFehler: text("versand_fehler"),
  // Geplante Zustellung (1.20.0): Undo-Send (Sekunden) + Senden-Später (Datum/Zeit)
  geplantesSendenAm: timestamp("geplantes_senden_am"),
  versandVersuche: int("versand_versuche").notNull().default(0), // Retry-Zähler (ReWaWi v1.20.4)
  // Papierkorb (ReWaWi v1.21.7): weiches Löschen auch für Entwürfe
  geloeschtAm: timestamp("geloescht_am"),
  updatedAt: timestamp("updated_at").notNull().defaultNow().onUpdateNow(),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

// ── Textbausteine (1.20.0): Kürzel + TAB im Editor expandiert ──────────────
export const mailBausteine = mysqlTable("mail_bausteine", {
  id: serial("id").primaryKey(),
  kuerzel: varchar("kuerzel", { length: 40 }).notNull().unique(),
  titel: varchar("titel", { length: 120 }).notNull(),
  inhalt: text("inhalt").notNull(), // HTML
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

// ── Auto-Reply-Log (1.20.0): Frequenz-Limit der Abwesenheitsnotiz ──────────
export const mailAutoreplyLog = mysqlTable("mail_autoreply_log", {
  id: serial("id").primaryKey(),
  kontoId: bigint("konto_id", { mode: "number", unsigned: true }).notNull(),
  absender: varchar("absender", { length: 320 }).notNull(),
  gesendetAm: timestamp("gesendet_am").notNull().defaultNow(),
});

// ── Kontakte (Adressbuch; Quelle pro Kontakt dokumentiert — DSGVO) ────────
export const kontakte = mysqlTable(
  "kontakte",
  {
    id: serial("id").primaryKey(),
    name: varchar("name", { length: 255 }).notNull(),
    email: varchar("email", { length: 320 }).notNull(),
    telefon: varchar("telefon", { length: 60 }),
    firma: varchar("firma", { length: 255 }),
    notiz: text("notiz"),
    quelle: varchar("quelle", { length: 40 }).notNull().default("manuell"), // mail / kunde / manuell
    erstelltVon: varchar("erstellt_von", { length: 40 }).notNull().default("mensch"), // agent / mensch / system
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow().onUpdateNow(),
  },
  (t) => [uniqueIndex("kontakte_email_uniq").on(t.email)],
);

// ── Kalender-Termine (ReWaWi-Sync, Namespace kalenderTermine) ───────────────
// Einfache Termine mit ICS-Feed; Quelle u. a. Mail-iCal-Karten (quelle=mail).
// Bewusst getrennt von den Praxiswochen-Terminen (plan_entries).
export const termine = mysqlTable("termine", {
  id: serial("id").primaryKey(),
  datum: date("datum", { mode: "string" }).notNull(),
  startZeit: varchar("start_zeit", { length: 5 }), // HH:MM oder null = ganztägig
  endZeit: varchar("end_zeit", { length: 5 }),
  titel: varchar("titel", { length: 255 }).notNull(),
  beschreibung: text("beschreibung"),
  farbe: varchar("farbe", { length: 12 }),
  quelle: varchar("quelle", { length: 40 }).notNull().default("manuell"), // manuell / mail / beleg / agent
  mailId: bigint("mail_id", { mode: "number", unsigned: true }),
  kundenId: bigint("kunden_id", { mode: "number", unsigned: true }), // Kundenbezug (ReWaWi v1.17.0)
  erinnereAm: timestamp("erinnere_am"), // Erinnerung (ICS-VALARM)
  serie: varchar("serie", { length: 20 }), // woechentlich/14taegig/monatlich
  serieId: varchar("serie_id", { length: 36 }), // gemeinsame Kennung aller Vorkommen einer Serie
  erstelltVon: varchar("erstellt_von", { length: 40 }).notNull().default("mensch"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow().onUpdateNow(),
});

// ── Posteingang (Post Manager): gescannte Belege & Dokumente ────────────────
// Der Beleg (base64 in MEDIUMTEXT) liegt unveränderbar in der DB — mysqldump
// deckt ihn mit ab (GoBD).
export const postEingang = mysqlTable("post_eingang", {
  id: serial("id").primaryKey(),
  typ: mysqlEnum("typ", ["rechnung", "lieferschein", "gutschrift", "sonstiges"]).notNull().default("rechnung"),
  status: mysqlEnum("status", ["neu", "gebucht", "abgelegt"]).notNull().default("neu"),
  originalname: varchar("originalname", { length: 255 }).notNull(),
  mime: varchar("mime", { length: 100 }).notNull(),
  groesse: int("groesse").notNull(),
  dateiInhalt: mediumtext("datei_inhalt").notNull(), // base64
  absenderLieferantId: bigint("absender_lieferant_id", { mode: "number", unsigned: true }).references(
    () => suppliers.id,
    { onDelete: "set null" },
  ),
  absenderFreitext: varchar("absender_freitext", { length: 255 }),
  stichwort: varchar("stichwort", { length: 255 }),
  rechnungsnummer: varchar("rechnungsnummer", { length: 100 }),
  betrag: decimal("betrag", { precision: 12, scale: 2 }),
  ustSatz: int("ust_satz").notNull().default(19),
  rechnungsdatum: date("rechnungsdatum", { mode: "string" }),
  faelligAm: date("faellig_am", { mode: "string" }),
  wiedervorlageAm: date("wiedervorlage_am", { mode: "string" }),
  konto: varchar("konto", { length: 10 }),
  gegenkonto: varchar("gegenkonto", { length: 10 }),
  kategorieId: bigint("kategorie_id", { mode: "number", unsigned: true }).references(
    () => kategorien.id,
    { onDelete: "set null" },
  ),
  quelle: varchar("quelle", { length: 120 }).notNull().default("upload"),
  notizen: text("notizen"),
  incomingInvoiceId: bigint("incoming_invoice_id", { mode: "number", unsigned: true }).references(
    () => incomingInvoices.id,
    { onDelete: "set null" },
  ),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow().onUpdateNow(),
});

export type Kontenrahmen = typeof kontenrahmen.$inferSelect;
export type Kategorie = typeof kategorien.$inferSelect;
export type EmailKonto = typeof emailKonten.$inferSelect;
export type PostEingang = typeof postEingang.$inferSelect;

// ── Company Control: freie Kennwerte mit Beleg-Verknüpfung (ReWaWi v1.6) ────
export const companyKennwerte = mysqlTable("company_kennwerte", {
  id: serial("id").primaryKey(),
  name: varchar("name", { length: 120 }).notNull(),
  wert: varchar("wert", { length: 255 }).notNull(),
  postEingangId: bigint("post_eingang_id", { mode: "number", unsigned: true }).references(
    () => postEingang.id,
    { onDelete: "set null" },
  ),
  sortierung: int("sortierung").notNull().default(0),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});
export type CompanyKennwert = typeof companyKennwerte.$inferSelect;

// ── Banking (ReWaWi v1.3): persistente Bank-Transaktionen je Konto ─────────
export const bankImporte = mysqlTable("bank_importe", {
  id: serial("id").primaryKey(),
  bankAccountId: bigint("bank_account_id", { mode: "number", unsigned: true })
    .notNull()
    .references(() => bankAccounts.id, { onDelete: "cascade" }),
  dateiname: varchar("dateiname", { length: 255 }).notNull(),
  vorlage: varchar("vorlage", { length: 60 }).notNull().default("Bank-CSV"),
  zeilen: int("zeilen").notNull().default(0),
  duplikate: int("duplikate").notNull().default(0),
  summeEin: decimal("summe_ein", { precision: 14, scale: 2 }).notNull().default("0"),
  summeAus: decimal("summe_aus", { precision: 14, scale: 2 }).notNull().default("0"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

// ── Agent-API (Kimi Claw): Tokens, Aufgabenliste, Aktions-Log ─────────────
export const agentTokens = mysqlTable("agent_tokens", {
  id: serial("id").primaryKey(),
  name: varchar("name", { length: 100 }).notNull(),
  tokenHash: varchar("token_hash", { length: 64 }).notNull(),
  aktiv: boolean("aktiv").notNull().default(true),
  // Granulare Autonomie (1.14.0): JSON-Array erlaubter Empfänger (Adressen
  // oder @domains) für Direktversand auch in Stufe „vorschlag".
  freigabeEmpfaenger: text("freigabe_empfaenger"),
  letzteNutzung: timestamp("letzte_nutzung"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

export const agentAufgaben = mysqlTable("agent_aufgaben", {
  id: serial("id").primaryKey(),
  text: varchar("text", { length: 500 }).notNull(),
  erledigt: boolean("erledigt").notNull().default(false),
  erledigtAm: timestamp("erledigt_am"),
  // Wiedervorlage-Felder (1.14.0)
  faelligAm: date("faellig_am", { mode: "string" }),
  prioritaet: varchar("prioritaet", { length: 10 }).notNull().default("normal"), // niedrig/normal/hoch
  referenzJson: text("referenz_json"), // {art: "rechnung"|"beleg"|"patient"|"plan", id: number}
  quelle: varchar("quelle", { length: 20 }).notNull().default("mensch"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

// Idempotenz-Keys: Retry nach Timeout liefert die gespeicherte Antwort (1.14.0)
export const agentIdempotenz = mysqlTable("agent_idempotenz", {
  id: serial("id").primaryKey(),
  schluessel: varchar("schluessel", { length: 128 }).notNull(),
  endpunkt: varchar("endpunkt", { length: 255 }).notNull(),
  status: int("status").notNull(),
  antwortJson: text("antwort_json"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

// Webhooks: Ereignis → URL (1.14.0). Feuert bankbuchung.neu (mail.neu folgt mit Mail-Sync).
export const webhooks = mysqlTable("webhooks", {
  id: serial("id").primaryKey(),
  ereignis: varchar("ereignis", { length: 40 }).notNull(),
  url: varchar("url", { length: 1000 }).notNull(),
  aktiv: boolean("aktiv").notNull().default(true),
  fehler: int("fehler").notNull().default(0),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

export const agentLog = mysqlTable("agent_log", {
  id: serial("id").primaryKey(),
  aktion: varchar("aktion", { length: 100 }).notNull(),
  details: text("details"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

// ── Bank-Regeln: Auto-Kategorisierung (Muster auf name/zweck) ──────────────
export const bankRegeln = mysqlTable("bank_regeln", {
  id: serial("id").primaryKey(),
  kategorieId: bigint("kategorie_id", { mode: "number", unsigned: true })
    .notNull()
    .references(() => kategorien.id, { onDelete: "cascade" }),
  pattern: varchar("pattern", { length: 500 }).notNull(),
  feld: mysqlEnum("feld", ["name", "zweck"]).notNull().default("name"),
  prio: int("prio").notNull().default(10),
  aktiv: boolean("aktiv").notNull().default(true),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

export const bankTransaktionen = mysqlTable(
  "bank_transaktionen",
  {
    id: serial("id").primaryKey(),
    bankAccountId: bigint("bank_account_id", { mode: "number", unsigned: true })
      .notNull()
      .references(() => bankAccounts.id, { onDelete: "cascade" }),
    importId: bigint("import_id", { mode: "number", unsigned: true }).references(
      () => bankImporte.id,
      { onDelete: "set null" },
    ),
    datum: date("datum", { mode: "string" }).notNull(),
    name: varchar("name", { length: 255 }).notNull().default(""),
    zweck: text("zweck"),
    betrag: decimal("betrag", { precision: 14, scale: 2 }).notNull(), // + Eingang / - Ausgang
    gebuehr: decimal("gebuehr", { precision: 12, scale: 2 }),
    saldoNach: decimal("saldo_nach", { precision: 14, scale: 2 }),
    hash: varchar("hash", { length: 64 }).notNull(), // Duplikat-Erkennung je Konto
    quellId: varchar("quell_id", { length: 40 }), // Anbieter-ID (z. B. SumUp) — formatübergreifende Duplikat-Erkennung
    kategorieId: bigint("kategorie_id", { mode: "number", unsigned: true }), // Kontierung (DATEV)
    status: mysqlEnum("status", ["offen", "zugeordnet", "ignoriert"]).notNull().default("offen"),
    invoiceId: bigint("invoice_id", { mode: "number", unsigned: true }).references(
      () => invoices.id,
      { onDelete: "set null" },
    ),
    incomingInvoiceId: bigint("incoming_invoice_id", { mode: "number", unsigned: true }).references(
      () => incomingInvoices.id,
      { onDelete: "set null" },
    ),
    zugeordneterBetrag: decimal("zugeordneter_betrag", { precision: 14, scale: 2 }),
    zugeordnetAm: timestamp("zugeordnet_am"),
    bemerkung: varchar("bemerkung", { length: 500 }),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("bank_tx_hash_uniq").on(t.bankAccountId, t.hash),
    index("bank_tx_quell_idx").on(t.quellId),
    index("bank_tx_kategorie_idx").on(t.kategorieId),
    index("bank_tx_konto_datum").on(t.bankAccountId, t.datum),
    index("bank_tx_status").on(t.status),
  ],
);
export type BankImport = typeof bankImporte.$inferSelect;
export type BankTransaktion = typeof bankTransaktionen.$inferSelect;

// ── Support-Meldungen: In-App-Reports (Frage/Problem/Idee/Fehler) ──────────
export const supportMeldungen = mysqlTable("support_meldungen", {
  id: serial("id").primaryKey(),
  typ: mysqlEnum("typ", ["frage", "problem", "idee", "fehler"]).notNull(),
  betreff: varchar("betreff", { length: 200 }).notNull(),
  nachricht: text("nachricht").notNull(),
  kontext: text("kontext"),
  benutzer: varchar("benutzer", { length: 255 }).notNull(),
  instanz: varchar("instanz", { length: 255 }).notNull(),
  version: varchar("version", { length: 20 }).notNull(),
  status: mysqlEnum("status", ["gesendet", "fehlgeschlagen"]).notNull(),
  fehler: varchar("fehler", { length: 500 }),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});
export type SupportMeldung = typeof supportMeldungen.$inferSelect;

// ── Patienten-Portal: geschützter Zugang pro Patient (DSGVO Art. 9) ────────
export const patientPortalLinks = mysqlTable("patient_portal_links", {
  id: serial("id").primaryKey(),
  patientId: bigint("patient_id", { mode: "number", unsigned: true })
    .notNull()
    .references(() => customers.id, { onDelete: "cascade" }),
  token: varchar("token", { length: 80 }).notNull().unique(),
  gueltigBis: date("gueltig_bis", { mode: "string" }).notNull(),
  fehlversuche: int("fehlversuche").notNull().default(0),
  gesperrtBis: timestamp("gesperrt_bis"),
  letzterZugriffAm: timestamp("letzter_zugriff_am"),
  // PIN-Siegel (1.17.1): beim ersten Login vom Patienten gesetzt; danach ist
  // die PIN der zweite Faktor (statt Geburtsdatum). sha256 mit Salz.
  pinHash: varchar("pin_hash", { length: 130 }),
  pinGesetztAm: timestamp("pin_gesetzt_am"),
  createdBy: bigint("created_by", { mode: "number", unsigned: true }).references(
    () => users.id,
    { onDelete: "set null" },
  ),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});
export type PatientPortalLink = typeof patientPortalLinks.$inferSelect;

export const patientPortalSessions = mysqlTable("patient_portal_sessions", {
  id: serial("id").primaryKey(),
  linkId: bigint("link_id", { mode: "number", unsigned: true })
    .notNull()
    .references(() => patientPortalLinks.id, { onDelete: "cascade" }),
  patientId: bigint("patient_id", { mode: "number", unsigned: true })
    .notNull()
    .references(() => customers.id, { onDelete: "cascade" }),
  token: varchar("token", { length: 80 }).notNull().unique(),
  gueltigBis: timestamp("gueltig_bis").notNull(),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});
export type PatientPortalSession = typeof patientPortalSessions.$inferSelect;

// DSGVO-Audit: welcher Bereich wann abgerufen wurde
export const patientPortalZugriffe = mysqlTable("patient_portal_zugriffe", {
  id: serial("id").primaryKey(),
  patientId: bigint("patient_id", { mode: "number", unsigned: true })
    .notNull()
    .references(() => customers.id, { onDelete: "cascade" }),
  bereich: varchar("bereich", { length: 40 }).notNull(),
  zeitpunkt: timestamp("zeitpunkt").notNull().defaultNow(),
});
export type PatientPortalZugriff = typeof patientPortalZugriffe.$inferSelect;

// Datenänderungs-Anträge des Patienten (Praxis bestätigt — nie direkt überschrieben)
export const patientDatenAntraege = mysqlTable("patient_daten_antraege", {
  id: serial("id").primaryKey(),
  patientId: bigint("patient_id", { mode: "number", unsigned: true })
    .notNull()
    .references(() => customers.id, { onDelete: "cascade" }),
  felder: text("felder").notNull(), // JSON: [{feld, alt, neu}]
  status: mysqlEnum("status", ["offen", "bestaetigt", "abgelehnt"]).notNull().default("offen"),
  kommentar: varchar("kommentar", { length: 500 }),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  bearbeitetAm: timestamp("bearbeitet_am"),
  bearbeitetVon: bigint("bearbeitet_von", { mode: "number", unsigned: true }).references(
    () => users.id,
    { onDelete: "set null" },
  ),
});
export type PatientDatenAntrag = typeof patientDatenAntraege.$inferSelect;

// ── Online-Termine (Video, 1.19.0) ─────────────────────────────────────────
// Video-Raum je Termin (Jitsi-kompatibel, Raum-Code = Zufall). Patient sieht
// ihn im Portal (Bereich „Online-Termine"), Gäste über eigene Token-Links.
export const onlineTermine = mysqlTable("online_termine", {
  id: serial("id").primaryKey(),
  patientId: bigint("patient_id", { mode: "number", unsigned: true }).references(
    () => customers.id,
    { onDelete: "cascade" },
  ),
  titel: varchar("titel", { length: 255 }).notNull(),
  datum: date("datum", { mode: "string" }).notNull(),
  zeitVon: varchar("zeit_von", { length: 5 }).notNull(),
  zeitBis: varchar("zeit_bis", { length: 5 }),
  raumCode: varchar("raum_code", { length: 60 }).notNull().unique(),
  notiz: varchar("notiz", { length: 500 }),
  status: mysqlEnum("status", ["geplant", "abgesagt", "dokumentiert"]).notNull().default("geplant"),
  createdBy: bigint("created_by", { mode: "number", unsigned: true }).references(
    () => users.id,
    { onDelete: "set null" },
  ),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});
export type OnlineTermin = typeof onlineTermine.$inferSelect;

// Gäste eines Online-Termins (eigener Zugang per Token-Link — kein Portal nötig)
export const onlineTerminGaeste = mysqlTable("online_termin_gaeste", {
  id: serial("id").primaryKey(),
  terminId: bigint("termin_id", { mode: "number", unsigned: true })
    .notNull()
    .references(() => onlineTermine.id, { onDelete: "cascade" }),
  name: varchar("name", { length: 255 }).notNull(),
  email: varchar("email", { length: 320 }),
  token: varchar("token", { length: 64 }).notNull().unique(),
  zugegriffenAm: timestamp("zugegriffen_am"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});
export type OnlineTerminGast = typeof onlineTerminGaeste.$inferSelect;

// Termin-Anfragen des Patienten (Praxis bestätigt/vergibt)
export const terminAnfragen = mysqlTable("termin_anfragen", {
  id: serial("id").primaryKey(),
  patientId: bigint("patient_id", { mode: "number", unsigned: true })
    .notNull()
    .references(() => customers.id, { onDelete: "cascade" }),
  wunschDatum: date("wunsch_datum", { mode: "string" }).notNull(),
  wunschVon: varchar("wunsch_von", { length: 5 }),
  wunschBis: varchar("wunsch_bis", { length: 5 }),
  notiz: varchar("notiz", { length: 500 }),
  status: mysqlEnum("status", ["offen", "bestaetigt", "abgelehnt"]).notNull().default("offen"),
  praxisKommentar: varchar("praxis_kommentar", { length: 500 }),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  bearbeitetAm: timestamp("bearbeitet_am"),
  bearbeitetVon: bigint("bearbeitet_von", { mode: "number", unsigned: true }).references(
    () => users.id,
    { onDelete: "set null" },
  ),
});
export type TerminAnfrage = typeof terminAnfragen.$inferSelect;
