import { useEffect, useMemo, useState } from "react";
import { trpc } from "@/providers/trpc";
import { findeArtikelNachName } from "@contracts/artikel";
import type { ProduktKurz } from "@/components/ProduktSuche";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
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
import { Loader2, Plus } from "lucide-react";

export interface ArtikelKatalogEintrag {
  id: number;
  name: string;
  importNamen?: string | null;
}

export interface ArtikelDefaults {
  einheit?: string;
  preisNetto?: string;
  ustSatz?: number;
  kategorie?: "leistung" | "auslage";
  beschreibung?: string;
}

/** Zeigt bei einem echten Katalog-Neubegriff ein bestätigbares Speicher-Angebot. */
export function ArtikelSpeicherVorschlag({
  produkte,
  name,
  defaults,
  onSaved,
  className,
}: {
  produkte: ArtikelKatalogEintrag[];
  name: string;
  defaults?: ArtikelDefaults;
  onSaved: (produkt: ProduktKurz) => void;
  className?: string;
}) {
  const utils = trpc.useUtils();
  const treffer = useMemo(() => findeArtikelNachName(produkte, name), [produkte, name]);
  const [offen, setOffen] = useState(false);
  const [fehler, setFehler] = useState<string | null>(null);
  const [form, setForm] = useState({
    name: "",
    einheit: "Stück",
    preisNetto: "0",
    ustSatz: 0,
    kategorie: "leistung" as "leistung" | "auslage",
    beschreibung: "",
  });
  const erstellen = trpc.products.create.useMutation();

  useEffect(() => {
    if (!offen) return;
    setForm({
      name: name.trim(),
      einheit: defaults?.einheit ?? "Stück",
      preisNetto: defaults?.preisNetto ?? "0",
      ustSatz: defaults?.ustSatz ?? 0,
      kategorie: defaults?.kategorie ?? "leistung",
      beschreibung: defaults?.beschreibung ?? "",
    });
    setFehler(null);
  }, [offen, name, defaults?.einheit, defaults?.preisNetto, defaults?.ustSatz, defaults?.kategorie, defaults?.beschreibung]);

  if (treffer || name.trim().length < 2) return null;

  const speichern = async () => {
    setFehler(null);
    try {
      const r = await erstellen.mutateAsync({
        name: form.name.trim(),
        einheit: form.einheit.trim() || "Stück",
        preisNetto: form.preisNetto.trim().replace(",", ".") || "0",
        ustSatz: form.ustSatz,
        kategorie: form.kategorie,
        beschreibung: form.beschreibung.trim() || null,
      });
      if (!r.produkt) throw new Error("Artikel wurde gespeichert, konnte aber nicht geladen werden.");
      await utils.products.list.invalidate();
      onSaved(r.produkt);
      setOffen(false);
    } catch (e) {
      setFehler(e instanceof Error ? e.message : "Artikel konnte nicht gespeichert werden.");
    }
  };

  return (
    <div className={className}>
      <button
        type="button"
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => setOffen(true)}
        className="mt-1 flex items-center gap-1.5 rounded-md bg-teal-50 px-2 py-1 text-left text-xs font-medium text-teal-800 hover:bg-teal-100"
        title="Diesen Begriff als neuen Artikel im Produktstamm speichern"
      >
        <Plus className="h-3.5 w-3.5 shrink-0" />
        <span>„{name.trim()}“ ist neu — im Katalog speichern</span>
      </button>

      <Dialog open={offen} onOpenChange={setOffen}>
        <DialogContent className="z-[80] max-w-lg">
          <DialogHeader>
            <DialogTitle>Neuen Artikel im Produktstamm anlegen</DialogTitle>
          </DialogHeader>
          <div className="space-y-3">
            <p className="text-xs text-neutral-500">
              Der eingegebene Text bleibt im aktuellen Formular erhalten. Nach dem Speichern steht der Artikel auch überall im Katalog bereit.
            </p>
            <div>
              <Label>Name *</Label>
              <Input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <Label>Einheit</Label>
                <Input value={form.einheit} onChange={(e) => setForm({ ...form, einheit: e.target.value })} />
              </div>
              <div>
                <Label>Nettopreis (€)</Label>
                <Input inputMode="decimal" value={form.preisNetto} onChange={(e) => setForm({ ...form, preisNetto: e.target.value })} />
              </div>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <Label>USt</Label>
                <Select value={String(form.ustSatz)} onValueChange={(v) => setForm({ ...form, ustSatz: Number(v) })}>
                  <SelectTrigger><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="0">0 %</SelectItem>
                    <SelectItem value="7">7 %</SelectItem>
                    <SelectItem value="19">19 %</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <div>
                <Label>Kategorie</Label>
                <Select value={form.kategorie} onValueChange={(v) => setForm({ ...form, kategorie: v as typeof form.kategorie })}>
                  <SelectTrigger><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="leistung">Leistung</SelectItem>
                    <SelectItem value="auslage">Auslage</SelectItem>
                  </SelectContent>
                </Select>
              </div>
            </div>
            <div>
              <Label>Beschreibung (optional)</Label>
              <Textarea rows={2} value={form.beschreibung} onChange={(e) => setForm({ ...form, beschreibung: e.target.value })} />
            </div>
            {fehler && <p className="text-sm text-red-600">{fehler}</p>}
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setOffen(false)}>Abbrechen</Button>
            <Button onClick={speichern} disabled={erstellen.isPending || !form.name.trim()}>
              {erstellen.isPending ? <Loader2 className="mr-1.5 h-4 w-4 animate-spin" /> : <Plus className="mr-1.5 h-4 w-4" />}
              Artikel speichern
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
