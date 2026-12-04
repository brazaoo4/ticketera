import { auth } from "@/lib/auth";

/** User identifiers are nonempty, including imported users. An empty owner excludes personal histories. */
export async function catalogReceiptOwner(): Promise<string> {
  const session = await auth();
  return session?.user?.id || "";
}
