import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import ts from "typescript";
import vm from "node:vm";
import sharp from "sharp";
import type { Prisma } from "@prisma/client";
import { prisma } from "../src/lib/db";
import { processReceiptJob } from "../src/lib/queue/receipt-worker";
import { findUploadDuplicate, prepareAndEnqueueReceipt } from "../src/lib/receipts/ingest";
import { isCheckoutWeight } from "../src/lib/receipts/measure";
import { getShrinkflationIncidents } from "../src/lib/analytics/shrinkflation";
import { cleanupSyntheticSeedDataAndDuplicates } from "../src/lib/startup";
import { UPLOAD_DIR } from "../src/lib/receipts/preprocess";

// Prisma exposes model methods through a proxy without own property descriptors.
function stub(t: TestContext, target: object, key: string, replacement: unknown) {
  const original = Reflect.get(target, key);
  Reflect.set(target, key, replacement);
  t.after(() => { Reflect.set(target, key, original); });
}

test("OCR quantities survive review and remembered pack sizes on a repeat purchase", async (t) => {
  const receiptId = "test-quantity-integrity";
  await fs.mkdir(UPLOAD_DIR, { recursive: true });
  const image = path.join(UPLOAD_DIR, receiptId + ".webp");
  await sharp({ create: { width: 30, height: 30, channels: 3, background: "white" } }).webp().toFile(image);
  t.after(() => fs.rm(image, { force: true }));
  const previousEnv = { ...process.env };
  t.after(() => { process.env = previousEnv; });
  process.env.GEMINI_API_KEY = "";
  process.env.GROQ_API_KEY = "";
  process.env.OPENAI_API_KEY = "test-key";
  t.mock.method(globalThis, "fetch", async () => Response.json({
    choices: [{ message: { content: JSON.stringify({
      items: [{
        raw_name: "LECHE 1L", suggested_name: "Milk", category: "Dairy & Eggs",
        quantity: 2, unit_price: 1.5, total_price: 3, base_unit: "L", unit_measure: 1,
      }],
    }) } }],
  }));
  stub(t, prisma.receipt, "findUnique", async () => ({
    id: receiptId, sourceFile: receiptId + ".webp", storeId: "s1",
    purchaseDate: new Date(), store: null,
  }));
  stub(t, prisma.receipt, "update", async () => ({}));
  let alias: object | null = null;
  stub(t, prisma.productAlias, "findUnique", async () => alias);
  stub(t, prisma, "$queryRaw", async () => []);
  stub(t, prisma.product, "findFirst", async () => null);
  const rows: Array<Record<string, unknown>> = [];
  stub(t, prisma, "$transaction", async (callback: (tx: object) => Promise<void>) =>
    callback({
      receiptItem: {
        deleteMany: async () => ({}),
        createMany: async ({ data }: { data: Array<Record<string, unknown>> }) => rows.push(...data),
      },
      receipt: { update: async () => ({}) },
    })
  );
  await processReceiptJob(receiptId);
  assert.equal(Number(rows[0].unitMeasure), 2);
  assert.equal(Number(rows[0].pricePerBaseUnit), 1.5);

  // Execute the actual review functions without mounting React or importing server actions.
  const source = await fs.readFile("src/app/receipts/[id]/review/review-workstation.tsx", "utf8");
  const parsed = ts.createSourceFile("review.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const functions = parsed.statements.filter((statement) =>
    ts.isFunctionDeclaration(statement) &&
    ["buildInitialItems", "recomputeItemMetrics"].includes(statement.name?.text || "")
  );
  assert.equal(functions.length, 2);
  const context = vm.createContext({ isCheckoutWeight });
  vm.runInContext(ts.transpile(functions.map((fn) => fn.getText(parsed)).join("\n")), context);
  const [reviewed] = context.buildInitialItems([{
    ...rows[0], quantity: 2, totalPrice: 3, unitPrice: 1.5,
    unitMeasure: Number(rows[0].unitMeasure), pricePerBaseUnit: 1.5,
  }]);
  assert.equal(context.recomputeItemMetrics(reviewed).pricePerBaseUnit, 1.5);
  const perPack = reviewed.unitMeasure / reviewed.quantity;
  assert.equal(perPack, 1);
  alias = {
    id: "a1", productId: "p1", unitMeasurePerPack: perPack, isVariableWeight: false,
    product: { id: "p1", baseUnit: "L", category: "Dairy & Eggs" },
  };
  await processReceiptJob(receiptId);
  assert.equal(Number(rows[1].unitMeasure), 2);
  assert.equal(Number(rows[1].pricePerBaseUnit), 1.5);
});

test("fixed 500g to 450g packs trigger shrinkflation even with a legacy variable alias", async (t) => {
  const product = {
    id: "p1", displayName: "Rice", slug: "rice", baseUnit: "KG", category: "Pantry",
    aliases: [{ storeId: "s1", rawAlias: "ARROZ 450G", isVariableWeight: true }],
  };
  const makeItem = (id: string, grams: number, date: string) => ({
    id, productId: product.id, product, rawName: "ARROZ " + grams + "G",
    quantity: 1, unitPrice: 2, totalPrice: 2, unitMeasure: grams / 1000,
    pricePerBaseUnit: 2 / (grams / 1000),
    receipt: { id: "r" + id, storeId: "s1", purchaseDate: new Date(date),
      store: { id: "s1", name: "Store", slug: "store", brandHex: null } },
  });
  const items = [makeItem("1", 500, "2026-01-01"), makeItem("2", 450, "2026-02-01")];
  assert.equal(isCheckoutWeight({ ...items[0], baseUnit: "KG" }), false);
  assert.equal(isCheckoutWeight({ ...items[0], baseUnit: "KG", rawName: "APPLES", quantity: 0.5 }), true);
  stub(t, prisma.receiptItem, "findMany", async () => items);
  const incidents = await getShrinkflationIncidents();
  assert.equal(incidents.length, 1);
  assert.equal(incidents[0].percentMeasureReduction, 10);
});

test("failed preparation marks the receipt failed and retains the original error", async (t) => {
  const updates: Array<{ data: { status?: string } }> = [];
  stub(t, prisma.receipt, "update", async (args: { data: { status?: string } }) => {
    updates.push(args);
    return {};
  });
  await assert.rejects(prepareAndEnqueueReceipt("r1", async () => {
    throw new Error("disk full");
  }), /disk full/);
  assert.equal(updates[0].data.status, "FAILED");
});

test("duplicate uploads preserve ownership and clear only retryable rows", async (t) => {
  let receipt = {
    id: "r1",
    userId: "owner",
    status: "CONFIRMED",
    sourceFile: "r1.webp",
    createdAt: new Date(0),
  };
  stub(t, prisma.receipt, "findUnique", async () => receipt);
  const cleanupQueries: Prisma.ReceiptWhereInput[] = [];
  stub(t, prisma.receipt, "deleteMany", async ({ where }: { where: Prisma.ReceiptWhereInput }) => {
    cleanupQueries.push(where);
    return { count: 1 };
  });

  await assert.rejects(findUploadDuplicate("hash", "another-user"), /cannot be imported/);
  assert.equal((await findUploadDuplicate("hash", "owner"))?.id, "r1");
  receipt = { ...receipt, status: "PENDING", sourceFile: "temp", createdAt: new Date() };
  assert.equal((await findUploadDuplicate("hash", "owner"))?.status, "PENDING");
  assert.equal(cleanupQueries.length, 0);

  receipt = { ...receipt, createdAt: new Date(0) };
  assert.equal(await findUploadDuplicate("hash", "owner"), null);
  const [cleanup] = cleanupQueries;
  assert.equal(cleanup.userId, "owner");
  assert.equal(cleanup.id, "r1");
  assert.deepEqual(cleanup.OR?.[0], { status: "FAILED" });
  const stale = cleanup.OR?.[1];
  assert.equal(stale?.status, "PENDING");
  assert.equal(stale?.sourceFile, "temp");
  assert.ok((stale?.createdAt as Prisma.DateTimeFilter).lt instanceof Date);
});

test("startup cleanup preserves distinct products and their aliases", async (t) => {
  stub(t, prisma.receipt, "deleteMany", async () => ({ count: 0 }));
  let catalogReads = 0;
  let catalogDeletes = 0;
  stub(t, prisma.product, "findMany", async () => {
    catalogReads++;
    return [];
  });
  stub(t, prisma.product, "deleteMany", async () => {
    catalogDeletes++;
    return { count: 0 };
  });
  await cleanupSyntheticSeedDataAndDuplicates();
  assert.equal(catalogReads, 0);
  assert.equal(catalogDeletes, 0);
});
