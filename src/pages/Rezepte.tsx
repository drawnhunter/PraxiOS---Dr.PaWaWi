// ── Rezepte & Atteste: Vollregister + Editor + QES (1.30.0) ──────────────────
import { useDeferredValue, useMemo, useState } from "react";
import type { inferRouterOutputs } from "@trpc/server";
import type { AppRouter } from "../../api/router";
import { trpc } from "@/providers/trpc";
import { REZEPT_TYP_LABEL } from "@contracts/rezepte";
import { pdfHerunterladen } from "@/lib/downloads";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { RezeptEditorDialog } from "@/components/RezeptEditorDialog";
import { RezeptVorschauButton } from "@/components/RezeptPdfVorschau";
import { QesRezeptDialog } from "@/components/QesRezeptDialog";
import {
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  FileDown,
  FileSignature,
  Lock,
  Pencil,
  Plus,
  Search,
  Trash2,
} from "lucide-react";

type RouterOutputs = inferRouterOutputs<AppRouter>;
type RegisterRow = RouterOutputs["rezepte"]["register"][number];
type RegisterGruppe = RegisterRow & { ids: number[]; ausfertigungen: string[] };
type EditorState = { typ: "rezept" | "attest" | "praxisbedarf"; id: number | null } | null;
type Sort = "createdAt" | "updatedAt" | "typ" | "status" | "patient" | "version" | "qes";

function qesBadge(status: string | null) {
  if (!status) return <span className="text-xs text-neutral-300">—</span>;
  const klasse = status === "versandt"
    ? "border-green-300 text-green-800"
    : status === "signiert"
      ? "border-teal-300 text-teal-800"
      : status === "ausstehend"
        ? "border-amber-300 text-amber-800"
        : "text-neutral-500";
  return <Badge variant="outline" className={klasse}>{status}</Badge>;
}

export default function Rezepte() {
  const utils = trpc.useUtils();
  const [q, setQ] = useState("");
  const qDeferred = useDeferredValue(q);
  const [typFilter, setTypFilter] = useState("alle");
  const [statusFilter, setStatusFilter] = useState("alle");
  const [sort, setSort] = useState<Sort>("createdAt");
  const [richtung, setRichtung] = useState<"asc" | "desc">("desc");
  const [seitenmenueId, setSeitenmenueId] = useState<number | null>(null);
  const [editor, setEditor] = useState<EditorState>(null);
  const [qesId, setQesId] = useState<number | null>(null);
  const [loescheGruppe, setLoescheGruppe] = useState<RegisterGruppe | null>(null);

  const liste = trpc.rezepte.register.useQuery({
    q: qDeferred.trim() || undefined,
    typ: typFilter === "alle" ? undefined : typFilter as "rezept" | "attest" | "praxisbedarf",
    status: statusFilter === "alle" ? undefined : statusFilter as "entwurf" | "finalisiert",
    sort,
    richtung,
  });

  const gruppen = useMemo(() => {
    const map = new Map<string, RegisterGruppe>();
    for (const r of liste.data ?? []) {
      const key = r.gruppeId ?? `einzel-${r.id}`;
      const alt = map.get(key);
      if (alt) {
        alt.ids.push(r.id);
        if (r.ausfertigung && !alt.ausfertigungen.includes(r.ausfertigung)) alt.ausfertigungen.push(r.ausfertigung);
        alt.gesperrt = alt.gesperrt || r.gesperrt;
        alt.aktuelleVersion = Math.max(alt.aktuelleVersion, r.aktuelleVersion);
        if (new Date(r.updatedAt) > new Date(alt.updatedAt)) alt.updatedAt = r.updatedAt;
        if (r.qesStatus) alt.qesStatus = r.qesStatus;
      } else {
        map.set(key, { ...r, ids: [r.id], ausfertigungen: r.ausfertigung ? [r.ausfertigung] : [] });
      }
    }
    return [...map.values()];
  }, [liste.data]);

  const gewaehlt = gruppen.find((g) => g.id === seitenmenueId) ?? null;
  const neuLaden = async () => {
    await Promise.all([
      utils.rezepte.register.invalidate(),
      utils.rezepte.liste.invalidate(),
      utils.rezepte.letzte.invalidate(),
      utils.rezepte.listePraxisbedarf.invalidate(),
    ]);
  };
  const finalisieren = trpc.rezepte.finalisieren.useMutation({
    onSuccess: async () => { setSeitenmenueId(null); await neuLaden(); },
  });
  const loeschen = trpc.rezepte.loeschen.useMutation({
    onSuccess: async () => {
      setLoescheGruppe(null);
      setSeitenmenueId(null);
      await neuLaden();
    },
  });

  const sortieren = (key: Sort) => {
    if (sort === key) setRichtung(richtung === "asc" ? "desc" : "asc");
    else {
      setSort(key);
      setRichtung(key === "patient" || key === "typ" || key === "status" ? "asc" : "desc");
    }
  };
  const sortIcon = (key: Sort) => sort !== key
    ? <ArrowUpDown className="ml-1 inline h-3 w-3" />
    : richtung === "asc" ? <ArrowUp className="ml-1 inline h-3 w-3" /> : <ArrowDown className="ml-1 inline h-3 w-3" />;

  const herunterladen = async (id: number, format: "a5" | "a4") => {
    const r = await utils.rezepte.pdf.fetch({ id, format });
    pdfHerunterladen(r);
  };
  const qesFaehig = (g: RegisterGruppe) =>
    g.status === "finalisiert" &&
    (g.typ !== "attest" || g.ausfertigungen.length === 0);

  return (
    <div>
      <div className="mb-6 flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="flex items-center gap-2 text-xl font-semibold tracking-tight">
            <FileSignature className="h-5 w-5 text-teal-700" /> Rezepte &amp; Atteste
          </h1>
          <p className="mt-1 text-sm text-neutral-500">
            Entwürfe und finale Dokumente durchsuchen, sortieren, versioniert bearbeiten und signieren.
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button variant="outline" onClick={() => setEditor({ typ: "rezept", id: null })}><Plus className="mr-1 h-4 w-4" />Privatrezept</Button>
          <Button variant="outline" onClick={() => setEditor({ typ: "attest", id: null })}><Plus className="mr-1 h-4 w-4" />Attest / AU</Button>
          <Button onClick={() => setEditor({ typ: "praxisbedarf", id: null })}><Plus className="mr-1 h-4 w-4" />Praxisbedarf</Button>
        </div>
      </div>

      <div className="mb-4 flex flex-wrap items-center gap-2">
        <div className="relative w-72 max-w-full">
          <Search className="absolute left-2.5 top-2.5 h-4 w-4 text-neutral-400" />
          <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Patient, Inhalt, Ersteller oder ID …" className="pl-8" />
        </div>
        <Select value={typFilter} onValueChange={setTypFilter}>
          <SelectTrigger className="w-48"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="alle">Alle Dokumenttypen</SelectItem>
            <SelectItem value="rezept">Privatrezepte</SelectItem>
            <SelectItem value="attest">Atteste + AU</SelectItem>
            <SelectItem value="praxisbedarf">Praxisbedarf</SelectItem>
          </SelectContent>
        </Select>
        <Select value={statusFilter} onValueChange={setStatusFilter}>
          <SelectTrigger className="w-40"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="alle">Alle Status</SelectItem>
            <SelectItem value="entwurf">Entwürfe</SelectItem>
            <SelectItem value="finalisiert">Finalisiert</SelectItem>
          </SelectContent>
        </Select>
      </div>

      <div className="overflow-x-auto rounded-lg border border-neutral-200 bg-white">
        <table className="w-full min-w-[1050px] text-sm">
          <thead>
            <tr className="border-b border-neutral-200 bg-neutral-50 text-left text-xs text-neutral-500">
              <th className="px-3 py-2.5 font-medium"><button onClick={() => sortieren("typ")}>Dokument{sortIcon("typ")}</button></th>
              <th className="px-3 py-2.5 font-medium">Inhalt</th>
              <th className="px-3 py-2.5 font-medium"><button onClick={() => sortieren("patient")}>Patient / Bezug{sortIcon("patient")}</button></th>
              <th className="px-3 py-2.5 font-medium"><button onClick={() => sortieren("updatedAt")}>Geändert{sortIcon("updatedAt")}</button></th>
              <th className="px-3 py-2.5 font-medium"><button onClick={() => sortieren("version")}>Version{sortIcon("version")}</button></th>
              <th className="px-3 py-2.5 font-medium"><button onClick={() => sortieren("status")}>Status{sortIcon("status")}</button></th>
              <th className="px-3 py-2.5 font-medium"><button onClick={() => sortieren("qes")}>QES{sortIcon("qes")}</button></th>
            </tr>
          </thead>
          <tbody>
            {gruppen.length === 0 && (
              <tr><td colSpan={7} className="px-4 py-10 text-center text-neutral-400">
                {liste.isLoading ? "Dokumente werden geladen …" : "Keine Dokumente für Suche/Filter."}
              </td></tr>
            )}
            {gruppen.map((g) => (
              <tr key={g.gruppeId ?? g.id} onClick={() => setSeitenmenueId(g.id)} className="cursor-pointer border-b border-neutral-100 last:border-0 hover:bg-teal-50/50">
                <td className="px-3 py-2.5">
                  <div className="font-medium text-neutral-800">{REZEPT_TYP_LABEL[g.typ]} <span className="text-xs text-neutral-400">#{g.id}</span></div>
                  {g.ausfertigungen.length > 0 && <div className="mt-0.5 text-xs text-neutral-400">{g.ausfertigungen.join(" + ")}</div>}
                </td>
                <td className="max-w-[340px] px-3 py-2.5"><span className="line-clamp-2 text-neutral-600">{g.kurztext}</span></td>
                <td className="px-3 py-2.5 text-neutral-600">{g.patient?.name ?? "Zur Anwendung in der Praxis"}</td>
                <td className="px-3 py-2.5 text-xs text-neutral-500">{new Date(g.updatedAt).toLocaleString("de-DE")}</td>
                <td className="px-3 py-2.5 text-neutral-600">v{g.aktuelleVersion}</td>
                <td className="px-3 py-2.5">
                  <Badge variant={g.status === "finalisiert" ? "default" : "secondary"}>{g.status}</Badge>
                  {g.gesperrt && <Lock className="ml-1 inline h-3.5 w-3.5 text-amber-700" />}
                </td>
                <td className="px-3 py-2.5">{qesBadge(g.qesStatus)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {liste.error && <p className="mt-2 text-sm text-red-600">{liste.error.message}</p>}

      <Sheet open={seitenmenueId !== null} onOpenChange={(o) => !o && setSeitenmenueId(null)}>
        <SheetContent className="w-[360px] overflow-y-auto">
          <SheetHeader><SheetTitle>{gewaehlt ? REZEPT_TYP_LABEL[gewaehlt.typ] : "Dokument"}</SheetTitle></SheetHeader>
          {gewaehlt && (
            <div className="mt-4 space-y-2">
              <p className="text-sm text-neutral-500">
                #{gewaehlt.id} · {gewaehlt.patient?.name ?? "Praxisbedarf"} · v{gewaehlt.aktuelleVersion} · {gewaehlt.status}
              </p>
              <p className="rounded-md bg-neutral-50 p-3 text-sm text-neutral-600">{gewaehlt.kurztext}</p>
              {gewaehlt.gesperrt && (
                <p className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900">
                  QES-Sperre aktiv ({gewaehlt.qesStatus}). Bearbeiten, Löschen und erneutes Signieren sind gesperrt.
                </p>
              )}
              <RezeptVorschauButton id={gewaehlt.id} titel={`${REZEPT_TYP_LABEL[gewaehlt.typ]} #${gewaehlt.id}`} />
              <Button className="w-full" variant="outline" disabled={gewaehlt.gesperrt} onClick={() => setEditor({ typ: gewaehlt.typ, id: gewaehlt.id })}>
                <Pencil className="mr-1.5 h-4 w-4" />{gewaehlt.status === "entwurf" ? "Entwurf bearbeiten" : "Neue Version bearbeiten"}
              </Button>
              {gewaehlt.status === "entwurf" && !gewaehlt.gesperrt && (
                <Button className="w-full" disabled={finalisieren.isPending} onClick={() => finalisieren.mutate({ id: gewaehlt.id, basisVersion: gewaehlt.aktuelleVersion })}>
                  Finalisieren
                </Button>
              )}
              {gewaehlt.ids.map((id) => (
                <div key={id} className="grid grid-cols-2 gap-2">
                  <Button variant="outline" size="sm" onClick={() => herunterladen(id, "a5")}><FileDown className="mr-1 h-4 w-4" />A5{gewaehlt.ids.length > 1 ? ` #${id}` : ""}</Button>
                  <Button variant="outline" size="sm" onClick={() => herunterladen(id, "a4")}><FileDown className="mr-1 h-4 w-4" />A4{gewaehlt.ids.length > 1 ? ` #${id}` : ""}</Button>
                </div>
              ))}
              {qesFaehig(gewaehlt) && (
                <Button className="w-full" variant="outline" onClick={() => setQesId(gewaehlt.id)}>
                  <FileSignature className="mr-1.5 h-4 w-4" />
                  {gewaehlt.gesperrt ? "QES-Status / Abschluss" : "QES signieren + senden"}
                </Button>
              )}
              <Button className="w-full" variant="ghost" disabled={gewaehlt.gesperrt} onClick={() => setLoescheGruppe(gewaehlt)}>
                <Trash2 className="mr-1.5 h-4 w-4 text-red-600" /><span className="text-red-600">Löschen</span>
              </Button>
            </div>
          )}
        </SheetContent>
      </Sheet>

      {editor && (
        <RezeptEditorDialog
          offen
          typ={editor.typ}
          rezeptId={editor.id}
          onSchliessen={() => setEditor(null)}
          onGespeichert={() => { setEditor(null); setSeitenmenueId(null); void neuLaden(); }}
        />
      )}
      <QesRezeptDialog rezeptId={qesId} onSchliessen={() => setQesId(null)} onChanged={() => void neuLaden()} />

      <AlertDialog open={loescheGruppe !== null} onOpenChange={(o) => !o && setLoescheGruppe(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Dokument{loescheGruppe && loescheGruppe.ids.length > 1 ? "paar" : ""} löschen?</AlertDialogTitle>
            <AlertDialogDescription>
              {loescheGruppe?.ids.length ? `${loescheGruppe.ids.length} Dokument(e) und alle zugehörigen Versionen werden entfernt. ` : ""}
              Die Löschung wird im Löschprotokoll festgehalten. QES-gesperrte Dokumente sind hiervon ausgenommen.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Abbrechen</AlertDialogCancel>
            <AlertDialogAction className="bg-red-600 hover:bg-red-700" onClick={() => loescheGruppe && loeschen.mutate({ id: loescheGruppe.id, grund: "Löschung über Dokumentenregister" })}>
              Löschen
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
