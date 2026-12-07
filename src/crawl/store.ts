import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";

export function sha256(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

export function blobPath(dir: string, hash: string): string {
  return join(dir, hash.slice(0, 2), hash);
}

/**
 * Stores bytes under their own hash and returns it. The file is written under another name
 * and renamed into place, so a killed process cannot leave half a file under a hash.
 */
export async function saveBlob(dir: string, bytes: Uint8Array): Promise<string> {
  const hash = sha256(bytes);
  const path = blobPath(dir, hash);
  if (existsSync(path)) return hash;
  await mkdir(join(dir, hash.slice(0, 2)), { recursive: true });
  const partial = `${path}.${randomUUID()}.partial`;
  await writeFile(partial, bytes, { flush: true });
  await rename(partial, path);
  return hash;
}
