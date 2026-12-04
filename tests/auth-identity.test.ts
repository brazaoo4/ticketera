import test from "node:test";
import assert from "node:assert/strict";
import { prisma } from "../src/lib/db";
import { resolveSessionIdentity } from "../src/lib/auth-identity";

test("sessions fail closed for deleted and disabled accounts and use current roles", async () => {
  const original = prisma.user.findUnique;
  const queries: unknown[] = [];
  let result: {
    id: string;
    username: string;
    role: "ADMIN" | "USER";
    enabled: boolean;
  } | null = null;
  let fail = false;
  prisma.user.findUnique = (async (query: unknown) => {
    queries.push(query);
    if (fail) throw new Error("database unavailable");
    return result;
  }) as unknown as typeof original;
  try {
    assert.equal(await resolveSessionIdentity("deleted-admin"), null);
    assert.deepEqual(queries, [
      {
        where: { id: "deleted-admin" },
        select: { id: true, username: true, role: true, enabled: true },
      },
    ]);
    result = { id: "u1", username: "alice", role: "ADMIN", enabled: false };
    assert.equal(await resolveSessionIdentity("u1"), null);
    result = { ...result, role: "USER", enabled: true };
    assert.equal((await resolveSessionIdentity("u1"))?.role, "USER");
    fail = true;
    await assert.rejects(resolveSessionIdentity("u1"), /database unavailable/);
    assert.equal(await resolveSessionIdentity(undefined), null);
  } finally {
    prisma.user.findUnique = original;
  }
});
