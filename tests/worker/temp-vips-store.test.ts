import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { runMigrations } from "./points-test-helpers";

import type {
  ModuleTempVipExtendRequest,
  ModuleTempVipGrantRequest,
  ModuleTempVipImportRequest,
  ModuleTempVipModerationEvent,
  ModuleTempVipPerson,
  ModuleTempVipResult,
} from "../../src/modules/contract";
import { TempVipStore, type TempVipStoreOptions, type TempVipTwitch } from "../../src/worker/durable/temp-vips";

const namespace = (env as unknown as { CHANNEL: Env["CHANNEL"] }).CHANNEL;
const BASE_NOW = "2026-11-01T12:00:00.000Z";
const BASE_MS = Date.parse(BASE_NOW);
const DAY = 86_400_000;
const MAXIMUM = 90 * DAY;
let serial = 0;
const channelId = (): string => `temp-vips-${String(++serial)}`;

const person: ModuleTempVipPerson = { userId: "user-1", login: "viewer", displayName: "Viewer" };
const actor = { userId: "mod-1", login: "moderator" };
const grantInput = (overrides: Partial<ModuleTempVipGrantRequest> = {}): ModuleTempVipGrantRequest => ({
  operationId: "grant-1",
  person,
  grantedBy: actor,
  durationMs: DAY,
  maximumRemainingMs: MAXIMUM,
  source: "command",
  ...overrides,
});

const createStore = (state: DurableObjectState, options: {
  channelId?: string;
  twitch?: Partial<TempVipTwitch>;
  scheduleAlarm?: (deadline: number | null) => Promise<void>;
  isModuleEnabled?: () => Promise<boolean>;
  isManaged?: () => Promise<boolean>;
  commitModuleDisable?: TempVipStoreOptions["commitModuleDisable"];
} = {}): TempVipStore => new TempVipStore(state.storage, {
  channelId: options.channelId ?? "temp-vips-test",
  now: () => new Date().toISOString(),
  twitch: {
    get: options.twitch?.get ?? vi.fn().mockResolvedValue({ ok: true, isVip: false }),
    add: options.twitch?.add ?? vi.fn().mockResolvedValue({ ok: true }),
    remove: options.twitch?.remove ?? vi.fn().mockResolvedValue({ ok: true }),
  },
  scheduleAlarm: options.scheduleAlarm ?? vi.fn().mockResolvedValue(undefined),
  ...(options.isModuleEnabled === undefined ? {} : { isModuleEnabled: options.isModuleEnabled }),
  ...(options.isManaged === undefined ? {} : { isManaged: options.isManaged }),
  ...(options.commitModuleDisable === undefined ? {} : { commitModuleDisable: options.commitModuleDisable }),
});

const inStore = <T>(
  action: (store: TempVipStore, state: DurableObjectState) => Promise<T>,
  options: Parameters<typeof createStore>[1] = {},
): Promise<T> => {
  const id = channelId();
  const stub = namespace.get(namespace.idFromName(id));
  return runInDurableObject(stub, async (_instance, state) => action(createStore(state, { ...options, channelId: id }), state));
};

const insertRow = (
  storage: DurableObjectState["storage"],
  overrides: Partial<{
    userId: string;
    login: string;
    displayName: string;
    expiresAt: string;
    grantedAt: string;
    grantedByUserId: string | null;
    grantedByLogin: string | null;
    source: "command" | "dashboard" | "import" | "channel_points";
    removalFailedAt: string | null;
    removalAttempts: number;
    removalError: string | null;
    endReason: "ended_early" | null;
  }> = {},
): void => {
  const row = {
    userId: person.userId,
    login: person.login,
    displayName: person.displayName,
    expiresAt: new Date(BASE_MS + DAY).toISOString(),
    grantedAt: BASE_NOW,
    grantedByUserId: actor.userId,
    grantedByLogin: actor.login,
    source: "command" as const,
    removalFailedAt: null,
    removalAttempts: 0,
    removalError: null,
    endReason: null,
    ...overrides,
  };
  storage.transactionSync(() => {
    storage.sql.exec(
      `INSERT INTO temp_vips
        (user_id, user_login, user_display_name, expires_at, granted_at, granted_by_user_id, granted_by_login,
         source, removal_failed_at, removal_attempts, removal_error, end_reason)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      row.userId,
      row.login,
      row.displayName,
      row.expiresAt,
      row.grantedAt,
      row.grantedByUserId,
      row.grantedByLogin,
      row.source,
      row.removalFailedAt,
      row.removalAttempts,
      row.removalError,
      row.endReason,
    );
  });
};

const insertInterruptedGrant = (
  storage: DurableObjectState["storage"],
  input: ModuleTempVipGrantRequest,
  options: { status?: "running" | "queued"; attempts?: number; at?: string; precondition?: "not_vip" } = {},
): void => {
  const at = options.at ?? BASE_NOW;
  const payload = JSON.stringify({
    request: {
      person: input.person,
      grantedBy: input.grantedBy,
      durationMs: input.durationMs,
      maximumRemainingMs: input.maximumRemainingMs,
      source: input.source,
    },
    stage: "post",
    intentAt: at,
    ...(options.precondition === undefined ? {} : { precondition: options.precondition }),
  });
  storage.transactionSync(() => {
    storage.sql.exec(
      `INSERT INTO temp_vip_ops
        (operation_id, kind, user_id, user_login, payload_json, status, attempts, next_attempt_at,
         result_json, created_at, finished_at)
       VALUES (?, 'grant', ?, ?, ?, ?, ?, ?, NULL, ?, NULL)`,
      input.operationId,
      input.person.userId,
      input.person.login,
      payload,
      options.status ?? "running",
      options.attempts ?? 0,
      at,
      at,
    );
  });
};

const insertQueuedOperation = (
  storage: DurableObjectState["storage"],
  operation: {
    operationId: string;
    kind: "grant" | "import" | "end" | "expire" | "moderation";
    userId: string;
    userLogin: string;
    request: Record<string, unknown>;
    sequence: number;
    status?: "queued" | "running";
  },
): void => {
  const columns = new Set(storage.sql.exec<{ name: string }>("PRAGMA table_info(temp_vip_ops)").toArray().map(({ name }) => name));
  const sequenceColumn = columns.has("enqueue_sequence") ? ", enqueue_sequence" : "";
  const sequenceValue = columns.has("enqueue_sequence") ? ", ?" : "";
  const values: Array<string | number> = [
    operation.operationId,
    operation.kind,
    operation.userId,
    operation.userLogin,
    JSON.stringify({ request: operation.request, stage: "initial", intentAt: null }),
    operation.status ?? "queued",
    BASE_NOW,
    BASE_NOW,
  ];
  if (columns.has("enqueue_sequence")) values.push(operation.sequence);
  storage.transactionSync(() => {
    storage.sql.exec(
      `INSERT INTO temp_vip_ops
        (operation_id, kind, user_id, user_login, payload_json, status, attempts, next_attempt_at,
         result_json, created_at, finished_at${sequenceColumn})
       VALUES (?, ?, ?, ?, ?, ?, 0, ?, NULL, ?, NULL${sequenceValue})`,
      ...values,
    );
  });
};

const pendingEvents = (store: TempVipStore): Array<{ eventId: string; code: string; detail: Readonly<Record<string, unknown>> }> =>
  store.pendingOutbox().map(({ eventId, code, detail }) => ({ eventId, code, detail }));

const operationResult = (storage: DurableObjectState["storage"], operationId: string): ModuleTempVipResult => {
  const resultJson = storage.sql.exec<{ result_json: string | null }>(
    "SELECT result_json FROM temp_vip_ops WHERE operation_id = ?",
    operationId,
  ).toArray()[0]?.result_json;
  if (resultJson === null || resultJson === undefined) throw new Error(`Operation ${operationId} has no result.`);
  return JSON.parse(resultJson) as ModuleTempVipResult;
};

beforeAll(runMigrations);

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(BASE_NOW));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("temporary VIP operation queue", () => {
  it("serializes concurrent grants for the same user and extends from the first result", async () => {
    let finishAdd: ((result: { ok: true }) => void) | undefined;
    let markAddStarted: (() => void) | undefined;
    const addStarted = new Promise<void>((resolve) => { markAddStarted = resolve; });
    const add = vi.fn(() => {
      markAddStarted?.();
      return new Promise<{ ok: true }>((resolve) => { finishAdd = resolve; });
    });

    await inStore(async (store) => {
      const first = store.grant(grantInput({ operationId: "same-user-first" }));
      await addStarted;
      const second = store.grant(grantInput({ operationId: "same-user-second" }));
      await Promise.resolve();
      expect(add).toHaveBeenCalledTimes(1);

      finishAdd?.({ ok: true });
      expect((await first).status).toBe("granted");
      expect((await second).status).toBe("extended");
      expect(await store.list()).toMatchObject([
        { userId: person.userId, expiresAt: "2026-11-03T12:00:00.000Z" },
      ]);
      expect(add).toHaveBeenCalledTimes(1);
    }, { twitch: { add } });
  });

  it("adds or replaces a temporary VIP expiry according to regrant mode", async () => {
    await inStore(async (store, state) => {
      insertRow(state.storage, { expiresAt: new Date(BASE_MS + 2 * DAY).toISOString() });

      const added = await store.grant(grantInput({ operationId: "regrant-add" }));
      expect(added).toMatchObject({ status: "extended", expiresAt: new Date(BASE_MS + 3 * DAY).toISOString() });
    });

    await inStore(async (store, state) => {
      insertRow(state.storage, { expiresAt: new Date(BASE_MS + 2 * DAY).toISOString() });

      const replaced = await store.grant(grantInput({ operationId: "regrant-replace", regrantMode: "replace" }));
      expect(replaced).toMatchObject({ status: "replaced", expiresAt: new Date(BASE_MS + DAY).toISOString() });
      expect(pendingEvents(store).some((event) => event.code === "temp_vips.replaced")).toBe(true);
    });
  });

  it("checks add and replace caps against the duration each mode would leave", async () => {
    await inStore(async (store, state) => {
      insertRow(state.storage, { expiresAt: new Date(BASE_MS + 85 * DAY).toISOString() });

      const added = await store.grant(grantInput({ operationId: "regrant-add-cap", durationMs: 6 * DAY }));
      expect(added).toMatchObject({ status: "maximum_exceeded", allowedDurationMs: 5 * DAY });

      const replaced = await store.grant(grantInput({
        operationId: "regrant-replace-cap",
        durationMs: 6 * DAY,
        regrantMode: "replace",
      }));
      expect(replaced).toMatchObject({ status: "replaced", expiresAt: new Date(BASE_MS + 6 * DAY).toISOString() });

      const tooLong = await store.grant(grantInput({
        operationId: "regrant-replace-too-long",
        durationMs: 91 * DAY,
        regrantMode: "replace",
      }));
      expect(tooLong).toMatchObject({ status: "maximum_exceeded", allowedDurationMs: MAXIMUM });
    });
  });

  it("rejects a new grant at the concurrent limit but still regrants an active temporary VIP", async () => {
    await inStore(async (store, state) => {
      insertRow(state.storage);
      const rejected = await store.grant(grantInput({
        operationId: "concurrent-limit-next",
        person: { userId: "other-user", login: "other_viewer", displayName: "Other Viewer" },
        maximumConcurrent: 1,
      }));
      expect(rejected).toMatchObject({ status: "limit_reached", limit: 1 });

      const extended = await store.grant(grantInput({ operationId: "concurrent-limit-regrant", maximumConcurrent: 1 }));
      expect(extended.status).toBe("extended");
    });
  });

  it("counts a grant admitted while its Twitch confirmation is still pending", async () => {
    let finishAdd: ((result: { ok: true }) => void) | undefined;
    let markAddStarted: (() => void) | undefined;
    const addStarted = new Promise<void>((resolve) => { markAddStarted = resolve; });
    const add = vi.fn(() => {
      markAddStarted?.();
      return new Promise<{ ok: true }>((resolve) => { finishAdd = resolve; });
    });

    await inStore(async (store) => {
      const pending = store.grant(grantInput({ operationId: "pending-limit-first", maximumConcurrent: 1 }));
      await addStarted;
      const rejected = await store.grant(grantInput({
        operationId: "pending-limit-second",
        person: { userId: "other-user", login: "other_viewer", displayName: "Other Viewer" },
        maximumConcurrent: 1,
      }));
      expect(rejected).toMatchObject({ status: "limit_reached", limit: 1 });
      finishAdd?.({ ok: true });
      expect((await pending).status).toBe("granted");
      expect(add).toHaveBeenCalledTimes(1);
    }, { twitch: { add } });
  });

  it("keeps a failed-removal extension reserved while its regrant POST is pending", async () => {
    let markAddStarted: (() => void) | undefined;
    const addStarted = new Promise<void>((resolve) => { markAddStarted = resolve; });
    let finishFirstAdd: ((result: { ok: true } | { ok: false; reason: string }) => void) | undefined;
    let addCalls = 0;
    const get = vi.fn().mockResolvedValue({ ok: true as const, isVip: false });
    const add = vi.fn(() => {
      addCalls += 1;
      if (addCalls === 1) {
        markAddStarted?.();
        return new Promise<{ ok: true } | { ok: false; reason: string }>((resolve) => { finishFirstAdd = resolve; });
      }
      return Promise.resolve({ ok: true as const });
    });

    await inStore(async (store, state) => {
      insertRow(state.storage, { removalFailedAt: BASE_NOW, removalAttempts: 1 });
      const extension = store.extend({
        operationId: "pending-extension-regrant",
        person,
        grantedBy: actor,
        durationMs: DAY,
        maximumRemainingMs: MAXIMUM,
        source: "dashboard",
      });
      await addStarted;

      const rejected = await store.grant(grantInput({
        operationId: "grant-during-extension-regrant",
        person: { userId: "other-user", login: "other_viewer", displayName: "Other Viewer" },
        maximumConcurrent: 1,
      }));
      expect(rejected).toMatchObject({ status: "limit_reached", limit: 1 });

      finishFirstAdd?.({ ok: false, reason: "forbidden" });
      expect((await extension).status).toBe("rejected");

      const granted = await store.grant(grantInput({
        operationId: "grant-after-extension-regrant-fails",
        person: { userId: "other-user", login: "other_viewer", displayName: "Other Viewer" },
        maximumConcurrent: 1,
      }));
      expect(granted.status).toBe("granted");
      expect(add).toHaveBeenCalledTimes(2);
    }, { twitch: { get, add } });
  });

  it("serializes concurrent grants for different users through the same runner", async () => {
    let finishFirstAdd: ((result: { ok: true }) => void) | undefined;
    let markFirstAddStarted: (() => void) | undefined;
    let markSecondAddStarted: (() => void) | undefined;
    const firstAddStarted = new Promise<void>((resolve) => { markFirstAddStarted = resolve; });
    const secondAddStarted = new Promise<void>((resolve) => { markSecondAddStarted = resolve; });
    const add = vi.fn((userId: string) => {
      if (userId === "user-1") {
        markFirstAddStarted?.();
        return new Promise<{ ok: true }>((resolve) => { finishFirstAdd = resolve; });
      }
      markSecondAddStarted?.();
      return Promise.resolve({ ok: true as const });
    });

    await inStore(async (store) => {
      const first = store.grant(grantInput({ operationId: "different-user-first" }));
      await firstAddStarted;
      const second = store.grant(grantInput({
        operationId: "different-user-second",
        person: { userId: "user-2", login: "viewer-two", displayName: "Viewer Two" },
      }));
      await Promise.resolve();
      expect(add).toHaveBeenCalledTimes(1);

      finishFirstAdd?.({ ok: true });
      expect((await first).status).toBe("granted");
      await secondAddStarted;
      expect((await second).status).toBe("granted");
      expect(add.mock.calls.map(([userId]) => userId)).toEqual(["user-1", "user-2"]);
    }, { twitch: { add } });
  });

  it("recovers a running grant interrupted before POST with GET then one POST", async () => {
    const input = grantInput({ operationId: "crash-before-post" });
    const get = vi.fn().mockResolvedValue({ ok: true, isVip: false });
    const add = vi.fn().mockResolvedValue({ ok: true });

    await inStore(async (store, state) => {
      insertInterruptedGrant(state.storage, input);
      await store.runExpiry();

      expect(get).toHaveBeenCalledTimes(1);
      expect(add).toHaveBeenCalledTimes(1);
      expect((await store.grant(input)).status).toBe("granted");
      expect(await store.list()).toMatchObject([{ expiresAt: "2026-11-02T12:00:00.000Z" }]);
      expect(state.storage.sql.exec<{ status: string; attempts: number }>(
        "SELECT status, attempts FROM temp_vip_ops WHERE operation_id = ?", input.operationId,
      ).one()).toMatchObject({ status: "done", attempts: 2 });
    }, { twitch: { get, add } });
  });

  it("does not adopt a permanent VIP when an interrupted grant has no confirmed precondition", async () => {
    const input = grantInput({ operationId: "crash-before-post-permanent-vip" });
    const get = vi.fn().mockResolvedValue({ ok: true, isVip: true });
    const add = vi.fn().mockResolvedValue({ ok: true });

    await inStore(async (store, state) => {
      insertInterruptedGrant(state.storage, input);
      await store.runExpiry();

      expect(operationResult(state.storage, input.operationId)).toMatchObject({ status: "already_vip" });
      expect(await store.list()).toEqual([]);
      expect(get).toHaveBeenCalledTimes(1);
      expect(add).not.toHaveBeenCalled();
    }, { twitch: { get, add } });
  });

  it("recovers after a successful POST by checking VIPs and does not grant twice on replay", async () => {
    const input = grantInput({ operationId: "crash-after-post" });
    const get = vi.fn().mockResolvedValue({ ok: true, isVip: true });
    const add = vi.fn().mockResolvedValue({ ok: true });

    await inStore(async (store, state) => {
      insertInterruptedGrant(state.storage, input, { precondition: "not_vip" });
      await store.runExpiry();

      const recovered = await store.grant(input);
      expect(recovered.status).toBe("granted");
      expect(await store.grant(input)).toEqual(recovered);
      expect(get).toHaveBeenCalledTimes(1);
      expect(add).not.toHaveBeenCalled();
      expect(await store.list()).toMatchObject([{ expiresAt: "2026-11-02T12:00:00.000Z" }]);
      expect(state.storage.sql.exec<{ status: string; result_json: string }>(
        "SELECT status, result_json FROM temp_vip_ops WHERE operation_id = ?", input.operationId,
      ).one()).toMatchObject({ status: "done" });
    }, { twitch: { get, add } });
  });

  it("recovers an interrupted extension after its regrant POST without extending twice", async () => {
    const input: ModuleTempVipExtendRequest = {
      operationId: "crash-after-extend-post",
      person,
      grantedBy: actor,
      durationMs: DAY,
      maximumRemainingMs: MAXIMUM,
      source: "dashboard",
    };
    const get = vi.fn().mockResolvedValue({ ok: true, isVip: true });
    const add = vi.fn().mockResolvedValue({ ok: true });

    await inStore(async (store, state) => {
      insertRow(state.storage, { removalFailedAt: BASE_NOW, removalAttempts: 1 });
      const payload = JSON.stringify({
        request: {
          person: input.person,
          grantedBy: input.grantedBy,
          durationMs: input.durationMs,
          maximumRemainingMs: input.maximumRemainingMs,
          source: input.source,
        },
        stage: "post",
        intentAt: BASE_NOW,
        precondition: "not_vip",
      });
      state.storage.transactionSync(() => {
        state.storage.sql.exec(
          `INSERT INTO temp_vip_ops
            (operation_id, kind, user_id, user_login, payload_json, status, attempts, next_attempt_at,
             result_json, created_at, finished_at)
           VALUES (?, 'extend', ?, ?, ?, 'running', 0, ?, NULL, ?, NULL)`,
          input.operationId,
          input.person.userId,
          input.person.login,
          payload,
          BASE_NOW,
          BASE_NOW,
        );
      });

      await store.runExpiry();

      const recovered = await store.extend(input);
      expect(recovered.status).toBe("extended");
      expect(await store.extend(input)).toEqual(recovered);
      expect(get).toHaveBeenCalledTimes(1);
      expect(add).not.toHaveBeenCalled();
      expect(await store.list()).toMatchObject([{ expiresAt: "2026-11-03T12:00:00.000Z", removalFailedAt: null }]);
    }, { twitch: { get, add } });
  });

  it("treats a not-VIP DELETE response as successful removal", async () => {
    const remove = vi.fn().mockResolvedValue({ ok: false, reason: "not_vip" });
    await inStore(async (store) => {
      await store.grant(grantInput({ operationId: "delete-422-seed" }));
      const result = await store.end({ operationId: "delete-422-not-vip", userId: person.userId });
      expect(result).toMatchObject({ status: "ended", reason: "ended_early" });
      expect(await store.list()).toEqual([]);
      expect(remove).toHaveBeenCalledTimes(1);
      expect(pendingEvents(store).some((event) => event.code === "temp_vips.ended" && event.detail.reason === "ended_early")).toBe(true);
    }, { twitch: { remove } });
  });

  it("retries the existing removal immediately during backoff without losing history or pacing", async () => {
    const add = vi.fn(async (_userId: string, beforeAttempt: () => Promise<boolean>) => {
      if (!await beforeAttempt()) return { ok: false as const, reason: "precondition_failed" };
      return { ok: true as const };
    });
    let removeAttempts = 0;
    const remove = vi.fn(async (_userId: string, beforeAttempt: () => Promise<boolean>) => {
      if (!await beforeAttempt()) return { ok: false as const, reason: "precondition_failed" };
      removeAttempts += 1;
      return { ok: false as const, reason: "network" };
    });

    await inStore(async (store, state) => {
      await store.grant(grantInput({ operationId: "retry-now-seed" }));
      expect(await store.end({ operationId: "retry-now-existing-end", userId: person.userId })).toMatchObject({ status: "queued" });
      expect(removeAttempts).toBe(1);
      for (let index = 0; index < 8; index += 1) {
        await store.grant(grantInput({
          operationId: `retry-now-pacing-${String(index)}`,
          person: { userId: `pacing-${String(index)}`, login: `pacing-${String(index)}`, displayName: `Pacing ${String(index)}` },
        }));
      }
      const before = state.storage.sql.exec<{ kind: string; attempts: number; enqueue_sequence: number; payload_json: string }>(
        "SELECT kind, attempts, enqueue_sequence, payload_json FROM temp_vip_ops WHERE user_id = ? AND kind = 'end'",
        person.userId,
      ).one();
      const payloadBefore = JSON.parse(before.payload_json) as { request: Record<string, unknown> };

      expect(await store.retryRemovalNow(person.userId)).toMatchObject({ status: "queued" });
      expect(removeAttempts).toBe(1);
      expect(state.storage.sql.exec<{ count: number }>("SELECT COUNT(*) AS count FROM temp_vip_mutation_attempts").one().count).toBe(10);
      expect((await store.list()).find(({ userId }) => userId === person.userId)).toMatchObject({ removalAttempts: 1, endReason: "ended_early" });

      await vi.advanceTimersByTimeAsync(10_000);
      await store.runExpiry();

      expect(removeAttempts).toBe(2);
      expect(state.storage.sql.exec<{ kind: string; attempts: number; enqueue_sequence: number; status: string; payload_json: string }>(
        "SELECT kind, attempts, enqueue_sequence, status, payload_json FROM temp_vip_ops WHERE user_id = ? AND kind IN ('end', 'expire')",
        person.userId,
      ).one()).toMatchObject({
        kind: "end",
        attempts: before.attempts + 1,
        enqueue_sequence: before.enqueue_sequence,
        status: "queued",
      });
      const after = JSON.parse(state.storage.sql.exec<{ payload_json: string }>(
        "SELECT payload_json FROM temp_vip_ops WHERE user_id = ? AND kind = 'end'",
        person.userId,
      ).one().payload_json) as { request: Record<string, unknown> };
      expect(after.request).toEqual(payloadBefore.request);
      expect((await store.list()).find(({ userId }) => userId === person.userId)).toMatchObject({ removalAttempts: 2, endReason: "ended_early" });
      expect(state.storage.sql.exec<{ count: number }>(
        "SELECT COUNT(*) AS count FROM temp_vip_ops WHERE user_id = ? AND kind IN ('end', 'expire')",
        person.userId,
      ).one().count).toBe(1);
      expect(state.storage.sql.exec<{ count: number }>("SELECT COUNT(*) AS count FROM temp_vip_mutation_attempts").one().count).toBe(1);
    }, { twitch: { add, remove } });
  });

  it("allows an expiry retry through backoff while ignoring stale retry markers on future rows", async () => {
    let removeCount = 0;
    const remove = vi.fn(async (_userId: string, beforeAttempt: () => Promise<boolean>) => {
      if (!await beforeAttempt()) return { ok: false as const, reason: "precondition_failed" };
      removeCount += 1;
      return removeCount === 1
        ? { ok: false as const, reason: "network" }
        : { ok: true as const };
    });

    await inStore(async (store, state) => {
      const expiredUser = "failed-expiry-retry";
      insertRow(state.storage, {
        userId: expiredUser,
        login: "failedexpiry",
        displayName: "Failed Expiry",
        expiresAt: new Date(BASE_MS - 1).toISOString(),
      });
      await store.runExpiry();
      expect(removeCount).toBe(1);
      expect((await store.list()).find(({ userId }) => userId === expiredUser)).toMatchObject({ removalAttempts: 1 });
      expect(await store.retryRemovalNow(expiredUser)).toMatchObject({ status: "ended", reason: "expired" });
      expect(removeCount).toBe(2);

      const futureUser = "future-expiry-retry-marker";
      const futureExpiry = new Date(BASE_MS + DAY).toISOString();
      insertRow(state.storage, {
        userId: futureUser,
        login: "futureexpiry",
        displayName: "Future Expiry",
        expiresAt: futureExpiry,
      });
      insertQueuedOperation(state.storage, {
        operationId: "stale-future-expiry",
        kind: "expire",
        userId: futureUser,
        userLogin: "futureexpiry",
        request: { expectedExpiry: new Date(BASE_MS - DAY).toISOString() },
        sequence: 10,
      });
      state.storage.sql.exec(
        "UPDATE temp_vip_ops SET payload_json = ? WHERE operation_id = ?",
        JSON.stringify({ request: { expectedExpiry: new Date(BASE_MS - DAY).toISOString() }, retryNow: true }),
        "stale-future-expiry",
      );

      await store.runExpiry();

      expect(removeCount).toBe(2);
      expect(operationResult(state.storage, "stale-future-expiry")).toEqual({ status: "ignored" });
      expect((await store.list()).some(({ userId }) => userId === futureUser)).toBe(true);
    }, { twitch: { remove } });
  });

  it("supersedes a failed removal when an extension is enqueued", async () => {
    const remove = vi.fn().mockResolvedValueOnce({ ok: false, reason: "network" }).mockResolvedValue({ ok: true });
    const get = vi.fn().mockResolvedValueOnce({ ok: true, isVip: false }).mockResolvedValue({ ok: true, isVip: true });

    await inStore(async (store, state) => {
      await store.grant(grantInput({ operationId: "supersede-seed" }));
      const ending = store.end({ operationId: "superseded-end", userId: person.userId });
      expect((await ending).status).toBe("queued");

      const extended = await store.extend({
        operationId: "superseding-extension",
        person,
        durationMs: DAY,
        maximumRemainingMs: MAXIMUM,
      });
      expect(extended.status).toBe("extended");
      expect(operationResult(state.storage, "superseded-end")).toEqual({ status: "superseded" });

      await vi.advanceTimersByTimeAsync(5 * 60_000);
      await store.runExpiry();
      expect(remove).toHaveBeenCalledTimes(1);
      expect(await store.list()).toMatchObject([{ removalFailedAt: null, expiresAt: "2026-11-03T12:00:00.000Z" }]);
    }, { twitch: { get, remove } });
  });

  it("settles stale removal verification during backoff before an extension", async () => {
    const remove = vi.fn(async (_userId: string, beforeAttempt: () => Promise<boolean>) =>
      await beforeAttempt()
        ? { ok: false as const, reason: "network" }
        : { ok: false as const, reason: "precondition_failed" });
    const get = vi.fn().mockResolvedValueOnce({ ok: true, isVip: false }).mockResolvedValue({ ok: true, isVip: true });

    await inStore(async (store, state) => {
      await store.grant(grantInput({ operationId: "verify-backoff-seed" }));
      expect((await store.end({ operationId: "verify-backoff-end", userId: person.userId })).status).toBe("queued");
      expect((await store.handleRemoved({
        triggerId: "verify-backoff-stale",
        userId: person.userId,
        eventSubTimestamp: "2026-11-01T11:59:00.000Z",
      })).status).toBe("queued");

      const extended = await store.extend({
        operationId: "verify-backoff-extend",
        person,
        durationMs: DAY,
        maximumRemainingMs: MAXIMUM,
      });

      expect(extended.status).toBe("extended");
      expect(operationResult(state.storage, "verify_removed:verify-backoff-stale").status).toBe("ignored_stale_echo");
      expect(operationResult(state.storage, "verify-backoff-end").status).toBe("superseded");
      expect(await store.list()).toMatchObject([{ removalFailedAt: null, expiresAt: "2026-11-03T12:00:00.000Z" }]);
      expect(remove).toHaveBeenCalledTimes(1);
      expect(get).toHaveBeenCalledTimes(2); // grant precondition + the extension's own lookup
    }, { twitch: { get, remove } });
  });

  it("keeps rejected extensions from superseding backoff removals and gives expiry attempts fresh ids", async () => {
    const deadlines: Array<number | null> = [];
    const get = vi.fn()
      .mockResolvedValueOnce({ ok: true, isVip: false })
      .mockResolvedValue({ ok: true, isVip: true });
    let removeCount = 0;
    const remove = vi.fn(async (_userId: string, beforeAttempt: () => Promise<boolean>) => {
      if (!await beforeAttempt()) return { ok: false as const, reason: "precondition_failed" };
      removeCount += 1;
      return removeCount === 1
        ? { ok: false as const, reason: "network" }
        : { ok: true as const };
    });

    await inStore(async (store, state) => {
      await store.grant(grantInput({ operationId: "rejected-extension-seed" }));
      const removal = { operationId: "rejected-extension-end", userId: person.userId };
      expect((await store.end(removal)).status).toBe("queued");

      const rejected = await store.extend({
        operationId: "rejected-extension",
        person,
        durationMs: MAXIMUM,
        maximumRemainingMs: MAXIMUM,
      });
      expect(rejected).toMatchObject({ status: "maximum_exceeded", allowedDurationMs: MAXIMUM - DAY });
      expect(state.storage.sql.exec<{ status: string; next_attempt_at: string }>(
        "SELECT status, next_attempt_at FROM temp_vip_ops WHERE operation_id = ?",
        removal.operationId,
      ).one()).toMatchObject({ status: "queued", next_attempt_at: "2026-11-01T12:05:00.000Z" });
      // No 1 ms spin: the next wake is the outbox retry, never an immediate alarm.
      expect(deadlines.at(-1)).toBeGreaterThanOrEqual(BASE_MS + 60_000);

      const expiredUser = "expired-user";
      const expiredAt = "2026-11-01T11:59:00.000Z";
      const oldExpiryId = `expire:${encodeURIComponent(expiredUser)}:${encodeURIComponent(expiredAt)}`;
      insertRow(state.storage, {
        userId: expiredUser,
        login: expiredUser,
        displayName: "Expired Viewer",
        expiresAt: expiredAt,
      });
      insertQueuedOperation(state.storage, {
        operationId: oldExpiryId,
        kind: "expire",
        userId: expiredUser,
        userLogin: expiredUser,
        request: { expectedExpiry: expiredAt },
        sequence: 100,
      });
      state.storage.transactionSync(() => state.storage.sql.exec(
        "UPDATE temp_vip_ops SET status = 'done', result_json = '{\"status\":\"ignored\"}', finished_at = ? WHERE operation_id = ?",
        BASE_NOW,
        oldExpiryId,
      ));

      await store.runExpiry();
      const expiryOperations = state.storage.sql.exec<{ operation_id: string; status: string }>(
        "SELECT operation_id, status FROM temp_vip_ops WHERE user_id = ? AND kind = 'expire' ORDER BY enqueue_sequence",
        expiredUser,
      ).toArray();
      expect(expiryOperations).toHaveLength(2);
      expect(expiryOperations[1]?.operation_id).not.toBe(oldExpiryId);
      expect(expiryOperations[1]?.status).toBe("done");
      expect(removeCount).toBe(2);

      await vi.advanceTimersByTimeAsync(5 * 60_000);
      await store.runExpiry();
      expect(operationResult(state.storage, removal.operationId)).toMatchObject({ status: "ended", reason: "ended_early" });
      expect(await store.list()).toEqual([]);
      expect(removeCount).toBe(3);
    }, {
      twitch: {
        get,
        add: vi.fn().mockResolvedValue({ ok: true }),
        remove,
      },
      scheduleAlarm: (deadline) => {
        deadlines.push(deadline);
        return Promise.resolve();
      },
    });
  });

  it("keeps later same-user commands behind an ambiguous grant while other users proceed", async () => {
    const get = vi.fn()
      .mockResolvedValueOnce({ ok: true, isVip: false })
      .mockResolvedValueOnce({ ok: true, isVip: false })
      .mockResolvedValueOnce({ ok: true, isVip: true });
    const add = vi.fn()
      .mockResolvedValueOnce({ ok: false, reason: "network", ambiguous: true })
      .mockResolvedValue({ ok: true });
    const remove = vi.fn().mockResolvedValue({ ok: true });

    await inStore(async (store) => {
      expect((await store.grant(grantInput({ operationId: "unresolved-grant" }))).status).toBe("queued");
      expect((await store.end({ operationId: "waits-for-grant", userId: person.userId })).status).toBe("queued");
      expect((await store.grant(grantInput({
        operationId: "other-user-proceeds",
        person: { userId: "user-2", login: "viewer-two", displayName: "Viewer Two" },
      }))).status).toBe("granted");
      expect(remove).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(60_000);
      await store.runExpiry();
      expect(await store.grant(grantInput({ operationId: "unresolved-grant" }))).toMatchObject({ status: "granted" });
      expect(await store.end({ operationId: "waits-for-grant", userId: person.userId })).toMatchObject({
        status: "ended", reason: "ended_early",
      });
      expect(remove).toHaveBeenCalledTimes(1);
    }, { twitch: { get, add, remove } });
  });

  it("uses enqueue sequence to preserve order when operation timestamps tie", async () => {
    const remove = vi.fn().mockResolvedValue({ ok: true });

    await inStore(async (store, state) => {
      const input = grantInput({ operationId: "z-first-grant" });
      const grantPayload = {
        person: input.person,
        grantedBy: input.grantedBy,
        durationMs: input.durationMs,
        maximumRemainingMs: input.maximumRemainingMs,
        source: input.source,
      };
      insertQueuedOperation(state.storage, {
        operationId: "z-first-grant",
        kind: "grant",
        userId: person.userId,
        userLogin: person.login,
        request: grantPayload,
        sequence: 1,
      });
      insertQueuedOperation(state.storage, {
        operationId: "a-second-end",
        kind: "end",
        userId: person.userId,
        userLogin: person.login,
        request: { userId: person.userId },
        sequence: 2,
      });

      await store.runExpiry();

      expect(operationResult(state.storage, "z-first-grant").status).toBe("granted");
      expect(operationResult(state.storage, "a-second-end")).toMatchObject({ status: "ended", reason: "ended_early" });
      expect(remove).toHaveBeenCalledTimes(1);
      expect(await store.list()).toEqual([]);
    }, { twitch: { remove } });
  });

  it("reconciles interrupted removals before issuing another DELETE", async () => {
    const get = vi.fn()
      .mockResolvedValueOnce({ ok: true, isVip: false })
      .mockResolvedValueOnce({ ok: false, reason: "network" })
      .mockResolvedValueOnce({ ok: true, isVip: false });
    const remove = vi.fn().mockResolvedValue({ ok: true });

    await inStore(async (store, state) => {
      insertRow(state.storage);
      insertQueuedOperation(state.storage, {
        operationId: "interrupted-removal",
        kind: "end",
        userId: person.userId,
        userLogin: person.login,
        request: { userId: person.userId },
        sequence: 1,
        status: "running",
      });

      await store.runExpiry();

      expect(get).toHaveBeenCalledTimes(1);
      expect(remove).not.toHaveBeenCalled();
      expect(operationResult(state.storage, "interrupted-removal")).toMatchObject({ status: "ended", reason: "ended_early" });
      expect(await store.list()).toEqual([]);

      insertRow(state.storage, { userId: "user-2", login: "viewer-two", displayName: "Viewer Two" });
      insertQueuedOperation(state.storage, {
        operationId: "interrupted-removal-check-fails",
        kind: "end",
        userId: "user-2",
        userLogin: "viewer-two",
        request: { userId: "user-2" },
        sequence: 2,
        status: "running",
      });
      await store.runExpiry();

      expect(remove).not.toHaveBeenCalled();
      expect(state.storage.sql.exec<{ status: string; next_attempt_at: string; needs_reconcile: number }>(
        "SELECT status, next_attempt_at, needs_reconcile FROM temp_vip_ops WHERE operation_id = 'interrupted-removal-check-fails'",
      ).one()).toMatchObject({ status: "queued", next_attempt_at: "2026-11-01T12:01:00.000Z", needs_reconcile: 1 });
      expect(await store.list()).toHaveLength(1);

      await vi.advanceTimersByTimeAsync(60_000);
      await store.runExpiry();
      expect(get).toHaveBeenCalledTimes(3);
      expect(remove).not.toHaveBeenCalled();
      expect(operationResult(state.storage, "interrupted-removal-check-fails")).toMatchObject({
        status: "ended",
        reason: "ended_early",
      });
      expect(await store.list()).toEqual([]);
    }, { twitch: { get, remove } });
  });

  it("backs failed removals off by five, fifteen, then sixty minutes", async () => {
    const remove = vi.fn()
      .mockResolvedValueOnce({ ok: false, reason: "rate_limited" })
      .mockResolvedValueOnce({ ok: false, reason: "network" })
      .mockResolvedValueOnce({ ok: false, reason: "unknown_status" })
      .mockResolvedValue({ ok: true });

    await inStore(async (store, state) => {
      await store.grant(grantInput({ operationId: "backoff-seed" }));
      const request = { operationId: "backoff-end", userId: person.userId };

      expect((await store.end(request)).status).toBe("queued");
      expect(await store.list()).toMatchObject([{ removalAttempts: 1, removalFailedAt: BASE_NOW, endReason: "ended_early" }]);
      expect(state.storage.sql.exec<{ next_attempt_at: string }>(
        "SELECT next_attempt_at FROM temp_vip_ops WHERE operation_id = ?", request.operationId,
      ).one().next_attempt_at).toBe("2026-11-01T12:05:00.000Z");

      await vi.advanceTimersByTimeAsync(5 * 60_000);
      await store.runExpiry();
      expect(await store.list()).toMatchObject([{ removalAttempts: 2, removalFailedAt: "2026-11-01T12:05:00.000Z" }]);
      expect(state.storage.sql.exec<{ next_attempt_at: string }>(
        "SELECT next_attempt_at FROM temp_vip_ops WHERE operation_id = ?", request.operationId,
      ).one().next_attempt_at).toBe("2026-11-01T12:20:00.000Z");

      await vi.advanceTimersByTimeAsync(15 * 60_000);
      await store.runExpiry();
      expect(await store.list()).toMatchObject([{ removalAttempts: 3, removalFailedAt: "2026-11-01T12:20:00.000Z" }]);
      expect(state.storage.sql.exec<{ next_attempt_at: string }>(
        "SELECT next_attempt_at FROM temp_vip_ops WHERE operation_id = ?", request.operationId,
      ).one().next_attempt_at).toBe("2026-11-01T13:20:00.000Z");

      await vi.advanceTimersByTimeAsync(60 * 60_000);
      await store.runExpiry();
      expect(await store.end(request)).toMatchObject({ status: "ended", reason: "ended_early" });
      expect(await store.list()).toEqual([]);
      expect(remove).toHaveBeenCalledTimes(4);
    }, { twitch: { remove } });
  });

  it("caps slow failed expiries at ten removals per queue drain", async () => {
    const starts: number[] = [];
    const remove = vi.fn(async (_userId: string, beforeAttempt: () => Promise<boolean>) => {
      if (!await beforeAttempt()) return { ok: false as const, reason: "precondition_failed" };
      starts.push(Date.now());
      await new Promise<void>((resolve) => setTimeout(resolve, 1_200));
      return { ok: false as const, reason: "network" };
    });

    await inStore(async (store, state) => {
      for (let index = 0; index < 12; index += 1) {
        insertRow(state.storage, {
          userId: `expiry-${String(index)}`,
          login: `expiry-${String(index)}`,
          displayName: `Expiry ${String(index)}`,
          expiresAt: "2026-11-01T11:59:00.000Z",
        });
      }
      const run = store.runExpiry();
      await vi.advanceTimersByTimeAsync(30_000);
      await run;

      expect(remove).toHaveBeenCalledTimes(10);
      for (let start = 0; start < starts.length; start += 1) {
        const windowStart = starts[start];
        if (windowStart === undefined) continue;
        const inWindow = starts.filter((at) => at > windowStart - 10_000 && at <= windowStart);
        expect(inWindow.length).toBeLessThanOrEqual(10);
      }
      const recorded = state.storage.sql.exec<{ count: number }>(
        "SELECT COUNT(*) AS count FROM temp_vip_mutation_attempts",
      ).one().count;
      expect(recorded).toBeLessThanOrEqual(10);
    }, { twitch: { remove } });
  });

  it("stops the first slow expiry invocation after ten of twenty removals", async () => {
    const remove = vi.fn(async (_userId: string, beforeAttempt: () => Promise<boolean>) => {
      if (!await beforeAttempt()) return { ok: false as const, reason: "precondition_failed" };
      await new Promise<void>((resolve) => setTimeout(resolve, 1_200));
      return { ok: false as const, reason: "network" };
    });

    await inStore(async (store, state) => {
      for (let index = 0; index < 20; index += 1) {
        insertRow(state.storage, {
          userId: `slow-expiry-${String(index)}`,
          login: `slow-expiry-${String(index)}`,
          displayName: `Slow Expiry ${String(index)}`,
          expiresAt: "2026-11-01T11:59:00.000Z",
        });
      }

      const run = store.runExpiry();
      await vi.advanceTimersByTimeAsync(30_000);
      await run;

      expect(remove).toHaveBeenCalledTimes(10);
      expect(state.storage.sql.exec<{ count: number }>(
        "SELECT COUNT(*) AS count FROM temp_vip_ops WHERE kind = 'expire' AND status = 'queued'",
      ).one().count).toBe(20);
      expect(state.storage.sql.exec<{ count: number }>(
        "SELECT COUNT(*) AS count FROM temp_vip_ops WHERE kind = 'expire' AND status = 'queued' AND next_attempt_at > ?",
        BASE_NOW,
      ).one().count).toBe(10);
    }, { twitch: { remove } });
  });

  it("counts token-refresh retry DELETEs against the ten-removal drain cap", async () => {
    let deletes = 0;
    const remove = vi.fn(async (userId: string, beforeAttempt: () => Promise<boolean>) => {
      // Simulates withBroadcasterToken: a 401 triggers a refresh and a second DELETE.
      const attempts = Number(userId.slice("refresh-".length)) < 4 ? 2 : 1;
      for (let attempt = 0; attempt < attempts; attempt += 1) {
        if (!await beforeAttempt()) return { ok: false as const, reason: "precondition_failed" };
        deletes += 1;
        await new Promise<void>((resolve) => setTimeout(resolve, 1_200));
      }
      return { ok: false as const, reason: "network" };
    });

    await inStore(async (store, state) => {
      for (let index = 0; index < 10; index += 1) {
        insertRow(state.storage, {
          userId: `refresh-${String(index)}`,
          login: `refresh-${String(index)}`,
          displayName: `Refresh ${String(index)}`,
          expiresAt: "2026-11-01T11:59:00.000Z",
        });
      }

      const run = store.runExpiry();
      await vi.advanceTimersByTimeAsync(60_000);
      await run;

      expect(deletes).toBeLessThanOrEqual(10);
      expect(state.storage.sql.exec<{ count: number }>(
        "SELECT COUNT(*) AS count FROM temp_vip_ops WHERE kind = 'expire' AND status = 'queued'",
      ).one().count).toBeGreaterThan(0);
    }, { twitch: { remove } });
  });

  it("does not admit an eleventh immediate failed expiry before the ten-second window clears", async () => {
    const remove = vi.fn(async (_userId: string, beforeAttempt: () => Promise<boolean>) =>
      await beforeAttempt()
        ? { ok: false as const, reason: "network" }
        : { ok: false as const, reason: "precondition_failed" });
    await inStore(async (store, state) => {
      for (let index = 0; index < 11; index += 1) {
        insertRow(state.storage, {
          userId: `paced-${String(index)}`,
          login: `paced-${String(index)}`,
          displayName: `Paced ${String(index)}`,
          expiresAt: "2026-11-01T11:59:00.000Z",
        });
      }

      await store.runExpiry();
      expect(remove).toHaveBeenCalledTimes(10);
      expect(state.storage.sql.exec<{ count: number }>(
        "SELECT COUNT(*) AS count FROM temp_vip_ops WHERE kind = 'expire' AND status = 'queued' AND next_attempt_at = ?",
        BASE_NOW,
      ).one().count).toBe(1);

      await store.runExpiry();
      expect(remove).toHaveBeenCalledTimes(11);
      expect(state.storage.sql.exec<{ count: number }>(
        "SELECT COUNT(*) AS count FROM temp_vip_ops WHERE kind = 'expire' AND status = 'queued' AND next_attempt_at = '2026-11-01T12:00:10.000Z'",
      ).one().count).toBe(1);

      await vi.advanceTimersByTimeAsync(10_000);
      await store.runExpiry();
      expect(remove).toHaveBeenCalledTimes(12);
    }, { twitch: { remove } });
  });

  it("keeps a durable alarm deadline for due queued work while the runner is active", async () => {
    let finishAdd: ((result: { ok: true }) => void) | undefined;
    let markAddStarted: (() => void) | undefined;
    const addStarted = new Promise<void>((resolve) => { markAddStarted = resolve; });
    const deadlines: Array<number | null> = [];
    const add = vi.fn((userId: string) => {
      if (userId === person.userId) {
        markAddStarted?.();
        return new Promise<{ ok: true }>((resolve) => { finishAdd = resolve; });
      }
      return Promise.resolve({ ok: true as const });
    });

    await inStore(async (store) => {
      const first = store.grant(grantInput({ operationId: "alarm-runner-first" }));
      await addStarted;
      const queued = store.grant(grantInput({
        operationId: "alarm-runner-queued",
        person: { userId: "user-2", login: "viewer-two", displayName: "Viewer Two" },
      }));
      await vi.advanceTimersByTimeAsync(10_001);
      expect((await queued).status).toBe("queued");
      expect(deadlines.at(-1)).not.toBeNull();
      expect(deadlines.at(-1) as number).toBeLessThanOrEqual(BASE_MS + 30_000);

      finishAdd?.({ ok: true });
      // The caller wait (10s) elapsed while the Helix call was still pending.
      expect((await first).status).toBe("queued");
      expect((await store.grant(grantInput({
        operationId: "alarm-runner-queued",
        person: { userId: "user-2", login: "viewer-two", displayName: "Viewer Two" },
      }))).status).toBe("granted");
    }, {
      twitch: { add },
      scheduleAlarm: (deadline) => {
        deadlines.push(deadline);
        return Promise.resolve();
      },
    });
  });

  it("rearms remaining expiry work after the ten-removal batch limit", async () => {
    const deadlines: Array<number | null> = [];
    const remove = vi.fn(async (_userId: string, beforeAttempt: () => Promise<boolean>) =>
      await beforeAttempt()
        ? { ok: false as const, reason: "network" }
        : { ok: false as const, reason: "precondition_failed" });

    await inStore(async (store, state) => {
      for (let index = 0; index < 11; index += 1) {
        insertRow(state.storage, {
          userId: `alarm-paced-${String(index)}`,
          login: `alarm-paced-${String(index)}`,
          displayName: `Alarm Paced ${String(index)}`,
          expiresAt: "2026-11-01T11:59:00.000Z",
        });
      }

      await store.runExpiry();

      expect(remove).toHaveBeenCalledTimes(10);
      expect(state.storage.sql.exec<{ count: number }>(
        "SELECT COUNT(*) AS count FROM temp_vip_mutation_attempts",
      ).one().count).toBe(10);
      expect(deadlines.at(-1)).toBe(BASE_MS + 1);
    }, {
      twitch: { remove },
      scheduleAlarm: (deadline) => {
        deadlines.push(deadline);
        return Promise.resolve();
      },
    });
  });

  it("reserves pacing for each issued Helix mutation attempt, including a 401 retry", async () => {
    let actualAttemptsForRetryingGrant = 0;
    const add = vi.fn(async (userId: string, beforeAttempt: () => Promise<boolean>) => {
      if (userId !== "retrying-user") {
        expect(await beforeAttempt()).toBe(true);
        return { ok: true as const };
      }
      if (!await beforeAttempt()) return { ok: false as const, reason: "precondition_failed" };
      actualAttemptsForRetryingGrant += 1;
      // The first issued request gets a 401. Token refresh happens before this second reservation.
      if (!await beforeAttempt()) return { ok: false as const, reason: "precondition_failed" };
      actualAttemptsForRetryingGrant += 1;
      return { ok: true as const };
    });
    const get = vi.fn().mockResolvedValue({ ok: true, isVip: false });

    await inStore(async (store, state) => {
      for (let index = 0; index < 9; index += 1) {
        const input = grantInput({
          operationId: `paced-grant-${String(index)}`,
          person: { userId: `paced-user-${String(index)}`, login: `paced-${String(index)}`, displayName: `Paced ${String(index)}` },
        });
        expect((await store.grant(input)).status).toBe("granted");
      }

      expect((await store.grant(grantInput({
        operationId: "401-retry-pacing",
        person: { userId: "retrying-user", login: "retrying", displayName: "Retrying" },
      }))).status).toBe("queued");
      expect(actualAttemptsForRetryingGrant).toBe(1);
      expect(state.storage.sql.exec<{ count: number }>(
        "SELECT COUNT(*) AS count FROM temp_vip_mutation_attempts",
      ).one().count).toBe(10);
      expect(state.storage.sql.exec<{ next_attempt_at: string }>(
        "SELECT next_attempt_at FROM temp_vip_ops WHERE operation_id = '401-retry-pacing'",
      ).one().next_attempt_at).toBe("2026-11-01T12:00:10.000Z");
    }, { twitch: { get, add } });
  });

  it("ignores stale EventSub echoes, removes manual departures, and keeps VIPs still present", async () => {
    const get = vi.fn()
      .mockResolvedValueOnce({ ok: true, isVip: false })
      .mockResolvedValueOnce({ ok: true, isVip: false })
      .mockResolvedValueOnce({ ok: true, isVip: false })
      .mockResolvedValueOnce({ ok: true, isVip: false })
      .mockResolvedValueOnce({ ok: true, isVip: true });

    await inStore(async (store, state) => {
      await store.grant(grantInput({ operationId: "eventsub-first-grant" }));
      await store.release({ operationId: "eventsub-release", userId: person.userId });
      await vi.advanceTimersByTimeAsync(1_000);
      await store.grant(grantInput({ operationId: "eventsub-second-grant" }));

      const stale = await store.handleRemoved({
        triggerId: "stale-removal-echo",
        userId: person.userId,
        eventSubTimestamp: BASE_NOW,
      });
      expect(stale.status).toBe("queued");
      expect(state.storage.sql.exec<{ kind: string; status: string }>(
        "SELECT kind, status FROM temp_vip_ops WHERE operation_id = 'verify_removed:stale-removal-echo'",
      ).one()).toMatchObject({ kind: "verify_removed" });
      await store.runExpiry();
      expect(operationResult(state.storage, "verify_removed:stale-removal-echo").status).toBe("ignored_stale_echo");
      expect(get).toHaveBeenCalledTimes(2);
      expect(await store.list()).toHaveLength(1);

      const manual = await store.handleRemoved({
        triggerId: "real-manual-removal",
        userId: person.userId,
        eventSubTimestamp: new Date().toISOString(),
      });
      expect(manual.status).toBe("queued");
      await store.runExpiry();
      expect(operationResult(state.storage, "verify_removed:real-manual-removal").status).toBe("removed_on_twitch");
      expect(await store.list()).toEqual([]);
      expect(pendingEvents(store).some((event) => event.code === "temp_vips.ended" && event.detail.reason === "removed_on_twitch")).toBe(true);

      await store.grant(grantInput({ operationId: "eventsub-third-grant" }));
      const stillVip = await store.handleRemoved({
        triggerId: "manual-removal-still-vip",
        userId: person.userId,
        eventSubTimestamp: new Date().toISOString(),
      });
      expect(stillVip.status).toBe("queued");
      await store.runExpiry();
      expect(operationResult(state.storage, "verify_removed:manual-removal-still-vip").status).toBe("ignored_stale_event");
      expect(await store.list()).toHaveLength(1);
      expect(get).toHaveBeenCalledTimes(5);
    }, { twitch: { get } });
  });

  it("extends an overdue row from now and refuses a total above the maximum", async () => {
    await inStore(async (store) => {
      await store.grant(grantInput({ operationId: "overdue-seed", durationMs: 10 * 60_000 }));
      await vi.advanceTimersByTimeAsync(3 * DAY);
      const extended = await store.extend({
        operationId: "overdue-extend",
        person,
        durationMs: DAY,
        maximumRemainingMs: MAXIMUM,
      });
      expect(extended.status).toBe("extended");
      expect(await store.list()).toMatchObject([{ expiresAt: "2026-11-05T12:00:00.000Z" }]);

      const refused = await store.extend({
        operationId: "max-exceeded",
        person,
        durationMs: 90 * DAY,
        maximumRemainingMs: 90 * DAY,
      });
      expect(refused).toMatchObject({ status: "maximum_exceeded", allowedDurationMs: 89 * DAY });
      expect(await store.list()).toMatchObject([{ expiresAt: "2026-11-05T12:00:00.000Z" }]);
    });
  });

  it("checks Twitch when importing and supports both present and absent VIPs", async () => {
    const get = vi.fn()
      .mockResolvedValueOnce({ ok: true, isVip: true })
      .mockResolvedValueOnce({ ok: true, isVip: false });

    await inStore(async (store) => {
      const imported: ModuleTempVipImportRequest = {
        ...grantInput({ operationId: "import-existing", source: "import", durationMs: 2 * DAY }),
        source: "import",
      };
      expect((await store.importExisting(imported)).status).toBe("imported");
      expect((await store.importExisting({ ...imported, operationId: "import-no-longer-vip", person: {
        userId: "user-2", login: "viewer-two", displayName: "Viewer Two",
      } })).status).toBe("not_vip");
      expect(await store.list()).toMatchObject([{ source: "import", expiresAt: "2026-11-03T12:00:00.000Z" }]);
      expect(get).toHaveBeenCalledTimes(2);
      expect(pendingEvents(store)).toContainEqual(expect.objectContaining({ code: "temp_vips.imported" }));
    }, { twitch: { get } });
  });

  it("keeps an imported absolute expiry unchanged after its queued execution is delayed", async () => {
    const targetExpiry = "2026-11-01T14:00:00.000Z";
    const importedPerson = { userId: "delayed-import", login: "delayed", displayName: "Delayed" };

    await inStore(async (store, state) => {
      insertQueuedOperation(state.storage, {
        operationId: "delayed-absolute-import",
        kind: "import",
        userId: importedPerson.userId,
        userLogin: importedPerson.login,
        request: {
          person: importedPerson,
          grantedBy: actor,
          expiresAt: targetExpiry,
          maximumRemainingMs: MAXIMUM,
          source: "import",
        },
        sequence: 1,
      });
      state.storage.sql.exec(
        "UPDATE temp_vip_ops SET next_attempt_at = ? WHERE operation_id = ?",
        "2026-11-01T13:00:00.000Z",
        "delayed-absolute-import",
      );
      vi.setSystemTime(new Date("2026-11-01T13:00:00.000Z"));

      await store.runExpiry("2026-11-01T13:00:00.000Z");

      expect(await store.list()).toMatchObject([{ userId: importedPerson.userId, expiresAt: targetExpiry }]);
      expect(operationResult(state.storage, "delayed-absolute-import")).toMatchObject({ status: "imported", expiresAt: targetExpiry });
    }, { twitch: { get: vi.fn().mockResolvedValue({ ok: true, isVip: true }) } });
  });

  it("replays an exact-minimum absolute import after a lost response without revalidating elapsed time", async () => {
    const expiry = new Date(BASE_MS + 10 * 60_000).toISOString();
    const importedPerson = { userId: "minimum-replay", login: "minimumreplay", displayName: "Minimum Replay" };
    const request: ModuleTempVipImportRequest = {
      ...grantInput({
        operationId: "minimum-absolute-replay",
        person: importedPerson,
        durationMs: 10 * 60_000,
        source: "import",
      }),
      source: "import",
      expiresAt: expiry,
      expiresAtValidatedAt: BASE_NOW,
    };

    await inStore(async (store) => {
      const first = await store.importExisting(request);
      await vi.advanceTimersByTimeAsync(1_000);
      const replay = await store.replayImport(request.operationId, importedPerson.userId, expiry);

      expect(first).toMatchObject({ status: "imported", expiresAt: expiry });
      expect(replay).toEqual(first);
      expect(await store.list()).toMatchObject([{ userId: importedPerson.userId, expiresAt: expiry }]);
    }, { twitch: { get: vi.fn().mockResolvedValue({ ok: true, isVip: true }) } });
  });

  it("enforces the 10-minute minimum for durable grants, extensions, and imports", async () => {
    const minimum = 10 * 60_000;
    const get = vi.fn()
      .mockResolvedValueOnce({ ok: true, isVip: false })
      .mockResolvedValueOnce({ ok: true, isVip: false })
      .mockResolvedValueOnce({ ok: true, isVip: true });
    await inStore(async (store) => {
      const seed = grantInput({ operationId: "minimum-validation-seed" });
      await store.grant(seed);

      for (const durationMs of [0, minimum - 1]) {
        await expect(store.grant(grantInput({ operationId: `invalid-grant-${String(durationMs)}`, durationMs })))
          .rejects.toThrow("invalid_temp_vip_duration");
        await expect(store.extend({ operationId: `invalid-extend-${String(durationMs)}`, person, durationMs, maximumRemainingMs: MAXIMUM }))
          .rejects.toThrow("invalid_temp_vip_duration");
        await expect(store.importExisting({
          ...grantInput({ operationId: `invalid-import-${String(durationMs)}`, durationMs, source: "import" }),
          source: "import",
        })).rejects.toThrow("invalid_temp_vip_duration");
      }

      expect((await store.grant(grantInput({
        operationId: "minimum-grant",
        person: { userId: "minimum-grant-user", login: "min-grant", displayName: "Min Grant" },
        durationMs: minimum,
      }))).status).toBe("granted");
      expect((await store.extend({ operationId: "minimum-extend", person, durationMs: minimum, maximumRemainingMs: MAXIMUM })).status).toBe("extended");
      expect((await store.importExisting({
        ...grantInput({
          operationId: "minimum-import",
          person: { userId: "minimum-import-user", login: "min-import", displayName: "Min Import" },
          durationMs: minimum,
          source: "import",
        }),
        source: "import",
      })).status).toBe("imported");
    }, { twitch: { get } });
  });

  it("releases management without removing the Twitch VIP", async () => {
    const remove = vi.fn().mockResolvedValue({ ok: true });
    await inStore(async (store) => {
      await store.grant(grantInput({ operationId: "release-seed" }));
      const result = await store.release({ operationId: "release-management", userId: person.userId });
      expect(result.status).toBe("released");
      expect(await store.list()).toEqual([]);
      expect(remove).not.toHaveBeenCalled();
      expect(pendingEvents(store)).toContainEqual(expect.objectContaining({ code: "temp_vips.released" }));
    }, { twitch: { remove } });
  });

  it("releases a user after scope loss and then disables the module", async () => {
    let managed = true;
    let moduleEnabled = true;
    const add = vi.fn().mockResolvedValue({ ok: true });
    const commitModuleDisable = vi.fn(({ expectedRevision }: { expectedRevision: number }) => {
      moduleEnabled = false;
      return Promise.resolve({ revision: expectedRevision + 1, lastDisabledRevision: expectedRevision + 1 });
    });

    await inStore(async (store, state) => {
      await store.grant(grantInput({ operationId: "release-deferred-seed" }));

      managed = false;
      expect(await store.extend({
        operationId: "release-deferred-extension",
        person,
        grantedBy: actor,
        durationMs: DAY,
        maximumRemainingMs: MAXIMUM,
        source: "dashboard",
      })).toMatchObject({ status: "queued" });

      expect(await store.release({ operationId: "release-deferred-local", userId: person.userId }))
        .toMatchObject({ status: "released" });
      expect(operationResult(state.storage, "release-deferred-extension").status).toBe("superseded");
      expect(await store.list()).toEqual([]);

      expect(await store.disableModule({
        operationId: "release-deferred-disable",
        actor: { userId: actor.userId, sessionId: "session-1" },
        expectedRevision: 1,
      })).toMatchObject({ status: "disabled", revision: 2, lastDisabledRevision: 2 });
      expect(moduleEnabled).toBe(false);
      expect(commitModuleDisable).toHaveBeenCalledOnce();
      expect(add).toHaveBeenCalledTimes(1);
    }, {
      twitch: { add },
      isManaged: () => Promise.resolve(managed),
      isModuleEnabled: () => Promise.resolve(moduleEnabled),
      commitModuleDisable,
    });
  });

  it("supersedes a deferred grant when release queues during a failed reconciliation lookup", async () => {
    let managed = false;
    let markLookupStarted: (() => void) | undefined;
    let finishLookup: ((result: { ok: false; reason: string }) => void) | undefined;
    const lookupStarted = new Promise<void>((resolve) => { markLookupStarted = resolve; });
    const get = vi.fn(() => {
      markLookupStarted?.();
      return new Promise<{ ok: true; isVip: boolean } | { ok: false; reason: string }>((resolve) => {
        finishLookup = resolve;
      });
    });
    let moduleEnabled = true;
    const commitModuleDisable = vi.fn(({ expectedRevision }: { expectedRevision: number }) => {
      moduleEnabled = false;
      return Promise.resolve({ revision: expectedRevision + 1, lastDisabledRevision: expectedRevision + 1 });
    });

    await inStore(async (store, state) => {
      await store.recordIntent({
        operationId: "release-race-intent",
        person,
        grantedBy: actor,
        durationMs: DAY,
        maximumRemainingMs: MAXIMUM,
        intentAt: BASE_NOW,
        expiresAt: new Date(BASE_MS + DAY).toISOString(),
      });
      managed = false;
      await expect(store.grant(grantInput({ operationId: "release-race-deferred-grant" })))
        .resolves.toMatchObject({ status: "queued" });

      managed = true;
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      const reconciliation = store.runExpiry();
      await lookupStarted;

      const release = store.release({ operationId: "release-race-release", userId: person.userId });
      expect(state.storage.sql.exec<{ status: string }>(
        "SELECT status FROM temp_vip_ops WHERE operation_id = 'release-race-release'",
      ).one().status).toBe("queued");
      finishLookup?.({ ok: false, reason: "network" });

      await expect(reconciliation).resolves.toMatchObject({ queued: 0 });
      await expect(release).resolves.toMatchObject({ status: "released" });
      expect(operationResult(state.storage, "release-race-deferred-grant").status).toBe("superseded");
      expect(await store.list()).toEqual([]);

      await expect(store.disableModule({
        operationId: "release-race-disable",
        actor: { userId: actor.userId, sessionId: "session-1" },
        expectedRevision: 1,
      })).resolves.toMatchObject({ status: "disabled", revision: 2, lastDisabledRevision: 2 });
      expect(moduleEnabled).toBe(false);
      expect(commitModuleDisable).toHaveBeenCalledOnce();
    }, {
      isManaged: () => Promise.resolve(managed),
      isModuleEnabled: () => Promise.resolve(moduleEnabled),
      twitch: { get },
      commitModuleDisable,
    });
  });

  it("supersedes an ambiguous grant after a successful non-VIP lookup when release queues during POST", async () => {
    let markAddStarted: (() => void) | undefined;
    let finishAdd: ((result: { ok: false; reason: string; ambiguous: true }) => void) | undefined;
    const addStarted = new Promise<void>((resolve) => { markAddStarted = resolve; });
    const get = vi.fn().mockResolvedValue({ ok: true as const, isVip: false });
    const add = vi.fn(() => {
      markAddStarted?.();
      return new Promise<{ ok: false; reason: string; ambiguous: true }>((resolve) => { finishAdd = resolve; });
    });
    let moduleEnabled = true;
    const commitModuleDisable = vi.fn(({ expectedRevision }: { expectedRevision: number }) => {
      moduleEnabled = false;
      return Promise.resolve({ revision: expectedRevision + 1, lastDisabledRevision: expectedRevision + 1 });
    });

    await inStore(async (store, state) => {
      const grant = store.grant(grantInput({ operationId: "release-race-ambiguous-grant" }));
      await addStarted;
      const release = store.release({ operationId: "release-race-ambiguous-release", userId: person.userId });
      await Promise.resolve();
      expect(state.storage.sql.exec<{ status: string }>(
        "SELECT status FROM temp_vip_ops WHERE operation_id = 'release-race-ambiguous-release'",
      ).one().status).toBe("queued");

      finishAdd?.({ ok: false, reason: "network", ambiguous: true });

      await expect(grant).resolves.toMatchObject({ status: "superseded" });
      await expect(release).resolves.toMatchObject({ status: "not_managed" });
      expect(get).toHaveBeenCalledOnce();
      expect(add).toHaveBeenCalledOnce();
      expect(operationResult(state.storage, "release-race-ambiguous-grant").status).toBe("superseded");

      await expect(store.disableModule({
        operationId: "release-race-ambiguous-disable",
        actor: { userId: actor.userId, sessionId: "session-1" },
        expectedRevision: 1,
      })).resolves.toMatchObject({ status: "disabled", revision: 2, lastDisabledRevision: 2 });
      expect(moduleEnabled).toBe(false);
      expect(commitModuleDisable).toHaveBeenCalledOnce();
    }, {
      twitch: { get, add },
      isModuleEnabled: () => Promise.resolve(moduleEnabled),
      commitModuleDisable,
    });
  });

  it("cancels a queued removal retry when releasing management", async () => {
    let removeCount = 0;
    const remove = vi.fn(async (_userId: string, beforeAttempt: () => Promise<boolean>) => {
      if (!await beforeAttempt()) return { ok: false as const, reason: "precondition_failed" };
      removeCount += 1;
      return { ok: false as const, reason: "network" };
    });

    await inStore(async (store, state) => {
      await store.grant(grantInput({ operationId: "release-retry-seed" }));
      expect((await store.end({ operationId: "release-retry-end", userId: person.userId })).status).toBe("queued");
      expect(removeCount).toBe(1);

      expect(await store.release({ operationId: "release-retry", userId: person.userId })).toMatchObject({ status: "released" });
      expect(operationResult(state.storage, "release-retry-end")).toEqual({ status: "superseded" });
      expect(await store.list()).toEqual([]);

      await vi.advanceTimersByTimeAsync(5 * 60_000);
      await store.runExpiry();
      expect(remove).toHaveBeenCalledTimes(1);
      expect(removeCount).toBe(1);
    }, { twitch: { remove } });
  });

  it("writes stable outbox ids and retains completed operation results for 24 hours", async () => {
    await inStore(async (store, state) => {
      const input = grantInput({ operationId: "retained-result" });
      const first = await store.grant(input);
      const replay = await store.grant(input);
      expect(replay).toEqual(first);

      const initialEvents = pendingEvents(store);
      expect(initialEvents).toHaveLength(1);
      expect(initialEvents[0]?.eventId).toContain(":retained-result:0");
      expect(initialEvents[0]?.code).toBe("temp_vips.granted");
      expect(state.storage.sql.exec<{ count: number }>(
        "SELECT COUNT(*) AS count FROM temp_vip_ops WHERE operation_id = 'retained-result' AND status = 'done'",
      ).one().count).toBe(1);

      await vi.advanceTimersByTimeAsync(24 * 60 * 60_000 + 1);
      const afterRetention = await store.grant(input);
      expect(afterRetention.status).toBe("extended");
      expect(await store.list()).toMatchObject([{ expiresAt: "2026-11-03T12:00:00.001Z" }]);
      expect(state.storage.sql.exec<{ count: number }>(
        "SELECT COUNT(*) AS count FROM temp_vip_ops WHERE operation_id = 'retained-result'",
      ).one().count).toBe(1);
    });
  });

  it("serializes a disable after an in-flight grant and reports the active row", async () => {
    let finishAdd: ((result: { ok: true } | { ok: false; reason: string; ambiguous?: boolean }) => void) | undefined;
    let markAddStarted: (() => void) | undefined;
    const addStarted = new Promise<void>((resolve) => { markAddStarted = resolve; });
    let addCount = 0;
    const add = vi.fn(() => {
      addCount += 1;
      if (addCount > 1) return Promise.resolve({ ok: true as const });
      markAddStarted?.();
      return new Promise<{ ok: true } | { ok: false; reason: string; ambiguous?: boolean }>((resolve) => { finishAdd = resolve; });
    });
    let moduleEnabled = true;
    const commitModuleDisable = vi.fn(({ expectedRevision }: { expectedRevision: number }) => {
      moduleEnabled = false;
      return Promise.resolve({ revision: expectedRevision + 1, lastDisabledRevision: expectedRevision + 1 });
    });

    await inStore(async (store, state) => {
      const pendingGrant = store.grant(grantInput({ operationId: "disable-pending-post" }));
      await addStarted;
      expect(state.storage.sql.exec<{ count: number }>("SELECT COUNT(*) AS count FROM temp_vips").one().count).toBe(0);
      expect(state.storage.sql.exec<{ count: number }>(
        "SELECT COUNT(*) AS count FROM temp_vip_ops WHERE kind = 'grant' AND status != 'done'",
      ).one().count).toBe(1);
      expect(JSON.parse(state.storage.sql.exec<{ payload_json: string }>(
        "SELECT payload_json FROM temp_vip_ops WHERE operation_id = 'disable-pending-post'",
      ).one().payload_json)).toMatchObject({ precondition: "not_vip" });

      const disabling = store.disableModule({
        operationId: "disable-after-in-flight-grant",
        actor: { userId: actor.userId, sessionId: "session-1" },
        expectedRevision: 1,
      });
      finishAdd?.({ ok: false, reason: "network", ambiguous: true });
      expect((await pendingGrant).status).toBe("queued");
      expect((await disabling).status).toBe("temp_vips_active");
      expect(moduleEnabled).toBe(true);
      expect(await store.list()).toHaveLength(0);

      await vi.advanceTimersByTimeAsync(60_000);
      await store.runExpiry();
      expect(operationResult(state.storage, "disable-pending-post").status).toBe("granted");

      const blocked = await store.disableModule({
        operationId: "disable-with-active-row",
        actor: { userId: actor.userId, sessionId: "session-1" },
        expectedRevision: 1,
      });
      expect(blocked.status).toBe("temp_vips_active");
      expect(moduleEnabled).toBe(true);
      expect(await store.list()).toHaveLength(1);
      expect(commitModuleDisable).not.toHaveBeenCalled();
    }, { twitch: { add }, isModuleEnabled: () => Promise.resolve(moduleEnabled), commitModuleDisable });
  });

  it("commits disable before a racing grant and makes that grant re-read module state", async () => {
    let finishDisable: (() => void) | undefined;
    let markDisableStarted: (() => void) | undefined;
    const disableStarted = new Promise<void>((resolve) => { markDisableStarted = resolve; });
    let moduleEnabled = true;
    const commitModuleDisable = vi.fn(async ({ expectedRevision }: { expectedRevision: number }) => {
      markDisableStarted?.();
      await new Promise<void>((resolve) => { finishDisable = resolve; });
      moduleEnabled = false;
      return { revision: expectedRevision + 1, lastDisabledRevision: expectedRevision + 1 };
    });
    const add = vi.fn().mockResolvedValue({ ok: true });

    await inStore(async (store, state) => {
      const disabling = store.disableModule({
        operationId: "disable-before-racing-grant",
        actor: { userId: actor.userId, sessionId: "session-1" },
        expectedRevision: 1,
      });
      await disableStarted;
      const grant = store.grant(grantInput({ operationId: "grant-after-disable-enqueue" }));
      await Promise.resolve();
      finishDisable?.();

      expect(await disabling).toMatchObject({ status: "disabled", revision: 2, lastDisabledRevision: 2 });
      expect((await grant).status).toBe("module_disabled");
      expect(moduleEnabled).toBe(false);
      expect(await store.list()).toEqual([]);
      expect(add).not.toHaveBeenCalled();
      expect(state.storage.sql.exec<{ count: number }>(
        "SELECT COUNT(*) AS count FROM temp_vip_ops WHERE kind = 'disable_module' AND status = 'done'",
      ).one().count).toBe(1);
    }, {
      twitch: { add },
      isModuleEnabled: () => Promise.resolve(moduleEnabled),
      commitModuleDisable,
    });
  });

  it("returns a bounded queued result while a Twitch request is still running", async () => {
    let finishAdd: ((result: { ok: true }) => void) | undefined;
    let markAddStarted: (() => void) | undefined;
    const addStarted = new Promise<void>((resolve) => { markAddStarted = resolve; });
    const add = vi.fn(() => {
      markAddStarted?.();
      return new Promise<{ ok: true }>((resolve) => { finishAdd = resolve; });
    });

    await inStore(async (store, state) => {
      const pending = store.grant(grantInput({ operationId: "bounded-wait" }));
      await addStarted;
      await vi.advanceTimersByTimeAsync(10_001);
      expect(await pending).toMatchObject({ status: "queued" });
      expect(state.storage.sql.exec<{ status: string }>(
        "SELECT status FROM temp_vip_ops WHERE operation_id = 'bounded-wait'",
      ).one().status).toBe("running");

      finishAdd?.({ ok: true });
      expect((await store.grant(grantInput({ operationId: "bounded-wait" }))).status).toBe("granted");
    }, { twitch: { add } });
  });

  it("rearms a consumed ChannelObject temp-VIP alarm to the next future expiry", async () => {
    const id = channelId();
    const stub = namespace.get(namespace.idFromName(id));
    const db = (env as unknown as { DB: Env["DB"] }).DB;
    await db.prepare(
      "INSERT INTO channels (channel_id, login, display_name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
    ).bind(id, id, id, BASE_NOW, BASE_NOW).run();
    await db.prepare(
      "INSERT INTO channel_modules (channel_id, module_id, enabled, settings, revision) VALUES (?, 'temp_vips', 1, '{}', 1)",
    ).bind(id).run();
    // A broadcaster connection with the VIP scope makes the channel managed, so expiries arm the alarm.
    await db.prepare(
      `INSERT INTO twitch_login_identity (user_id, login, scopes_json, token_scopes_json, access_token_ciphertext, refresh_token_ciphertext,
        expires_at, status, created_at, updated_at)
       VALUES (?, ?, '["channel:manage:vips"]', '["channel:manage:vips"]', 'fictional_access', 'fictional_refresh', ?, 'connected', ?, ?)`,
    ).bind(id, id, "2100-01-02T00:00:00.000Z", BASE_NOW, BASE_NOW).run();

    await runInDurableObject(stub, async (instance, state) => {
      createStore(state, { channelId: id });
      const nextExpiry = "2026-11-02T12:00:00.000Z";
      insertRow(state.storage, { expiresAt: nextExpiry });
      await state.storage.put("channel:alarm_schedule", {
        "temp-vips:expiry": {
          deadline: BASE_MS - 1,
          handler: "channel.temp_vip_expiry",
          revision: 1,
        },
      });

      const channelObject = instance as unknown as {
        runTempVipExpiry: (now: string) => Promise<unknown>;
      };
      await channelObject.runTempVipExpiry(BASE_NOW);

      const table = await state.storage.get<Record<string, { deadline: number }>>("channel:alarm_schedule");
      expect(table?.["temp-vips:expiry"]?.deadline).toBe(Date.parse(nextExpiry));
    });
  });

  it("confirms an observe-mode chat intent and tracks moderator VIP and unVIP events", async () => {
    await inStore(async (store) => {
      const intent = await store.recordIntent({
        operationId: "chat-intent-1",
        person,
        grantedBy: actor,
        expiresAt: "2026-11-08T12:00:00.000Z",
      });
      expect(intent.status).toBe("intent_recorded");
      expect(await store.list()).toMatchObject([{
        userId: person.userId,
        classification: "temporary",
        confirmation: "awaiting_vip",
        expiresAt: "2026-11-08T12:00:00.000Z",
      }]);

      await store.handleModeration({
        triggerId: "moderation-vip-1",
        action: "vip",
        person,
        moderatorUserId: "mod-2",
        eventSubTimestamp: BASE_NOW,
      });
      expect(await store.list()).toMatchObject([{
        userId: person.userId,
        classification: "temporary",
        confirmation: "confirmed",
      }]);

      await store.handleModeration({
        triggerId: "moderation-vip-2",
        action: "vip",
        person: { userId: "user-2", login: "viewer-two", displayName: "Viewer Two" },
        moderatorUserId: "mod-2",
        eventSubTimestamp: BASE_NOW,
      });
      expect(await store.list()).toMatchObject([
        { userId: "user-2", classification: "unclassified", confirmation: "confirmed" },
        { userId: person.userId, classification: "temporary", confirmation: "confirmed" },
      ]);

      await store.handleModeration({
        triggerId: "moderation-unvip-1",
        action: "unvip",
        person,
        moderatorUserId: "mod-2",
        eventSubTimestamp: BASE_NOW,
      });
      await store.runExpiry(BASE_NOW);
      expect(await store.list()).toMatchObject([{ userId: "user-2" }]);
      expect(pendingEvents(store).some(({ code, detail }) => code === "temp_vips.ended" &&
        detail.userId === person.userId && detail.reason === "removed_on_twitch")).toBe(true);
    }, { isManaged: () => Promise.resolve(false) });
  });

  it("reconciles an observe-mode intent with Twitch before a managed grant reports success", async () => {
    let managed = false;
    const get = vi.fn().mockResolvedValue({ ok: true, isVip: false });
    const add = vi.fn().mockResolvedValue({ ok: true });

    await inStore(async (store) => {
      expect(await store.recordIntent({
        operationId: "mode-switch-unconfirmed-intent",
        person,
        grantedBy: actor,
        durationMs: DAY,
        maximumRemainingMs: MAXIMUM,
        intentAt: BASE_NOW,
        expiresAt: new Date(BASE_MS + DAY).toISOString(),
      })).toMatchObject({ status: "intent_recorded" });
      expect(get).not.toHaveBeenCalled();
      expect(add).not.toHaveBeenCalled();

      managed = true;
      await expect(store.grant(grantInput({ operationId: "managed-after-observe-intent" })))
        .resolves.toMatchObject({ status: "granted", row: { confirmation: "confirmed" } });
      expect(get).toHaveBeenCalledOnce();
      expect(add).toHaveBeenCalledOnce();
    }, { isManaged: () => Promise.resolve(managed), twitch: { get, add } });
  });

  it("accepts a delayed Twitch removal after a local edit so a later independent VIP is not tracked for expiry", async () => {
    let managed = false;
    const remove = vi.fn().mockResolvedValue({ ok: true });

    await inStore(async (store) => {
      await store.handleModeration({
        triggerId: "local-edit-order-vip",
        action: "vip",
        person,
        moderatorUserId: "mod-2",
        eventSubTimestamp: BASE_NOW,
      });
      await store.classify({
        operationId: "local-edit-order-classify",
        userId: person.userId,
        classification: "temporary",
        expiresAt: new Date(BASE_MS + DAY).toISOString(),
        actor,
      });

      vi.setSystemTime(BASE_MS + 2_000);
      await store.recordIntent({
        operationId: "local-edit-order-extension",
        person,
        grantedBy: actor,
        durationMs: DAY,
        maximumRemainingMs: MAXIMUM,
        intentAt: new Date(BASE_MS + 2_000).toISOString(),
        expiresAt: new Date(BASE_MS + DAY + 2_000).toISOString(),
      });

      vi.setSystemTime(BASE_MS + 3_000);
      await store.handleModeration({
        triggerId: "local-edit-order-delayed-unvip",
        action: "unvip",
        person,
        moderatorUserId: "mod-2",
        eventSubTimestamp: new Date(BASE_MS + 1_000).toISOString(),
      });
      await store.runExpiry(new Date(BASE_MS + 3_000).toISOString());

      expect(await store.list()).toEqual([]);

      vi.setSystemTime(BASE_MS + 4_000);
      await store.handleModeration({
        triggerId: "local-edit-order-independent-vip",
        action: "vip",
        person,
        moderatorUserId: "mod-2",
        eventSubTimestamp: new Date(BASE_MS + 4_000).toISOString(),
      });
      expect(await store.list()).toMatchObject([{ userId: person.userId, classification: "unclassified" }]);

      managed = true;
      vi.setSystemTime(BASE_MS + 2 * DAY + 5_000);
      await store.runExpiry(new Date(BASE_MS + 2 * DAY + 5_000).toISOString());
      expect(await store.list()).toMatchObject([{ userId: person.userId, classification: "unclassified" }]);
      expect(remove).not.toHaveBeenCalled();
    }, { isManaged: () => Promise.resolve(managed), twitch: { remove } });
  });

  it("keeps the Twitch lifecycle watermark after removal and rejects an older delayed VIP event", async () => {
    const removedAt = new Date(BASE_MS + 2_000).toISOString();
    const delayedVipAt = new Date(BASE_MS + 1_000).toISOString();

    await inStore(async (store, state) => {
      await store.handleModeration({
        triggerId: "watermark-seed-vip",
        action: "vip",
        person,
        moderatorUserId: "mod-2",
        eventSubTimestamp: BASE_NOW,
      });
      await store.handleModeration({
        triggerId: "watermark-newer-unvip",
        action: "unvip",
        person,
        moderatorUserId: "mod-2",
        eventSubTimestamp: removedAt,
      });
      await store.runExpiry(removedAt);
      expect(await store.list()).toEqual([]);

      await store.handleModeration({
        triggerId: "watermark-delayed-vip",
        action: "vip",
        person,
        moderatorUserId: "mod-2",
        eventSubTimestamp: delayedVipAt,
      });
      await store.runExpiry(new Date(BASE_MS + 3_000).toISOString());

      expect(await store.list()).toEqual([]);
      expect(operationResult(state.storage, "moderation:watermark-delayed-vip").status).toBe("ignored_stale_event");
      expect(state.storage.sql.exec<{ twitch_state_at: string }>(
        "SELECT twitch_state_at FROM temp_vip_lifecycle_watermarks WHERE user_id = ?", person.userId,
      ).one().twitch_state_at).toBe(removedAt);
    }, { isManaged: () => Promise.resolve(false) });
  });

  it("derives temporary VIP mode from the current broadcaster token scopes", async () => {
    const database = (env as unknown as { DB: D1Database }).DB;
    const id = channelId();
    const timestamp = new Date(BASE_MS).toISOString();
    await database.prepare(
      "INSERT INTO channels (channel_id, login, display_name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
    ).bind(id, id, id, timestamp, timestamp).run();
    await database.prepare(
      `INSERT INTO twitch_login_identity
        (user_id, login, scopes_json, token_scopes_json, access_token_ciphertext,
         refresh_token_ciphertext, expires_at, status, reason, created_at, updated_at)
       VALUES (?, ?, '["channel:manage:vips"]', '[]', 'fictional_access', 'fictional_refresh', ?, 'connected', NULL, ?, ?)`,
    ).bind(id, id, "2099-11-01T12:00:00.000Z", timestamp, timestamp).run();
    await database.prepare(
      "INSERT INTO channel_modules (channel_id, module_id, enabled, settings) VALUES (?, 'temp_vips', 1, '{}')",
    ).bind(id).run();

    const stub = namespace.get(namespace.idFromName(id));
    try {
      await runInDurableObject(stub, async (instance) => {
        const mode = await (instance as unknown as { tempVipMode: () => Promise<string> }).tempVipMode();
        expect(mode).toBe("observe");
      });
    } finally {
      await database.prepare("DELETE FROM channel_modules WHERE channel_id = ? AND module_id = 'temp_vips'").bind(id).run();
      await database.prepare("DELETE FROM twitch_login_identity WHERE user_id = ?").bind(id).run();
      await database.prepare("DELETE FROM channels WHERE channel_id = ?").bind(id).run();
    }
  });

  it("bumps the temp VIP data revision when moderation delivers an observed VIP", async () => {
    const database = (env as unknown as { DB: D1Database }).DB;
    const id = channelId();
    const timestamp = new Date(BASE_MS).toISOString();
    await database.prepare(
      "INSERT INTO channels (channel_id, login, display_name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
    ).bind(id, id, id, timestamp, timestamp).run();
    await database.prepare(
      `INSERT INTO twitch_login_identity
        (user_id, login, scopes_json, token_scopes_json, access_token_ciphertext,
         refresh_token_ciphertext, expires_at, status, reason, created_at, updated_at)
       VALUES (?, ?, '["channel:manage:vips"]', '[]', 'fictional_access', 'fictional_refresh', ?, 'connected', NULL, ?, ?)`,
    ).bind(id, id, "2099-11-01T12:00:00.000Z", timestamp, timestamp).run();
    await database.prepare(
      "INSERT INTO channel_modules (channel_id, module_id, enabled, settings) VALUES (?, 'temp_vips', 1, '{}')",
    ).bind(id).run();

    const stub = namespace.get(namespace.idFromName(id));
    try {
      await runInDurableObject(stub, async (instance) => {
        const object = instance as unknown as {
          handleTempVipModeration: (event: Parameters<TempVipStore["handleModeration"]>[0]) => Promise<ModuleTempVipResult>;
          getPanelResourceRevisions: () => Promise<Record<string, number>>;
        };
        expect((await object.getPanelResourceRevisions())["module:temp_vips:data"]).toBeUndefined();
        const result = await object.handleTempVipModeration({
          triggerId: "observed-revision-1",
          action: "vip",
          person: { userId: "user-observed", login: "observed", displayName: "Observed" },
          moderatorUserId: "mod-2",
          eventSubTimestamp: BASE_NOW,
        });
        expect(result.status).toBe("observed");
        expect((await object.getPanelResourceRevisions())["module:temp_vips:data"]).toBe(1);
      });
    } finally {
      await database.prepare("DELETE FROM channel_modules WHERE channel_id = ? AND module_id = 'temp_vips'").bind(id).run();
      await database.prepare("DELETE FROM twitch_login_identity WHERE user_id = ?").bind(id).run();
      await database.prepare("DELETE FROM channels WHERE channel_id = ?").bind(id).run();
    }
  });

  const intent = (operationId: string, expiresAt: string) => (s: TempVipStore) =>
    s.recordIntent({ operationId, person, grantedBy: actor, expiresAt });
  const seedObserved = (s: TempVipStore) => s.addObserved({ operationId: "t-seed", person, actor });
  const seedGrant = (s: TempVipStore) => s.grant(grantInput({ operationId: "t-seed" }));
  const noSeed = (): Promise<unknown> => Promise.resolve();

  it.each([
    ["record_intent (new)", false, noSeed, intent("t-intent", "2026-11-08T12:00:00.000Z")],
    ["record_intent (edit)", false, intent("t-seed", "2026-11-08T12:00:00.000Z"), intent("t-edit", "2026-11-09T12:00:00.000Z")],
    ["add_observed", false, noSeed, (s: TempVipStore) => s.addObserved({ operationId: "t-observed", person, actor })],
    ["classify", false, seedObserved, (s: TempVipStore) => s.classify({
      operationId: "t-classify", userId: person.userId, classification: "permanent", expiresAt: null, actor })],
    ["grant", true, noSeed, (s: TempVipStore) => s.grant(grantInput({ operationId: "t-grant" }))],
    ["extend", true, seedGrant, (s: TempVipStore) => s.extend({
      operationId: "t-extend", person, grantedBy: actor, durationMs: DAY, maximumRemainingMs: MAXIMUM, source: "command" })],
    ["end", true, seedGrant, (s: TempVipStore) => s.end({ operationId: "t-end", userId: person.userId })],
    ["release", true, seedGrant, (s: TempVipStore) => s.release({ operationId: "t-release", userId: person.userId })],
  ])("flags the panel for refresh after %s", async (_name, managed, seed, act) => {
    await inStore(async (store) => {
      await seed(store);
      store.markPanelBumped();
      await store.clearPanelDirty();
      expect(store.panelRefreshState()).toBe(0);
      await act(store);
      expect(store.panelRefreshState()).toBe(1);
    }, { isManaged: () => Promise.resolve(managed) });
  });

  it("keeps a disabled module out of observe mode and expiry reminders", async () => {
    await inStore(async (store, state) => {
      insertRow(state.storage, { expiresAt: "2026-11-01T11:59:00.000Z" });
      await expect(store.mode()).resolves.toBe("inactive");
      await store.runExpiry(BASE_NOW);
      await expect(store.list()).resolves.toMatchObject([{ expiryReminderAt: null }]);
    }, { isModuleEnabled: () => Promise.resolve(false), isManaged: () => Promise.resolve(false) });
  });

  it("classifies observed VIPs and records a single expiry reminder without Twitch calls", async () => {
    const add = vi.fn().mockResolvedValue({ ok: true });
    const remove = vi.fn().mockResolvedValue({ ok: true });
    const get = vi.fn().mockResolvedValue({ ok: true, isVip: true });

    await inStore(async (store) => {
      await store.handleModeration({
        triggerId: "moderation-vip-unclassified",
        action: "vip",
        person,
        moderatorUserId: "mod-2",
        eventSubTimestamp: BASE_NOW,
      });
      await store.classify({
        operationId: "classify-temporary",
        userId: person.userId,
        classification: "temporary",
        expiresAt: BASE_NOW,
        actor,
      });
      expect(await store.list()).toMatchObject([{ classification: "temporary", expiresAt: BASE_NOW }]);

      const first = await store.list();
      const second = await store.list();
      expect(first).toMatchObject([{ classification: "temporary" }]);
      expect(second).toHaveLength(1);
      expect(pendingEvents(store).filter(({ code }) => code === "temp_vips.expire_reminder")).toHaveLength(1);
      expect(pendingEvents(store)).toContainEqual(expect.objectContaining({ code: "temp_vips.classified" }));
    }, { isManaged: () => Promise.resolve(false), twitch: { get, add, remove } });

    expect(get).not.toHaveBeenCalled();
    expect(add).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
  });

  it("starts removing expired temporary entries after switching from observe to managed mode", async () => {
    let managed = false;
    const remove = vi.fn().mockResolvedValue({ ok: true });
    await inStore(async (store) => {
      await store.handleModeration({
        triggerId: "moderation-vip-mode-switch",
        action: "vip",
        person,
        moderatorUserId: "mod-2",
        eventSubTimestamp: BASE_NOW,
      });
      await store.classify({
        operationId: "classify-mode-switch",
        userId: person.userId,
        classification: "temporary",
        expiresAt: "2026-11-01T11:59:00.000Z",
        actor,
      });
      expect(await store.runExpiry(BASE_NOW)).toMatchObject({ removed: 0 });
      expect(remove).not.toHaveBeenCalled();

      managed = true;
      expect(await store.mode()).toBe("managed");
      expect(await store.runExpiry(BASE_NOW)).toMatchObject({ removed: 1 });
      expect(await store.list()).toEqual([]);
    }, { isManaged: () => Promise.resolve(managed), twitch: { remove } });
  });

  it("refuses ordinary grant, extend, end, and expiry operations for permanent and unclassified rows", async () => {
    const add = vi.fn().mockResolvedValue({ ok: true });
    const remove = vi.fn().mockResolvedValue({ ok: true });

    await inStore(async (store, state) => {
      insertRow(state.storage, { userId: "permanent-user", login: "permanent" });
      insertRow(state.storage, { userId: "unclassified-user", login: "unclassified" });
      state.storage.sql.exec(
        "UPDATE temp_vips SET classification = 'permanent', expires_at = ? WHERE user_id = 'permanent-user'",
        "2026-11-01T11:00:00.000Z",
      );
      state.storage.sql.exec(
        "UPDATE temp_vips SET classification = 'unclassified', expires_at = NULL WHERE user_id = 'unclassified-user'",
      );

      const grant = (userId: string, login: string, operationId: string) => store.grant(grantInput({
        operationId,
        person: { userId, login, displayName: login },
      }));
      const extend = (userId: string, login: string, operationId: string) => store.extend({
        operationId,
        person: { userId, login, displayName: login },
        grantedBy: actor,
        durationMs: DAY,
        maximumRemainingMs: MAXIMUM,
        source: "dashboard",
      });

      await expect(grant("permanent-user", "permanent", "grant-permanent")).resolves.toMatchObject({ status: "permanent_vip" });
      await expect(extend("permanent-user", "permanent", "extend-permanent")).resolves.toMatchObject({ status: "permanent_vip" });
      await expect(store.end({ operationId: "end-permanent", userId: "permanent-user" })).resolves.toMatchObject({ status: "permanent_vip" });
      await expect(grant("unclassified-user", "unclassified", "grant-unclassified")).resolves.toMatchObject({ status: "unclassified_vip" });
      await expect(extend("unclassified-user", "unclassified", "extend-unclassified")).resolves.toMatchObject({ status: "unclassified_vip" });
      await expect(store.end({ operationId: "end-unclassified", userId: "unclassified-user" })).resolves.toMatchObject({ status: "unclassified_vip" });

      await store.runExpiry(BASE_NOW);
      const rows = (await store.list()).toSorted((a, b) => a.userId.localeCompare(b.userId));
      expect(rows).toMatchObject([
        { userId: "permanent-user", classification: "permanent", expiresAt: "2026-11-01T11:00:00.000Z" },
        { userId: "unclassified-user", classification: "unclassified", expiresAt: null },
      ]);
    }, { twitch: { add, remove } });

    expect(add).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
  });

  it("orders moderation removals against the latest durable state and verifies them through Twitch", async () => {
    const get = vi.fn().mockResolvedValue({ ok: true, isVip: true });
    const remove = vi.fn().mockResolvedValue({ ok: true });

    await inStore(async (store, state) => {
      insertRow(state.storage, { grantedAt: "2026-11-01T12:00:02.000Z" });
      state.storage.sql.exec(
        "UPDATE temp_vips SET twitch_state_at = ? WHERE user_id = ?",
        "2026-11-01T12:00:02.000Z",
        person.userId,
      );

      await store.handleModeration({
        triggerId: "stale-unvip",
        action: "unvip",
        person,
        moderatorUserId: "mod-2",
        eventSubTimestamp: "2026-11-01T12:00:01.000Z",
      });
      await store.runExpiry(BASE_NOW);
      expect(operationResult(state.storage, "verify_removed:moderation:stale-unvip").status).toBe("ignored_stale_echo");
      expect(get).not.toHaveBeenCalled();

      await store.handleModeration({
        triggerId: "new-unvip-but-still-vip",
        action: "unvip",
        person,
        moderatorUserId: "mod-2",
        eventSubTimestamp: "2026-11-01T12:00:03.000Z",
      });
      await store.runExpiry(BASE_NOW);
      expect(operationResult(state.storage, "verify_removed:moderation:new-unvip-but-still-vip").status).toBe("ignored_stale_event");
      expect(get).toHaveBeenCalledTimes(1);
      expect(await store.list()).toMatchObject([{ userId: person.userId }]);
    }, { twitch: { get, remove } });
  });

  it("attaches an observe-mode VIP event to an ambiguous managed grant without losing its original expiry", async () => {
    let managed = true;
    const add = vi.fn().mockResolvedValue({ ok: false, reason: "network", ambiguous: true });

    await inStore(async (store, state) => {
      const originalExpiry = new Date(BASE_MS + DAY).toISOString();
      await expect(store.grant(grantInput({ operationId: "ambiguous-observe-grant" }))).resolves.toMatchObject({ status: "queued" });
      expect(state.storage.sql.exec<{ status: string }>(
        "SELECT status FROM temp_vip_ops WHERE operation_id = 'ambiguous-observe-grant'",
      ).one().status).toBe("queued");

      managed = false;
      await store.runExpiry(BASE_NOW);
      expect(state.storage.sql.exec<{ status: string }>(
        "SELECT status FROM temp_vip_ops WHERE operation_id = 'ambiguous-observe-grant'",
      ).one().status).toBe("queued");

      await store.handleModeration({
        triggerId: "vip-confirms-ambiguous-grant",
        action: "vip",
        person,
        moderatorUserId: "channel-broadcaster",
        eventSubTimestamp: "2026-11-01T12:00:01.000Z",
      });

      expect(operationResult(state.storage, "ambiguous-observe-grant")).toMatchObject({ status: "granted", expiresAt: originalExpiry });
      expect(await store.list()).toMatchObject([{
        userId: person.userId,
        classification: "temporary",
        confirmation: "confirmed",
        expiresAt: originalExpiry,
      }]);
    }, { twitch: { add }, isManaged: () => Promise.resolve(managed) });

    expect(add).toHaveBeenCalledTimes(1);
  });

  it("drains local observe operations and defers managed-only queue work to a future alarm", async () => {
    const scheduleAlarm = vi.fn().mockResolvedValue(undefined);
    const localVip: ModuleTempVipModerationEvent = {
      triggerId: "restart-local-vip",
      action: "vip",
      person: { userId: "local-user", login: "local", displayName: "Local" },
      moderatorUserId: "mod-2",
      eventSubTimestamp: BASE_NOW,
    };

    await inStore(async (store, state) => {
      insertQueuedOperation(state.storage, {
        operationId: "restart-local-moderation",
        kind: "moderation",
        userId: localVip.person.userId,
        userLogin: localVip.person.login,
        request: localVip as unknown as Record<string, unknown>,
        sequence: 1,
      });
      insertQueuedOperation(state.storage, {
        operationId: "restart-managed-grant",
        kind: "grant",
        userId: "managed-user",
        userLogin: "managed",
        request: {},
        sequence: 2,
      });

      await store.runExpiry(BASE_NOW);

      expect(operationResult(state.storage, "restart-local-moderation").status).toBe("observed");
      // The channel object publishes the panel refresh after flushing; do the same so the alarm reflects queue work only.
      store.markPanelBumped();
      await store.clearPanelDirty();
      await store.acknowledgeOutbox(pendingEvents(store).map((event) => event.eventId));
      expect(state.storage.sql.exec<{ status: string; next_attempt_at: string }>(
        "SELECT status, next_attempt_at FROM temp_vip_ops WHERE operation_id = 'restart-managed-grant'",
      ).one().status).toBe("queued");
      const deferredAt = Date.parse(state.storage.sql.exec<{ next_attempt_at: string }>(
        "SELECT next_attempt_at FROM temp_vip_ops WHERE operation_id = 'restart-managed-grant'",
      ).one().next_attempt_at);
      expect(deferredAt).toBeGreaterThan(BASE_MS);
      expect(deferredAt).toBeLessThanOrEqual(BASE_MS + 5 * 60_000);
      expect(scheduleAlarm.mock.lastCall?.[0]).toBe(deferredAt);
    }, { isManaged: () => Promise.resolve(false), scheduleAlarm });
  });

  it("extends a confirmed observe-mode temporary VIP additively and keeps its confirmation", async () => {
    let now = BASE_NOW;

    await inStore(async (store) => {
      await store.recordIntent({
        operationId: "observe-intent-first",
        person,
        grantedBy: actor,
        expiresAt: new Date(BASE_MS + 60 * 60_000).toISOString(),
        durationMs: 60 * 60_000,
        maximumRemainingMs: MAXIMUM,
        intentAt: BASE_NOW,
      });
      await store.handleModeration({
        triggerId: "observe-vip-confirmation",
        action: "vip",
        person,
        moderatorUserId: "mod-2",
        eventSubTimestamp: BASE_NOW,
      });

      now = "2026-11-01T18:00:00.000Z";
      vi.setSystemTime(new Date(now));
      const requestTime = "2026-11-01T17:59:00.000Z";
      await store.recordIntent({
        operationId: "observe-intent-second",
        person,
        grantedBy: actor,
        expiresAt: new Date(Date.parse(requestTime) + DAY).toISOString(),
        durationMs: DAY,
        maximumRemainingMs: MAXIMUM,
        intentAt: requestTime,
      });

      expect(await store.list()).toMatchObject([{
        classification: "temporary",
        confirmation: "confirmed",
        expiresAt: "2026-11-02T18:00:00.000Z",
      }]);
    }, { isManaged: () => Promise.resolve(false) });
  });

  it("replays duration-based classifications without recalculating their expiry", async () => {
    await inStore(async (store, state) => {
      await store.handleModeration({
        triggerId: "classify-duration-seed",
        action: "vip",
        person,
        moderatorUserId: "mod-2",
        eventSubTimestamp: BASE_NOW,
      });
      const request = {
        operationId: "classify-duration-replay",
        userId: person.userId,
        classification: "temporary" as const,
        expiresAt: null,
        durationMs: DAY,
        actor,
      };

      const first = await store.classify(request);
      await vi.advanceTimersByTimeAsync(60_000);
      const replay = await store.classify(request);

      expect(first.row?.expiresAt).toBe("2026-11-02T12:00:00.000Z");
      expect(replay.row?.expiresAt).toBe(first.row?.expiresAt);
      expect(operationResult(state.storage, request.operationId).row?.expiresAt).toBe(first.row?.expiresAt);
    }, { isManaged: () => Promise.resolve(false) });
  });
});
