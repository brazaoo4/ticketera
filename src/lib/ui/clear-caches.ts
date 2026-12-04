export async function clearTicketeraCaches() {
  if (!("caches" in window)) return;
  const keys = await caches.keys();
  await Promise.all(
    keys
      .filter((key) => key.startsWith("tt-"))
      .map((key) => caches.delete(key)),
  );
}
