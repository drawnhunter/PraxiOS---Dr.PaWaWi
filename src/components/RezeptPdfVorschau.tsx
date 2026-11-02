import { useEffect, useMemo, useState } from "react";
import { trpc } from "@/providers/trpc";
import { pdfHerunterladen } from "@/lib/downloads";
import { PdfCanvasVorschau } from "@/components/PdfCanvasVorschau";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Eye, FileDown, Loader2, X } from "lucide-react";

export interface RezeptPdfDatei {
  rezeptId?: number;
  ausfertigung?: "arbeitgeber" | "krankenkasse" | null;
  dateiname: string;
  base64: string;
}

function bytesAusBase64(base64: string): Uint8Array {
  const bin = atob(base64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

export function RezeptPdfDialog({
  offen,
  onOpenChange,
  dateien,
  titel = "Dokument-Vorschau",
}: {
  offen: boolean;
  onOpenChange: (offen: boolean) => void;
  dateien: RezeptPdfDatei[];
  titel?: string;
}) {
  const [aktiv, setAktiv] = useState(0);
  useEffect(() => setAktiv(0), [dateien, offen]);
  const datei = dateien[Math.min(aktiv, Math.max(0, dateien.length - 1))];
  const bytes = useMemo(() => datei ? bytesAusBase64(datei.base64) : null, [datei]);

  return (
    <Dialog open={offen} onOpenChange={onOpenChange}>
      <DialogContent className="z-[70] flex h-[92vh] w-[95vw] max-w-5xl flex-col p-4">
        <DialogHeader className="flex-row items-center justify-between space-y-0">
          <DialogTitle className="text-sm font-medium">{titel}</DialogTitle>
          <div className="flex items-center gap-2">
            {datei && (
              <Button variant="outline" size="sm" onClick={() => pdfHerunterladen(datei)}>
                <FileDown className="mr-1 h-4 w-4" /> Herunterladen
              </Button>
            )}
            <Button variant="ghost" size="sm" onClick={() => onOpenChange(false)}>
              <X className="h-4 w-4" />
            </Button>
          </div>
        </DialogHeader>
        {dateien.length > 1 && (
          <div className="flex gap-2">
            {dateien.map((d, i) => (
              <Button
                key={`${d.ausfertigung ?? "dokument"}-${i}`}
                size="sm"
                variant={i === aktiv ? "default" : "outline"}
                onClick={() => setAktiv(i)}
              >
                {d.ausfertigung === "krankenkasse" ? "Krankenkasse" : d.ausfertigung === "arbeitgeber" ? "Arbeitgeber" : `Dokument ${i + 1}`}
              </Button>
            ))}
          </div>
        )}
        <div className="min-h-0 flex-1">
          {bytes ? <PdfCanvasVorschau bytes={bytes} /> : (
            <div className="flex h-full items-center justify-center text-sm text-neutral-500">
              Keine PDF-Daten geladen.
            </div>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}

export function RezeptVorschauButton({
  id,
  titel,
  format = "a5",
  className,
}: {
  id: number;
  titel?: string;
  format?: "a5" | "a4";
  className?: string;
}) {
  const utils = trpc.useUtils();
  const [offen, setOffen] = useState(false);
  const [laedt, setLaedt] = useState(false);
  const [fehler, setFehler] = useState<string | null>(null);
  const [dateien, setDateien] = useState<RezeptPdfDatei[]>([]);

  const laden = async () => {
    setLaedt(true);
    setFehler(null);
    try {
      const r = await utils.rezepte.vorschauGespeichert.fetch({ id, format });
      setDateien(r.dateien);
      setOffen(true);
    } catch (e) {
      setFehler(e instanceof Error ? e.message : "PDF-Vorschau fehlgeschlagen.");
    } finally {
      setLaedt(false);
    }
  };

  return (
    <div className={className}>
      <Button variant="outline" size="sm" className="w-full" onClick={laden} disabled={laedt}>
        {laedt ? <Loader2 className="mr-1.5 h-4 w-4 animate-spin" /> : <Eye className="mr-1.5 h-4 w-4" />}
        Vorschau
      </Button>
      {fehler && <p className="mt-1 text-xs text-red-600">{fehler}</p>}
      <RezeptPdfDialog offen={offen} onOpenChange={setOffen} dateien={dateien} titel={titel} />
    </div>
  );
}
