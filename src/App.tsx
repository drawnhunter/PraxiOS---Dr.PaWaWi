import { Routes, Route } from "react-router";
import Layout from "@/components/Layout";
import TherapyImport from "@/pages/TherapyImport";
import Dashboard from "@/pages/Dashboard";
import Berichte from "@/pages/Berichte";
import Klaerungen from "@/pages/Klaerungen";
import Kanzlei from "@/pages/Kanzlei";
import Kalender from "@/pages/Kalender";
import OnlineTermine from "@/pages/OnlineTermine";
import Kostenplaene from "@/pages/Kostenplaene";
import KostenplanDetail from "@/pages/KostenplanDetail";
import OnlineGast from "@/pages/OnlineGast";
import Patients from "@/pages/Patients";
import PatientDetail from "@/pages/PatientDetail";
import Plans from "@/pages/Plans";
import PlanDetail from "@/pages/PlanDetail";
import Anamnese from "@/pages/Anamnese";
import Rezepte from "@/pages/Rezepte";
import Protokolle from "@/pages/Protokolle";
import ProtokollDetail from "@/pages/ProtokollDetail";
import VorlageDetail from "@/pages/VorlageDetail";
import Unternehmen from "@/pages/Unternehmen";
import Bogen from "@/pages/Bogen";
import Portal from "@/pages/Portal";
import Austausch from "@/pages/Austausch";
import IncomingInvoices from "@/pages/IncomingInvoices";
import Lager from "@/pages/Lager";
import Posteingang from "@/pages/Posteingang";
import MailPostfach from "@/pages/Mail";
import MailVerfassen from "@/pages/MailVerfassen";
import MailFenster from "@/pages/MailFenster";
import Kontakte from "@/pages/Kontakte";
import Import from "@/pages/Import";
import Zahlungsziele from "@/pages/Zahlungsziele";
import Statistics from "@/pages/Statistics";
import Banking from "@/pages/Banking";
import InvoiceImport from "@/pages/InvoiceImport";
import Invoices from "@/pages/Invoices";
import InvoiceDetail from "@/pages/InvoiceDetail";
import Offers from "@/pages/Offers";
import OfferDetail from "@/pages/OfferDetail";
import CreditNotes from "@/pages/CreditNotes";
import CreditNoteDetail from "@/pages/CreditNoteDetail";
import DeliveryNotes from "@/pages/DeliveryNotes";
import DeliveryNoteDetail from "@/pages/DeliveryNoteDetail";
import PurchaseOrders from "@/pages/PurchaseOrders";
import PurchaseOrderDetail from "@/pages/PurchaseOrderDetail";
import Customers from "@/pages/Customers";
import Suppliers from "@/pages/Suppliers";
import Products from "@/pages/Products";
import SettingsPage from "@/pages/Settings";
import Login from "./pages/Login"
import NotFound from "./pages/NotFound"

export default function App() {
  return (
    <Routes>
      <Route element={<Layout />}>
        <Route path="/" element={<Dashboard />} />
        <Route path="/kalender" element={<Kalender />} />
        <Route path="/online-termine" element={<OnlineTermine />} />
        <Route path="/patienten" element={<Patients />} />
        <Route path="/kunden" element={<Customers />} />
        <Route path="/patienten/:id" element={<PatientDetail />} />
        <Route path="/plaene" element={<Plans />} />
        <Route path="/plaene/:id" element={<PlanDetail />} />
        <Route path="/anamnese" element={<Anamnese />} />
        <Route path="/rezepte" element={<Rezepte />} />
        <Route path="/kostenplaene" element={<Kostenplaene />} />
        <Route path="/kostenplaene/:id" element={<KostenplanDetail />} />
        <Route path="/protokolle" element={<Protokolle />} />
        <Route path="/protokolle/vorlagen/neu" element={<VorlageDetail />} />
        <Route path="/protokolle/vorlagen/:id" element={<VorlageDetail />} />
        <Route path="/protokolle/:id" element={<ProtokollDetail />} />
        <Route path="/unternehmen" element={<Unternehmen />} />
        <Route path="/austausch" element={<Austausch />} />
        <Route path="/e-rechnung" element={<IncomingInvoices />} />
        <Route path="/e-rechnungen" element={<IncomingInvoices />} />
        <Route path="/lager" element={<Lager />} />
        <Route path="/mail" element={<MailPostfach />} />
        <Route path="/mail-verfassen" element={<MailVerfassen />} />
        <Route path="/kontakte" element={<Kontakte />} />
        <Route path="/posteingang" element={<Posteingang />} />
        <Route path="/import" element={<Import />} />
        <Route path="/zahlungsziele" element={<Zahlungsziele />} />
        <Route path="/therapie-import" element={<TherapyImport />} />
        <Route path="/uebersicht" element={<Dashboard />} />
        <Route path="/statistik" element={<Statistics />} />
        <Route path="/berichte" element={<Berichte />} />
        <Route path="/klaerungen" element={<Klaerungen />} />
        <Route path="/kanzlei" element={<Kanzlei />} />
        <Route path="/bank" element={<Banking />} />
        <Route path="/banking" element={<Banking />} />
        <Route path="/rechnungen/importieren" element={<InvoiceImport />} />
        <Route path="/angebote" element={<Offers />} />
        <Route path="/angebote/:id" element={<OfferDetail />} />
        <Route path="/rechnungen" element={<Invoices />} />
        <Route path="/rechnungen/:id" element={<InvoiceDetail />} />
        <Route path="/gutschriften" element={<CreditNotes />} />
        <Route path="/gutschriften/:id" element={<CreditNoteDetail />} />
        <Route path="/lieferscheine" element={<DeliveryNotes />} />
        <Route path="/lieferscheine/:id" element={<DeliveryNoteDetail />} />
        <Route path="/bestellungen" element={<PurchaseOrders />} />
        <Route path="/bestellungen/:id" element={<PurchaseOrderDetail />} />
        <Route path="/kunden" element={<Customers />} />
        <Route path="/lieferanten" element={<Suppliers />} />
        <Route path="/produkte" element={<Products />} />
        <Route path="/einstellungen" element={<SettingsPage />} />
      </Route>
      <Route path="/bogen/:token" element={<Bogen />} />
      {/* Mail-Fenster: gelöstes Fenster (Popup) — eigenständig, ohne Layout (ReWaWi #242) */}
      <Route path="/mail-fenster" element={<MailFenster />} />
      <Route path="/portal/:token" element={<Portal />} />
      <Route path="/online/:token" element={<OnlineGast />} />
      <Route path="/login" element={<Login />} />
      <Route path="*" element={<NotFound />} />
    </Routes>
  );
}
