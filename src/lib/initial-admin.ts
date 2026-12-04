import bcrypt from "bcryptjs";
import { prisma } from "@/lib/db";

/** Serialize first-login and environment bootstrap across all application instances. */
export async function createInitialAdmin(username: string, password: string) {
  return prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT pg_advisory_xact_lock(834107)`;
    if (await tx.user.count()) return null;

    if (
      !/^[a-zA-Z0-9_.-]{3,32}$/.test(username) ||
      password.length < 8 ||
      Buffer.byteLength(password, "utf8") > 72
    ) {
      throw new Error("INVALID_CREDENTIALS_POLICY");
    }

    const hashedPassword = await bcrypt.hash(password, 12);
    return tx.user.create({
      data: {
        username,
        password: hashedPassword,
        role: "ADMIN",
        enabled: true,
      },
    });
  });
}
