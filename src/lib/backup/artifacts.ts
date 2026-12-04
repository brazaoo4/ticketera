import fs from "fs/promises";
import path from "path";

/** Stage on the upload filesystem so publication uses atomic renames. */
export async function stageRestoreArtifacts(
  uploadDir: string,
  artifacts: Map<string, Buffer>
) {
  for (const name of artifacts.keys()) {
    if (!/^[a-zA-Z0-9_-]+\.(webp|pdf|json)$/.test(name)) {
      throw new Error("Unsafe restore artifact filename");
    }
  }
  await fs.mkdir(uploadDir, { recursive: true });
  const stagingDir = await fs.mkdtemp(path.join(uploadDir, ".restore-"));
  const published: Array<{ destination: string; backup?: string }> = [];

  async function cleanup() {
    await fs.rm(stagingDir, { recursive: true, force: true });
  }

  try {
    for (const [name, data] of artifacts) {
      await fs.writeFile(path.join(stagingDir, name), data, { flag: "wx" });
    }
  } catch (error) {
    await cleanup();
    throw error;
  }

  return {
    cleanup,
    async publish(renameMap: Map<string, string>, skipIds: Set<string>, replace: boolean) {
      let count = 0;
      for (const name of artifacts.keys()) {
        const id = name.slice(0, name.lastIndexOf("."));
        if (skipIds.has(id)) continue;
        const target = renameMap.get(name) || name;
        if (!/^[a-zA-Z0-9_-]+\.(webp|pdf|json)$/.test(target)) {
          throw new Error("Unsafe restore artifact filename");
        }
        const destination = path.join(uploadDir, target);
        const staged = path.join(stagingDir, name);
        if (!replace) {
          // A hard link publishes only if the destination is absent.
          try {
            await fs.link(staged, destination);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
            throw error;
          }
          published.push({ destination });
        } else {
          const entry: { destination: string; backup?: string } = { destination };
          const backup = path.join(stagingDir, `previous-${count}`);
          try {
            await fs.rename(destination, backup);
            entry.backup = backup;
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
          }
          published.push(entry);
          await fs.rename(staged, destination);
        }
        count++;
      }
      return count;
    },
    async rollback() {
      for (const entry of [...published].reverse()) {
        await fs.rm(entry.destination, { force: true });
        if (entry.backup) await fs.rename(entry.backup, entry.destination);
      }
    },
  };
}
