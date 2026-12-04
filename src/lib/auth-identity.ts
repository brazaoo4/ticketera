import { prisma } from "@/lib/db";

/** A JWT's immutable subject must resolve to the same currently enabled account. */
export async function resolveSessionIdentity(id: unknown) {
  if (typeof id !== "string" || !id) return null;
  const user = await prisma.user.findUnique({
    where: { id },
    select: { id: true, username: true, role: true, enabled: true },
  });
  return user?.enabled ? user : null;
}
