import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { prisma } from "../src/lib/db";
import {
  buildPortableBackupBundle,
  executeBackupRestore,
} from "../src/lib/backup/bundle";
import { createZipBuffer } from "../src/lib/backup/zip";

const admin = {
  id: "operator",
  username: "operator",
  role: "ADMIN" as const,
  enabled: true,
};

test("restore never installs backup passwords, administrator roles, or enabled accounts", async () => {
  const database = {
    users: [
      {
        id: "attacker",
        username: "injected-admin",
        password: "attacker-chosen-hash",
        role: "ADMIN",
        enabled: true,
      },
    ],
    stores: [],
    products: [],
    productAliases: [],
    receipts: [],
    receiptItems: [],
    monthlyBudgets: [],
  };
  const data = Buffer.from(JSON.stringify(database));
  const manifest = {
    formatVersion: "3.0",
    scope: "instance",
    exportedAt: "2026-12-04",
    appVersion: "3.1.1",
    exportedBy: {
      userId: admin.id,
      username: admin.username,
      role: admin.role,
    },
    counts: {
      users: 1,
      stores: 0,
      products: 0,
      productAliases: 0,
      receipts: 0,
      receiptItems: 0,
      monthlyBudgets: 0,
      artifacts: 0,
    },
    checksums: {
      databaseSha256: crypto.createHash("sha256").update(data).digest("hex"),
      artifacts: {},
    },
  };
  const archive = createZipBuffer([
    { name: "database.json", data },
    { name: "manifest.json", data: Buffer.from(JSON.stringify(manifest)) },
  ]);
  const created: Array<{ enabled: boolean; role: string; password: string }> =
    [];
  const originalTransaction = prisma.$transaction;
  const originalSetting = prisma.systemSetting.findUnique;
  const emptyTable = {
    async findMany() {
      return [];
    },
  };
  const tx = {
    $executeRaw: async () => 0,
    user: {
      ...emptyTable,
      async create({
        data,
      }: {
        data: {
          id: string;
          username: string;
          enabled: boolean;
          role: string;
          password: string;
        };
      }) {
        created.push(data);
        return data;
      },
    },
    store: emptyTable,
    product: emptyTable,
    productAlias: emptyTable,
    receipt: emptyTable,
    monthlyBudget: emptyTable,
  };
  prisma.$transaction = (async (
    callback: (client: typeof tx) => Promise<void>,
  ) => callback(tx)) as unknown as typeof originalTransaction;
  prisma.systemSetting.findUnique = (async () => ({
    value: "false",
  })) as unknown as typeof originalSetting;
  try {
    await executeBackupRestore({
      buffer: archive,
      filename: "backup.zip",
      adminUser: admin,
      mode: "merge",
    });
    assert.equal(created.length, 1);
    assert.equal(created[0].enabled, false);
    assert.equal(created[0].role, "USER");
    assert.notEqual(created[0].password, "attacker-chosen-hash");
    assert.equal(created[0].password.startsWith("$2"), false);
  } finally {
    prisma.$transaction = originalTransaction;
    prisma.systemSetting.findUnique = originalSetting;
  }
});

test("backup admission rejects concurrent exports and releases its slot after a quota failure", async () => {
  const originalProduct = prisma.product.count;
  const originalAlias = prisma.productAlias.count;
  const originalUser = prisma.user.count;
  let release: (count: number) => void = () => {};
  prisma.product.count = (() =>
    new Promise<number>((resolve) => {
      release = resolve;
    })) as unknown as typeof originalProduct;
  prisma.productAlias.count = (async () =>
    0) as unknown as typeof originalAlias;
  prisma.user.count = (async () => 0) as unknown as typeof originalUser;
  try {
    const first = buildPortableBackupBundle({ user: admin });
    await assert.rejects(
      buildPortableBackupBundle({ user: admin }),
      /already running/,
    );
    release(10001);
    await assert.rejects(first, /10000 rows/);
    prisma.product.count = (async () =>
      10001) as unknown as typeof originalProduct;
    await assert.rejects(
      buildPortableBackupBundle({ user: admin }),
      /10000 rows/,
    );
  } finally {
    prisma.product.count = originalProduct;
    prisma.productAlias.count = originalAlias;
    prisma.user.count = originalUser;
  }
});
