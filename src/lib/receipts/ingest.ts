import { prisma } from "@/lib/db";
import { enqueueReceiptParse } from "@/lib/queue/receipt-queue";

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
