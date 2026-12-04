import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { stageRestoreArtifacts } from "../src/lib/backup/artifacts";
import { executeBackupRestore, BACKUP_FORMAT_VERSION } from "../src/lib/backup/bundle";
import { createZipBuffer } from "../src/lib/backup/zip";
import { prisma } from "../src/lib/db";
import { UPLOAD_DIR } from "../src/lib/receipts/preprocess";

test("partial publication rolls back replacements and keeps existing files", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ticketera-restore-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(path.join(dir, "r1.webp"), "original");
  const staged = await stageRestoreArtifacts(dir, new Map([
    ["r1.webp", Buffer.from("replacement")], ["r2.webp", Buffer.from("second")],
  ]));
  const rename = fs.rename;
  t.mock.method(fs, "rename", async (source: Parameters<typeof fs.rename>[0], destination: Parameters<typeof fs.rename>[1]) => {
    if (String(source).endsWith("/r2.webp")) throw new Error("disk failure");
    return rename(source, destination);
  });
  const mappings = new Map([["r1.webp", "r1.webp"], ["r2.webp", "r2.webp"]]);
  await assert.rejects(staged.publish(mappings, true), /disk failure/);
  await staged.rollback();
  await staged.cleanup();
  assert.equal(await fs.readFile(path.join(dir, "r1.webp"), "utf8"), "original");
  await assert.rejects(fs.stat(path.join(dir, "r2.webp")), { code: "ENOENT" });
});

test("replace preserves existing files when an archive artifact has no receipt mapping", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ticketera-unmapped-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const existing = path.join(dir, "r1.webp");
  await fs.writeFile(existing, "original");
  const staged = await stageRestoreArtifacts(dir, new Map([
    ["r1.webp", Buffer.from("unmapped")],
    ["r2.webp", Buffer.from("mapped")],
  ]));
  t.after(() => staged.cleanup());
  assert.equal(await staged.publish(new Map([["r2.webp", "new-receipt.webp"]]), true), 1);
  assert.equal(await fs.readFile(existing, "utf8"), "original");
  assert.equal(await fs.readFile(path.join(dir, "new-receipt.webp"), "utf8"), "mapped");
});

test("staging failure leaves destination files untouched and removes temporary files", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ticketera-stage-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(path.join(dir, "r1.webp"), "original");
  t.mock.method(fs, "writeFile", async () => { throw new Error("disk full"); });
  await assert.rejects(stageRestoreArtifacts(dir, new Map([["r1.webp", Buffer.from("new")]])), /disk full/);
  assert.deepEqual(await fs.readdir(dir), ["r1.webp"]);
  assert.equal(await fs.readFile(path.join(dir, "r1.webp"), "utf8"), "original");
});

test("restore rolls files back on commit failure and merge retry repairs duplicate receipt artifacts", async (t) => {
  const sourceId = "test-restore-source";
  const targetId = "test-restore-existing";
  await fs.mkdir(UPLOAD_DIR, { recursive: true });
  const target = path.join(UPLOAD_DIR, targetId + ".webp");
  await fs.rm(target, { force: true });
  t.after(() => fs.rm(target, { force: true }));
  const webp = Buffer.from("RIFF1234WEBPdata");
  const database = {
    stores: [], products: [], productAliases: [], receiptItems: [],
    receipts: [{
      id: sourceId, userId: "u1", storeId: "s1", purchaseDate: "2026-01-01",
      sourceFile: sourceId + ".webp", fileHash: "same-hash", status: "CONFIRMED",
    }],
  };
  const dbBuffer = Buffer.from(JSON.stringify(database));
  const sha = (data: Buffer) => crypto.createHash("sha256").update(data).digest("hex");
  const manifest = {
    formatVersion: BACKUP_FORMAT_VERSION, scope: "instance", exportedAt: "2026-01-01",
    appVersion: "3.1.1", exportedBy: { userId: "u1", username: "admin", role: "ADMIN" },
    counts: { users: 0, stores: 0, products: 0, productAliases: 0, receiptItems: 0,
      monthlyBudgets: 0, receipts: 1, artifacts: 1 },
    checksums: { databaseSha256: sha(dbBuffer), artifacts: { [sourceId + ".webp"]: sha(webp) } },
  };
  const buffer = createZipBuffer([
    { name: "manifest.json", data: Buffer.from(JSON.stringify(manifest)) },
    { name: "database.json", data: dbBuffer },
    { name: "uploads/" + sourceId + ".webp", data: webp },
  ]);
  let failCommit = true;
  let duplicateOwner = "u2";
  const originalTransaction = prisma.$transaction;
  const originalSetting = prisma.systemSetting.findUnique;
  t.after(() => {
    prisma.$transaction = originalTransaction;
    prisma.systemSetting.findUnique = originalSetting;
  });
  Reflect.set(prisma.systemSetting, "findUnique", async () => ({ value: "false" }));
  Reflect.set(prisma, "$transaction", async (callback: (tx: object) => Promise<void>) => {
    await callback({
      $executeRaw: async () => 0,
      user: { findMany: async () => [] },
      store: { findMany: async () => [] },
      product: { findMany: async () => [] },
      productAlias: { findMany: async () => [] },
      monthlyBudget: { findMany: async () => [] },
      receipt: { findMany: async () => [{
        id: targetId, userId: duplicateOwner, fileHash: "same-hash", externalTicketId: null,
      }] },
    });
    if (failCommit) throw new Error("commit failed");
  });
  const params = {
    buffer, filename: "backup.zip", mode: "merge" as const,
    adminUser: { id: "u1", username: "admin", role: "ADMIN" as const, enabled: true },
  };
  failCommit = false;
  const foreignDuplicate = await executeBackupRestore(params);
  assert.equal(foreignDuplicate.skippedReceipts, 1);
  assert.equal(foreignDuplicate.restoredArtifacts, 0);
  await assert.rejects(fs.stat(target), { code: "ENOENT" });

  duplicateOwner = "u1";
  failCommit = true;
  await assert.rejects(executeBackupRestore(params), /commit failed/);
  await assert.rejects(fs.stat(target), { code: "ENOENT" });
  failCommit = false;
  const result = await executeBackupRestore(params);
  assert.equal(result.skippedReceipts, 1);
  assert.equal(result.restoredArtifacts, 1);
  assert.deepEqual(await fs.readFile(target), webp);
  const retry = await executeBackupRestore(params);
  assert.equal(retry.restoredArtifacts, 0);
});

test("restore rejects artifact paths escaping the upload directory", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ticketera-path-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await assert.rejects(stageRestoreArtifacts(dir, new Map([
    ["../escape.webp", Buffer.from("data")],
  ])), /Unsafe restore/);
  const staged = await stageRestoreArtifacts(dir, new Map([["r1.webp", Buffer.from("data")]]));
  await assert.rejects(staged.publish(new Map([["r1.webp", "../escape.webp"]]), false), /Unsafe restore/);
  await staged.rollback();
  await staged.cleanup();
});
