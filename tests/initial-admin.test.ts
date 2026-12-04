import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import bcrypt from "bcryptjs";
import type { User } from "@prisma/client";
import { prisma } from "../src/lib/db";
import { createInitialAdmin } from "../src/lib/initial-admin";

test("first-login setup validates credentials and serializes competing administrator claims", async () => {
  const original = prisma.$transaction;
  const users: User[] = [];
  let lockTail = Promise.resolve();
  let failCreate = false;

  // Model transaction-scoped advisory locks. Without the lock both claims see an empty table.
  prisma.$transaction = (async (
    callback: (tx: unknown) => Promise<unknown>,
  ) => {
    let releaseLock: (() => void) | undefined;
    const tx = {
      async $queryRaw(sql: TemplateStringsArray) {
        assert.equal(sql.join(""), "SELECT pg_advisory_xact_lock(834107)");
        const previous = lockTail;
        lockTail = new Promise<void>((resolve) => {
          releaseLock = resolve;
        });
        await previous;
        return [];
      },
      user: {
        async count() {
          return users.length;
        },
        async create({
          data,
        }: {
          data: Pick<User, "username" | "password" | "role" | "enabled">;
        }) {
          if (failCreate) throw new Error("database write failed");
          const user = {
            ...data,
            id: crypto.randomUUID(),
            createdAt: new Date(),
          };
          users.push(user);
          return user;
        },
      },
    };
    try {
      return await callback(tx);
    } finally {
      releaseLock?.();
    }
  }) as unknown as typeof original;

  try {
    await assert.rejects(
      createInitialAdmin("bad name", "secure-first-password"),
      /INVALID_CREDENTIALS_POLICY/,
    );
    await assert.rejects(
      createInitialAdmin("alice", "short"),
      /INVALID_CREDENTIALS_POLICY/,
    );
    await assert.rejects(
      createInitialAdmin("alice", "é".repeat(37)),
      /INVALID_CREDENTIALS_POLICY/,
    );
    assert.equal(users.length, 0);

    failCreate = true;
    await assert.rejects(
      createInitialAdmin("alice", "secure-first-password"),
      /database write failed/,
    );
    assert.equal(users.length, 0);
    failCreate = false;

    const results = await Promise.all([
      createInitialAdmin("alice", "secure-first-password"),
      createInitialAdmin("bob", "another-first-password"),
    ]);
    assert.equal(results.filter(Boolean).length, 1);
    assert.equal(users.length, 1);
    assert.equal(users[0].username, "alice");
    assert.equal(users[0].role, "ADMIN");
    assert.equal(users[0].enabled, true);
    assert.equal(
      await bcrypt.compare("secure-first-password", users[0].password),
      true,
    );

    users[0].enabled = false;
    users[0].role = "USER";
    assert.equal(
      await createInitialAdmin("charlie", "third-user-password"),
      null,
    );
    assert.equal(users.length, 1);
  } finally {
    prisma.$transaction = original;
  }
});
