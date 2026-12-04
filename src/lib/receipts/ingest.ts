import { prisma } from "@/lib/db";
import { enqueueReceiptParse } from "@/lib/queue/receipt-queue";

export async function findUploadDuplicate(fileHash: string, userId: string) {
  const existing = await prisma.receipt.findUnique({
    where: { fileHash },
    select: { id: true, userId: true, status: true, sourceFile: true, createdAt: true },
  });
  if (!existing) return null;
  if (existing.userId !== userId) {
    throw new Error("This file cannot be imported. Contact an administrator.");
  }

  const staleBefore = new Date(Date.now() - 15 * 60 * 1000);
  const stalePending =
    existing.status === "PENDING" &&
    existing.sourceFile === "temp" &&
    existing.createdAt < staleBefore;
  if (existing.status !== "FAILED" && !stalePending) return existing;

  const result = await prisma.receipt.deleteMany({
    where: {
      id: existing.id,
      userId,
      OR: [
        { status: "FAILED" },
        {
          status: "PENDING",
          sourceFile: "temp",
          createdAt: { lt: staleBefore },
        },
      ],
    },
  });
  if (result.count > 0) return null;

  // The row may have changed while attempting cleanup.
  return prisma.receipt.findUnique({
    where: { id: existing.id, userId },
    select: { id: true, status: true },
  });
}

/** Keep failed preparation retryable through the normal upload endpoint. */
export async function prepareAndEnqueueReceipt(
  receiptId: string,
  prepare: () => Promise<{ sourceFile: string }>
): Promise<void> {
  try {
    const prepared = await prepare();
    await prisma.receipt.update({
      where: { id: receiptId },
      data: { sourceFile: prepared.sourceFile },
    });
    await enqueueReceiptParse(receiptId);
  } catch (error) {
    await prisma.receipt.update({
      where: { id: receiptId },
      data: {
        status: "FAILED",
        errorMessage: error instanceof Error ? error.message : "Receipt preparation failed.",
      },
    });
    throw error;
  }
}
