// Per-API-key access control: a DB written by the previous schema (apiKeys
// without the access columns, schemaVersion 1) upgrades in place; every existing
// key stays unrestricted. Backup export/import carries access, and older backups restore
// as unrestricted.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { SCHEMA_VERSION } from "../../src/lib/db/schema.js";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

let tempDir;
const originalDataDir = process.env.DATA_DIR;

function writeLegacyDb(dir) {
  // The apiKeys DDL as it was before the access columns + a stamped v1 _meta.
  fs.mkdirSync(path.join(dir, "db"), { recursive: true });
  const db = new DatabaseSync(path.join(dir, "db", "data.sqlite"));
  db.exec(`CREATE TABLE _meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`);
  db.exec(`INSERT INTO _meta(key, value) VALUES ('schemaVersion', '1'), ('backupSchemaVersion', '1')`);
  db.exec(`CREATE TABLE apiKeys (id TEXT PRIMARY KEY, key TEXT UNIQUE NOT NULL, name TEXT, machineId TEXT, isActive INTEGER DEFAULT 1, createdAt TEXT NOT NULL)`);
  const ins = db.prepare(`INSERT INTO apiKeys(id, key, name, machineId, isActive, createdAt) VALUES (?, ?, ?, ?, ?, ?)`);
  ins.run("k1", "sk-legacy-one", "Default Key", "m", 1, "2026-09-01T00:00:00.000Z");
  ins.run("k2", "sk-legacy-two", "paused", "m", 0, "2026-09-02T00:00:00.000Z");
  db.close();
}

async function boot() {
  delete global._dbAdapter;
  vi.resetModules();
  const db = await import("@/lib/db/index.js");
  const { getAdapter } = await import("@/lib/db/driver.js");
  return { db, adapter: await getAdapter() };
}

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-key-access-"));
  process.env.DATA_DIR = tempDir;
});

afterEach(() => {
  try { global._dbAdapter?.instance?.close?.(); } catch {}
  delete global._dbAdapter;
  if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
  if (originalDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = originalDataDir;
});

describe("apiKeys access columns: upgrade from the previous schema", () => {
  it("adds the columns, keeps every row, and reads every existing key as unrestricted", async () => {
    writeLegacyDb(tempDir);
    const { db, adapter } = await boot();

    const cols = adapter.all(`PRAGMA table_info(apiKeys)`).map((c) => c.name);
    expect(cols).toEqual(expect.arrayContaining(["accessRestricted", "accessAllow", "accessBlock"]));

    const keys = await db.getApiKeys();
    expect(keys.map(k => k.monthlyCostLimitUsd)).toEqual([null, null]);
    expect(keys.map((k) => [k.id, k.name, k.isActive, k.access])).toEqual([
      ["k1", "Default Key", true, { restricted: false, allow: [] }],
      ["k2", "paused", false, { restricted: false, allow: [] }],
    ]);
    expect(await db.validateApiKey("sk-legacy-one")).toBe(true);
    expect((await db.getApiKeyByKey("sk-legacy-one")).access.restricted).toBe(false);

    // The schema bump took the pre-change safety backup.
    const backups = fs.readdirSync(path.join(tempDir, "db", "backups"));
    expect(backups.some((d) => d.startsWith(`schema-1-to-${SCHEMA_VERSION}`))).toBe(true);
  });

  it("persists access through update, new keys default to unrestricted", async () => {
    writeLegacyDb(tempDir);
    const { db } = await boot();
    const updated = await db.updateApiKey("k1", { access: { restricted: true, allow: ["Main", "cx/gpt-5"] } });
    expect(updated.access).toEqual({ restricted: true, allow: ["Main", "cx/gpt-5"] });
    expect((await db.getApiKeyById("k1")).access).toEqual({ restricted: true, allow: ["Main", "cx/gpt-5"] });
    // Unrelated updates (pause/resume) keep the access.
    await db.updateApiKey("k1", { isActive: false });
    expect((await db.getApiKeyById("k1")).access.restricted).toBe(true);

    const created = await db.createApiKey("fresh", "machine-1");
    expect(created.access).toEqual({ restricted: false, allow: [] });
    expect((await db.getApiKeyById(created.id)).access).toEqual({ restricted: false, allow: [] });
  });

  it("creates a key with both limits and preserves each independently across updates and restore", async () => {
    const { db } = await boot();
    const keys = await import("@/app/api/keys/route.js");
    const single = await import("@/app/api/keys/[id]/route.js");
    const payload = (body) => ({ json: async () => body });
    const access = { restricted: true, block: ["Main"] };
    const create = (access) => keys.POST(payload({ name: "limited", monthlyCostLimitUsd: 10, access }));
    expect((await create({ ...access, allow: [] })).status).toBe(400);
    const created = await (await create(access)).json();
    expect(created.access).toEqual(access);
    const update = (fields) => single.PUT(payload(fields), { params: Promise.resolve({ id: created.id }) });
    expect((await (await update({ monthlyCostLimitUsd: 5 })).json()).key.access).toEqual(access);
    const next = { restricted: true, block: ["openai/model-b"] };
    expect((await (await update({ access: next })).json()).key.monthlyCostLimitUsd).toBe(5);
    const backup = await db.exportDb();
    await update({ access: { restricted: false } });
    await db.importDb(backup);
    expect(await db.getApiKeyById(created.id)).toMatchObject({ access: next, monthlyCostLimitUsd: 5 });
  });

  it("export/import round-trips access; a backup without access restores unrestricted; malformed access is refused", async () => {
    writeLegacyDb(tempDir);
    const { db } = await boot();
    await db.updateApiKey("k1", { access: { restricted: true, allow: ["Main"] } });
    const dump = await db.exportDb();
    expect(dump.apiKeys.find((k) => k.id === "k1").access).toEqual({ restricted: true, allow: ["Main"] });

    await db.importDb(dump);
    expect((await db.getApiKeyById("k1")).access).toEqual({ restricted: true, allow: ["Main"] });

    const legacy = { ...dump, apiKeys: dump.apiKeys.map(({ access, ...rest }) => rest) };
    await db.importDb(legacy);
    expect((await db.getApiKeyById("k1")).access).toEqual({ restricted: false, allow: [] });

    const bad = { ...dump, apiKeys: [{ ...dump.apiKeys[0], access: { restricted: "yes", allow: [] } }] };
    await expect(db.importDb(bad)).rejects.toThrow(/access/);
    // The failed import rolled back: the previous rows are still there.
    expect((await db.getApiKeys()).length).toBe(2);
  });
});

describe("monthly API Cost quotas", () => {
  it("counts recorded, deduplicated cost per key and UTC month, including spend before a cap was set", async () => {
    const { db } = await boot();
    const { enforceKeyAccess, getKeyAccessContext } = await import("@/sse/services/keyAccess.js");
    const { key, id } = await db.createApiKey("Test", "machine");
    const request = new Request("http://localhost/v1/chat/completions?key=" + key);
    const gate = async () => enforceKeyAccess(await getKeyAccessContext(request), "openai/quota-test");
    await db.updatePricing({ openai: { "quota-test": { input: 1, output: 1 } } });
    const usage = (timestamp, apiKey = key) => db.saveRequestUsage({
      timestamp, apiKey, provider: "openai", model: "quota-test", tokens: { prompt_tokens: 500000 },
    });

    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2026-12-31T23:59:59.999Z"));
      await usage("2026-11-30T23:59:59.999Z");
      await usage("2026-12-01T00:00:00.000Z");
      await usage("2026-12-01T00:00:00.000Z"); // duplicate completion
      await usage("2026-12-01T00:00:00.000Z", "different-key");
      const capped = await db.updateApiKey(id, { monthlyCostLimitUsd: 0.75 });
      expect(capped.monthlyUsage).toEqual({ spentUsd: 0.5, resetsAt: "2027-01-01T00:00:00.000Z" });
      expect(await gate()).toBeNull();
      await usage("2026-12-31T23:59:59.999Z"); // admitted request finishes over budget
      expect((await gate()).status).toBe(429);
      await db.updateApiKey(id, { monthlyCostLimitUsd: 2 });
      expect(await gate()).toBeNull();
      await db.updateApiKey(id, { monthlyCostLimitUsd: 1 });
      expect((await gate()).status).toBe(429);
      vi.setSystemTime(new Date("2027-01-01T00:00:00.000Z"));
      expect(await gate()).toBeNull();
      await usage("2027-01-01T00:00:00.000Z");
      expect((await db.getApiKeyById(id, { includeUsage: true })).monthlyUsage.spentUsd).toBe(0.5);
    } finally {
      vi.useRealTimers();
    }
  });

  it("validates create/update, preserves omitted limits, and clears a cap with null", async () => {
    const { db, adapter } = await boot();
    const keys = await import("@/app/api/keys/route.js");
    const single = await import("@/app/api/keys/[id]/route.js");
    const payload = (body) => ({ json: async () => body });
    const create = (fields) => keys.POST(payload({ name: "test", ...fields }));
    const unlimited = await (await create({})).json();
    expect(unlimited.monthlyCostLimitUsd).toBeNull();
    const created = await (await create({ monthlyCostLimitUsd: 0 })).json();
    const params = { params: Promise.resolve({ id: created.id }) };
    const update = (fields) => single.PUT(payload(fields), params);
    for (const invalid of [-1, "1", false, {}, Infinity]) {
      expect((await create({ monthlyCostLimitUsd: invalid })).status).toBe(400);
      expect((await update({ monthlyCostLimitUsd: invalid })).status).toBe(400);
    }
    expect((await (await update({ isActive: false })).json()).key.monthlyCostLimitUsd).toBe(0);
    await db.updatePricing({ openai: { "quota-test": { input: 1, output: 1 } } });
    const usage = { apiKey: created.key, provider: "openai", model: "quota-test", tokens: { prompt_tokens: 500000 } };
    await db.saveRequestUsage(usage);
    const backup = await db.exportDb();
    const cleared = await (await update({ monthlyCostLimitUsd: null })).json();
    expect(cleared.key.monthlyCostLimitUsd).toBeNull();
    expect(cleared.key.monthlyUsage).toBeUndefined();

    adapter.close();
    process.env.DATA_DIR = path.join(tempDir, "restore");
    const { db: restored } = await boot();
    await restored.importDb(backup);
    const readKey = () => restored.getApiKeyById(created.id, { includeUsage: true });
    expect(await readKey()).toMatchObject({ monthlyCostLimitUsd: 0, monthlyUsage: { spentUsd: 0.5 } });
    await restored.saveRequestUsage({ ...usage, timestamp: new Date().toISOString() });
    await restored.importDb(backup);
    expect((await readKey()).monthlyUsage.spentUsd).toBe(1);
  });
});
