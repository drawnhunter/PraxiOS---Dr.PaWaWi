// ── Gemeinsamer Editor: Rezept / freies Attest / AU / Praxisbedarf ──────────
import { useEffect, useState } from "react";
import { trpc } from "@/providers/trpc";
import type { AttestInhalt, RezeptInhalt } from "@contracts/rezepte";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Badge } from "@/components/ui/badge";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from "@/components/ui/dialog";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Eye, Loader2, Lock, Plus, Save, Trash2 } from "lucide-react";
import { RezeptPdfDialog, type RezeptPdfDatei } from "@/components/RezeptPdfVorschau";
import { ArtikelSpeicherVorschlag } from "@/components/ArtikelSpeicherVorschlag";

interface MedZeile {
  name: string;
  staerke: string;
  menge: string;
  dosierung: string;
  pzn: string;
}
type EditorTyp = "rezept" | "attest" | "praxisbedarf";
type EditorStatus = "entwurf" | "finalisiert";
type Payload =
  | { typ: "rezept"; patientId: number; inhalt: RezeptInhalt; status: EditorStatus }
  | { typ: "praxisbedarf"; inhalt: RezeptInhalt; status: EditorStatus }
  | { typ: "attest"; patientId: number; inhalt: AttestInhalt; status: EditorStatus };

const leereMedZeile = (): MedZeile => ({ name: "", staerke: "", menge: "", dosierung: "", pzn: "" });
const heuteIso = () => new Date().toLocaleDateString("sv-SE");
function isoNachDe(iso: string): string | undefined {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  return m ? `${m[3]}.${m[2]}.${m[1]}` : undefined;
}
function deNachIso(de?: string): string {
  const m = /^(\d{2})\.(\d{2})\.(\d{4})$/.exec(de ?? "");
  return m ? `${m[3]}-${m[2]}-${m[1]}` : "";
}

export function RezeptEditorDialog({
  offen,
  typ,
  rezeptId = null,
  patientId: festePatientId = null,
  patientName: festerPatientName = "",
  onSchliessen,
  onGespeichert,
}: {
  offen: boolean;
  typ: EditorTyp;
  rezeptId?: number | null;
  patientId?: number | null;
  patientName?: string;
  onSchliessen: () => void;
  onGespeichert: (id: number) => void;
}) {
  const utils = trpc.useUtils();
  const detail = trpc.rezepte.byId.useQuery(
    { id: rezeptId ?? 0 },
    { enabled: offen && rezeptId !== null },
  );
  const [patientId, setPatientId] = useState<number | null>(festePatientId);
  const [patientName, setPatientName] = useState(festerPatientName);
  const [patientSuche, setPatientSuche] = useState("");
  const [status, setStatus] = useState<EditorStatus>("entwurf");
  const [basisVersion, setBasisVersion] = useState(1);
  const [format, setFormat] = useState<"a5" | "a4">("a5");
  const [fehler, setFehler] = useState<string | null>(null);
  const [pdfOffen, setPdfOffen] = useState(false);
  const [pdfDateien, setPdfDateien] = useState<RezeptPdfDatei[]>([]);
  const [pdfTitel, setPdfTitel] = useState("Entwurfs-Vorschau");

  const [meds, setMeds] = useState<MedZeile[]>([leereMedZeile()]);
  const [hinweis, setHinweis] = useState("");
  const [art, setArt] = useState<"krankschreibung" | "attest">("krankschreibung");
  const [auVon, setAuVon] = useState("");
  const [auBis, setAuBis] = useState("");
  const [attestText, setAttestText] = useState("");
  const [festDatum, setFestDatum] = useState(heuteIso());
  const [erstbescheinigung, setErstbescheinigung] = useState(true);
  const [ortWahl, setOrtWahl] = useState("Praxis");
  const [ortFrei, setOrtFrei] = useState("");
  const [diagAusweisen, setDiagAusweisen] = useState(false);
  const [auFlags, setAuFlags] = useState({
    arbeitsunfall: false,
    durchgangsarzt: false,
    sonstigerUnfall: false,
    versorgungsleiden: false,
    reha: false,
    wiedereingliederung: false,
  });
  const [krankengeld, setKrankengeld] = useState<"" | "7woche" | "sonstiger" | "endbescheinigung">("");
  const [icdSucheText, setIcdSucheText] = useState("");
  const [icdGewaehlt, setIcdGewaehlt] = useState<{ code: string; text: string }[]>([]);

  const patienten = trpc.customers.list.useQuery(
    { suche: patientSuche.trim() || undefined },
    { enabled: offen && !rezeptId && typ !== "praxisbedarf" && !festePatientId },
  );
  const produkte = trpc.products.list.useQuery(undefined, { enabled: offen && typ !== "attest" });
  const icdTreffer = trpc.rezepte.icdSuche.useQuery(
    { q: icdSucheText.trim() },
    { enabled: offen && icdSucheText.trim().length >= 2 },
  );

  const resetFormular = () => {
    setPatientId(festePatientId);
    setPatientName(festerPatientName);
    setPatientSuche("");
    setStatus("entwurf");
    setBasisVersion(1);
    setFehler(null);
    setMeds([leereMedZeile()]);
    setHinweis("");
    setArt("krankschreibung");
    setAuVon("");
    setAuBis("");
    setAttestText("");
    setFestDatum(heuteIso());
    setErstbescheinigung(true);
    setOrtWahl("Praxis");
    setOrtFrei("");
    setDiagAusweisen(false);
    setAuFlags({ arbeitsunfall: false, durchgangsarzt: false, sonstigerUnfall: false, versorgungsleiden: false, reha: false, wiedereingliederung: false });
    setKrankengeld("");
    setIcdGewaehlt([]);
    setIcdSucheText("");
  };

  useEffect(() => {
    if (offen && !rezeptId) resetFormular();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [offen, typ, rezeptId, festePatientId]);

  useEffect(() => {
    if (!offen || !detail.data) return;
    const d = detail.data;
    const quelle = d.gruppe.find((r) => {
      if (r.typ !== "attest") return false;
      const i = JSON.parse(r.inhalt) as AttestInhalt;
      return i.ausfertigung === "krankenkasse";
    }) ?? d;
    const inhalt = JSON.parse(quelle.inhalt) as RezeptInhalt | AttestInhalt;
    setPatientId(d.patientId);
    setPatientName(d.patient?.name ?? "");
    setStatus(d.status);
    setBasisVersion(d.aktuelleVersion);
    setFehler(null);
    if (d.typ === "rezept" || d.typ === "praxisbedarf") {
      const r = inhalt as RezeptInhalt;
      setMeds(r.medikamente.map((m) => ({
        name: m.name,
        staerke: m.staerke ?? "",
        menge: m.menge ?? "",
        dosierung: m.dosierung ?? "",
        pzn: m.pzn ?? "",
      })));
      setHinweis(r.hinweis ?? "");
      return;
    }
    const a = inhalt as AttestInhalt;
    setArt(a.art);
    setAuVon(deNachIso(a.auVon));
    setAuBis(deNachIso(a.auBis));
    setAttestText(a.text ?? "");
    setFestDatum(deNachIso(a.feststellungsdatum) || deNachIso(new Date(d.createdAt).toLocaleDateString("de-DE")) || heuteIso());
    setErstbescheinigung(a.erstbescheinigung !== false);
    const ort = a.feststellungsOrt ?? "Praxis";
    setOrtWahl(["Praxis", "Hausbesuch", "Videosprechstunde"].includes(ort) ? ort : "anderer Ort");
    setOrtFrei(["Praxis", "Hausbesuch", "Videosprechstunde"].includes(ort) ? "" : ort);
    setDiagAusweisen(a.diagnoseAusweisen === true);
    setIcdGewaehlt(a.icdCodes ?? []);
    setAuFlags({
      arbeitsunfall: a.arbeitsunfall === true,
      durchgangsarzt: a.durchgangsarzt === true,
      sonstigerUnfall: a.sonstigerUnfall === true,
      versorgungsleiden: a.versorgungsleiden === true,
      reha: a.reha === true,
      wiedereingliederung: a.wiedereingliederung === true,
    });
    setKrankengeld(a.krankengeld ?? "");
  }, [offen, detail.data]);

  const erstellen = trpc.rezepte.erstellen.useMutation();
  const aktualisieren = trpc.rezepte.aktualisieren.useMutation();
  const finalisieren = trpc.rezepte.finalisieren.useMutation();
  const vorschau = trpc.rezepte.vorschau.useMutation({
    onSuccess: (r) => {
      setPdfTitel("Vorschau des aktuellen Formularstands · ENTWURF");
      setPdfDateien(r.dateien);
      setPdfOffen(true);
    },
    onError: (e) => setFehler(e.message),
  });
  const busy = erstellen.isPending || aktualisieren.isPending || finalisieren.isPending || vorschau.isPending;

  const bauePayload = (ziel: EditorStatus): Payload | null => {
    setFehler(null);
    if (typ !== "praxisbedarf" && !patientId) {
      setFehler("Bitte zuerst einen Patienten auswählen.");
      return null;
    }
    if (typ === "rezept" || typ === "praxisbedarf") {
      const medikamente = meds.filter((m) => m.name.trim()).map((m) => ({
        name: m.name.trim(),
        staerke: m.staerke.trim() || undefined,
        menge: m.menge.trim() || undefined,
        dosierung: m.dosierung.trim() || undefined,
        pzn: m.pzn.trim() || undefined,
      }));
      if (medikamente.length === 0) {
        setFehler("Mindestens ein Medikament bzw. einen Artikel angeben.");
        return null;
      }
      const inhalt = { medikamente, hinweis: hinweis.trim() || undefined };
      return typ === "praxisbedarf"
        ? { typ, inhalt, status: ziel }
        : { typ, patientId: patientId!, inhalt, status: ziel };
    }
    const inhalt: AttestInhalt = {
      art,
      auVon: art === "krankschreibung" ? isoNachDe(auVon) : undefined,
      auBis: art === "krankschreibung" ? isoNachDe(auBis) : undefined,
      text: attestText.trim(),
      feststellungsdatum: isoNachDe(festDatum),
      erstbescheinigung,
      feststellungsOrt: ortWahl === "anderer Ort" ? ortFrei.trim() || "Praxis" : ortWahl,
      diagnoseAusweisen: diagAusweisen || (art === "krankschreibung" && icdGewaehlt.length > 0),
      icdCodes: (diagAusweisen || art === "krankschreibung") && icdGewaehlt.length > 0 ? icdGewaehlt : undefined,
      arbeitsunfall: art === "krankschreibung" && auFlags.arbeitsunfall ? true : undefined,
      durchgangsarzt: art === "krankschreibung" && auFlags.durchgangsarzt ? true : undefined,
      sonstigerUnfall: art === "krankschreibung" && auFlags.sonstigerUnfall ? true : undefined,
      versorgungsleiden: art === "krankschreibung" && auFlags.versorgungsleiden ? true : undefined,
      reha: art === "krankschreibung" && auFlags.reha ? true : undefined,
      wiedereingliederung: art === "krankschreibung" && auFlags.wiedereingliederung ? true : undefined,
      krankengeld: art === "krankschreibung" && krankengeld ? krankengeld : undefined,
    };
    return { typ: "attest", patientId: patientId!, inhalt, status: ziel };
  };

  const invalidieren = async (id: number) => {
    await Promise.all([
      utils.rezepte.register.invalidate(),
      utils.rezepte.liste.invalidate(),
      utils.rezepte.letzte.invalidate(),
      utils.rezepte.listePraxisbedarf.invalidate(),
      utils.rezepte.byId.invalidate({ id }),
      utils.rezepte.vorschauGespeichert.invalidate({ id }),
    ]);
    if (patientId) await utils.customers.get.invalidate({ id: patientId });
  };

  const speichern = async (ziel: EditorStatus) => {
    const payload = bauePayload(ziel);
    if (!payload) return;
    setFehler(null);
    try {
      let id = rezeptId;
      if (id) {
        await aktualisieren.mutateAsync({ id, inhalt: payload.inhalt, basisVersion });
        if (status === "entwurf" && ziel === "finalisiert") {
          await finalisieren.mutateAsync({ id, basisVersion });
        }
      } else {
        const r = await erstellen.mutateAsync(payload);
        id = r.id;
      }
      await invalidieren(id!);
      onGespeichert(id!);
      onSchliessen();
    } catch (e) {
      setFehler(e instanceof Error ? e.message : "Speichern fehlgeschlagen.");
    }
  };

  const zeigeVorschau = () => {
    const payload = bauePayload(status);
    if (!payload) return;
    vorschau.mutate({
      ...payload,
      format,
      entwurf: true,
      ausstellungsdatum: rezeptId && detail.data
        ? new Date(detail.data.createdAt).toLocaleDateString("de-DE")
        : undefined,
      version: rezeptId ? basisVersion + (status === "finalisiert" ? 1 : 0) : 1,
    });
  };

  const setMed = (i: number, feld: keyof MedZeile, wert: string) =>
    setMeds(meds.map((m, j) => j === i ? { ...m, [feld]: wert } : m));

  const titel = `${rezeptId ? "Bearbeiten" : "Erstellen"}: ${
    typ === "rezept" ? "Privatrezept" : typ === "praxisbedarf" ? "Praxisbedarf" : "Attest / AU"
  }`;

  return (
    <>
      <Dialog open={offen} onOpenChange={(o) => !o && onSchliessen()}>
        <DialogContent className="max-h-[92vh] max-w-3xl overflow-y-auto">
          <DialogHeader>
            <DialogTitle className="flex flex-wrap items-center gap-2">
              {titel}
              <Badge variant="outline">{status === "entwurf" ? "Entwurf" : `final · v${basisVersion}`}</Badge>
              {detail.data?.gesperrt && <Badge variant="destructive"><Lock className="mr-1 h-3 w-3" />QES-gesperrt</Badge>}
            </DialogTitle>
          </DialogHeader>

          {detail.isLoading && (
            <div className="flex items-center justify-center py-10 text-sm text-neutral-500">
              <Loader2 className="mr-2 h-4 w-4 animate-spin" /> Dokument wird geladen …
            </div>
          )}
          {detail.error && <p className="text-sm text-red-600">{detail.error.message}</p>}
          {detail.data?.gesperrt && (
            <div className="mb-3 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900">
              Dieses Dokument ist durch einen laufenden oder abgeschlossenen QES-Prozess gesperrt.
              Eine abgelehnte Signatur gibt es wieder frei.
            </div>
          )}

          {!detail.isLoading && !detail.error && (
            <div className="space-y-4">
              {typ !== "praxisbedarf" && (
                <div className="rounded-md border border-neutral-200 p-3">
                  <Label>Patient *</Label>
                  {(festePatientId || rezeptId || patientId) && patientName ? (
                    <div className="mt-1 flex items-center justify-between gap-2 text-sm">
                      <span className="font-medium">{patientName}</span>
                      {!festePatientId && !rezeptId && (
                        <Button variant="ghost" size="sm" onClick={() => { setPatientId(null); setPatientName(""); }}>
                          ändern
                        </Button>
                      )}
                    </div>
                  ) : (
                    <>
                      <Input
                        value={patientSuche}
                        onChange={(e) => setPatientSuche(e.target.value)}
                        placeholder="Name eingeben …"
                      />
                      <div className="mt-1 max-h-40 divide-y divide-neutral-100 overflow-y-auto">
                        {(patienten.data ?? []).slice(0, 8).map((p) => (
                          <button
                            key={p.id}
                            type="button"
                            className="flex w-full items-center justify-between px-2 py-2 text-left text-sm hover:bg-teal-50"
                            onClick={() => { setPatientId(p.id); setPatientName(p.name); }}
                          >
                            <span>{p.name}</span>
                            <span className="text-xs text-neutral-400">{p.plz} {p.ort}</span>
                          </button>
                        ))}
                      </div>
                    </>
                  )}
                </div>
              )}

              {typ === "praxisbedarf" && (
                <div className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900">
                  <strong>Nur Fertigarzneimittel</strong> für die Anwendung in der Praxis.
                  Rezepturen bitte patientenindividuell als Rezept ausstellen.
                </div>
              )}

              {typ !== "attest" && (
                <>
                  <datalist id="rezept-editor-medikamente">
                    {(produkte.data ?? []).map((p) => <option key={p.id} value={p.name} />)}
                  </datalist>
                  {meds.map((m, i) => (
                    <div key={i} className="rounded-lg border border-neutral-200 p-3">
                      <div className="mb-2 flex items-center justify-between">
                        <span className="text-xs font-medium text-neutral-500">Verordnung {i + 1}</span>
                        {meds.length > 1 && (
                          <Button variant="ghost" size="sm" className="h-6 text-red-600" onClick={() => setMeds(meds.filter((_, j) => j !== i))}>
                            <Trash2 className="h-3.5 w-3.5" />
                          </Button>
                        )}
                      </div>
                      <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                        <div className="sm:col-span-2">
                          <Label>Medikament / Wirkstoff *</Label>
                          <Input list="rezept-editor-medikamente" value={m.name} onChange={(e) => setMed(i, "name", e.target.value)} />
                          <ArtikelSpeicherVorschlag
                            produkte={produkte.data ?? []}
                            name={m.name}
                            defaults={{ ustSatz: 0 }}
                            onSaved={(p) => setMed(i, "name", p.name)}
                          />
                        </div>
                        <div>
                          <Label>Stärke</Label>
                          <Input value={m.staerke} onChange={(e) => setMed(i, "staerke", e.target.value)} />
                        </div>
                        <div>
                          <Label>Menge / Packung</Label>
                          <Input value={m.menge} onChange={(e) => setMed(i, "menge", e.target.value)} />
                        </div>
                        <div>
                          <Label>PZN (optional)</Label>
                          <Input value={m.pzn} onChange={(e) => setMed(i, "pzn", e.target.value)} />
                        </div>
                        <div className="sm:col-span-2">
                          <Label>Dosierung</Label>
                          <Input value={m.dosierung} onChange={(e) => setMed(i, "dosierung", e.target.value)} />
                        </div>
                      </div>
                    </div>
                  ))}
                  <Button variant="outline" size="sm" onClick={() => setMeds([...meds, leereMedZeile()])} disabled={meds.length >= 10}>
                    <Plus className="mr-1 h-4 w-4" /> Weitere Verordnung
                  </Button>
                  <div>
                    <Label>Hinweis (optional)</Label>
                    <Textarea rows={2} value={hinweis} onChange={(e) => setHinweis(e.target.value)} />
                  </div>
                </>
              )}

              {typ === "attest" && (
                <>
                  <div>
                    <Label>Art</Label>
                    <Select value={art} onValueChange={(v) => setArt(v as typeof art)} disabled={Boolean(rezeptId)}>
                      <SelectTrigger className="w-80"><SelectValue /></SelectTrigger>
                      <SelectContent>
                        <SelectItem value="krankschreibung">Arbeitsunfähigkeitsbescheinigung</SelectItem>
                        <SelectItem value="attest">Ärztliches Attest (frei)</SelectItem>
                      </SelectContent>
                    </Select>
                    {rezeptId && <p className="mt-1 text-xs text-neutral-400">Die Dokumentart bleibt bei einer Version unverändert.</p>}
                  </div>
                  {art === "krankschreibung" && (
                    <>
                      <div className="grid grid-cols-2 gap-3">
                        <div><Label>Arbeitsunfähig ab</Label><Input type="date" value={auVon} onChange={(e) => setAuVon(e.target.value)} /></div>
                        <div><Label>… bis einschließlich</Label><Input type="date" value={auBis} onChange={(e) => setAuBis(e.target.value)} /></div>
                      </div>
                      <div className="rounded-md border border-neutral-200 p-3">
                        <p className="mb-2 text-xs text-neutral-400">Beide Ausfertigungen werden gemeinsam bearbeitet. ICD erscheint nur im Kassenexemplar.</p>
                        <div className="grid grid-cols-1 gap-1.5 text-sm sm:grid-cols-2">
                          {([
                            ["arbeitsunfall", "Arbeitsunfall / Berufskrankheit"],
                            ["durchgangsarzt", "dem Durchgangsarzt zugewiesen"],
                            ["sonstigerUnfall", "sonstiger Unfall / Unfallfolgen"],
                          ] as const).map(([key, label]) => (
                            <label key={key} className="flex items-center gap-2">
                              <input type="checkbox" className="h-4 w-4 accent-[#0F766E]" checked={auFlags[key]} onChange={(e) => setAuFlags({ ...auFlags, [key]: e.target.checked })} />
                              {label}
                            </label>
                          ))}
                        </div>
                        <div className="mt-3 grid grid-cols-1 gap-1.5 border-t border-neutral-100 pt-3 text-sm sm:grid-cols-2">
                          {([
                            ["versorgungsleiden", "Versorgungsleiden (z. B. BVG)"],
                            ["reha", "Reha erforderlich"],
                            ["wiedereingliederung", "stufenweise Wiedereingliederung"],
                          ] as const).map(([key, label]) => (
                            <label key={key} className="flex items-center gap-2">
                              <input type="checkbox" className="h-4 w-4 accent-[#0F766E]" checked={auFlags[key]} onChange={(e) => setAuFlags({ ...auFlags, [key]: e.target.checked })} />
                              {label}
                            </label>
                          ))}
                        </div>
                        <div className="mt-3">
                          <Label className="text-xs">Krankengeld-Markierung (optional)</Label>
                          <Select value={krankengeld} onValueChange={(v) => setKrankengeld(v as typeof krankengeld)}>
                            <SelectTrigger className="w-80"><SelectValue placeholder="keine" /></SelectTrigger>
                            <SelectContent>
                              <SelectItem value="7woche">ab 7. AU-Woche</SelectItem>
                              <SelectItem value="sonstiger">sonstiger Krankengeldfall</SelectItem>
                              <SelectItem value="endbescheinigung">Endbescheinigung</SelectItem>
                            </SelectContent>
                          </Select>
                        </div>
                      </div>
                    </>
                  )}

                  <div className="grid grid-cols-2 gap-3">
                    <div><Label>Festgestellt am</Label><Input type="date" value={festDatum} onChange={(e) => setFestDatum(e.target.value)} /></div>
                    {art === "krankschreibung" && (
                      <div>
                        <Label>Bescheinigung</Label>
                        <div className="flex gap-1 rounded-md bg-neutral-100 p-0.5 text-xs">
                          {([true, false] as const).map((erst) => (
                            <button key={String(erst)} type="button" onClick={() => setErstbescheinigung(erst)} className={`flex-1 rounded px-2 py-1.5 ${erstbescheinigung === erst ? "bg-white font-medium shadow-sm" : "text-neutral-500"}`}>
                              {erst ? "Erstbescheinigung" : "Folgebescheinigung"}
                            </button>
                          ))}
                        </div>
                      </div>
                    )}
                  </div>
                  <div>
                    <Label>Ort der Feststellung</Label>
                    <Select value={ortWahl} onValueChange={setOrtWahl}>
                      <SelectTrigger className="w-72"><SelectValue /></SelectTrigger>
                      <SelectContent>
                        <SelectItem value="Praxis">Praxis</SelectItem>
                        <SelectItem value="Hausbesuch">Hausbesuch</SelectItem>
                        <SelectItem value="Videosprechstunde">Videosprechstunde</SelectItem>
                        <SelectItem value="anderer Ort">Anderer Ort …</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                  {ortWahl === "anderer Ort" && (
                    <div><Label>Ort (Freitext)</Label><Input value={ortFrei} onChange={(e) => setOrtFrei(e.target.value)} /></div>
                  )}

                  <div className="rounded-md border border-neutral-200 p-3">
                    {art === "krankschreibung" ? (
                      <h4 className="text-sm font-medium">Diagnose(n) nur für das Kassenexemplar</h4>
                    ) : (
                      <label className="flex items-center gap-2 text-sm">
                        <input type="checkbox" className="h-4 w-4 accent-[#0F766E]" checked={diagAusweisen} onChange={(e) => setDiagAusweisen(e.target.checked)} />
                        Diagnose mit ICD-10-Code auf dem Attest ausweisen
                      </label>
                    )}
                    {(diagAusweisen || art === "krankschreibung") && (
                      <div className="mt-2 space-y-2">
                        {icdGewaehlt.map((c) => (
                          <div key={c.code} className="flex items-center justify-between gap-2 rounded bg-teal-50 px-2 py-1 text-xs">
                            <span><span className="font-mono font-semibold">{c.code}</span> — {c.text}</span>
                            <button type="button" className="text-red-500" onClick={() => setIcdGewaehlt(icdGewaehlt.filter((x) => x.code !== c.code))}>×</button>
                          </div>
                        ))}
                        <Input placeholder="ICD-Code oder Krankheit suchen …" value={icdSucheText} onChange={(e) => setIcdSucheText(e.target.value)} />
                        {(icdTreffer.data ?? []).length > 0 && (
                          <div className="max-h-44 overflow-y-auto rounded border border-neutral-200">
                            {(icdTreffer.data ?? []).map((t) => (
                              <button key={t.code} type="button" disabled={icdGewaehlt.some((x) => x.code === t.code)} onClick={() => { setIcdGewaehlt([...icdGewaehlt, t]); setIcdSucheText(""); }} className="flex w-full items-start gap-2 px-2 py-1.5 text-left text-xs hover:bg-teal-50 disabled:opacity-40">
                                <span className="shrink-0 font-mono font-semibold">{t.code}</span><span>{t.text}</span>
                              </button>
                            ))}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                  <div>
                    <Label>{art === "krankschreibung" ? "Zusatztext (optional)" : "Bescheinigungstext"}</Label>
                    <Textarea rows={4} value={attestText} onChange={(e) => setAttestText(e.target.value)} />
                  </div>
                </>
              )}

              {rezeptId && (detail.data?.versionen.length ?? 0) > 0 && (
                <details className="rounded-md border border-neutral-200 px-3 py-2 text-sm">
                  <summary className="cursor-pointer font-medium">Versionshistorie ({detail.data?.versionen.length})</summary>
                  <div className="mt-2 space-y-1">
                    {detail.data?.versionen.map((v) => (
                      <div key={v.id} className="flex items-center justify-between gap-2 text-xs">
                        <span>Version {v.version} · {new Date(v.createdAt).toLocaleString("de-DE")} · {v.ersteller?.name ?? "System"}</span>
                        <Button variant="ghost" size="sm" onClick={async () => {
                          try {
                            const r = await utils.rezepte.versionPdf.fetch({ id: rezeptId, version: v.version, format: "a5" });
                            setPdfTitel(`Version ${v.version}`);
                            setPdfDateien([{ dateiname: r.dateiname, base64: r.base64 }]);
                            setPdfOffen(true);
                          } catch (e) {
                            setFehler(e instanceof Error ? e.message : "Version konnte nicht geladen werden.");
                          }
                        }}>PDF</Button>
                      </div>
                    ))}
                  </div>
                </details>
              )}
            </div>
          )}

          {fehler && <p className="mt-3 text-sm text-red-600">{fehler}</p>}
          <DialogFooter className="mt-4 flex-wrap gap-2">
            <div className="mr-auto flex items-center gap-2">
              <Select value={format} onValueChange={(v) => setFormat(v as typeof format)}>
                <SelectTrigger className="w-28"><SelectValue /></SelectTrigger>
                <SelectContent><SelectItem value="a5">A5</SelectItem><SelectItem value="a4">A4</SelectItem></SelectContent>
              </Select>
              <Button variant="outline" onClick={zeigeVorschau} disabled={busy}>
                {vorschau.isPending ? <Loader2 className="mr-1.5 h-4 w-4 animate-spin" /> : <Eye className="mr-1.5 h-4 w-4" />}
                Vorschau
              </Button>
            </div>
            <Button variant="outline" onClick={onSchliessen}>Abbrechen</Button>
            {!detail.data?.gesperrt && (
              status === "finalisiert" && rezeptId ? (
                <Button onClick={() => speichern("finalisiert")} disabled={busy}>
                  <Save className="mr-1.5 h-4 w-4" /> Als Version {basisVersion + 1} speichern
                </Button>
              ) : (
                <>
                  <Button variant="outline" onClick={() => speichern("entwurf")} disabled={busy}>Entwurf speichern</Button>
                  <Button onClick={() => speichern("finalisiert")} disabled={busy}>
                    {busy ? <Loader2 className="mr-1.5 h-4 w-4 animate-spin" /> : <Save className="mr-1.5 h-4 w-4" />}
                    {rezeptId ? "Finalisieren" : "Direkt finalisieren"}
                  </Button>
                </>
              )
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <RezeptPdfDialog offen={pdfOffen} onOpenChange={setPdfOffen} dateien={pdfDateien} titel={pdfTitel} />
    </>
  );
}
