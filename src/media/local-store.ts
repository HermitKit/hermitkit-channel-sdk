import fs from "node:fs/promises";
import path from "node:path";

import { resolveStateDir } from "../storage/state-dir.js";
import { getExtensionFromMime } from "./mime.js";
import { tempFileName } from "../util/random.js";

export const DEFAULT_MEDIA_MAX_BYTES = 100 * 1024 * 1024;

/** Storage callback accepted by inbound media download helpers. */
export type SaveMediaFn = (
  buffer: Buffer,
  contentType?: string,
  subdir?: string,
  maxBytes?: number,
  originalFilename?: string,
) => Promise<{ path: string }>;

function safeFilename(name: string): string {
  const base = path.basename(name).replace(/[^a-zA-Z0-9._-]+/g, "-");
  return base && base !== "." && base !== ".." ? base : "media.bin";
}

/**
 * Save inbound media under `<stateDir>/media/<subdir>`.
 *
 * Agent frameworks may inject their own `SaveMediaFn`; this is the standalone
 * default used by the high-level client facade.
 */
export const saveMediaBuffer: SaveMediaFn = async (
  buffer,
  contentType,
  subdir = "inbound",
  maxBytes = DEFAULT_MEDIA_MAX_BYTES,
  originalFilename,
) => {
  if (buffer.length > maxBytes) {
    throw new Error(`media exceeds max size: ${buffer.length} > ${maxBytes}`);
  }

  const safeSubdir = safeFilename(subdir);
  const dir = path.join(resolveStateDir(), "media", safeSubdir);
  await fs.mkdir(dir, { recursive: true });

  const original = originalFilename ? safeFilename(originalFilename) : undefined;
  const ext = original
    ? path.extname(original)
    : getExtensionFromMime(contentType ?? "application/octet-stream");
  const stem = original ? path.basename(original, path.extname(original)) : "hermitkit-inbound";
  const filePath = path.join(dir, tempFileName(stem, ext || ".bin"));
  await fs.writeFile(filePath, buffer, { mode: 0o600 });
  return { path: filePath };
};
