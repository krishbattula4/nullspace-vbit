import type { IndexedDBSignalStore } from "./IndexedDBSignalStore";
import { provisionKeys } from "./provision";
import { maintainPrekeys } from "./prekeyMaintenance";

export interface KeyPublisherArgs {
  userId: string;
  store: IndexedDBSignalStore;
  authFetch: (path: string, init?: RequestInit) => Promise<Response>;
  now?: () => number;
}

export interface KeyPublisherResult {
  status: "ok" | "skipped" | "failed" | "missing_local_keys";
  published: boolean;
  reason?: string;
}

export async function ensureKeysPublished(
  args: KeyPublisherArgs,
): Promise<KeyPublisherResult> {
  const { userId, store, authFetch, now } = args;

  // Check whether this browser already has a local identity BEFORE generating any keys.
  const existingIdentity = await store.getIdentityKeyPair();

  // Query server key inventory before generating keys when local identity is missing,
  // so we never silently generate or upload a new identity over an existing one.
  let countRes: Response;
  try {
    countRes = await authFetch("/keys/count", { method: "GET" });
  } catch (err) {
    return {
      status: "skipped",
      published: false,
      reason: err instanceof Error ? err.message : String(err),
    };
  }

  if (!countRes.ok) {
    return {
      status: "skipped",
      published: false,
      reason: `HTTP ${countRes.status}`,
    };
  }

  let countData: { one_time_prekeys?: number; signed_prekey_id?: number | null };
  try {
    countData = (await countRes.json()) as {
      one_time_prekeys?: number;
      signed_prekey_id?: number | null;
    };
  } catch (err) {
    return {
      status: "skipped",
      published: false,
      reason: `Invalid JSON response: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const serverHasKeys =
    countData.signed_prekey_id !== null && countData.signed_prekey_id !== undefined;

  if (!existingIdentity && serverHasKeys) {
    return {
      status: "missing_local_keys",
      published: false,
      reason: "Account already has published keys on another device",
    };
  }

  // Provision keys locally (only creates a fresh identity if neither local nor server has keys).
  const { created, bundle } = await provisionKeys(userId, store);

  // Upload full bundle if newly created or server has no signed prekey yet.
  let published = false;
  if (created || !serverHasKeys) {
    let putRes: Response;
    try {
      putRes = await authFetch("/keys/bundle", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(bundle),
      });
    } catch (err) {
      return {
        status: "failed",
        published: false,
        reason: err instanceof Error ? err.message : String(err),
      };
    }

    if (!putRes.ok) {
      return {
        status: "failed",
        published: false,
        reason: `HTTP ${putRes.status}`,
      };
    }

    // 5. The PUT response body is {identity_changed: boolean} only; do not read any other field.
    try {
      const body = (await putRes.json()) as { identity_changed?: boolean };
      void body?.identity_changed;
    } catch {
      // Ignore JSON parse errors on 2xx responses
    }

    published = true;
  }

  // 4. Then call maintainPrekeys to top up or rotate
  const maintResult = await maintainPrekeys({
    userId,
    store,
    authFetch,
    now,
  });

  if (maintResult.status === "failed") {
    return {
      status: "failed",
      published,
      reason: maintResult.reason,
    };
  }

  if (maintResult.status === "skipped" && !published) {
    return {
      status: "skipped",
      published,
      reason: maintResult.reason,
    };
  }

  return {
    status: "ok",
    published,
  };
}
