# Banking- und Kanzlei-Schemafusion (ReWaWi v1.22.6 → PaWaWi v1.31.1)

## Zentrale Dateien

- `db/schema.ts`: `bankRegeln`, `belegKlaerungen`, `kanzleiLog`, `incomingInvoices.typ/betragBank/bezahltBetrag/freigabe/freigegebenAm/freigegebenVon`, `bankTransaktionen.kategorieId` + Index, `kategorien.typ`, `products.updatedAt`, `company_settings.steuerberaterEmail/bankKonto`
- `schema.sql`: identische DDL für Neuinstallationen
- `api/migrate.ts`: idempotente `NEUE_SPALTEN`, `NEUE_INDIZES`, `NEUE_TABELLEN_2`
- `api/middleware.ts`: `rechtQueryEines` mit Kanzlei-/Steuerberater-Allowlist und `kanzlei_log`
- `contracts/constants.ts`: neue Gruppenrechte `kanzlei` und `steuerberater` inkl. Standardgruppen

## Migration / Bestandsdaten

- `incoming_invoices`: `typ`, `betrag_bank`, `bezahlt_betrag`, `freigabe`, `freigegeben_am`, `freigegeben_von`; dazu kommen `ocr_text` und `ocr_status` aus der Mail-/Beleg-Synchronisation
- `bank_transaktionen`: `kategorie_id` + `bank_tx_kategorie_idx`
- `bank_regeln`: Regelwerk für Auto-Kategorisierung
- `beleg_klaerungen`: Rückfrage/Antwort/Status der Kanzlei
- `kanzlei_log`: GoBD-Leseprotokoll der Kanzlei-/Steuerberatergruppe
- `kategorien.typ`: `einnahme|ausgabe`
- `products.updated_at`: Optimistic Locking
- `company_settings`: `steuerberater_email`, `bank_konto`
- `translation_cache`: wird jetzt ebenfalls per Selbst-Migration angelegt

## Rechte und DSGVO

- Kanzlei = eigene Gruppe mit Lesezugriff nur auf Finanzdaten und Klärungen; jeder erlaubte Zugriff wird in `kanzlei_log` geschrieben.
- Steuerberater = dieselbe Finanzsicht, aber **ohne** `einrechnung.*` und ohne Belegdokumente.
- Patienten-/Praxisdaten sind nicht Teil der Allowlist. `customers.*` wird bewusst nicht freigegeben, weil PaWaWi-Patienten keine reinen Finanzkunden sind.
- `rechtQueryEines(["abrechnung", "kanzlei", "steuerberater"])` prüft Gruppenrechte und Pfad-Allowlist gemeinsam.

## Offene Restpunkte

- `zeitRouter`/`Zeiterfassung` und `nachweisRouter` werden bewusst nicht übernommen: ReWaWi-B2B-Spezifika bzw. außerhalb des aktuellen Pakets.
- ReWaWi-`kalenderRouter`/`termine` bleibt getrennt vom PaWaWi-Praxiswochenkalender (`calendarRouter`). iCal läuft über den separaten Namespace `kalenderTermine`.
- ReWaWi-Proforma-Statusmodell wird nicht übernommen; PaWaWi-`typ=standard|proforma` bleibt kanonisch.
- ReWaWi-`products.kategorie` als Freitext wird nicht übernommen; PaWaWi-ENUM `leistung|auslage` + `importNamen` + GOÄ bleibt kanonisch.

## Abnahme

- `tsc -b`, `vitest run`, `npm run build`, `node --check dist/boot.js` müssen grün sein.
- Kanzlei darf Rechnungen, Bank, Berichte, DATEV und Klärungen lesen, aber keine Patientenakte.
- Steuerberater erhält beim Belegzugriff 403 bzw. keinen Dokumentinhalt.
- Beleg-Teilzahlung, Freigabe, Kategorien/Regeln, Berichte und Kontierungen funktionieren auch auf Bestandsdatenbanken durch die idempotente Selbst-Migration.
