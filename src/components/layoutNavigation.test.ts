import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const layout = readFileSync(path.join(process.cwd(), "src", "components", "Layout.tsx"), "utf8");
const app = readFileSync(path.join(process.cwd(), "src", "App.tsx"), "utf8");

describe("Generische Navigation (ReWaWi-Angleichung)", () => {
  it("zeigt bisher verwaiste Belege und Statistik im Menü", () => {
    for (const pfad of ["/angebote", "/lieferscheine", "/bestellungen", "/lieferanten", "/statistik", "/berichte", "/klaerungen", "/kanzlei"]) {
      expect(layout).toContain(`to: "${pfad}"`);
    }
    expect(layout).toContain('label: "Mail"');
    expect(layout).toContain('label: "Banking"');
  });

  it("ordnet /kunden eindeutig Customers statt Patients zu", () => {
    expect(app).toContain('<Route path="/kunden" element={<Customers />} />');
    expect(app).not.toContain('<Route path="/kunden" element={<Patients />} />');
    expect(app).toContain('<Route path="/patienten" element={<Patients />} />');
  });
});
