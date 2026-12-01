import {
  createRouter,
  publicQuery,
} from "./middleware";
import { APP_VERSION } from "./lib/version";
import { settingsRouter } from "./settingsRouter";
import { bankRouter } from "./bankRouter";
import { customerRouter } from "./customerRouter";
import { productRouter } from "./productRouter";
import { invoiceRouter } from "./invoiceRouter";
import { creditNoteRouter } from "./creditNoteRouter";
import { dashboardRouter } from "./dashboardRouter";
import { importRouter } from "./importRouter";
import { supplierRouter } from "./supplierRouter";
import { purchaseOrderRouter } from "./purchaseOrderRouter";
import { deliveryNoteRouter } from "./deliveryNoteRouter";
import { pdfRouter } from "./pdfRouter";
import { exportRouter } from "./exportRouter";
import { reminderRouter } from "./reminderRouter";
import { offerRouter } from "./offerRouter";
import { authRouter } from "./auth-router";
import { statsRouter } from "./statsRouter";
import { invoiceImportRouter } from "./invoiceImportRouter";
import { therapyImportRouter } from "./therapyImportRouter";
import { planRouter } from "./planRouter";
import { calendarRouter } from "./calendarRouter";
import { kalenderRouter } from "./kalenderRouter";
import { onlineTerminRouter } from "./onlineTerminRouter";
import { kostenplanRouter } from "./kostenplanRouter";
import { documentRouter } from "./documentRouter";
import { anamneseRouter } from "./anamneseRouter";
import { austauschRouter } from "./austauschRouter";
import { mailRouter } from "./mailRouter";
import { mailPostfachRouter } from "./mailPostfachRouter";
import { emailKontenRouter } from "./emailKontenRouter";
import { kontaktRouter } from "./kontaktRouter";
import { seriesRouter } from "./seriesRouter";
import { einrechnungRouter } from "./einrechnungRouter";
import { lagerRouter } from "./lagerRouter";
import { labelRouter } from "./labelRouter";
import { posteingangRouter } from "./posteingangRouter";
import { magicImportRouter } from "./magicImportRouter";
import { kontierungRouter } from "./kontierungRouter";
import { rezeptRouter } from "./rezeptRouter";
import { protokollRouter } from "./protokollRouter";
import { unternehmenRouter } from "./unternehmenRouter";
import { bankTransaktionenRouter } from "./bankTransaktionenRouter";
import { supportRouter } from "./supportRouter";
import { portalRouter } from "./portalRouter";
import { portalAdminRouter } from "./portalAdminRouter";
import { berichteRouter } from "./berichteRouter";
import { rueckfragenRouter } from "./rueckfragenRouter";

export const appRouter = createRouter({
  ping: publicQuery.query(() => ({ ok: true, ts: Date.now(), version: APP_VERSION })),
  auth: authRouter,
  settings: settingsRouter,
  bank: bankRouter,
  customers: customerRouter,
  products: productRouter,
  invoices: invoiceRouter,
  creditNotes: creditNoteRouter,
  dashboard: dashboardRouter,
  import: importRouter,
  suppliers: supplierRouter,
  purchaseOrders: purchaseOrderRouter,
  deliveryNotes: deliveryNoteRouter,
  pdf: pdfRouter,
  export: exportRouter,
  reminders: reminderRouter,
  offers: offerRouter,
  stats: statsRouter,
  invoiceImport: invoiceImportRouter,
  therapyImport: therapyImportRouter,
  // PraxisWerk-Akte
  plaene: planRouter,
  kalender: calendarRouter,
  // ReWaWi-Termine (Mail-iCal → Termin): eigener Namespace, NICHT die
  // Praxiswoche (kalender = planEntries der Therapiepläne)
  kalenderTermine: kalenderRouter,
  onlineTermine: onlineTerminRouter,
  kostenplaene: kostenplanRouter,
  dokumente: documentRouter,
  anamnese: anamneseRouter,
  austausch: austauschRouter,
  mail: mailRouter,
  series: seriesRouter,
  einrechnung: einrechnungRouter,
  lager: lagerRouter,
  labels: labelRouter,
  posteingang: posteingangRouter,
  magicImport: magicImportRouter,
  kontierung: kontierungRouter,
  postfach: mailPostfachRouter,
  emailKonten: emailKontenRouter,
  kontakte: kontaktRouter,
  rezepte: rezeptRouter,
  protokolle: protokollRouter,
  unternehmen: unternehmenRouter,
  bankTrans: bankTransaktionenRouter,
  support: supportRouter,
  portal: portalRouter,
  portalAdmin: portalAdminRouter,
  leistungen: productRouter, // Alias für Akte-Seiten (gleicher Katalog)
  // ReWaWi: Berichtszentrale + Kanzlei-Klärungen (Banking/Eingangsbelege-Fusion)
  berichte: berichteRouter,
  klaerungen: rueckfragenRouter,
});

export type AppRouter = typeof appRouter;
