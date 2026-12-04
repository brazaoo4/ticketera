export const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;
export const MAX_UPLOAD_FILES = 15;

export class UploadLimitError extends Error {}

/** Count actual streamed bytes, including requests without Content-Length. */
export async function readUploadForm(request: Request): Promise<FormData> {
  if (Number(request.headers.get("content-length")) > MAX_UPLOAD_BYTES) {
    throw new UploadLimitError("Upload exceeds 50 MB request limit.");
  }
  if (!request.body) throw new UploadLimitError("Missing upload body.");
  const reader = request.body.getReader();
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let bytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_UPLOAD_BYTES)
        throw new UploadLimitError("Upload exceeds 50 MB request limit.");
      chunks.push(new Uint8Array(value));
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
  const data = await new Response(new Blob(chunks), {
    headers: { "Content-Type": request.headers.get("content-type") || "" },
  }).formData();
  const files = [...data.values()].filter((value) => typeof value !== "string");
  if (files.length > MAX_UPLOAD_FILES || [...data.keys()].length > 32) {
    throw new UploadLimitError("Upload exceeds 15 files or 32 form fields.");
  }
  return data;
}
