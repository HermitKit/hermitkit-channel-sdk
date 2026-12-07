import os from "node:os";
import path from "node:path";

let configuredStateDir: string | undefined;

/**
 * Configure the process-wide SDK state directory.
 *
 * The protocol modules use a shared account/token/device store, so all clients
 * in one process should use the same state directory. Pass `undefined` to
 * restore environment/default resolution (primarily useful in tests).
 */
export function configureStateDir(stateDir?: string): void {
  const trimmed = stateDir?.trim();
  configuredStateDir = trimmed ? path.resolve(trimmed) : undefined;
}

/**
 * Resolve the SDK state directory.
 *
 * Priority:
 *   1. $HERMITKIT_STATE_DIR (explicit)
 *   2. ~/.hermitkit (default home state dir)
 */
export function resolveStateDir(): string {
  if (configuredStateDir) return configuredStateDir;
  const env = process.env.HERMITKIT_STATE_DIR?.trim();
  if (env) return path.resolve(env);
  return path.join(os.homedir(), ".hermitkit");
}
