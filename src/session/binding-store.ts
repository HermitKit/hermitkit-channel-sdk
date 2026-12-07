import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { resolveStateDir } from "../storage/state-dir.js";
import { logger } from "../util/logger.js";

/** Reserved iLink session used by the SDK-level session control protocol. */
export const CONTROL_SESSION_ID = "cmd_session";

export interface SessionBinding {
  localSessionId: string;
  sessionId: string;
  enabled: boolean;
}

export class SessionBindingConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SessionBindingConflictError";
  }
}

type PersistedSessionBinding = {
  localSessionId?: unknown;
  sessionId?: unknown;
  enabled?: unknown;
};

function cloneBinding(binding: SessionBinding): SessionBinding {
  return { ...binding };
}

function requiredId(value: string, name: string): string {
  const normalized = value.trim();
  if (!normalized) throw new Error(`${name} must not be empty`);
  return normalized;
}

/**
 * Persistent local-session to iLink-session binding table.
 *
 * The table is deliberately kept separate from the plugin's own session
 * metadata. The plugin owns localSessionId/workDir/description; the SDK only
 * owns the protocol session id and whether that binding is enabled.
 */
export class SessionBindingStore {
  private readonly bindingsByLocal = new Map<string, SessionBinding>();
  private readonly bindingsBySession = new Map<string, SessionBinding>();
  private readonly filePath: string;

  constructor(private readonly accountId: string) {
    this.filePath = path.join(
      resolveStateDir(),
      "hermitkit",
      "accounts",
      `${accountId}.session-bindings.json`,
    );
    this.restore();
  }

  /** Return the protocol session id only for an enabled local session. */
  getSessionId(localSessionId: string): string {
    const binding = this.bindingsByLocal.get(localSessionId.trim());
    return binding?.enabled ? binding.sessionId : "";
  }

  /** Return the enabled local session for an inbound protocol session. */
  getLocalSessionId(sessionId: string): string | undefined {
    const binding = this.bindingsBySession.get(sessionId.trim());
    return binding?.enabled ? binding.localSessionId : undefined;
  }

  /** Return the binding regardless of whether it is currently enabled. */
  getBindingBySession(sessionId: string): SessionBinding | undefined {
    const binding = this.bindingsBySession.get(sessionId.trim());
    return binding ? cloneBinding(binding) : undefined;
  }

  /** Whether the session id is known to the SDK, including disabled bindings. */
  hasSessionId(sessionId: string): boolean {
    return this.bindingsBySession.has(sessionId.trim());
  }

  /** Return a snapshot of all bindings for diagnostics and tests. */
  listBindings(): SessionBinding[] {
    return [...this.bindingsByLocal.values()].map(cloneBinding);
  }

  /**
   * Enable an existing local binding, or create a new binding with a generated
   * protocol session id when this local session has never been seen.
   */
  enable(localSessionId: string): string {
    const localId = requiredId(localSessionId, "localSessionId");
    const existing = this.bindingsByLocal.get(localId);
    if (existing) {
      if (!existing.enabled) {
        existing.enabled = true;
        this.persist();
      }
      return existing.sessionId;
    }

    const sessionId = this.generateSessionId();
    const binding: SessionBinding = { localSessionId: localId, sessionId, enabled: true };
    this.bindingsByLocal.set(localId, binding);
    this.bindingsBySession.set(sessionId, binding);
    this.persist();
    return sessionId;
  }

  /**
   * Disable a local binding without creating a session id when it does not
   * already exist. The existing mapping is intentionally retained so a later
   * enable can reuse the same protocol session.
   */
  disable(localSessionId: string): void {
    const localId = requiredId(localSessionId, "localSessionId");
    const existing = this.bindingsByLocal.get(localId);
    if (!existing || !existing.enabled) return;
    existing.enabled = false;
    this.persist();
  }

  /**
   * Bind a caller-supplied protocol session id to a local session and enable
   * it. This is used by create_session, where the mini program is the source
   * of the protocol session id.
   */
  bind(localSessionId: string, sessionId: string): SessionBinding {
    const localId = requiredId(localSessionId, "localSessionId");
    const protocolId = requiredId(sessionId, "sessionId");
    if (protocolId === CONTROL_SESSION_ID) {
      throw new SessionBindingConflictError(`${CONTROL_SESSION_ID} is reserved for control messages`);
    }

    const localBinding = this.bindingsByLocal.get(localId);
    if (localBinding && localBinding.sessionId !== protocolId) {
      throw new SessionBindingConflictError(
        `localSessionId=${localId} is already bound to sessionId=${localBinding.sessionId}`,
      );
    }

    const sessionBinding = this.bindingsBySession.get(protocolId);
    if (sessionBinding && sessionBinding.localSessionId !== localId) {
      throw new SessionBindingConflictError(
        `sessionId=${protocolId} is already bound to localSessionId=${sessionBinding.localSessionId}`,
      );
    }

    const binding = localBinding ?? sessionBinding ?? {
      localSessionId: localId,
      sessionId: protocolId,
      enabled: true,
    };
    binding.enabled = true;
    this.bindingsByLocal.set(localId, binding);
    this.bindingsBySession.set(protocolId, binding);
    this.persist();
    return cloneBinding(binding);
  }

  private generateSessionId(): string {
    let sessionId = "";
    do {
      sessionId = crypto.randomUUID();
    } while (sessionId === CONTROL_SESSION_ID || this.bindingsBySession.has(sessionId));
    return sessionId;
  }

  private restore(): void {
    try {
      if (!fs.existsSync(this.filePath)) return;
      const parsed: unknown = JSON.parse(fs.readFileSync(this.filePath, "utf8"));
      if (!Array.isArray(parsed)) return;

      for (const row of parsed as PersistedSessionBinding[]) {
        if (typeof row?.localSessionId !== "string" || typeof row.sessionId !== "string") continue;
        const localSessionId = row.localSessionId.trim();
        const sessionId = row.sessionId.trim();
        if (!localSessionId || !sessionId || sessionId === CONTROL_SESSION_ID) continue;
        if (this.bindingsByLocal.has(localSessionId) || this.bindingsBySession.has(sessionId)) continue;

        const binding: SessionBinding = {
          localSessionId,
          sessionId,
          enabled: typeof row.enabled === "boolean" ? row.enabled : true,
        };
        this.bindingsByLocal.set(localSessionId, binding);
        this.bindingsBySession.set(sessionId, binding);
      }
    } catch (err) {
      logger.warn(`SessionBindingStore: failed to restore ${this.filePath}: ${String(err)}`);
    }
  }

  private persist(): void {
    try {
      const dir = path.dirname(this.filePath);
      fs.mkdirSync(dir, { recursive: true });
      const tempPath = `${this.filePath}.${process.pid}.${crypto.randomUUID()}.tmp`;
      fs.writeFileSync(tempPath, JSON.stringify(this.listBindings(), null, 2), "utf8");
      try {
        fs.chmodSync(tempPath, 0o600);
      } catch {
        // Best effort on filesystems without POSIX mode bits.
      }
      fs.renameSync(tempPath, this.filePath);
    } catch (err) {
      logger.warn(`SessionBindingStore: failed to persist ${this.filePath}: ${String(err)}`);
    }
  }
}
