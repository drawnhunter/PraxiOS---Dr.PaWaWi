// ── Rezepte & Atteste in der Patientenakte — gemeinsamer Lebenszyklus ───────
import { useState } from "react";
import { trpc } from "@/providers/trpc";
import { pdfHerunterladen } from "@/lib/downloads";
import { REZEPT_TYP_LABEL } from "@contracts/rezepte";
import type { AttestInhalt, RezeptInhalt } from "@contracts/rezepte";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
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
import { FileDown, FileSignature, Lock, Pencil, Plus, Trash2 } from "lucide-react";

function kurztext(typ: "rezept" | "attest" | "praxisbedarf", roh: string): string {
  try {
    const i = JSON.parse(roh) as RezeptInhalt | AttestInhalt;
    if (typ === "rezept" || typ === "praxisbedarf") {
      return (i as RezeptInhalt).medikamente.map((m) => [m.name, m.staerke].filter(Boolean).join(" ")).join(", ");
    }
    const a = i as AttestInhalt;
    if (a.art === "krankschreibung") {
      return `AU ${a.auVon ?? "offen"}–${a.auBis ?? "offen"}${a.ausfertigung === "krankenkasse" ? " · Kassenexemplar" : " · Arbeitgeberexemplar"}`;
    }
    return a.text || "Ärztliches Attest";
  } catch {
    return "Inhalt nicht lesbar";
  }
}

export function RezepteSection({ patientId }: { patientId: number }) {
  const utils = trpc.useUtils();
  const liste = trpc.rezepte.liste.useQuery({ patientId });
  const kunde = trpc.customers.get.useQuery({ id: patientId });
  const [editor, setEditor] = useState<{ typ: "rezept" | "attest"; id: number | null } | null>(null);
  const [qesId, setQesId] = useState<number | null>(null);
  const [loescheId, setLoescheId] = useState<number | null>(null);

  const neuLaden = async () => {
    await Promise.all([
      utils.rezepte.liste.invalidate({ patientId }),
      utils.rezepte.register.invalidate(),
      utils.rezepte.letzte.invalidate(),
      utils.customers.get.invalidate({ id: patientId }),
    ]);
  };
  const finalisieren = trpc.rezepte.finalisieren.useMutation({ onSuccess: neuLaden });
  const loeschen = trpc.rezepte.loeschen.useMutation({
    onSuccess: async () => { setLoescheId(null); await neuLaden(); },
  });
  const pdf = async (id: number, format: "a5" | "a4") => {
    const r = await utils.rezepte.pdf.fetch({ id, format });
    pdfHerunterladen(r);
  };

  return (
    <section className="rounded-lg border border-neutral-200 bg-white p-5">
      <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-sm font-medium text-neutral-700">Rezepte &amp; Atteste</h2>
          <p className="mt-0.5 text-xs text-neutral-400">
            Entwürfe und finale Versionen bearbeiten, Vorschau öffnen oder per QES signieren.
          </p>
        </div>
        <div className="flex gap-2">
          <Button variant="outline" size="sm" onClick={() => setEditor({ typ: "rezept", id: null })}><Plus className="mr-1 h-4 w-4" />Privatrezept</Button>
          <Button variant="outline" size="sm" onClick={() => setEditor({ typ: "attest", id: null })}><Plus className="mr-1 h-4 w-4" />Attest / AU</Button>
        </div>
      </div>

      {(liste.data ?? []).length === 0 ? (
        <p className="text-sm text-neutral-400">Noch keine Rezepte oder Atteste erstellt.</p>
      ) : (
        <div className="space-y-2">
          {(liste.data ?? []).map((r) => {
            const inhalt = JSON.parse(r.inhalt) as AttestInhalt;
            const qesMoeglich = r.status === "finalisiert" &&
              (r.typ === "rezept" || (r.typ === "attest" && inhalt.art === "attest"));
            return (
              <div key={r.id} className="rounded-md border border-neutral-100 px-3 py-2.5">
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <Badge variant="outline">{REZEPT_TYP_LABEL[r.typ]}</Badge>
                      <Badge variant={r.status === "finalisiert" ? "default" : "secondary"}>{r.status}</Badge>
                      <span className="text-xs text-neutral-400">v{r.aktuelleVersion}</span>
                      {r.gesperrt && <span className="inline-flex items-center text-xs text-amber-700"><Lock className="mr-1 h-3 w-3" />{r.qesStatus}</span>}
                    </div>
                    <div className="mt-1 max-w-2xl truncate text-sm text-neutral-700">{kurztext(r.typ, r.inhalt)}</div>
                    <div className="mt-0.5 text-xs text-neutral-400">
                      {new Date(r.createdAt).toLocaleDateString("de-DE")} · {r.ersteller?.name ?? "System"}
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-1">
                    <RezeptVorschauButton id={r.id} titel={`${REZEPT_TYP_LABEL[r.typ]} #${r.id}`} />
                    <Button variant="ghost" size="sm" disabled={r.gesperrt} onClick={() => setEditor({ typ: r.typ === "praxisbedarf" ? "rezept" : r.typ, id: r.id })}>
                      <Pencil className="h-4 w-4" />
                    </Button>
                    {r.status === "entwurf" && !r.gesperrt && (
                      <Button variant="ghost" size="sm" onClick={() => finalisieren.mutate({ id: r.id, basisVersion: r.aktuelleVersion })}>Finalisieren</Button>
                    )}
                    <Button variant="ghost" size="sm" onClick={() => pdf(r.id, "a5")}><FileDown className="mr-1 h-4 w-4" />A5</Button>
                    <Button variant="ghost" size="sm" onClick={() => pdf(r.id, "a4")}><FileDown className="mr-1 h-4 w-4" />A4</Button>
                    {qesMoeglich && (
                      <Button variant="ghost" size="sm" onClick={() => setQesId(r.id)}><FileSignature className="mr-1 h-4 w-4" />{r.gesperrt ? "QES-Status" : "QES"}</Button>
                    )}
                    <Button variant="ghost" size="sm" className="text-red-600" disabled={r.gesperrt} onClick={() => setLoescheId(r.id)}><Trash2 className="h-4 w-4" /></Button>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}
      {liste.error && <p className="mt-2 text-sm text-red-600">{liste.error.message}</p>}

      {editor && (
        <RezeptEditorDialog
          offen
          typ={editor.typ}
          rezeptId={editor.id}
          patientId={editor.id ? null : patientId}
          patientName={kunde.data?.name ?? ""}
          onSchliessen={() => setEditor(null)}
          onGespeichert={() => { setEditor(null); void neuLaden(); }}
        />
      )}
      <QesRezeptDialog rezeptId={qesId} onSchliessen={() => setQesId(null)} onChanged={() => void neuLaden()} />

      <AlertDialog open={loescheId !== null} onOpenChange={(o) => !o && setLoescheId(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Dokument und Versionen löschen?</AlertDialogTitle>
            <AlertDialogDescription>
              Bei einer AU werden beide Ausfertigungen entfernt. QES-gesperrte Dokumente können nicht gelöscht werden.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Abbrechen</AlertDialogCancel>
            <AlertDialogAction className="bg-red-600 hover:bg-red-700" onClick={() => loescheId && loeschen.mutate({ id: loescheId, grund: "Löschung über Patientenakte" })}>
              Löschen
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  );
}
