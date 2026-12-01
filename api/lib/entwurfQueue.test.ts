import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";

const entwurf = {
  id: 42,
  empfaenger: "patient@example.invalid",
  cc: null,
  bcc: null,
  kontoId: 1,
  betreff: "Test",
  text: "Hallo",
  anhaenge: null,
  inReplyTo: null,
};
const db = {
  select: vi.fn(),
  query: { mailEntwuerfe: { findFirst: vi.fn() } },
  delete: vi.fn(),
  update: vi.fn(),
};

function kettenBuilder<T>(ergebnis: T) {
  const builder = {
    from: vi.fn(() => builder),
    where: vi.fn(() => builder),
    limit: vi.fn(() => ergebnis),
    set: vi.fn(() => builder),
  };
  return builder;
}

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers();
  db.select.mockReset();
  db.query.mailEntwuerfe.findFirst.mockReset();
  db.delete.mockReset();
  db.update.mockReset();
  db.select.mockImplementation(() => kettenBuilder([{ id: entwurf.id }]));
  db.query.mailEntwuerfe.findFirst.mockImplementation(async () => entwurf);
  db.delete.mockImplementation(() => kettenBuilder(undefined));
  db.update.mockImplementation(() => kettenBuilder(undefined));
  vi.doMock("../queries/connection", () => ({ getDb: () => db }));
  vi.doMock("./mailVersand", () => ({
    versendeMail: vi.fn(async () => ({ ok: true })),
  }));
});

afterEach(() => {
  vi.clearAllTimers();
  vi.clearAllMocks();
  vi.useRealTimers();
});

describe("Entwurf-Queue (Undo/Später)", () => {
  it("PaWaWi-Boot startet die Queue ausdrücklich", () => {
    const boot = readFileSync(path.join(process.cwd(), "api", "boot.ts"), "utf8");
    expect(boot).toContain('await import("./lib/entwurfQueue")');
    expect(boot).toContain("starteEntwurfQueue();");
  });

  it("verarbeitet fällige Ausgang-Entwürfe nach 15 Sekunden", async () => {
    const { starteEntwurfQueue } = await import("./entwurfQueue");
    starteEntwurfQueue();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(db.select).toHaveBeenCalled();
    expect(db.query.mailEntwuerfe.findFirst).toHaveBeenCalled();
    // Neues Verhalten (ReWaWi v1.21.7): erfolgreicher Versand setzt status=gesendet
    // (Soft-Delete/Papierkorb) statt den Entwurf hart zu löschen
    expect(db.update).toHaveBeenCalled();
    expect(db.delete).not.toHaveBeenCalled();
  });

  it("versendet einen bereits gesendeten Entwurf nicht erneut", async () => {
    db.query.mailEntwuerfe.findFirst.mockImplementation(async () => ({ ...entwurf, status: "gesendet" }));
    const { sendeEntwurf } = await import("./entwurfQueue");
    const { versendeMail } = await import("./mailVersand");
    const r = await sendeEntwurf(entwurf.id);
    expect(r.ok).toBe(false);
    expect(r.fehler).toContain("bereits versendet");
    expect(versendeMail).not.toHaveBeenCalled();
    expect(db.update).not.toHaveBeenCalled();
  });
});
