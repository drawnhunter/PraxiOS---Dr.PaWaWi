import { useEffect, useState } from "react";
import { trpc } from "@/providers/trpc";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from "@/components/ui/dialog";
import { Loader2, Lock } from "lucide-react";

export function QesRezeptDialog({
  rezeptId,
  onSchliessen,
  onChanged,
}: {
  rezeptId: number | null;
  onSchliessen: () => void;
  onChanged: () => void;
}) {
  const [email, setEmail] = useState("");
  const [notiz, setNotiz] = useState("");
  const [signingUrl, setSigningUrl] = useState<string | null>(null);
  const [fehler, setFehler] = useState<string | null>(null);
  const status = trpc.rezepte.qesStatus.useQuery(
    { id: rezeptId ?? 0 },
    { enabled: rezeptId !== null },
  );

  useEffect(() => {
    setEmail("");
    setNotiz("");
    setSigningUrl(null);
    setFehler(null);
  }, [rezeptId]);
  useEffect(() => {
    const d = status.data;
    if (!d?.vorhanden) return;
    setSigningUrl(d.status === "abgelehnt" ? null : d.signingUrl);
    if (d.apothekeEmail && !email) setEmail(d.apothekeEmail);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status.data]);

  const signieren = trpc.rezepte.qesSignieren.useMutation({
    onSuccess: async (r) => {
      setSigningUrl(r.signingUrl);
      await status.refetch();
      onChanged();
    },
    onError: (e) => setFehler(e.message),
  });
  const fertigstellen = trpc.rezepte.qesFertigstellen.useMutation({
    onSuccess: () => {
      onChanged();
      onSchliessen();
    },
    onError: (e) => setFehler(e.message),
  });

  const d = status.data;
  const fertig = d?.vorhanden && d.fertig;
  const abgelehnt = d?.vorhanden && d.status === "abgelehnt";
  const abgeschlossen = d?.vorhanden && (
    d.status === "versandt" || (d.status === "signiert" && Boolean(d.signiertesDokumentId))
  );

  return (
    <Dialog open={rezeptId !== null} onOpenChange={(o) => !o && onSchliessen()}>
      <DialogContent className="z-[60] max-w-lg">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Lock className="h-4 w-4" /> QES signieren + senden
            {d?.vorhanden && <Badge variant="outline">v{d.rezeptVersion}</Badge>}
          </DialogTitle>
        </DialogHeader>
        <div className="space-y-3">
          <p className="text-sm text-neutral-500">
            Qualifizierte elektronische Signatur über Sproof. Ab dem Signaturauftrag ist die
            betreffende Dokumentversion gegen Bearbeiten, Löschen und erneutes Signieren gesperrt.
          </p>
          {status.isLoading && <p className="text-sm text-neutral-500"><Loader2 className="mr-2 inline h-4 w-4 animate-spin" />Status wird geladen …</p>}
          {abgelehnt && (
            <div className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900">
              Der Auftrag wurde abgelehnt oder ist abgelaufen. Das Dokument ist wieder bearbeitbar;
              du kannst einen neuen Signaturauftrag starten.
            </div>
          )}
          {abgeschlossen && (
            <div className="rounded-md bg-teal-50 px-3 py-2 text-sm text-teal-900">
              Status: <strong>{d.status}</strong>. Diese Version bleibt dauerhaft gesperrt.
            </div>
          )}
          {!signingUrl && !abgeschlossen && (
            <>
              <div>
                <Label>Empfänger-E-Mail (optional, für den Versand nach der Signatur)</Label>
                <Input type="email" value={email} onChange={(e) => setEmail(e.target.value)} />
              </div>
              <div>
                <Label>Notiz an den Unterzeichner (optional)</Label>
                <Input value={notiz} onChange={(e) => setNotiz(e.target.value)} />
              </div>
            </>
          )}
          {signingUrl && !abgeschlossen && (
            <div className="rounded-md bg-amber-50 px-3 py-2 text-sm text-amber-900">
              Signaturauftrag läuft. Der Unterzeichner öffnet den Link und signiert.
              {fertig && <span className="mt-1 block font-medium text-green-800">Signiert — bereit zum Abschluss.</span>}
            </div>
          )}
          {fehler && <p className="text-sm text-red-600">{fehler}</p>}
          {status.error && <p className="text-sm text-red-600">{status.error.message}</p>}
        </div>
        <DialogFooter className="flex-wrap gap-2">
          <Button variant="ghost" onClick={onSchliessen}>Schließen</Button>
          {!signingUrl && !abgeschlossen && (
            <Button
              disabled={signieren.isPending || !rezeptId}
              onClick={() => rezeptId && signieren.mutate({
                id: rezeptId,
                apothekeEmail: email.trim() || undefined,
                notiz: notiz.trim() || undefined,
              })}
            >
              {signieren.isPending ? <Loader2 className="mr-1.5 h-4 w-4 animate-spin" /> : null}
              {abgelehnt ? "Neuen Auftrag starten" : "Signatur anfordern"}
            </Button>
          )}
          {signingUrl && !abgeschlossen && (
            <>
              <Button variant="outline" onClick={() => window.open(signingUrl, "_blank", "noopener")}>
                Signatur-Link öffnen
              </Button>
              {!fertig ? (
                <Button variant="outline" disabled={status.isRefetching} onClick={() => status.refetch()}>
                  {status.isRefetching ? "Prüfe …" : "Status prüfen"}
                </Button>
              ) : (
                <Button
                  disabled={fertigstellen.isPending || !rezeptId}
                  onClick={() => rezeptId && fertigstellen.mutate({ id: rezeptId, anApothekeSenden: Boolean(email.trim()) })}
                >
                  {fertigstellen.isPending ? "Hole signiertes PDF …" : email.trim() ? "Abschließen + senden" : "Abschließen (in Akte legen)"}
                </Button>
              )}
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
