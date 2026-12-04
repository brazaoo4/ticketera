import test from "node:test";
import assert from "node:assert/strict";
import {
  readUploadForm,
  MAX_UPLOAD_BYTES,
} from "../src/lib/receipts/upload-limits";
import { getAuthSecret } from "../src/lib/auth-secret";
import { aggregateCatalogSightings } from "../src/lib/catalog/aggregate-sightings";
import fs from "node:fs";
import vm from "node:vm";

test("upload bounds reject declared and chunked oversize bodies before parsing", async () => {
  await assert.rejects(
    readUploadForm(
      new Request("http://localhost", {
        method: "POST",
        body: "x",
        headers: { "content-length": String(MAX_UPLOAD_BYTES + 1) },
      }),
    ),
    /50 MB/,
  );
  let cancelled = false;
  const stream = new ReadableStream({
    pull(controller) {
      controller.enqueue(new Uint8Array(1024 * 1024));
    },
    cancel() {
      cancelled = true;
    },
  });
  const request = new Request("http://localhost", {
    method: "POST",
    body: stream,
    duplex: "half",
  } as RequestInit);
  await assert.rejects(readUploadForm(request), /50 MB/);
  assert.equal(cancelled, true);
});

test("upload limits apply to direct multipart requests with 16 files", async () => {
  const form = new FormData();
  for (let i = 0; i < 16; i++)
    form.append("files", new Blob(["x"]), `${i}.png`);
  await assert.rejects(
    readUploadForm(
      new Request("http://localhost", { method: "POST", body: form }),
    ),
    /15 files/,
  );
  const valid = new FormData();
  valid.append("file", new Blob(["test"]), "receipt.png");
  assert.equal(
    (
      await readUploadForm(
        new Request("http://localhost", { method: "POST", body: valid }),
      )
    ).get("file") instanceof File,
    true,
  );
});

test("published authentication placeholders cannot sign sessions", () => {
  const previous = process.env.AUTH_SECRET;
  try {
    process.env.AUTH_SECRET =
      "change_this_auth_secret_with_openssl_rand_base64_32";
    assert.throws(getAuthSecret, /random AUTH_SECRET/);
    process.env.AUTH_SECRET =
      "your_auth_secret_here_generate_with_openssl_rand_base64_32";
    assert.throws(getAuthSecret, /random AUTH_SECRET/);
  } finally {
    if (previous === undefined) delete process.env.AUTH_SECRET;
    else process.env.AUTH_SECRET = previous;
  }
});

test("catalog groups transaction dates and clears raw names and quantities", () => {
  const sightings = [1, 2].map((value) => ({
    purchaseDate: `2026-11-${10 + value}T14:00:00Z`,
    storeSlug: "dia",
    storeName: "DIA",
    storeBrandHex: "#f00",
    unitPrice: value,
    pricePerBaseUnit: value,
    rawName: "PRIVATE POS TEXT",
    quantity: 7,
    unitMeasure: 3,
  }));
  const result = aggregateCatalogSightings(sightings);
  assert.equal(result.length, 1);
  assert.equal(result[0].purchaseDate, "2026-11-01T00:00:00.000Z");
  assert.equal(result[0].unitPrice, 1.5);
  assert.equal(result[0].rawName, "");
  assert.equal(result[0].quantity, 1);
});

test("service worker bypasses personal, catalog, and API responses and clears old caches", async () => {
  const listeners: Record<string, (event: unknown) => void> = {};
  const deleted: string[] = [];
  vm.runInNewContext(fs.readFileSync("public/sw.js", "utf8"), {
    URL,
    self: {
      location: { origin: "https://ticketera.test" },
      addEventListener(name: string, handler: (event: unknown) => void) {
        listeners[name] = handler;
      },
      clients: { claim() {} },
    },
    caches: {
      async keys() {
        return ["tt-shell-old", "tt-static-v2", "another-app"];
      },
      async delete(key: string) {
        deleted.push(key);
      },
    },
  });
  for (const path of [
    "/my-receipts",
    "/my-stats",
    "/products",
    "/",
    "/api/receipts/secret/file.png",
  ]) {
    listeners.fetch({
      request: {
        url: `https://ticketera.test${path}`,
        method: "GET",
        mode: "navigate",
      },
      respondWith() {
        assert.fail("Private response was intercepted");
      },
    });
  }
  let activation: Promise<unknown> = Promise.resolve();
  listeners.activate({
    waitUntil(promise: Promise<unknown>) {
      activation = promise;
    },
  });
  await activation;
  assert.deepEqual(deleted, ["tt-shell-old"]);
});

test("PDF rendering rejects excessive page counts and canvas dimensions before screenshots", async () => {
  const { renderPdfToImage } = await import("../src/lib/receipts/pdf-extract");
  function pdf(pageCount: number, width: number, height: number) {
    const objects = [
      "<< /Type /Catalog /Pages 2 0 R >>",
      `<< /Type /Pages /Count ${pageCount} /Kids [${Array.from({ length: pageCount }, (_, index) => `${index + 3} 0 R`).join(" ")}] >>`,
    ];
    for (let index = 0; index < pageCount; index++)
      objects.push(
        `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${width} ${height}] /Resources << >> >>`,
      );
    let body = "%PDF-1.4\n";
    const offsets = [0];
    objects.forEach((object, index) => {
      offsets.push(Buffer.byteLength(body));
      body += `${index + 1} 0 obj\n${object}\nendobj\n`;
    });
    const xref = Buffer.byteLength(body);
    body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
    for (const offset of offsets.slice(1))
      body += `${String(offset).padStart(10, "0")} 00000 n \n`;
    body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
    return Buffer.from(body);
  }
  await assert.rejects(renderPdfToImage(pdf(11, 100, 100)), /10 pages/);
  await assert.rejects(renderPdfToImage(pdf(1, 1, 10000)), /rendered pixels/);
});
