import { env } from "cloudflare:workers";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { raidModule } from "../../src/modules/raid";
import { RAID_ACTION_ALARM_HANDLER, type RaidAlarmPayload } from "../../src/modules/raid/alarm-contract";
import { encryptJson, parseKeyRing } from "../../src/worker/auth/crypto";
import { upsertBotIdentity } from "../../src/worker/db/bot-identity";
import type { DispatchEnvironment } from "../../src/worker/dispatch";

const mocks = vi.hoisted(() => ({
  processAdPrewarning: vi.fn().mockResolvedValue(undefined),
  AdPrewarningRetryError: class AdPrewarningRetryError extends Error {
    constructor(message: string, readonly retryAfterAt: number | null = null) { super(message); }
  },
  refreshAdPrewarningAlarm: vi.fn().mockResolvedValue(undefined),
  getAdSchedule: vi.fn(),
  getAppAccessToken: vi.fn(),
  helixRequest: vi.fn(),
  channelPointManageable: vi.fn(),
  channelPointList: vi.fn(),
  channelPointListByIds: vi.fn(),
  channelPointUpdate: vi.fn(),
  channelPointSetEnabled: vi.fn(),
  createModuleSecretAccess: vi.fn(() => ({
    status: () => Promise.resolve({ configured: true, updatedAt: "2026-10-05T00:00:00.000Z" }),
    read: () => Promise.resolve("http://relay.belabox.net:8080/relay-key"),
    readWithVersion: () => Promise.resolve({ value: "http://relay.belabox.net:8080/relay-key", version: "belabox-secret-version" }),
    prepareWrite: () => Promise.reject(new Error("Not used in ChannelObject tests.")),
    prepareDelete: () => { throw new Error("Not used in ChannelObject tests."); },
  })),
  reconcileLegacyChatVoteResultDeliveries: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("../../src/worker/ad-prewarning", () => mocks);
vi.mock("../../src/modules/ads/adapters/prewarning-alarm", () => ({ refreshAdPrewarningAlarm: mocks.refreshAdPrewarningAlarm }));
vi.mock("../../src/modules/ads/adapters/ad-schedule", () => ({ getAdSchedule: mocks.getAdSchedule }));
vi.mock("../../src/worker/app-token", () => ({ getAppAccessToken: mocks.getAppAccessToken }));
vi.mock("../../src/worker/twitch/helix", () => ({ helixRequest: mocks.helixRequest }));
vi.mock("../../src/worker/twitch/channel-points", () => ({
  configuredHelixBase: () => "https://api.twitch.tv",
  getManageableRewards: mocks.channelPointManageable,
  listUnfulfilledRedemptions: mocks.channelPointList,
  listRedemptionsByIds: mocks.channelPointListByIds,
  updateRedemptionStatus: mocks.channelPointUpdate,
  setCustomRewardEnabled: mocks.channelPointSetEnabled,
}));
vi.mock("../../src/worker/module-secrets", () => ({
  createModuleSecretAccess: mocks.createModuleSecretAccess,
  createModuleSecretReadAccess: vi.fn(() => ({
    status: () => Promise.resolve({ configured: true, updatedAt: "2026-10-05T00:00:00.000Z" }),
    read: () => Promise.resolve("http://relay.belabox.net:8080/relay-key"),
    readWithVersion: () => Promise.resolve({ value: "http://relay.belabox.net:8080/relay-key", version: "belabox-secret-version" }),
  })),
}));
vi.mock("../../src/modules/chat_voting/result-delivery-reconciliation", () => ({
  reconcileLegacyChatVoteResultDeliveries: mocks.reconcileLegacyChatVoteResultDeliveries,
}));

import { dispatchEventSubNotification } from "../../src/worker/dispatch";
import type {
  RealtimeEnvelope,
  RealtimeMessage,
  RealtimeOverlayPrincipal,
  RealtimePanelPrincipal,
  RealtimePrincipal,
} from "../../src/realtime-contract";
import { OVERLAY_ACCESS_BOUND_CLOSE_CODE, OVERLAY_ACCESS_BOUND_CLOSE_REASON } from "../../src/realtime-contract";
import type { AdsSchedule } from "../../src/modules/ads/contracts";
import type {
  BotModule,
  ModuleAlarmContext,
  ModuleAlarmDefinition,
  ModuleAlarmIdentity,
  ModuleExecutionContext,
  ModuleExternalFetchBudget,
} from "../../src/modules/contract";
import type { ChannelPointsRewardInput } from "../../src/modules/channel_points/contracts";
import { CHANNEL_POINTS_LIFECYCLE_ALARM } from "../../src/modules/channel_points/service";
import { SONG_REQUESTS_LIFECYCLE_HANDLER } from "../../src/modules/song_requests/service";
import { createChannelPointsRepository } from "../../src/modules/channel_points/repository";
import {
  emptyDurableTimerState,
  TIMER_DURABLE_STATE_KEY,
  type DurableTimerConfig,
  type DurableTimerState,
} from "../../src/modules/timers/durable";
import { belaboxModule } from "../../src/modules/belabox";
import { BELABOX_DEFAULT_SETTINGS, BELABOX_STATS_URL_SECRET } from "../../src/modules/belabox/contracts";
import { getBelaboxStatus } from "../../src/modules/belabox/adapters/d1";
import { votekickModule } from "../../src/modules/votekick";
import { MODULES } from "../../src/modules/registry";
import {
  CHAT_VOTING_ALARM_HANDLER,
  chatVotingStartAnnouncementAlarmKey,
} from "../../src/modules/chat_voting/contracts";
import { ChannelObject } from "../../src/worker/durable/ChannelObject";
import { ballotVoterHash } from "../../src/worker/durable/ballots";
import { channelJobAlarmKey, type ChannelJobRegistration, type ChannelJobStore } from "../../src/worker/durable/channel-jobs";
import {
  CHANNEL_HOST_ALARM_HANDLER_KEYS,
  MODULE_SCHEDULE_INPUTS_CHANGED_HANDLER,
  missingAlarmHandlerKeys,
  moduleAlarmHandlerEntries,
} from "../../src/worker/durable/module-alarm-registry";
import { REALTIME_PRINCIPAL_HEADER, REALTIME_PROTOCOL } from "../../src/worker/realtime-protocol";
import { jsonResponse } from "../unit/fixtures";

const migrationSources = import.meta.glob<string>("../../migrations/*.sql", {
  query: "?raw",
  import: "default",
  eager: true,
});

const migrationStatements = (source: string): string[] => {
  const segments = source.split(/\r?\n/u).map((line) => line.replace(/^\s*--.*$/u, "")).join("\n").split(";");
  const statements: string[] = [];
  let trigger: string[] | null = null;
  for (const segment of segments) {
    const statement = segment.trim();
    if (statement.length === 0) continue;
    if (trigger !== null) {
      if (statement.toUpperCase() === "END") {
        statements.push(`${trigger.join(";")};${statement}`);
        trigger = null;
      } else trigger.push(statement);
    } else if (/^CREATE\s+TRIGGER\b/iu.test(statement)) trigger = [statement];
    else statements.push(statement);
  }
  return statements;
};

const validPrincipal = (
  overrides: Partial<RealtimePanelPrincipal> = {},
): RealtimePanelPrincipal => ({
  v: 1,
  kind: "panel",
  channelId: "kanal-a",
  userId: "user-1",
  sessionId: "session-1",
  role: "operator",
  expiresAt: "2099-09-19T00:00:00.000Z",
  ...overrides,
});

const upgradeRequest = (principal?: RealtimePrincipal): Request => new Request(
  "https://channel-object.internal/ws",
  {
    headers: {
      Upgrade: "websocket",
      "Sec-WebSocket-Protocol": REALTIME_PROTOCOL,
      ...(principal === undefined ? {} : { [REALTIME_PRINCIPAL_HEADER]: JSON.stringify(principal) }),
    },
  },
);

type SocketDouble = WebSocket & {
  tags: string[];
  send: ReturnType<typeof vi.fn<(message: string) => void>>;
  close: ReturnType<typeof vi.fn>;
  deserializeAttachment: ReturnType<typeof vi.fn>;
  serializeAttachment: ReturnType<typeof vi.fn>;
};

type StorageTransactionDouble = {
  get: <Value>(key: string) => Promise<Value | undefined>;
  put: (key: string, value: unknown) => Promise<void>;
  delete: (key: string | string[]) => Promise<boolean | number>;
  list: (options?: { prefix?: string }) => Promise<Map<string, unknown>>;
  setAlarm: (scheduledTime: number | Date) => Promise<void>;
  deleteAlarm: () => Promise<void>;
};

const socketFor = (principal: RealtimePanelPrincipal): SocketDouble => ({
  tags: [
    "kind:panel",
    `user:${principal.userId}`,
    `session:${principal.sessionId}`,
  ],
  send: vi.fn(),
  close: vi.fn(),
  deserializeAttachment: vi.fn(() => principal),
  serializeAttachment: vi.fn(),
} as unknown as SocketDouble);

const overlaySocketFor = (
  input: Omit<RealtimeOverlayPrincipal, "overlayId"> & { overlayId?: string | null },
): SocketDouble => {
  const principal: RealtimeOverlayPrincipal = { ...input, overlayId: input.overlayId ?? null };
  let attachment: unknown = { ...principal };
  return {
    tags: ["kind:overlay", `token:${principal.tokenId}`,
      ...(principal.overlayId === null ? [] : [`overlay:${principal.overlayId}`])],
    send: vi.fn(),
    close: vi.fn(),
    deserializeAttachment: vi.fn(() => attachment),
    serializeAttachment: vi.fn((next: unknown) => { attachment = next; }),
  } as unknown as SocketDouble;
};

type SqlCursorDouble = { toArray: () => unknown[]; one: () => unknown };

type StorageDouble = {
  values: Map<string, unknown>;
  get: ReturnType<typeof vi.fn<(key: string) => Promise<unknown>>>;
  list: ReturnType<typeof vi.fn>;
  transaction: ReturnType<typeof vi.fn<(
    closure: (transaction: StorageTransactionDouble) => Promise<unknown>,
  ) => Promise<unknown>>>;
  kv: {
    get: (key: string) => unknown;
    put: (key: string, value: unknown) => void;
    delete: (key: string) => boolean;
  };
  transactionSync: <T>(closure: () => T) => T;
  sql: { exec: ReturnType<typeof vi.fn<(query: string, ...bindings: unknown[]) => SqlCursorDouble>> };
  getAlarm: ReturnType<typeof vi.fn<() => Promise<number | null>>>;
  setAlarm: ReturnType<typeof vi.fn<(scheduledTime: number | Date) => Promise<void>>>;
  deleteAlarm: ReturnType<typeof vi.fn<() => Promise<void>>>;
  failNextChatterDelete: () => void;
};

const storageOf = (object: ChannelObject): StorageDouble =>
  (object as unknown as { ctx: { storage: StorageDouble } }).ctx.storage;

const objectFor = (
  sockets: SocketDouble[],
  database?: D1Database,
  values = new Map<string, unknown>(),
  channelId = "kanal-a",
  overlayAlertElements: readonly { overlay_id: string; element_id: string; in_composition: number }[] = [],
): ChannelObject => {
  let transactionQueue = Promise.resolve();
  const chatterRows = new Map<string, { hmac: string; first_seen_at: string; last_seen_at: string }>();
  const recentChatterRows = new Map<string, { user_id: string; login: string; display_name: string; profile_image_url: string | null; last_seen_at: string }>();
  const statisticsChatWindows = new Map<number, {
    stream_id: string | null;
    messages: number;
    emotes: number;
    viewer_count: number | null;
    chatters: number | null;
    active_chatters: number | null;
    metrics_sampled: number;
    active_chatters_sampled: number;
    revision: number;
    dirty: number;
    complete: number;
  }>();
  const eventSubMessageIds = new Map<string, number>();
  const channelJobRows = new Map<string, Record<string, unknown>>();
  let lastSqlChanges = 0;
  let chatterKey: { key_hex: string; created_at: string } | undefined;
  let failNextChatterDelete = false;
  const listValues = (options?: { prefix?: string; startAfter?: string; limit?: number }): Map<string, unknown> => {
    let keys = [...values.keys()]
      .filter((key) => options?.prefix === undefined || key.startsWith(options.prefix))
      .filter((key) => options?.startAfter === undefined || key > options.startAfter)
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    if (options?.limit !== undefined) keys = keys.slice(0, options.limit);
    return new Map(keys.map((key) => [key, values.get(key)]));
  };
  const storage: StorageDouble = {
    values,
    get: vi.fn((key: string) => Promise.resolve(values.get(key))),
    list: vi.fn((options?: { prefix?: string; startAfter?: string; limit?: number }) => Promise.resolve(listValues(options))),
    transaction: vi.fn(),
    kv: {
      get: (key: string) => values.get(key),
      put: (key: string, value: unknown) => { values.set(key, value); },
      delete: (key: string) => values.delete(key),
    },
    transactionSync: <T>(closure: () => T): T => {
      const valuesBefore = new Map(values);
      const rowsBefore = new Map(chatterRows);
      const statisticsBefore = new Map([...statisticsChatWindows].map(([start, row]) => [start, { ...row }]));
      const eventSubBefore = new Map(eventSubMessageIds);
      const channelJobRowsBefore = new Map([...channelJobRows].map(([jobId, row]) => [jobId, { ...row }]));
      const keyBefore = chatterKey;
      const changesBefore = lastSqlChanges;
      try {
        return closure();
      } catch (error: unknown) {
        values.clear();
        for (const [key, value] of valuesBefore) values.set(key, value);
        chatterRows.clear();
        for (const [key, value] of rowsBefore) chatterRows.set(key, value);
        statisticsChatWindows.clear();
        for (const [start, row] of statisticsBefore) statisticsChatWindows.set(start, row);
        eventSubMessageIds.clear();
        for (const [messageId, receivedAt] of eventSubBefore) eventSubMessageIds.set(messageId, receivedAt);
        channelJobRows.clear();
        for (const [jobId, row] of channelJobRowsBefore) channelJobRows.set(jobId, row);
        chatterKey = keyBefore;
        lastSqlChanges = changesBefore;
        throw error;
      }
    },
    sql: { exec: vi.fn<(query: string, ...bindings: unknown[]) => SqlCursorDouble>() },
    getAlarm: vi.fn<() => Promise<number | null>>(),
    setAlarm: vi.fn<(scheduledTime: number | Date) => Promise<void>>(),
    deleteAlarm: vi.fn<() => Promise<void>>(),
    failNextChatterDelete: () => { failNextChatterDelete = true; },
  };
  storage.sql.exec.mockImplementation((query: string, ...bindings: unknown[]) => {
    const normalizedQuery = query.replace(/\s+/gu, " ").trim();
    if (/SELECT EXISTS\(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'game_rounds'\) AS present/iu.test(query)) {
      return { toArray: () => [{ present: 0 }], one: () => ({ present: 0 }) };
    }
    if (/^\s*CREATE TABLE\b/iu.test(query)) {
      return { toArray: () => [], one: () => undefined };
    }
    if (/^\s*CREATE INDEX\b/iu.test(query)) {
      return { toArray: () => [], one: () => undefined };
    }
    if (/^\s*CREATE TRIGGER\b|^\s*DROP TABLE\b|^\s*ALTER TABLE\b/iu.test(query)) {
      return { toArray: () => [], one: () => undefined };
    }
    if (/^INSERT OR IGNORE INTO channel_jobs_status\b/iu.test(normalizedQuery)) {
      const [jobId, nextRunAt] = bindings as [string, number];
      if (!channelJobRows.has(jobId)) {
        channelJobRows.set(jobId, {
          job_id: jobId,
          state: "idle",
          last_started_at: null,
          last_success_at: null,
          next_run_at: nextRunAt,
          error_code: null,
          error_text_key: null,
          consecutive_failures: 0,
          result_summary: null,
          paused_at: null,
          reconcile_needed: 0,
          claim_token: null,
          claim_until: null,
        });
      }
      return { toArray: () => [], one: () => undefined };
    }
    if (/^SELECT job_id, state, last_started_at, last_success_at, next_run_at,/iu.test(normalizedQuery)) {
      const [jobId] = bindings as [string];
      const row = channelJobRows.get(jobId);
      return { toArray: () => row === undefined ? [] : [{ ...row }], one: () => row === undefined ? undefined : { ...row } };
    }
    if (/^SELECT job_id FROM channel_jobs_status$/iu.test(normalizedQuery)) {
      const rows = [...channelJobRows.keys()].map((job_id) => ({ job_id }));
      return { toArray: () => rows, one: () => rows[0] };
    }
    if (/^DELETE FROM channel_jobs_status WHERE job_id = \?$/iu.test(normalizedQuery)) {
      const [jobId] = bindings as [string];
      channelJobRows.delete(jobId);
      return { toArray: () => [], one: () => undefined };
    }
    if (/^UPDATE channel_jobs_status SET state = 'running', last_started_at = \?/iu.test(normalizedQuery)) {
      const [lastStartedAt, claimToken, claimUntil, jobId] = bindings as [number, string, number, string];
      const row = channelJobRows.get(jobId);
      if (row !== undefined) Object.assign(row, {
        state: "running", last_started_at: lastStartedAt, next_run_at: null, claim_token: claimToken, claim_until: claimUntil,
      });
      return { toArray: () => [], one: () => undefined };
    }
    if (/^UPDATE channel_jobs_status SET state = 'failed', next_run_at = \?, error_code = 'lease_expired'/iu.test(normalizedQuery)) {
      const [nextRunAt, jobId, claimToken] = bindings as [number, string, string];
      const row = channelJobRows.get(jobId);
      if (row?.state === "running" && row.claim_token === claimToken) Object.assign(row, {
        state: "failed", next_run_at: nextRunAt, error_code: "lease_expired", error_text_key: "lease_expired",
        consecutive_failures: Number(row.consecutive_failures) + 1, claim_token: null, claim_until: null,
      });
      return { toArray: () => [], one: () => undefined };
    }
    if (/^UPDATE channel_jobs_status SET state = 'failed', error_code = 'lease_expired'/iu.test(normalizedQuery)) {
      const [jobId] = bindings as [string];
      const row = channelJobRows.get(jobId);
      if (row !== undefined) Object.assign(row, {
        state: "failed", error_code: "lease_expired", error_text_key: "lease_expired",
        consecutive_failures: Number(row.consecutive_failures) + 1, claim_token: null, claim_until: null,
      });
      return { toArray: () => [], one: () => undefined };
    }
    if (/^UPDATE channel_jobs_status SET state = 'failed', next_run_at = \?, error_code = \?/iu.test(normalizedQuery)) {
      const [nextRunAt, errorCode, errorTextKey, jobId, claimToken] = bindings as [number, string, string, string, string];
      const row = channelJobRows.get(jobId);
      if (row !== undefined && row.claim_token === claimToken) Object.assign(row, {
        state: "failed", next_run_at: nextRunAt, error_code: errorCode, error_text_key: errorTextKey,
        consecutive_failures: Number(row.consecutive_failures) + 1, claim_token: null, claim_until: null,
      });
      return { toArray: () => [], one: () => undefined };
    }
    if (/^UPDATE channel_jobs_status SET state = 'idle', last_success_at = \?/iu.test(normalizedQuery)) {
      const [lastSuccessAt, nextRunAt, resultSummary, jobId, claimToken] = bindings as [number, number, string | null, string, string];
      const row = channelJobRows.get(jobId);
      if (row !== undefined && row.claim_token === claimToken) Object.assign(row, {
        state: "idle", last_success_at: lastSuccessAt, next_run_at: nextRunAt, error_code: null, error_text_key: null,
        consecutive_failures: 0, result_summary: resultSummary, reconcile_needed: 0, claim_token: null, claim_until: null,
      });
      return { toArray: () => [], one: () => undefined };
    }
    if (/^UPDATE channel_jobs_status SET state = 'paused'/iu.test(normalizedQuery)) {
      const [now, jobId] = bindings as [number, string];
      const row = channelJobRows.get(jobId);
      if (row !== undefined) Object.assign(row, {
        state: "paused", paused_at: row.paused_at ?? now, next_run_at: null, claim_token: null, claim_until: null,
      });
      return { toArray: () => [], one: () => undefined };
    }
    if (/^UPDATE channel_jobs_status SET state = 'idle', paused_at = NULL/iu.test(normalizedQuery)) {
      const [nextRunAt, jobId] = bindings as [number, string];
      const row = channelJobRows.get(jobId);
      if (row?.state === "paused") Object.assign(row, {
        state: "idle", paused_at: null, next_run_at: nextRunAt, claim_token: null, claim_until: null,
      });
      return { toArray: () => [], one: () => undefined };
    }
    if (/^UPDATE channel_jobs_status SET reconcile_needed = 1/iu.test(normalizedQuery)) {
      const [jobId] = bindings as [string];
      const row = channelJobRows.get(jobId);
      if (row?.state === "paused") row.reconcile_needed = 1;
      return { toArray: () => [], one: () => undefined };
    }
    if (/^UPDATE channel_jobs_status SET next_run_at = \?/iu.test(normalizedQuery)) {
      const [nextRunAt, jobId] = bindings as [number, string];
      const row = channelJobRows.get(jobId);
      if (row !== undefined && row.state !== "paused" && row.state !== "running") row.next_run_at = nextRunAt;
      return { toArray: () => [], one: () => undefined };
    }
    if (/^\s*INSERT OR IGNORE INTO statistics_chat_windows\b/iu.test(query)) {
      const [windowStart, streamId] = bindings as [number, string | null];
      if (!statisticsChatWindows.has(windowStart)) {
        statisticsChatWindows.set(windowStart, {
          stream_id: streamId,
          messages: 0,
          emotes: 0,
          viewer_count: null,
          chatters: null,
          active_chatters: null,
          metrics_sampled: 0,
          active_chatters_sampled: 0,
          revision: 0,
          dirty: 1,
          complete: 0,
        });
      }
      return { toArray: () => [], one: () => undefined };
    }
    if (/^\s*INSERT INTO statistics_chat_windows\b/iu.test(query)) {
      // The real statement counts one message per call with a literal; only the emote count is bound.
      const [windowStart, streamId, emotes] = bindings as [number, string | null, number];
      const messages = 1;
      const previous = statisticsChatWindows.get(windowStart);
      statisticsChatWindows.set(windowStart, {
        stream_id: previous?.stream_id ?? streamId,
        messages: (previous?.messages ?? 0) + messages,
        emotes: (previous?.emotes ?? 0) + emotes,
        viewer_count: previous?.viewer_count ?? null,
        chatters: previous?.chatters ?? null,
        active_chatters: previous?.active_chatters ?? null,
        metrics_sampled: previous?.metrics_sampled ?? 0,
        active_chatters_sampled: previous?.active_chatters_sampled ?? 0,
        revision: (previous?.revision ?? 0) + 1,
        dirty: 1,
        complete: previous?.complete ?? 0,
      });
      return { toArray: () => [], one: () => undefined };
    }
    if (/^\s*UPDATE statistics_chat_windows\s+SET complete = 1, dirty = 1/iu.test(query)) {
      const [windowMilliseconds, boundary] = bindings as [number, number];
      for (const [start, row] of statisticsChatWindows) {
        const complete = start + windowMilliseconds <= boundary;
        if (complete && row.complete === 0) {
          row.complete = 1;
          row.dirty = 1;
          row.revision += 1;
        }
      }
      return { toArray: () => [], one: () => undefined };
    }
    if (/^\s*SELECT active_chatters_sampled FROM statistics_chat_windows/iu.test(query)) {
      const [windowStart] = bindings as [number];
      const row = statisticsChatWindows.get(windowStart);
      const rows = row === undefined ? [] : [{ active_chatters_sampled: row.active_chatters_sampled }];
      return { toArray: () => rows, one: () => rows[0] };
    }
    if (/^\s*UPDATE statistics_chat_windows\s+SET active_chatters = \?/iu.test(query)) {
      const [activeChatters, windowStart] = bindings as [number | null, number];
      const row = statisticsChatWindows.get(windowStart);
      if (row !== undefined && row.active_chatters_sampled === 0) {
        row.active_chatters = activeChatters;
        row.active_chatters_sampled = 1;
        row.dirty = 1;
        row.revision += 1;
      }
      return { toArray: () => [], one: () => undefined };
    }
    if (/^\s*UPDATE statistics_chat_windows SET complete = 0 WHERE window_start = \?/iu.test(query)) {
      const [windowStart] = bindings as [number];
      const row = statisticsChatWindows.get(windowStart);
      if (row !== undefined) row.complete = 0;
      return { toArray: () => [], one: () => undefined };
    }
    if (/^\s*SELECT window_start FROM statistics_chat_windows/iu.test(query)) {
      const rows = [...statisticsChatWindows.entries()]
        .filter(([, row]) => row.dirty === 1 && row.complete === 1)
        .sort(([left], [right]) => left - right)
        .map(([window_start]) => ({ window_start }));
      return { toArray: () => rows, one: () => rows[0] };
    }
    if (/^\s*SELECT stream_id, window_start, messages, emotes,/iu.test(query)) {
      const [windowStart] = bindings as [number];
      const row = statisticsChatWindows.get(windowStart);
      const rows = row === undefined ? [] : [{ ...row, window_start: windowStart }];
      return { toArray: () => rows, one: () => rows[0] };
    }
    if (/^\s*UPDATE statistics_chat_windows\s+SET viewer_count = \?/iu.test(query)) {
      const [viewerCount, chatters, windowStart] = bindings as [number | null, number | null, number];
      const row = statisticsChatWindows.get(windowStart);
      if (row !== undefined && row.metrics_sampled === 0) {
        row.viewer_count = viewerCount;
        row.chatters = chatters;
        row.metrics_sampled = 1;
        row.dirty = 1;
        row.revision += 1;
      }
      return { toArray: () => [], one: () => undefined };
    }
    if (/^\s*UPDATE statistics_chat_windows SET dirty = 0/iu.test(query)) {
      const [windowStart, revision] = bindings as [number, number];
      const row = statisticsChatWindows.get(windowStart);
      if (row !== undefined && row.revision === revision) row.dirty = 0;
      return { toArray: () => [], one: () => undefined };
    }
    if (/^\s*DELETE FROM statistics_chat_windows\s+WHERE window_start \+/iu.test(query)) {
      const [windowMilliseconds, retentionMilliseconds, now] = bindings as [number, number, number];
      for (const start of statisticsChatWindows.keys()) {
        if (start + windowMilliseconds + retentionMilliseconds < now) statisticsChatWindows.delete(start);
      }
      return { toArray: () => [], one: () => undefined };
    }
    if (/^\s*SELECT EXISTS \(SELECT 1 FROM statistics_chat_windows\) AS present/iu.test(query)) {
      const present = Number(statisticsChatWindows.size > 0);
      return { toArray: () => [{ present }], one: () => ({ present }) };
    }
    if (/^\s*DELETE FROM eventsub_message_ids\s+WHERE received_at < \?/iu.test(query)) {
      const [cutoff] = bindings as [number];
      for (const [messageId, receivedAt] of eventSubMessageIds) {
        if (receivedAt < cutoff) eventSubMessageIds.delete(messageId);
      }
      return { toArray: () => [], one: () => undefined };
    }
    if (/^\s*INSERT OR IGNORE INTO eventsub_message_ids/iu.test(query)) {
      const [messageId, receivedAt] = bindings as [string, number];
      lastSqlChanges = eventSubMessageIds.has(messageId) ? 0 : 1;
      if (lastSqlChanges > 0) eventSubMessageIds.set(messageId, receivedAt);
      return { toArray: () => [], one: () => undefined };
    }
    if (/^\s*SELECT changes\(\) AS changes/iu.test(query)) {
      return { toArray: () => [{ changes: lastSqlChanges }], one: () => ({ changes: lastSqlChanges }) };
    }
    if (/^\s*SELECT message_id, received_at FROM eventsub_message_ids/iu.test(query)) {
      return { toArray: () => [...eventSubMessageIds.entries()].map(([message_id, received_at]) => ({ message_id, received_at })), one: () => undefined };
    }
    if (/^\s*DELETE FROM active_chatter_key\b/iu.test(query)) {
      chatterKey = undefined;
      return { toArray: () => [], one: () => undefined };
    }
    if (/^\s*INSERT INTO active_chatter_key\b/iu.test(query)) {
      const [keyHex, createdAt] = bindings as [string, string];
      chatterKey = { key_hex: keyHex, created_at: createdAt };
      return { toArray: () => [], one: () => undefined };
    }
    if (/^\s*SELECT key_hex, created_at FROM active_chatter_key\b/iu.test(query)) {
      return { toArray: () => chatterKey === undefined ? [] : [{ ...chatterKey }], one: () => chatterKey };
    }
    if (/^\s*SELECT MIN\(last_seen_at\) AS first_expiry FROM active_chatters\b/iu.test(query)) {
      const firstExpiry = [...chatterRows.values()].map((row) => row.last_seen_at).sort((a, b) => a.localeCompare(b))[0] ?? null;
      return { toArray: () => [{ first_expiry: firstExpiry }], one: () => ({ first_expiry: firstExpiry }) };
    }
    if (/^\s*DELETE FROM active_chatters\b/iu.test(query)) {
      if (failNextChatterDelete) {
        failNextChatterDelete = false;
        throw new Error("injected chatter delete failure");
      }
      if (/WHERE last_seen_at <= \?/iu.test(query)) {
        const cutoff = bindings[0];
        for (const [hmac, row] of chatterRows) {
          if (typeof cutoff === "string" && row.last_seen_at <= cutoff) chatterRows.delete(hmac);
        }
      } else {
        chatterRows.clear();
      }
      return { toArray: () => [], one: () => undefined };
    }
    if (/^\s*INSERT INTO active_chatters\b/iu.test(query)) {
      const [hmac, firstSeenAt, lastSeenAt] = bindings as [string, string, string];
      const previous = chatterRows.get(hmac);
      chatterRows.set(hmac, {
        hmac,
        first_seen_at: previous?.first_seen_at ?? firstSeenAt,
        last_seen_at: lastSeenAt,
      });
      return {
        toArray: () => [],
        one: () => undefined,
      };
    }
    if (/^\s*SELECT COUNT\(\*\) AS count FROM active_chatters\b/iu.test(query)) {
      const cutoff = bindings[0];
      const end = bindings[1];
      const count = typeof cutoff === "string"
        ? [...chatterRows.values()].filter((row) => row.last_seen_at >= cutoff &&
          (typeof end !== "string" || row.last_seen_at < end)).length
        : chatterRows.size;
      return { toArray: () => [{ count }], one: () => ({ count }) };
    }
    if (/^\s*SELECT first_seen_at, last_seen_at FROM active_chatters\s+WHERE hmac = \?/iu.test(query)) {
      const [hmac, cutoff] = bindings as [string, string];
      const row = chatterRows.get(hmac);
      const activeRow = row !== undefined && row.last_seen_at >= cutoff ? row : undefined;
      return {
        toArray: () => activeRow === undefined ? [] : [{ first_seen_at: activeRow.first_seen_at, last_seen_at: activeRow.last_seen_at }],
        one: () => activeRow === undefined ? undefined : { first_seen_at: activeRow.first_seen_at, last_seen_at: activeRow.last_seen_at },
      };
    }
    if (/^\s*SELECT hmac FROM active_chatters\b/iu.test(query)) {
      return { toArray: () => [...chatterRows.values()].map(({ hmac }) => ({ hmac })), one: () => undefined };
    }
    if (/^\s*SELECT MIN\(last_seen_at\) AS first_expiry FROM recent_chatters\b/iu.test(query)) {
      const firstExpiry = [...recentChatterRows.values()].map((row) => row.last_seen_at).sort((a, b) => a.localeCompare(b))[0] ?? null;
      return { toArray: () => [{ first_expiry: firstExpiry }], one: () => ({ first_expiry: firstExpiry }) };
    }
    if (/^\s*INSERT INTO recent_chatters\b/iu.test(query)) {
      const [userId, login, displayName, lastSeenAt] = bindings as [string, string, string, string];
      recentChatterRows.set(userId, {
        user_id: userId,
        login,
        display_name: displayName,
        profile_image_url: recentChatterRows.get(userId)?.profile_image_url ?? null,
        last_seen_at: lastSeenAt,
      });
      return { toArray: () => [], one: () => undefined };
    }
    if (/^\s*DELETE FROM recent_chatters\s+WHERE last_seen_at <= \?/iu.test(query)) {
      const cutoff = bindings[0];
      for (const [userId, row] of recentChatterRows) {
        if (typeof cutoff === "string" && row.last_seen_at <= cutoff) recentChatterRows.delete(userId);
      }
      return { toArray: () => [], one: () => undefined };
    }
    if (/^\s*DELETE FROM recent_chatters\s+WHERE user_id IN/iu.test(query)) {
      const offset = bindings[0];
      const newestFirst = [...recentChatterRows.values()].sort((a, b) => b.last_seen_at.localeCompare(a.last_seen_at) || a.user_id.localeCompare(b.user_id));
      if (typeof offset === "number") for (const row of newestFirst.slice(offset)) recentChatterRows.delete(row.user_id);
      return { toArray: () => [], one: () => undefined };
    }
    if (/^\s*SELECT user_id, login, display_name, profile_image_url\s+FROM recent_chatters\b/iu.test(query)) {
      const cutoff = bindings[0];
      const rows = [...recentChatterRows.values()]
        .filter((row) => typeof cutoff !== "string" || row.last_seen_at >= cutoff)
        .sort((a, b) => b.last_seen_at.localeCompare(a.last_seen_at) || a.user_id.localeCompare(b.user_id))
        .slice(0, 500);
      return { toArray: () => rows, one: () => rows[0] };
    }
    if (/^\s*(?:INSERT OR IGNORE INTO|UPDATE) statistics_word_streams\b|^\s*SELECT distinct_words, expires_at(?:, current_batch)? FROM statistics_word_streams\b/iu.test(query)) {
      return { toArray: () => [], one: () => undefined };
    }
    if (/^\s*PRAGMA table_info\(statistics_word_(?:counts|stream_totals)\)/iu.test(query)) {
      return { toArray: () => [{ name: "display_word" }], one: () => ({ name: "display_word" }) };
    }
    if (/^\s*SELECT version FROM statistics_word_schema_version\b/iu.test(query)) {
      return { toArray: () => [{ version: 1 }], one: () => ({ version: 1 }) };
    }
    if (/^\s*(?:CREATE (?:TABLE|INDEX) IF NOT EXISTS discord_|PRAGMA table_info\(discord_|SELECT [\s\S]*\bFROM discord_)/iu.test(query)) {
      return { toArray: () => [], one: () => undefined };
    }
    throw new Error(`Unexpected Durable Object SQL query: ${query}`);
  });
  let platformAlarm: number | null = null;
  storage.getAlarm.mockImplementation(() => Promise.resolve(platformAlarm));
  storage.setAlarm.mockImplementation((scheduledTime: number | Date) => {
    platformAlarm = scheduledTime instanceof Date ? scheduledTime.getTime() : scheduledTime;
    return Promise.resolve();
  });
  storage.deleteAlarm.mockImplementation(() => {
    platformAlarm = null;
    return Promise.resolve();
  });
  let preparedQuery = "";
  let preparedBindings: unknown[] = [];
  const prepared = {
    bind: vi.fn((...values: unknown[]) => {
      preparedBindings = values;
      return prepared;
    }),
    all: vi.fn(() => {
      if (/^\s*SELECT element\.overlay_id, element\.element_id, element\.in_composition/iu.test(preparedQuery)) {
        return Promise.resolve({ results: overlayAlertElements });
      }
      if (!/^\s*SELECT session\.session_id, session\.user_id, member\.role/iu.test(preparedQuery)) {
        return Promise.resolve({ results: [] });
      }
      const sessionIds = preparedBindings.slice(1, -1);
      const channel = preparedBindings[0];
      return Promise.resolve({
        results: sockets.flatMap((socket) => {
          const principal = socket.deserializeAttachment() as RealtimePrincipal | null;
          return principal?.kind === "panel" && principal.channelId === channel && sessionIds.includes(principal.sessionId)
            ? [{ session_id: principal.sessionId, user_id: principal.userId, role: principal.role }]
            : [];
        }),
      });
    }),
    first: vi.fn(() => Promise.resolve(/^\s*SELECT session\.session_id, session\.user_id, member\.role/iu.test(preparedQuery)
      ? {
        session_id: preparedBindings[1],
        user_id: preparedBindings[2],
        role: preparedBindings[3],
      }
      : { token_id: "token-1", overlay_id: null })),
    run: vi.fn().mockResolvedValue({ success: true }),
  };
  const getWebSockets = vi.fn((tag?: string) => tag === undefined
    ? sockets
    : sockets.filter((socket) => socket.tags.includes(tag)));
  const state = {
    id: { name: channelId },
    setWebSocketAutoResponse: vi.fn(),
    getWebSockets,
    blockConcurrencyWhile: vi.fn(async <T>(closure: () => Promise<T>) => await closure()),
    acceptWebSocket: vi.fn((socket: WebSocket) => {
      sockets.push(socket as SocketDouble);
      const endpoint = socket as WebSocket & { accept: () => void };
      endpoint.accept();
    }),
    storage: {
      ...storage,
      get: storage.get,
      put: vi.fn((key: string, value: unknown) => {
        values.set(key, value);
        return Promise.resolve();
      }),
      delete: vi.fn((key: string) => {
        values.delete(key);
        return Promise.resolve(true);
      }),
      list: storage.list,
      transaction: storage.transaction.mockImplementation(async <T>(closure: (transaction: StorageTransactionDouble) => Promise<T>) => {
        const predecessor = transactionQueue;
        let release!: () => void;
        transactionQueue = new Promise<void>((resolve) => { release = resolve; });
        await predecessor;
        try {
          return await closure({
            get: <Value>(key: string) => Promise.resolve(values.get(key) as Value | undefined),
            put: (key: string, value: unknown) => {
              values.set(key, value);
              return Promise.resolve();
            },
            delete: (key: string | string[]) => {
              if (typeof key === "string") return Promise.resolve(values.delete(key));
              let deleted = 0;
              for (const item of key) if (values.delete(item)) deleted += 1;
              return Promise.resolve(deleted);
            },
            list: (options?: { prefix?: string; startAfter?: string; limit?: number }) => {
              let entries = [...values]
                .filter(([key]) => options?.prefix === undefined || key.startsWith(options.prefix))
                .filter(([key]) => options?.startAfter === undefined || key > options.startAfter)
                .sort(([left], [right]) => left.localeCompare(right));
              if (options?.limit !== undefined) entries = entries.slice(0, options.limit);
              return Promise.resolve(new Map(entries));
            },
            setAlarm: (scheduledTime: number | Date) => storage.setAlarm(scheduledTime),
            deleteAlarm: () => storage.deleteAlarm(),
          });
        } finally {
          release();
        }
      }),
    },
  } as unknown as DurableObjectState;
  const object = Object.create(ChannelObject.prototype) as ChannelObject;
  (object as unknown as { ctx: DurableObjectState }).ctx = state;
  (object as unknown as { env: Env }).env = {
    DB: database ?? ({
      prepare: (query: string) => { preparedQuery = query; return prepared; },
      batch: vi.fn(() => Promise.resolve([])),
    } as unknown as D1Database),
    TWITCH_CLIENT_ID: "client-id",
  } as Env;
  (object as unknown as { overlayStreamDetailsRefreshes: Map<string, Promise<unknown>> }).overlayStreamDetailsRefreshes = new Map();
  (object as unknown as { channelGameIdRefresh: Promise<unknown> | null }).channelGameIdRefresh = null;
  (object as unknown as { adScheduleRefresh: Promise<unknown> | null }).adScheduleRefresh = null;
  (object as unknown as { adScheduleRefreshStartedAt: number }).adScheduleRefreshStartedAt = 0;
  (object as unknown as { adScheduleRefreshGeneration: number }).adScheduleRefreshGeneration = 0;
  (object as unknown as { adScheduleOperationQueue: Promise<void> }).adScheduleOperationQueue = Promise.resolve();
  (object as unknown as { belaboxPollQueue: Promise<void> }).belaboxPollQueue = Promise.resolve();
  (object as unknown as { alarmScheduleQueue: Promise<void> }).alarmScheduleQueue = Promise.resolve();
  (object as unknown as { channelJobScheduleQueue: Promise<void> }).channelJobScheduleQueue = Promise.resolve();
  (object as unknown as { channelJobStoreInstance: ChannelJobStore | null }).channelJobStoreInstance = null;
  (object as unknown as { pointRoundRecoveryInitialized: boolean }).pointRoundRecoveryInitialized = false;
  (object as unknown as { pointRoundRecoveryInitialization: Promise<void> | null }).pointRoundRecoveryInitialization = null;
  (object as unknown as { timerScheduleInitialization: Promise<void> | null }).timerScheduleInitialization = Promise.resolve();
  (object as unknown as { recentlyBoundOverlayTokenIds: Set<string> }).recentlyBoundOverlayTokenIds = new Set();
  (object as unknown as { timerOccurrenceQueues: Map<string, Promise<void>> }).timerOccurrenceQueues = new Map();
  (object as unknown as { statisticsWordStreamEndedAt: Map<string, number> }).statisticsWordStreamEndedAt = new Map();
  (object as unknown as { statisticsWordRankingScopesCache: null }).statisticsWordRankingScopesCache = null;
  (object as unknown as { statisticsWordRankingScopesGeneration: number }).statisticsWordRankingScopesGeneration = 0;
  (object as unknown as { statisticsWordSeenByWindow: Map<number, { byChatter: Map<string, Set<string>>; pairCount: number }> })
    .statisticsWordSeenByWindow = new Map();
  (object as unknown as { statisticsWordSeenWindowStart: number | null }).statisticsWordSeenWindowStart = null;
  (object as unknown as { statisticsWordSeenPairCount: number }).statisticsWordSeenPairCount = 0;
  (object as unknown as { statisticsWordIngestSettingsCache: null }).statisticsWordIngestSettingsCache = null;
  (object as unknown as { statisticsWordIngestSettingsGeneration: number }).statisticsWordIngestSettingsGeneration = 0;
  (object as unknown as { statisticsWordIngestSettingsRead: null }).statisticsWordIngestSettingsRead = null;
  (object as unknown as { statisticsWordIngestSettingsInstalled: null }).statisticsWordIngestSettingsInstalled = null;
  (object as unknown as {
    statisticsWordIngestSettingsReadFailureLogged: boolean;
  }).statisticsWordIngestSettingsReadFailureLogged = false;
  return object;
};

const databaseWithTermApprovals = (pollId: string, terms: readonly string[]): D1Database => {
  const approved = new Set(terms);
  let bindings: unknown[] = [];
  const statement = {
    bind: vi.fn((...values: unknown[]) => {
      bindings = values;
      return statement;
    }),
    first: vi.fn(() => Promise.resolve(
      bindings[1] === pollId && typeof bindings[2] === "string" && approved.has(bindings[2])
        ? { approved: 1 }
        : null,
    )),
  };
  return { prepare: vi.fn(() => statement) } as unknown as D1Database;
};

const databaseWithCountdownOverlay = (): D1Database => {
  const statement = {
    bind: vi.fn(() => statement),
    all: vi.fn().mockResolvedValue({ results: [{ overlay_id: "overlay-countdown" }] }),
    run: vi.fn().mockResolvedValue({ success: true }),
  };
  return { prepare: vi.fn(() => statement) } as unknown as D1Database;
};

/** The Nth call to the overlay_elements lookup (1-indexed) rejects; every other query succeeds. */
const databaseWithFailingOverlayLookup = (failingCall: number): D1Database => {
  let overlayLookupCalls = 0;
  const prepare = vi.fn((sql: string) => ({
    bind: vi.fn(() => ({
      all: vi.fn(() => {
        // "AS present" is unique to hasAdCountdownOverlay's own query; other
        // overlay_elements queries (e.g. the module-overlay-realtime recipient
        // lookup) always resolve so a later publish can still find the overlay.
        if (!sql.includes("AS present")) return Promise.resolve({ results: [{ overlay_id: "overlay-countdown" }] });
        overlayLookupCalls += 1;
        return overlayLookupCalls === failingCall
          ? Promise.reject(new Error("D1 unavailable"))
          : Promise.resolve({ results: [{ present: 1 }] });
      }),
      first: vi.fn().mockResolvedValue(null),
      run: vi.fn().mockResolvedValue({ success: true }),
    })),
  }));
  return { prepare } as unknown as D1Database;
};

const typeOfSerializedMessage = (serialized: string): string | null => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(serialized) as unknown;
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  const type = Reflect.get(parsed, "type") as unknown;
  return typeof type === "string" ? type : null;
};

const eventMessage: RealtimeEnvelope<"event_log.new"> = {
  version: 1,
  id: "nachricht-1",
  createdAt: "2026-09-21T12:00:00.000Z",
  channelId: "kanal-a",
  type: "event_log.new",
  payload: { entries: [] },
};

describe("ChannelObject realtime path", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    mocks.processAdPrewarning.mockReset().mockResolvedValue(undefined);
    mocks.refreshAdPrewarningAlarm.mockReset().mockResolvedValue(undefined);
    mocks.getAdSchedule.mockReset();
    mocks.getAppAccessToken.mockReset();
    mocks.helixRequest.mockReset();
    mocks.channelPointManageable.mockReset();
    mocks.channelPointList.mockReset();
    mocks.channelPointListByIds.mockReset();
    mocks.channelPointUpdate.mockReset();
    mocks.channelPointSetEnabled.mockReset();
  });

  describe("scheduled channel-points lifecycle retries", () => {
    const channelId = "channel_points_scheduled_retry";
    const now = "2026-11-16T12:00:00.000Z";
    const redemptionId = "redemption_scheduled_retry";
    const database = (env as unknown as { DB: D1Database }).DB;

    beforeAll(async () => {
      for (const path of Object.keys(migrationSources).sort((left, right) => left.localeCompare(right))) {
        for (const statement of migrationStatements(migrationSources[path] ?? "")) await database.prepare(statement).run();
      }
    });

    it("retries a failed Twitch PATCH through ChannelObject.alarm", async () => {
      vi.useFakeTimers();
      const startedAt = Date.parse(now);
      vi.setSystemTime(startedAt);
      await database.prepare(
        `INSERT INTO channels (channel_id, login, display_name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(channel_id) DO NOTHING`,
      ).bind(channelId, channelId, channelId, now, now).run();
      await database.prepare("DELETE FROM channel_points_redemptions WHERE channel_id = ?").bind(channelId).run();
      await database.prepare("DELETE FROM channel_points_rewards WHERE channel_id = ?").bind(channelId).run();
      await database.prepare(
        `INSERT INTO channel_modules (channel_id, module_id, enabled, settings) VALUES (?, 'channel_points', 1, '{}')
         ON CONFLICT(channel_id, module_id) DO UPDATE SET enabled = 1, settings = '{}'`,
      ).bind(channelId).run();
      await database.prepare(
        `INSERT INTO channel_modules (channel_id, module_id, enabled, settings) VALUES (?, 'song_requests', 1, '{}')
         ON CONFLICT(channel_id, module_id) DO UPDATE SET enabled = 1, settings = '{}'`,
      ).bind(channelId).run();
      await database.prepare("DELETE FROM song_requests WHERE channel_id = ?").bind(channelId).run();
      const repository = createChannelPointsRepository(database);
      const reward: ChannelPointsRewardInput = {
        title: "Scheduled reward",
        prompt: null,
        cost: 10,
        backgroundColor: null,
        isUserInputRequired: false,
        globalCooldownSeconds: null,
        maxPerStream: null,
        maxPerUserPerStream: null,
        actionModuleId: "channel_points",
        actionId: "chat-message",
        actionConfig: { message: "Hi {user}" },
        mode: "auto",
        enabled: true,
      };
      await repository.insertReward(channelId, reward, "scheduled_reward", "scheduled_twitch_reward", now);
      await repository.latchRedemption(channelId, {
        id: redemptionId,
        rewardId: "scheduled_reward",
        twitchRewardId: "scheduled_twitch_reward",
        rewardTitle: "Scheduled reward",
        userId: "viewer_one",
        userLogin: "viewer_demo",
        userName: "Viewer Demo",
        userInput: "",
        redeemedAt: now,
      }, now);
      await repository.updateRedemption(channelId, redemptionId, {
        status: "failed_to_update",
        pendingTwitchStatus: "FULFILLED",
        outcomeReason: null,
        claimedAt: "2000-01-01T00:00:00.000Z",
      }, ["received"], now);
      await database.prepare(
        `INSERT INTO song_requests (
          id,channel_id,source,track_id,track_uri,title,artists_json,duration_ms,explicit,cover_url,spotify_url,
          requester_user_id,requester_login,requester_display_name,state,operation_id,failure_reason,stream_id,
          created_at,updated_at,request_type,channel_points_resolution_due
        ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      ).bind(
        `${redemptionId}_request`, channelId, "channel_points", "scheduled_track", "scheduled_track_uri",
        "Scheduled song", "[]", 180_000, 0, null, "scheduled_track_link", "viewer_one", "viewer_demo",
        null, "submitted", redemptionId, null, null, now, now, "channel_points", "FULFILLED",
      ).run();
      mocks.channelPointManageable.mockResolvedValue({
        ok: true,
        data: [{
          id: "scheduled_twitch_reward",
          title: "Scheduled reward",
          prompt: null,
          cost: 10,
          is_enabled: true,
          background_color: null,
          is_user_input_required: false,
          global_cooldown_seconds: null,
          max_per_stream: null,
          max_per_user_per_stream: null,
          is_paused: null,
          is_in_stock: null,
          should_redemptions_skip_request_queue: false,
        }],
      });
      mocks.channelPointList.mockResolvedValue({ ok: true, data: [] });
      mocks.channelPointListByIds.mockResolvedValue({
        ok: true,
        data: [{
          id: redemptionId,
          broadcaster_id: channelId,
          broadcaster_login: channelId,
          broadcaster_name: channelId,
          user_id: "viewer_one",
          user_login: "viewer_demo",
          user_name: "Viewer Demo",
          user_input: "",
          redeemed_at: now,
          status: "UNFULFILLED",
          reward: { id: "scheduled_twitch_reward", title: "Scheduled reward", prompt: null, cost: 10 },
        }],
      });
      mocks.channelPointUpdate.mockResolvedValue({ ok: true, data: [] });
      const object = objectFor([], database, new Map(), channelId);

      await object.scheduleModuleAlarm(
        "song_requests", SONG_REQUESTS_LIFECYCLE_HANDLER, "channel-point-resolutions", startedAt,
      );
      for (let retry = 0; retry < 8; retry += 1) {
        vi.setSystemTime(startedAt + retry * 15_000);
        await object.alarm();
      }
      const alarmTable = storageOf(object).values.get("channel:alarm_schedule") as Record<string, { deadline: number }>;
      expect(alarmTable[`module:channel_points:${CHANNEL_POINTS_LIFECYCLE_ALARM}`]?.deadline).toBe(startedAt + 120_000);

      vi.setSystemTime(startedAt + 120_000);
      await object.alarm();
      await expect(repository.getRedemption(channelId, redemptionId))
        .resolves.toMatchObject({ status: "fulfilled", pendingTwitchStatus: null });
      expect(mocks.channelPointUpdate).toHaveBeenCalledOnce();

      vi.setSystemTime(startedAt + 135_000);
      await object.alarm();

      expect(mocks.channelPointUpdate).toHaveBeenCalledOnce();
      expect(mocks.channelPointUpdate).toHaveBeenCalledWith(
        expect.anything(), channelId, "scheduled_twitch_reward", [redemptionId], "FULFILLED", expect.any(Function),
      );
      await expect(repository.getRedemption(channelId, redemptionId))
        .resolves.toMatchObject({ status: "fulfilled", pendingTwitchStatus: null });
    });
  });

  it("reschedules an expected module retry without logging it as an error", async () => {
    vi.useFakeTimers();
    const now = Date.parse("2026-11-16T12:00:00.000Z");
    vi.setSystemTime(now);
    const registration = MODULES.find(({ id }) => id === "song_requests")?.alarms?.find(({ key }) => key === "submit");
    if (registration === undefined) throw new Error("Song-request submit alarm is not registered.");
    const handler = vi.spyOn(registration, "handle").mockResolvedValue("retry");
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const object = objectFor([]);

    await object.scheduleModuleAlarm("song_requests", "submit", "submit:retry_wait", now);
    await object.alarm();

    const alarmTable = storageOf(object).values.get("channel:alarm_schedule") as Record<string, { nextAttemptAt?: number }>;
    expect(alarmTable["module:song_requests:submit:retry_wait"]?.nextAttemptAt).toBe(now + 5_000);
    expect(errorLog).not.toHaveBeenCalled();
    expect(handler).toHaveBeenCalledOnce();
  });

  describe("scheduled raid actions", () => {
    const database = (env as unknown as { DB: D1Database }).DB;

    beforeAll(async () => {
      // The channel-points describe above migrates the same shared database.
      const migrated = await database.prepare("SELECT name FROM sqlite_master WHERE name = 'channel_modules'").first();
      if (migrated !== null) return;
      for (const path of Object.keys(migrationSources).sort((left, right) => left.localeCompare(right))) {
        for (const statement of migrationStatements(migrationSources[path] ?? "")) await database.prepare(statement).run();
      }
    });

    it("commits an immediate cooldown claim with its retry payload and alarm", async () => {
      vi.useFakeTimers();
      const start = Date.parse("2026-11-20T13:00:00.000Z");
      vi.setSystemTime(start);
      const channelId = "raid_immediate_atomic";
      const triggerId = "raid-immediate-trigger";
      const retryAt = start + 120_000;
      const tokenKeys = JSON.stringify({
        active: { id: "raid-immediate-key", key: Buffer.from(new Uint8Array(32).fill(31)).toString("base64url") },
        retired: [],
      });
      try {
        await database.prepare(
          `INSERT INTO channels (channel_id, login, display_name, created_at, updated_at)
           VALUES (?, ?, ?, '2026-09-18T00:00:00.000Z', '2026-09-18T00:00:00.000Z')`,
        ).bind(channelId, channelId, channelId).run();
        await database.prepare(
          "INSERT INTO channel_modules (channel_id, module_id, enabled, settings) VALUES (?, 'raid', 1, ?)",
        ).bind(channelId, JSON.stringify(raidModule.defaultSettings)).run();
        await database.prepare(
          "INSERT INTO channel_stream_state (channel_id, state, changed_at, source) VALUES (?, 'online', ?, 'eventsub')",
        ).bind(channelId, new Date(start).toISOString()).run();
        await upsertBotIdentity(database, {
          id: 1,
          userId: "fictional_brobot",
          login: "brobot",
          scopesJson: "[]",
          accessTokenCiphertext: await encryptJson({ token: "fictional_bot_token" }, parseKeyRing(tokenKeys)),
          refreshTokenCiphertext: "fictional_refresh_ciphertext",
          expiresAt: new Date(start + 86_400_000).toISOString(),
          createdAt: new Date(start).toISOString(),
          updatedAt: new Date(start).toISOString(),
        });

        const object = objectFor([], database, new Map(), channelId);
        (object as unknown as { env: Env }).env = {
          DB: database,
          TWITCH_CLIENT_ID: "fictional_client_id",
          TWITCH_CLIENT_SECRET: "fictional_client_secret",
          TOKEN_ENCRYPTION_KEYS: tokenKeys,
        } as Env;
        const claimKey = `raid:${triggerId}:shoutout`;
        const retryKey = `${claimKey}:retry`;
        const separateEnqueue = vi.spyOn(object, "scheduleModuleAlarm").mockRejectedValue(new Error("separate enqueue unavailable"));
        mocks.getAppAccessToken.mockResolvedValue("fictional_app_token");
        mocks.helixRequest
          .mockResolvedValueOnce({
            ok: false,
            status: 429,
            reason: "rate_limited",
            message: "Shoutout cooldown active",
            body: { error: "Too Many Requests", status: 429, message: "Shoutout cooldown active" },
          })
          .mockResolvedValueOnce({
            ok: true,
            status: 200,
            data: { data: [{ is_sent: true, message_id: "welcome-1" }] },
          });
        const environment = {
          DB: database,
          TWITCH_CLIENT_ID: "fictional_client_id",
          TWITCH_CLIENT_SECRET: "fictional_client_secret",
          TOKEN_ENCRYPTION_KEYS: tokenKeys,
          CHANNEL: { idFromName: () => channelId, get: () => object },
        } as unknown as DispatchEnvironment;
        await dispatchEventSubNotification(environment, {
          channelId,
          subscriptionType: "channel.raid",
          subscriptionVariant: "incoming",
          triggerId,
          payload: {
            from_broadcaster_user_id: "source-immediate",
            from_broadcaster_user_login: "kind_raider",
            from_broadcaster_user_name: "Kind Raider",
            to_broadcaster_user_id: channelId,
            viewers: 8,
          },
          receivedAt: new Date(start).toISOString(),
        }, vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 204 })), [raidModule]);

        expect(separateEnqueue).not.toHaveBeenCalled();
        const values = storageOf(object).values;
        expect(values.get("module_alarm:send_claims")).toMatchObject({
          [`raid:shoutout:${claimKey}`]: { status: "rate_limited", retryAt },
        });
        expect(values.get(`module:raid:storage:action:${retryKey}`)).toMatchObject({
          triggerId,
          action: { kind: "shoutout", targetChannelId: "source-immediate", targetLogin: "kind_raider" },
          retried: true,
          giveUpAt: retryAt + 10 * 60_000,
          credentialFailureLogged: false,
        });
        expect(values.get("channel:alarm_schedule")).toMatchObject({
          [`module:raid:${retryKey}`]: { deadline: retryAt, handler: "module:raid:actions" },
        });

        const restarted = objectFor([], database, values, channelId);
        (restarted as unknown as { env: Env }).env = {
          DB: database,
          TWITCH_CLIENT_ID: "fictional_client_id",
          TWITCH_CLIENT_SECRET: "fictional_client_secret",
          TOKEN_ENCRYPTION_KEYS: tokenKeys,
        } as Env;
        mocks.helixRequest.mockResolvedValueOnce({ ok: true, status: 204, data: {} });
        vi.setSystemTime(retryAt);
        await restarted.alarm();

        expect(mocks.helixRequest).toHaveBeenCalledTimes(3);
        expect(mocks.helixRequest.mock.calls[0]?.[0]).toMatchObject({
          method: "POST",
          query: { to_broadcaster_id: "source-immediate" },
        });
        expect(mocks.helixRequest.mock.calls[2]?.[0]).toMatchObject({
          method: "POST",
          query: { to_broadcaster_id: "source-immediate" },
        });
        expect(values.has(`module:raid:storage:action:${retryKey}`)).toBe(false);
      } finally {
        vi.useRealTimers();
      }
    });

    it("restores a missing retry from an original cooldown alarm before credentials", async () => {
      vi.useFakeTimers();
      const start = Date.parse("2026-11-20T14:00:00.000Z");
      vi.setSystemTime(start);
      const channelId = "raid_original_retry_recovery";
      const triggerId = "raid-original-recovery-trigger";
      const alarmKey = `raid:${triggerId}:shoutout`;
      const retryKey = `${alarmKey}:retry`;
      const retryAt = start + 120_000;
      const giveUpAt = retryAt + 10 * 60_000;
      const values = new Map<string, unknown>([["module_alarm:send_claims", {
        [`raid:shoutout:${alarmKey}`]: {
          status: "rate_limited",
          at: start - 1_000,
          retryAt,
          giveUpAt,
          retryFailureLogged: false,
        },
      }]]);
      const tokenKeys = JSON.stringify({
        active: { id: "raid-original-recovery-key", key: Buffer.from(new Uint8Array(32).fill(37)).toString("base64url") },
        retired: [],
      });
      try {
        await database.prepare(
          `INSERT INTO channels (channel_id, login, display_name, created_at, updated_at)
           VALUES (?, ?, ?, '2026-09-18T00:00:00.000Z', '2026-09-18T00:00:00.000Z')`,
        ).bind(channelId, channelId, channelId).run();
        await database.prepare(
          "INSERT INTO channel_modules (channel_id, module_id, enabled, settings) VALUES (?, 'raid', 1, ?)",
        ).bind(channelId, JSON.stringify(raidModule.defaultSettings)).run();
        await database.prepare(
          "INSERT INTO channel_stream_state (channel_id, state, changed_at, source) VALUES (?, 'online', ?, 'eventsub')",
        ).bind(channelId, new Date(start).toISOString()).run();

        const object = objectFor([], database, values, channelId);
        (object as unknown as { env: Env }).env = {
          DB: database,
          TWITCH_CLIENT_ID: "fictional_client_id",
          TWITCH_CLIENT_SECRET: "fictional_client_secret",
          TOKEN_ENCRYPTION_KEYS: tokenKeys,
        } as Env;
        mocks.getAppAccessToken.mockRejectedValue(new Error("Application token unavailable"));
        mocks.helixRequest.mockReset();
        await object.writeModuleStorageValue("raid", `action:${alarmKey}`, {
          triggerId,
          action: { kind: "shoutout", targetChannelId: "source-recovery", targetLogin: "fern_fable" },
          retried: false,
        } satisfies RaidAlarmPayload);
        await object.scheduleModuleAlarm("raid", RAID_ACTION_ALARM_HANDLER, alarmKey, start);
        expect(storageOf(object).values.get("channel:alarm_schedule")).not.toHaveProperty(`module:raid:${retryKey}`);

        await object.alarm();

        expect(mocks.getAppAccessToken).not.toHaveBeenCalled();
        expect(mocks.helixRequest).not.toHaveBeenCalled();
        expect(values.get(`module:raid:storage:action:${retryKey}`)).toMatchObject({
          triggerId,
          action: { kind: "shoutout", targetChannelId: "source-recovery", targetLogin: "fern_fable" },
          retried: true,
          giveUpAt,
        });
        expect(values.get("channel:alarm_schedule")).toMatchObject({
          [`module:raid:${retryKey}`]: { deadline: retryAt, handler: "module:raid:actions" },
        });
        expect(values.has(`module:raid:storage:action:${alarmKey}`)).toBe(false);
        const failureCount = await database.prepare(
          "SELECT COUNT(*) AS count FROM event_log WHERE channel_id = ? AND trigger_id = ? AND code = 'host.shoutout.failed'",
        ).bind(channelId, triggerId).first<{ count: number }>();
        expect(failureCount?.count).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    });

    it("recovers the retry after restart and token failure, drops a second 429, and skips offline work", async () => {
      vi.useFakeTimers();
      const start = Date.parse("2026-11-20T12:00:00.000Z");
      vi.setSystemTime(start);
      const channelId = "raid_alarm_worker";
      const triggerId = "raid-worker-trigger";
      const tokenKeys = JSON.stringify({
        active: { id: "raid-test-key", key: Buffer.from(new Uint8Array(32).fill(29)).toString("base64url") },
        retired: [],
      });
      try {
        await database.prepare(
          `INSERT INTO channels (channel_id, login, display_name, created_at, updated_at)
           VALUES (?, ?, ?, '2026-09-18T00:00:00.000Z', '2026-09-18T00:00:00.000Z')`,
        ).bind(channelId, channelId, channelId).run();
        await database.prepare(
          "INSERT INTO channel_modules (channel_id, module_id, enabled, settings) VALUES (?, 'raid', 1, ?)",
        ).bind(channelId, JSON.stringify(raidModule.defaultSettings)).run();
        await database.prepare(
          "INSERT INTO channel_stream_state (channel_id, state, changed_at, source) VALUES (?, 'online', ?, 'eventsub')",
        ).bind(channelId, new Date(start).toISOString()).run();
        await upsertBotIdentity(database, {
          id: 1,
          userId: "fictional_brobot",
          login: "brobot",
          scopesJson: "[]",
          accessTokenCiphertext: await encryptJson({ token: "fictional_bot_token" }, parseKeyRing(tokenKeys)),
          refreshTokenCiphertext: "fictional_refresh_ciphertext",
          expiresAt: new Date(start + 86_400_000).toISOString(),
          createdAt: new Date(start).toISOString(),
          updatedAt: new Date(start).toISOString(),
        });

        const rateLimitBody = {
          error: "Too Many Requests",
          status: 429,
          message: "Shoutout cooldown active",
        };
        mocks.getAppAccessToken.mockResolvedValue("fictional_app_token");
        mocks.helixRequest
          .mockResolvedValueOnce({ ok: true, status: 200, data: { data: [{ is_sent: true }] } })
          .mockResolvedValueOnce({ ok: false, status: 429, reason: "rate_limited", message: "Shoutout cooldown active", body: rateLimitBody })
          .mockResolvedValueOnce({ ok: true, status: 204, data: {} })
          .mockResolvedValueOnce({ ok: false, status: 429, reason: "rate_limited", message: "Shoutout cooldown active", body: rateLimitBody })
          .mockResolvedValueOnce({ ok: false, status: 429, reason: "rate_limited", message: "Shoutout cooldown active", body: rateLimitBody });

        const object = objectFor([], database, new Map(), channelId);
        (object as unknown as { env: Env }).env = {
          DB: database,
          TWITCH_CLIENT_ID: "fictional_client_id",
          TWITCH_CLIENT_SECRET: "fictional_client_secret",
          TOKEN_ENCRYPTION_KEYS: tokenKeys,
        } as Env;

        const welcomeKey = `raid:${triggerId}:welcome`;
        const shoutoutKey = `raid:${triggerId}:shoutout`;
        const scheduleAction = async (alarmKey: string, payload: RaidAlarmPayload, deadline: number): Promise<void> => {
          await object.writeModuleStorageValue("raid", `action:${alarmKey}`, payload);
          await object.scheduleModuleAlarm("raid", RAID_ACTION_ALARM_HANDLER, alarmKey, deadline);
        };
        const welcomePayload: RaidAlarmPayload = {
          triggerId,
          action: { kind: "chat", text: "Welcome kind_raider!", target: "where_asked" },
          retried: false,
        };
        const shoutoutPayload: RaidAlarmPayload = {
          triggerId,
          action: { kind: "shoutout", targetChannelId: "source-4", targetLogin: "kind_raider" },
          retried: false,
        };
        await scheduleAction(welcomeKey, welcomePayload, start + 10_000);
        await scheduleAction(shoutoutKey, shoutoutPayload, start + 20_000);
        const retryKey = `${shoutoutKey}:retry`;

        await object.alarm();
        expect(mocks.helixRequest).not.toHaveBeenCalled();
        vi.setSystemTime(start + 10_000);
        await object.alarm();
        expect(mocks.helixRequest).toHaveBeenCalledTimes(1);
        expect(mocks.helixRequest.mock.calls[0]?.[0]).toMatchObject({
          body: { message: "Welcome kind_raider!", for_source_only: true },
        });
        vi.setSystemTime(start + 20_000);
        await object.alarm();
        const retryAlarmStorageKey = `module:raid:${retryKey}`;
        const retryPayloadStorageKey = `module:raid:storage:action:${retryKey}`;
        const alarmTableAfter429 = storageOf(object).values.get("channel:alarm_schedule") as Record<string, { deadline: number }>;
        expect(alarmTableAfter429[retryAlarmStorageKey]?.deadline).toBe(start + 140_000);
        expect(storageOf(object).values.get(retryPayloadStorageKey)).toMatchObject({
          ...shoutoutPayload,
          retried: true,
          giveUpAt: start + 140_000 + 10 * 60_000,
          credentialFailureLogged: false,
        });
        expect(mocks.helixRequest).toHaveBeenCalledTimes(2);

        // A new DO instance sees the committed retry job without rerunning the original POST.
        const restarted = objectFor([], database, storageOf(object).values, channelId);
        (restarted as unknown as { env: Env }).env = {
          DB: database,
          TWITCH_CLIENT_ID: "fictional_client_id",
          TWITCH_CLIENT_SECRET: "fictional_client_secret",
          TOKEN_ENCRYPTION_KEYS: tokenKeys,
        } as Env;
        vi.setSystemTime(start + 80_000);
        await restarted.alarm();
        expect(mocks.helixRequest).toHaveBeenCalledTimes(2);

        mocks.getAppAccessToken.mockRejectedValueOnce(new Error("Application token unavailable"));
        vi.setSystemTime(start + 140_000);
        await restarted.alarm();
        const alarmTableAfterTokenFailure = storageOf(restarted).values.get("channel:alarm_schedule") as Record<string, { deadline: number }>;
        expect(alarmTableAfterTokenFailure[retryAlarmStorageKey]?.deadline).toBe(start + 200_000);
        expect(storageOf(restarted).values.get(retryPayloadStorageKey)).toMatchObject({
          ...shoutoutPayload,
          retried: true,
          giveUpAt: start + 140_000 + 10 * 60_000,
          credentialFailureLogged: true,
          lastFailureReason: "app_token_unavailable",
        });
        const failedDuringRecovery = await database.prepare(
          "SELECT detail_json FROM event_log WHERE channel_id = ? AND trigger_id = ? AND code = 'host.shoutout.failed'",
        ).bind(channelId, triggerId).first<{ detail_json: string }>();
        expect(JSON.parse(failedDuringRecovery?.detail_json ?? "{}")).toMatchObject({
          cause: "app_token_unavailable",
          retried: true,
        });
        expect(mocks.helixRequest).toHaveBeenCalledTimes(2);

        vi.setSystemTime(start + 200_000);
        await restarted.alarm();
        expect(mocks.helixRequest).toHaveBeenCalledTimes(3);
        const retryPayload: RaidAlarmPayload = { ...shoutoutPayload, retried: true };
        await restarted.writeModuleStorageValue("raid", `action:${retryKey}`, retryPayload);
        await restarted.runModuleAlarm("raid", RAID_ACTION_ALARM_HANDLER, retryKey);
        expect(mocks.helixRequest).toHaveBeenCalledTimes(3);

        const droppedTriggerId = "raid-worker-drop";
        const droppedKey = `raid:${droppedTriggerId}:shoutout`;
        await scheduleAction(droppedKey, {
          triggerId: droppedTriggerId,
          action: { kind: "shoutout", targetChannelId: "source-5", targetLogin: "fern_fable" },
          retried: false,
        }, start + 200_000);
        vi.setSystemTime(start + 200_000);
        await object.alarm();
        vi.setSystemTime(start + 320_000);
        await object.alarm();
        const failedRetry = await database.prepare(
          "SELECT detail_json FROM event_log WHERE channel_id = ? AND trigger_id = ? AND code = 'host.shoutout.failed'",
        ).bind(channelId, droppedTriggerId).first<{ detail_json: string }>();
        expect(JSON.parse(failedRetry?.detail_json ?? "{}")).toMatchObject({ cause: "rate_limited", retried: true });
        const alarmTableAfterDrop = storageOf(object).values.get("channel:alarm_schedule") as Record<string, unknown> | undefined;
        expect(alarmTableAfterDrop?.[`module:raid:${droppedKey}:retry`]).toBeUndefined();

        const offlineTriggerId = "raid-worker-offline";
        const offlineKey = `raid:${offlineTriggerId}:welcome`;
        await scheduleAction(offlineKey, {
          triggerId: offlineTriggerId,
          action: { kind: "chat", text: "Welcome fern_fable!", target: "all_chats" },
          retried: false,
        }, start + 400_000);
        await database.prepare("UPDATE channel_stream_state SET state = 'offline' WHERE channel_id = ?")
          .bind(channelId).run();
        vi.setSystemTime(start + 400_000);
        await object.alarm();
        const skipped = await database.prepare(
          "SELECT detail_json FROM event_log WHERE channel_id = ? AND trigger_id = ? AND code = 'raid.delayed_skipped'",
        ).bind(channelId, offlineTriggerId).first<{ detail_json: string }>();
        expect(JSON.parse(skipped?.detail_json ?? "{}")).toMatchObject({ action: "welcome", reason: "stream_offline" });
        expect(mocks.helixRequest).toHaveBeenCalledTimes(5);
      } finally {
        vi.useRealTimers();
      }
    });

    it("bounds repeated credential failures and drops the retry once at its give-up time", async () => {
      vi.useFakeTimers();
      const start = Date.parse("2026-11-21T12:00:00.000Z");
      vi.setSystemTime(start);
      const channelId = "raid_alarm_token_expiry";
      const triggerId = "raid-token-expiry-trigger";
      const retryAt = start + 120_000;
      const giveUpAt = retryAt + 10 * 60_000;
      const tokenKeys = JSON.stringify({
        active: { id: "raid-expiry-key", key: Buffer.from(new Uint8Array(32).fill(27)).toString("base64url") },
        retired: [],
      });
      mocks.getAppAccessToken.mockReset();
      mocks.helixRequest.mockReset();
      try {
        await database.prepare(
          `INSERT INTO channels (channel_id, login, display_name, created_at, updated_at)
           VALUES (?, ?, ?, '2026-09-18T00:00:00.000Z', '2026-09-18T00:00:00.000Z')`,
        ).bind(channelId, channelId, channelId).run();
        await database.prepare(
          "INSERT INTO channel_modules (channel_id, module_id, enabled, settings) VALUES (?, 'raid', 1, ?)",
        ).bind(channelId, JSON.stringify(raidModule.defaultSettings)).run();
        await database.prepare(
          "INSERT INTO channel_stream_state (channel_id, state, changed_at, source) VALUES (?, 'online', ?, 'eventsub')",
        ).bind(channelId, new Date(start).toISOString()).run();
        await upsertBotIdentity(database, {
          id: 1,
          userId: "fictional_brobot",
          login: "brobot",
          scopesJson: "[]",
          accessTokenCiphertext: await encryptJson({ token: "fictional_bot_token" }, parseKeyRing(tokenKeys)),
          refreshTokenCiphertext: "fictional_refresh_ciphertext",
          expiresAt: new Date(start + 86_400_000).toISOString(),
          createdAt: new Date(start).toISOString(),
          updatedAt: new Date(start).toISOString(),
        });

        mocks.getAppAccessToken
          .mockResolvedValueOnce("fictional_app_token")
          .mockRejectedValue(new Error("Application token unavailable"));
        mocks.helixRequest.mockResolvedValueOnce({
          ok: false,
          status: 429,
          reason: "rate_limited",
          message: "Shoutout cooldown active",
          body: { error: "Too Many Requests", status: 429, message: "Shoutout cooldown active" },
        });

        const object = objectFor([], database, new Map(), channelId);
        (object as unknown as { env: Env }).env = {
          DB: database,
          TWITCH_CLIENT_ID: "fictional_client_id",
          TWITCH_CLIENT_SECRET: "fictional_client_secret",
          TOKEN_ENCRYPTION_KEYS: tokenKeys,
        } as Env;
        const alarmKey = `raid:${triggerId}:shoutout`;
        const retryKey = `${alarmKey}:retry`;
        await object.writeModuleStorageValue("raid", `action:${alarmKey}`, {
          triggerId,
          action: { kind: "shoutout", targetChannelId: "source-expiry", targetLogin: "fern_fable" },
          retried: false,
        } satisfies RaidAlarmPayload);
        await object.scheduleModuleAlarm("raid", RAID_ACTION_ALARM_HANDLER, alarmKey, start);
        await object.alarm();

        const retryStorageKey = `module:raid:storage:action:${retryKey}`;
        const retryAlarmKey = `module:raid:${retryKey}`;
        expect(storageOf(object).values.get(retryStorageKey)).toMatchObject({
          giveUpAt,
          credentialFailureLogged: false,
        });
        expect(mocks.helixRequest).toHaveBeenCalledTimes(1);

        // Fail the real event_log insert once while the terminal diagnostic is still owed.
        const prepareStatement = database.prepare.bind(database);
        let failedTerminalWrite = false;
        vi.spyOn(database, "prepare").mockImplementation((sql: string) => {
          const claims = storageOf(object).values.get("module_alarm:send_claims") as Record<string, unknown>;
          const originalClaim = claims[`raid:shoutout:${alarmKey}`] as Record<string, unknown> | undefined;
          if (!failedTerminalWrite && /insert\s+(or\s+ignore\s+)?into\s+event_log/i.test(sql) &&
              originalClaim?.status === "failed" && originalClaim.terminalDiagnostic !== undefined) {
            failedTerminalWrite = true;
            throw new Error("Event log write failed.");
          }
          return prepareStatement(sql);
        });
        vi.spyOn(console, "error").mockImplementation(() => undefined);

        for (let now = retryAt; now <= giveUpAt; now += 60_000) {
          vi.setSystemTime(now);
          await object.alarm();
        }

        expect(mocks.helixRequest).toHaveBeenCalledTimes(1);
        expect(failedTerminalWrite).toBe(true);
        expect(storageOf(object).values.has(retryStorageKey)).toBe(true);
        const alarmTable = storageOf(object).values.get("channel:alarm_schedule") as Record<string, unknown> | undefined;
        expect(alarmTable?.[retryAlarmKey]).toBeDefined();
        expect(storageOf(object).values.get("module_alarm:send_claims")).toMatchObject({
          [`raid:shoutout:${alarmKey}`]: { status: "failed", failureReason: "app_token_unavailable" },
          [`raid:shoutout:${alarmKey}:retry`]: { status: "failed", failureReason: "app_token_unavailable" },
        });
        expect(storageOf(object).values.get("module_alarm:send_claims")).toMatchObject({
          [`raid:shoutout:${alarmKey}`]: {
            terminalDiagnostic: {
              triggerId,
              detail: { cause: "app_token_unavailable", retried: true },
            },
          },
        });
        const failuresBeforeDiagnosticRecovery = await database.prepare(
          "SELECT COUNT(*) AS count FROM event_log WHERE channel_id = ? AND trigger_id = ? AND code = 'host.shoutout.failed'",
        ).bind(channelId, triggerId).first<{ count: number }>();
        expect(failuresBeforeDiagnosticRecovery?.count).toBe(1);

        const restarted = objectFor([], database, storageOf(object).values, channelId);
        (restarted as unknown as { env: Env }).env = {
          DB: database,
          TWITCH_CLIENT_ID: "fictional_client_id",
          TWITCH_CLIENT_SECRET: "fictional_client_secret",
          TOKEN_ENCRYPTION_KEYS: tokenKeys,
        } as Env;
        vi.setSystemTime(giveUpAt + 60_000);
        await restarted.alarm();

        expect(storageOf(restarted).values.has(retryStorageKey)).toBe(false);
        const claims = storageOf(restarted).values.get("module_alarm:send_claims") as
          Record<string, { terminalDiagnostic?: unknown }> | undefined;
        expect(claims?.[`raid:shoutout:${alarmKey}`]?.terminalDiagnostic).toBeUndefined();
        const failures = await database.prepare(
          "SELECT detail_json FROM event_log WHERE channel_id = ? AND trigger_id = ? AND code = 'host.shoutout.failed' ORDER BY created_at, seq",
        ).bind(channelId, triggerId).all<{ detail_json: string }>();
        expect(failures.results).toHaveLength(2);
        expect(failures.results.map(({ detail_json }) => JSON.parse(detail_json) as unknown)).toEqual([
          expect.objectContaining({ cause: "app_token_unavailable", retried: true }),
          expect.objectContaining({ cause: "app_token_unavailable", retried: true }),
        ]);

        vi.setSystemTime(giveUpAt + 120_000);
        await restarted.alarm();
        expect(mocks.helixRequest).toHaveBeenCalledTimes(1);
        const failureCount = await database.prepare(
          "SELECT COUNT(*) AS count FROM event_log WHERE channel_id = ? AND trigger_id = ? AND code = 'host.shoutout.failed'",
        ).bind(channelId, triggerId).first<{ count: number }>();
        expect(failureCount?.count).toBe(2);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  const adSchedule = (nextAdAt: string | null): AdsSchedule => ({
    nextAdAt,
    duration: 60,
    lastAdAt: null,
    prerollFreeTime: 120,
    snoozeCount: 1,
    snoozeRefreshAt: null,
  });

  it("serializes requested BELABOX polls through the registered alarm routine", async () => {
    const registration = belaboxModule.alarms?.find(({ key }) => key === "poll");
    if (registration === undefined) throw new Error("BELABOX poll alarm is not registered.");
    let signalFirstStarted!: () => void;
    let releaseFirst!: () => void;
    const firstStarted = new Promise<void>((resolve) => { signalFirstStarted = resolve; });
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const invocationReasons: unknown[] = [];
    const handler = vi.spyOn(registration, "handle").mockImplementation(async (_context, _key, _deadline, _owner, invocation) => {
      invocationReasons.push(invocation);
      if (invocationReasons.length === 1) {
        signalFirstStarted();
        await firstGate;
      }
      return invocationReasons.length;
    });
    const object = objectFor([]);

    const first = object.runModuleAlarm("belabox", "poll", "poll", { reason: "check_now" });
    await firstStarted;
    const second = object.runModuleAlarm("belabox", "poll", "poll", { reason: "on_demand" });
    const third = object.runModuleAlarm("belabox", "poll", "poll", { reason: "connection_test", statsUrl: "https://relay.example/key" });
    await Promise.resolve();
    expect(handler).toHaveBeenCalledOnce();

    releaseFirst();
    await expect(first).resolves.toBe(1);
    await expect(second).resolves.toBe(2);
    await expect(third).resolves.toBe(3);
    expect(invocationReasons).toEqual([
      { reason: "check_now" },
      { reason: "on_demand" },
      { reason: "connection_test", statsUrl: "https://relay.example/key" },
    ]);
  });

  it("serializes a scheduled BELABOX poll alarm with an explicit poll request", async () => {
    const registration = belaboxModule.alarms?.find(({ key }) => key === "poll");
    if (registration === undefined) throw new Error("BELABOX poll alarm is not registered.");
    let signalFirstStarted!: () => void;
    let releaseFirst!: () => void;
    const firstStarted = new Promise<void>((resolve) => { signalFirstStarted = resolve; });
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const invocationReasons: unknown[] = [];
    const handler = vi.spyOn(registration, "handle").mockImplementation(async (_context, _key, _deadline, _owner, invocation) => {
      invocationReasons.push(invocation);
      if (invocationReasons.length === 1) {
        signalFirstStarted();
        await firstGate;
      }
      return invocationReasons.length;
    });
    const object = objectFor([]);

    await object.scheduleModuleAlarm("belabox", "poll", "poll", Date.now());
    const scheduledPoll = object.alarm();
    await firstStarted;
    const requestedPoll = object.runModuleAlarm("belabox", "poll", "poll", { reason: "check_now" });
    await Promise.resolve();
    expect(handler).toHaveBeenCalledOnce();

    releaseFirst();
    await scheduledPoll;
    await expect(requestedPoll).resolves.toBe(2);
    expect(invocationReasons).toEqual([undefined, { reason: "check_now" }]);
  });

  it("shares overlay stream lookups across requests for the channel cache TTL", async () => {
    const values = new Map<string, unknown>();
    const now = Date.parse("2026-09-27T12:30:00.000Z");
    const startedAt = "2026-09-27T12:00:00.000Z";
    mocks.getAppAccessToken.mockResolvedValue("app-token");
    mocks.helixRequest.mockResolvedValue({
      ok: true,
      status: 200,
      data: { data: [{ started_at: startedAt, viewer_count: 42 }] },
    });
    const object = objectFor([], undefined, values);

    const [first, overlapping] = await Promise.all([
      object.getOverlayStreamDetails(startedAt, "stream-1", now),
      object.getOverlayStreamDetails(startedAt, "stream-1", now),
    ]);
    expect(first).toEqual({ details: { startedAt, viewerCount: 42 }, expiresAt: now + 60_000 });
    expect(overlapping).toEqual(first);
    expect(mocks.helixRequest).toHaveBeenCalledTimes(1);

    const afterWake = objectFor([], undefined, values);
    await expect(afterWake.getOverlayStreamDetails(startedAt, "stream-1", now + 59_999)).resolves.toEqual(first);
    expect(mocks.helixRequest).toHaveBeenCalledTimes(1);

    await afterWake.getOverlayStreamDetails(startedAt, "stream-1", now + 60_000);
    expect(mocks.helixRequest).toHaveBeenCalledTimes(2);
    expect(mocks.helixRequest).toHaveBeenLastCalledWith(expect.objectContaining({
      url: "https://api.twitch.tv/helix/streams",
      query: { user_id: "kanal-a", type: "live" },
    }));
  });

  it("shares the channel's game id across a hundred chat messages within the cache TTL", async () => {
    const values = new Map<string, unknown>();
    const now = Date.parse("2026-09-27T12:30:00.000Z");
    mocks.getAppAccessToken.mockResolvedValue("app-token");
    mocks.helixRequest.mockResolvedValue({
      ok: true,
      status: 200,
      data: { data: [{ title: "Live", game_name: "Some Game", game_id: "77" }] },
    });
    const object = objectFor([], undefined, values);

    for (let index = 0; index < 100; index += 1) {
      await expect(object.getCachedChannelGameId(now + index)).resolves.toBe("77");
    }
    expect(mocks.helixRequest).toHaveBeenCalledTimes(1);

    const afterWake = objectFor([], undefined, values);
    await expect(afterWake.getCachedChannelGameId(now + 59_999)).resolves.toBe("77");
    expect(mocks.helixRequest).toHaveBeenCalledTimes(1);

    await afterWake.getCachedChannelGameId(now + 60_000);
    expect(mocks.helixRequest).toHaveBeenCalledTimes(2);
    expect(mocks.helixRequest).toHaveBeenLastCalledWith(expect.objectContaining({
      url: "https://api.twitch.tv/helix/channels",
      query: { broadcaster_id: "kanal-a" },
    }));
  });

  it("retries a failed game-id lookup after a few seconds instead of the full cache TTL", async () => {
    const values = new Map<string, unknown>();
    const now = Date.parse("2026-09-27T12:30:00.000Z");
    mocks.getAppAccessToken.mockResolvedValue("app-token");
    mocks.helixRequest.mockResolvedValueOnce({ ok: false, status: 500, reason: "http_500", message: null, body: {} });
    const object = objectFor([], undefined, values);

    await expect(object.getCachedChannelGameId(now)).resolves.toBeNull();
    expect(mocks.helixRequest).toHaveBeenCalledTimes(1);

    // Still within the short failure TTL: no retry yet.
    const stillFailed = objectFor([], undefined, values);
    await expect(stillFailed.getCachedChannelGameId(now + 4_999)).resolves.toBeNull();
    expect(mocks.helixRequest).toHaveBeenCalledTimes(1);

    // Past the short failure TTL (well short of the normal 60s one): retries,
    // and a real game now resolves instead of staying cached as "no game".
    mocks.helixRequest.mockResolvedValue({
      ok: true,
      status: 200,
      data: { data: [{ title: "Live", game_name: "Some Game", game_id: "77" }] },
    });
    const recovered = objectFor([], undefined, values);
    await expect(recovered.getCachedChannelGameId(now + 5_000)).resolves.toBe("77");
    expect(mocks.helixRequest).toHaveBeenCalledTimes(2);
  });

  it("updates the cached game id directly from a channel.update category, without a Helix call", async () => {
    const values = new Map<string, unknown>();
    const now = Date.parse("2026-09-27T12:30:00.000Z");
    const object = objectFor([], undefined, values);

    await object.updateCachedChannelGameId("509658", now);
    await expect(object.getCachedChannelGameId(now + 1)).resolves.toBe("509658");
    expect(mocks.helixRequest).not.toHaveBeenCalled();

    // A category clear (no game) overwrites it back to null, still without a lookup.
    await object.updateCachedChannelGameId(null, now + 2);
    await expect(object.getCachedChannelGameId(now + 3)).resolves.toBeNull();
    expect(mocks.helixRequest).not.toHaveBeenCalled();
  });

  it("rejects a connection without a principal with 403", () => {
    const object = objectFor([]);

    return expect(object.fetch(upgradeRequest())).resolves.toHaveProperty("status", 403);
  });

  it("rejects a principal for a foreign channel with 403", async () => {
    const object = objectFor([]);

    await expect(object.fetch(upgradeRequest(validPrincipal({ channelId: "kanal-b" })))
      .then((response) => response.status)).resolves.toBe(403);
  });

  it("rejects an overlay principal for a foreign channel with 403", async () => {
    const object = objectFor([]);

    await expect(object.fetch(upgradeRequest({
      v: 1,
      kind: "overlay",
      channelId: "kanal-b",
      tokenId: "token-1",
      overlayId: null,
      expiresAt: null,
      })).then((response) => response.status)).resolves.toBe(403);
  });

  it("rejects a panel handshake revoked after route authorization but before object acceptance", async () => {
    const prepare = vi.fn(() => ({
      bind: vi.fn(() => ({
        first: vi.fn(() => Promise.resolve(null)),
      })),
    }));
    const database = { prepare } as unknown as D1Database;
    const object = objectFor([], database);
    const pair = new WebSocketPair();
    vi.stubGlobal("WebSocketPair", function WebSocketPairDouble() { return pair; });
    const state = (object as unknown as { ctx: { acceptWebSocket: ReturnType<typeof vi.fn> } }).ctx;

    const response = await object.fetch(upgradeRequest(validPrincipal()));

    expect(response.status).toBe(403);
    expect(state.acceptWebSocket).not.toHaveBeenCalled();
    expect(prepare).toHaveBeenCalledWith(expect.stringContaining("FROM auth_sessions AS session"));
    expect(prepare).toHaveBeenCalledWith(expect.stringContaining("identity.status <> 'revoked'"));
  });

  it("rejects a publish for a foreign channel", async () => {
    const object = objectFor([]);

    await expect(Promise.resolve().then(() => object.publish([{ ...eventMessage, channelId: "kanal-b" }])))
      .rejects.toThrow(/foreign channel/);
  });

  it("sends nothing more to an expired connection", async () => {
    const expired = socketFor(validPrincipal({ expiresAt: "2000-01-01T00:00:00.000Z" }));
    const valid = socketFor(validPrincipal({ userId: "user-2", sessionId: "session-2" }));
    const object = objectFor([expired, valid]);

    await object.publish([eventMessage]);

    expect(expired.send.mock.calls).toHaveLength(0);
    expect(expired.close.mock.calls).toEqual([[4001, "authorization expired"]]);
    expect(valid.send.mock.calls).toHaveLength(1);
  });

  it("keeps panel-only event-log hints away from overlay sockets", async () => {
    const panel = socketFor(validPrincipal());
    const overlay = overlaySocketFor({
      v: 1,
      kind: "overlay",
      channelId: "kanal-a",
      tokenId: "token-1",
      expiresAt: null,
    });
    const object = objectFor([panel, overlay]);

    await object.publish([eventMessage]);

    expect(panel.send.mock.calls).toHaveLength(1);
    expect(overlay.send.mock.calls).toHaveLength(0);
  });

  it("accepts a bound overlay without reading its variable references", async () => {
    const token: RealtimeOverlayPrincipal = {
      v: 1,
      kind: "overlay",
      channelId: "kanal-a",
      tokenId: "token-a",
      overlayId: "overlay-a",
      expiresAt: null,
    };
    const prepare = vi.fn(() => ({
      bind: vi.fn(() => ({
        first: vi.fn().mockResolvedValue({ token_id: token.tokenId, overlay_id: token.overlayId }),
      })),
    }));
    const object = objectFor([], { prepare } as unknown as D1Database);

    const response = await object.fetch(upgradeRequest(token));
    const state = (object as unknown as { ctx: { getWebSockets: () => WebSocket[] } }).ctx;
    const accepted = state.getWebSockets()[0];

    expect(response.status).toBe(101);
    expect(accepted?.deserializeAttachment()).toEqual(token);
    expect(prepare).toHaveBeenCalledOnce();
    expect(prepare).toHaveBeenCalledWith(expect.stringContaining("FROM overlay_tokens"));
  });

  it("closes a stale legacy handshake when its token is already bound", async () => {
    const token: RealtimeOverlayPrincipal = {
      v: 1,
      kind: "overlay",
      channelId: "kanal-a",
      tokenId: "token-bound-during-handshake",
      overlayId: null,
      expiresAt: null,
    };
    const prepare = vi.fn(() => ({
      bind: vi.fn(() => ({
        first: vi.fn().mockResolvedValue({ token_id: token.tokenId, overlay_id: "overlay-current" }),
      })),
    }));
    const object = objectFor([], { prepare } as unknown as D1Database);
    const pair = new WebSocketPair();
    const close = vi.spyOn(pair[1], "close");
    const send = vi.spyOn(pair[1], "send");
    vi.stubGlobal("WebSocketPair", function WebSocketPairDouble() { return pair; });

    const response = await object.fetch(upgradeRequest(token));

    expect(response.status).toBe(101);
    expect(close).toHaveBeenCalledWith(OVERLAY_ACCESS_BOUND_CLOSE_CODE, OVERLAY_ACCESS_BOUND_CLOSE_REASON);
    expect(send).not.toHaveBeenCalled();
  });

  it("rechecks revocation immediately before accept when token validation awaits", async () => {
    const token: RealtimeOverlayPrincipal = {
      v: 1,
      kind: "overlay",
      channelId: "kanal-a",
      tokenId: "token-during-lookup",
      overlayId: "overlay-a",
      expiresAt: null,
    };
    let releaseLookup!: () => void;
    let signalLookupStarted!: () => void;
    const lookupGate = new Promise<void>((resolve) => { releaseLookup = resolve; });
    const lookupStarted = new Promise<void>((resolve) => { signalLookupStarted = resolve; });
    const prepare = vi.fn((query: string) => ({
      bind: vi.fn(() => ({
        first: vi.fn(async () => {
          if (query.includes("overlay_tokens")) {
            signalLookupStarted();
            await lookupGate;
            return { token_id: token.tokenId };
          }
          return null;
        }),
      })),
    }));
    const object = objectFor([], { prepare } as unknown as D1Database);
    const accept = (object as unknown as { ctx: { acceptWebSocket: ReturnType<typeof vi.fn> } }).ctx.acceptWebSocket;

    const handshake = object.fetch(upgradeRequest(token));
    await lookupStarted;
    await object.revokeToken(token.tokenId);
    releaseLookup();
    const response = await handshake;

    expect(response.status).toBe(403);
    expect(accept).not.toHaveBeenCalled();
    expect(prepare).toHaveBeenCalledOnce();
  });

  it("keeps stream-state refreshes away from overlay sockets", async () => {
    const panel = socketFor(validPrincipal());
    const overlay = overlaySocketFor({ v: 1, kind: "overlay", channelId: "kanal-a", tokenId: "token-1", expiresAt: null });
    const object = objectFor([panel, overlay]);
    const message: RealtimeEnvelope<"stream.state.changed"> = {
      version: 1,
      id: "stream-state-1",
      createdAt: "2026-09-24T12:00:00.000Z",
      channelId: "kanal-a",
      type: "stream.state.changed",
      payload: { state: "online", startedAt: "2026-09-24T11:00:00.000Z", changedAt: "2026-09-24T12:00:00.000Z" },
    };

    await object.publish([message]);

    expect(panel.send.mock.calls).toHaveLength(1);
    expect(overlay.send.mock.calls).toHaveLength(0);
    expect(typeOfSerializedMessage(panel.send.mock.calls[0]?.[0] ?? "")).toBe("stream.state.changed");
  });

  it("counts only overlay sockets that render an enabled alert element", async () => {
    const element = { overlay_id: "overlay-a", element_id: "alert-a", in_composition: 1 };
    const enqueue = async (elementId: string | null | undefined, alertElement: typeof element): Promise<string> => {
      const socket = overlaySocketFor({
        v: 1,
        kind: "overlay",
        channelId: "kanal-a",
        tokenId: "token-a",
        overlayId: "overlay-a",
        ...(elementId === undefined ? {} : { elementId }),
        expiresAt: null,
      });
      const object = objectFor([socket], undefined, undefined, "kanal-a", [alertElement]);
      const internals = object as unknown as {
        scheduleOverlayAlertQueue: () => Promise<void>;
        deliverPendingOverlayAlertQueue: () => Promise<void>;
      };
      internals.scheduleOverlayAlertQueue = vi.fn().mockResolvedValue(undefined);
      internals.deliverPendingOverlayAlertQueue = vi.fn().mockResolvedValue(undefined);
      return object.enqueueOverlayAlert("alert-operation", { text: "Hello", durationSeconds: 5, volumePercent: 0 });
    };

    await expect(enqueue("score-a", element)).resolves.toBe("not_connected");
    await expect(enqueue("alert-a", { ...element, in_composition: 0 })).resolves.toBe("enqueued");
    await expect(enqueue(null, element)).resolves.toBe("enqueued");
    // An older client reconnects without any view selection and must not count as an alert socket.
    await expect(enqueue(undefined, element)).resolves.toBe("not_connected");
  });

  it("publishes a list once and routes variable changes to both client kinds", async () => {
    const panel = socketFor(validPrincipal());
    const overlay = overlaySocketFor({
      v: 1,
      kind: "overlay",
      channelId: "kanal-a",
      tokenId: "token-1",
      expiresAt: null,
    });
    const object = objectFor([panel, overlay]);
    const variablesMessage: RealtimeEnvelope<"variables.changed"> = {
      version: 1,
      id: "nachricht-2",
      createdAt: "2026-09-24T12:00:01.000Z",
      channelId: "kanal-a",
      type: "variables.changed",
      payload: { set: [{ name: "score", value: 12 }], removed: [] },
    };

    await object.publish([eventMessage, variablesMessage]);

    const getWebSockets = (object as unknown as { ctx: { getWebSockets: ReturnType<typeof vi.fn> } }).ctx.getWebSockets;
    expect(getWebSockets).toHaveBeenCalledTimes(1);
    expect(getWebSockets).toHaveBeenCalledWith();

    expect(panel.send.mock.calls.map(([message]) => typeOfSerializedMessage(message))).toEqual([
      "event_log.new",
      "variables.changed",
    ]);
    expect(overlay.send.mock.calls.map(([message]) => typeOfSerializedMessage(message))).toEqual([
      "variables.changed",
    ]);
  });

  it("filters each variable change to the variables referenced by that overlay", async () => {
    const panel = socketFor(validPrincipal());
    const overlayA = overlaySocketFor({
      v: 1, kind: "overlay", channelId: "kanal-a", tokenId: "token-a", overlayId: "overlay-a",
      expiresAt: null,
    });
    const overlayB = overlaySocketFor({
      v: 1, kind: "overlay", channelId: "kanal-a", tokenId: "token-b", overlayId: "overlay-b",
      expiresAt: null,
    });
    const overlayWithoutChanges = overlaySocketFor({
      v: 1, kind: "overlay", channelId: "kanal-a", tokenId: "token-c", overlayId: "overlay-c",
      expiresAt: null,
    });
    const legacy = overlaySocketFor({
      v: 1, kind: "overlay", channelId: "kanal-a", tokenId: "token-legacy", overlayId: null,
      expiresAt: null,
    });
    const object = objectFor([panel, overlayA, overlayB, overlayWithoutChanges, legacy]);
    const variablesMessage: RealtimeEnvelope<"variables.changed"> = {
      version: 1,
      id: "variables-filtered-1",
      createdAt: "2026-09-24T12:00:01.000Z",
      channelId: "kanal-a",
      type: "variables.changed",
      payload: {
        set: [{ name: "score", value: 12 }, { name: "wins", value: 8 }],
        removed: ["streak", "rank"],
        overlayIdsByVariable: {
          score: ["overlay-a"],
          wins: ["overlay-b"],
          streak: ["overlay-a"],
          rank: ["overlay-unconnected"],
        },
      },
    };

    await object.publish([variablesMessage]);

    expect(JSON.parse(overlayA.send.mock.calls[0]?.[0] ?? "null")).toMatchObject({
      payload: { set: [{ name: "score", value: 12 }], removed: ["streak"] },
    });
    expect(JSON.parse(overlayB.send.mock.calls[0]?.[0] ?? "null")).toMatchObject({
      payload: { set: [{ name: "wins", value: 8 }], removed: [] },
    });
    expect(overlayWithoutChanges.send.mock.calls).toHaveLength(0);
    expect(JSON.parse(legacy.send.mock.calls[0]?.[0] ?? "null")).toMatchObject({
      payload: {
        set: [{ name: "score", value: 12 }, { name: "wins", value: 8 }],
        removed: ["streak", "rank"],
      },
    });
    expect(JSON.parse(panel.send.mock.calls[0]?.[0] ?? "null")).toEqual({
      ...variablesMessage,
      payload: { set: variablesMessage.payload.set, removed: variablesMessage.payload.removed },
    });
  });

  it("filters using write-time recipients when an overlay hint failed before reaching the DO", async () => {
    const overlay = overlaySocketFor({
      v: 1, kind: "overlay", channelId: "kanal-a", tokenId: "token-a", overlayId: "overlay-a", expiresAt: null,
    });
    const object = objectFor([overlay]);
    const variableChange: RealtimeEnvelope<"variables.changed"> = {
      version: 1,
      id: "variables-after-unpublished-overlay-edit",
      createdAt: "2026-09-24T12:00:01.000Z",
      channelId: "kanal-a",
      type: "variables.changed",
      payload: {
        set: [{ name: "score", value: 12 }],
        removed: [],
        overlayIdsByVariable: { score: ["overlay-b"] },
      },
    };

    await object.publish([variableChange]);

    expect(overlay.send.mock.calls).toHaveLength(0);
    expect(overlay.deserializeAttachment()).toEqual(expect.objectContaining({ overlayId: "overlay-a" }));
  });

  it("uses the socket's immutable overlay id after hibernation and leaves legacy delivery unfiltered", async () => {
    const bound = overlaySocketFor({
      v: 1, kind: "overlay", channelId: "kanal-a", tokenId: "token-bound", overlayId: "overlay-a", expiresAt: null,
    });
    const other = overlaySocketFor({
      v: 1, kind: "overlay", channelId: "kanal-a", tokenId: "token-other", overlayId: "overlay-b", expiresAt: null,
    });
    const legacy = overlaySocketFor({
      v: 1, kind: "overlay", channelId: "kanal-a", tokenId: "token-legacy", expiresAt: null,
    });
    const previousInstance = objectFor([bound, other, legacy]);
    const internals = previousInstance as unknown as { ctx: DurableObjectState; env: Env };
    const afterWake = Object.create(ChannelObject.prototype) as ChannelObject;
    (afterWake as unknown as { ctx: DurableObjectState }).ctx = internals.ctx;
    (afterWake as unknown as { env: Env }).env = internals.env;
    (afterWake as unknown as { recentlyBoundOverlayTokenIds: Set<string> }).recentlyBoundOverlayTokenIds = new Set();
    const variableChange: RealtimeEnvelope<"variables.changed"> = {
      version: 1,
      id: "variables-after-wake",
      createdAt: "2026-09-24T12:00:01.000Z",
      channelId: "kanal-a",
      type: "variables.changed",
      payload: {
        set: [{ name: "score", value: 12 }, { name: "wins", value: 8 }],
        removed: ["streak"],
        overlayIdsByVariable: {
          score: ["overlay-a"],
          wins: ["overlay-b"],
          streak: ["overlay-a"],
        },
      },
    };

    await afterWake.publish([variableChange]);

    expect(JSON.parse(bound.send.mock.calls[0]?.[0] ?? "null")).toMatchObject({
      payload: { set: [{ name: "score", value: 12 }], removed: ["streak"] },
    });
    expect(JSON.parse(other.send.mock.calls[0]?.[0] ?? "null")).toMatchObject({
      payload: { set: [{ name: "wins", value: 8 }], removed: [] },
    });
    expect(JSON.parse(legacy.send.mock.calls[0]?.[0] ?? "null")).toMatchObject({
      payload: { set: [{ name: "score", value: 12 }, { name: "wins", value: 8 }], removed: ["streak"] },
    });
    expect(bound.serializeAttachment.mock.calls).toEqual([]);
  });

  it("closes an already-connected legacy source when its token becomes bound", async () => {
    const legacy = overlaySocketFor({
      v: 1, kind: "overlay", channelId: "kanal-a", tokenId: "token-legacy", overlayId: null, expiresAt: null,
    });
    const sockets = [legacy];
    legacy.close.mockImplementation(() => { sockets.splice(sockets.indexOf(legacy), 1); });
    const object = objectFor(sockets);

    const closed = await object.closeUnboundOverlayTokenSockets("token-legacy");
    const variablesMessage: RealtimeEnvelope<"variables.changed"> = {
      version: 1,
      id: "variables-after-binding",
      createdAt: "2026-09-24T12:00:01.000Z",
      channelId: "kanal-a",
      type: "variables.changed",
      payload: {
        set: [{ name: "score", value: 12 }, { name: "wins", value: 8 }],
        removed: ["streak"],
        overlayIdsByVariable: { score: ["overlay-a"], wins: ["overlay-b"], streak: ["overlay-a"] },
      },
    };
    await object.publish([variablesMessage]);

    expect(closed).toBe(true);
    expect(legacy.close.mock.calls).toEqual([[OVERLAY_ACCESS_BOUND_CLOSE_CODE, OVERLAY_ACCESS_BOUND_CLOSE_REASON]]);
    expect(legacy.send.mock.calls).toHaveLength(0);
  });

  it("rejects a legacy handshake that reaches accept after the binding close scan", async () => {
    const token: RealtimeOverlayPrincipal = {
      v: 1,
      kind: "overlay",
      channelId: "kanal-a",
      tokenId: "token-bound-during-handshake",
      overlayId: null,
      expiresAt: null,
    };
    const prepare = vi.fn(() => ({
      bind: vi.fn(() => ({
        first: vi.fn().mockResolvedValue({ token_id: token.tokenId, overlay_id: null }),
      })),
    }));
    const object = objectFor([], { prepare } as unknown as D1Database);
    const storage = storageOf(object);
    const pair = new WebSocketPair();
    const close = vi.spyOn(pair[1], "close");
    vi.stubGlobal("WebSocketPair", function WebSocketPairDouble() { return pair; });
    let releaseMarker!: () => void;
    let signalMarkerRead!: () => void;
    const markerGate = new Promise<void>((resolve) => { releaseMarker = resolve; });
    const markerRead = new Promise<void>((resolve) => { signalMarkerRead = resolve; });
    storage.get.mockImplementation(async (key: string) => {
      if (key === `overlay_revoked:${token.tokenId}`) {
        signalMarkerRead();
        await markerGate;
      }
      return storage.values.get(key);
    });
    const accept = (object as unknown as { ctx: { acceptWebSocket: ReturnType<typeof vi.fn> } }).ctx.acceptWebSocket;

    const handshake = object.fetch(upgradeRequest(token));
    await markerRead;
    await object.closeUnboundOverlayTokenSockets(token.tokenId);
    releaseMarker();
    const response = await handshake;

    expect(response.status).toBe(403);
    expect(accept).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledWith(OVERLAY_ACCESS_BOUND_CLOSE_CODE, OVERLAY_ACCESS_BOUND_CLOSE_REASON);
  });

  it("does not deliver variables after a binding close fails and retries the close", async () => {
    const legacy = overlaySocketFor({
      v: 1, kind: "overlay", channelId: "kanal-a", tokenId: "token-legacy", overlayId: null, expiresAt: null,
    });
    const sockets = [legacy];
    legacy.close.mockImplementationOnce(() => { throw new Error("socket close failed"); })
      .mockImplementation(() => { sockets.splice(sockets.indexOf(legacy), 1); });
    const object = objectFor(sockets);
    const variablesMessage: RealtimeEnvelope<"variables.changed"> = {
      version: 1,
      id: "variables-after-failed-binding-close",
      createdAt: "2026-09-24T12:00:01.000Z",
      channelId: "kanal-a",
      type: "variables.changed",
      payload: { set: [{ name: "score", value: 12 }], removed: [] },
    };

    await expect(object.closeUnboundOverlayTokenSockets("token-legacy")).resolves.toBe(false);
    await object.publish([variablesMessage]);

    expect(legacy.close.mock.calls).toEqual([
      [OVERLAY_ACCESS_BOUND_CLOSE_CODE, OVERLAY_ACCESS_BOUND_CLOSE_REASON],
      [OVERLAY_ACCESS_BOUND_CLOSE_CODE, OVERLAY_ACCESS_BOUND_CLOSE_REASON],
    ]);
    expect(legacy.send.mock.calls).toHaveLength(0);
    expect(sockets).toHaveLength(0);
  });

  it("checks the changed binding periodically after an import close fails", async () => {
    vi.useFakeTimers();
    const now = Date.parse("2026-09-24T12:00:00.000Z");
    vi.setSystemTime(now);
    const legacy = overlaySocketFor({
      v: 1, kind: "overlay", channelId: "kanal-a", tokenId: "token-legacy", overlayId: null, expiresAt: null,
    });
    const sockets = [legacy];
    legacy.close.mockImplementationOnce(() => { throw new Error("socket close failed"); })
      .mockImplementation(() => { sockets.splice(sockets.indexOf(legacy), 1); });
    const database = {
      prepare: vi.fn(() => ({
        bind: vi.fn(() => ({
          all: vi.fn().mockResolvedValue({
            results: [{ token_id: "token-legacy", overlay_id: "overlay-current" }],
          }),
        })),
      })),
    } as unknown as D1Database;
    const object = objectFor(sockets, database);
    const storage = storageOf(object);
    await (object as unknown as { scheduleSecurityAlarm: () => Promise<void> }).scheduleSecurityAlarm();
    const securityDeadline = storage.values.get("security_round");
    expect(typeof securityDeadline).toBe("number");

    await expect(object.closeUnboundOverlayTokenSockets("token-legacy")).resolves.toBe(false);
    expect(storage.values.get("security_round")).toBe(securityDeadline);

    vi.setSystemTime(securityDeadline as number);
    await object.alarm();

    expect(legacy.close.mock.calls).toEqual([
      [OVERLAY_ACCESS_BOUND_CLOSE_CODE, OVERLAY_ACCESS_BOUND_CLOSE_REASON],
      [OVERLAY_ACCESS_BOUND_CLOSE_CODE, OVERLAY_ACCESS_BOUND_CLOSE_REASON],
    ]);
    expect(sockets).toHaveLength(0);
  });

  it("does not read D1 while filtering write-routed variable changes", async () => {
    const overlay = overlaySocketFor({
      v: 1, kind: "overlay", channelId: "kanal-a", tokenId: "token-a", overlayId: "overlay-a", expiresAt: null,
    });
    const prepare = vi.fn();
    const object = objectFor([overlay], { prepare } as unknown as D1Database);
    const variablesMessage: RealtimeEnvelope<"variables.changed"> = {
      version: 1,
      id: "variables-chat-path",
      createdAt: "2026-09-24T12:00:01.000Z",
      channelId: "kanal-a",
      type: "variables.changed",
      payload: {
        set: [{ name: "score", value: 12 }],
        removed: [],
        overlayIdsByVariable: { score: ["overlay-a"] },
      },
    };

    await object.publish([variablesMessage]);

    expect(prepare).not.toHaveBeenCalled();
    expect(overlay.send.mock.calls).toHaveLength(1);
    const delivered: unknown = JSON.parse(overlay.send.mock.calls[0]?.[0] ?? "null");
    expect(delivered).not.toHaveProperty("payload.overlayIdsByVariable");
  });

  it("routes module overlay messages only to the supplied overlay IDs", async () => {
    const target = overlaySocketFor({
      v: 1, kind: "overlay", channelId: "kanal-a", tokenId: "token-target", overlayId: "overlay-target", expiresAt: null,
    });
    const unrelated = overlaySocketFor({
      v: 1, kind: "overlay", channelId: "kanal-a", tokenId: "token-other", overlayId: "overlay-other", expiresAt: null,
    });
    const legacy = overlaySocketFor({
      v: 1, kind: "overlay", channelId: "kanal-a", tokenId: "token-legacy", overlayId: null, expiresAt: null,
    });
    const panel = socketFor(validPrincipal());
    const object = objectFor([target, unrelated, legacy, panel]);

    await object.publish([{
      version: 1,
      id: "module-countdown-1",
      createdAt: "2026-09-25T12:00:00.000Z",
      channelId: "kanal-a",
      type: "modul.ads.countdown",
      payload: { nextAdAt: "2026-09-25T12:01:00.000Z", duration: 90 },
      overlayIds: ["overlay-target"],
    }]);

    expect(target.send.mock.calls).toHaveLength(1);
    expect(JSON.parse(target.send.mock.calls[0]?.[0] ?? "null")).toEqual({
      version: 1,
      id: "module-countdown-1",
      createdAt: "2026-09-25T12:00:00.000Z",
      channelId: "kanal-a",
      type: "modul.ads.countdown",
      payload: { nextAdAt: "2026-09-25T12:01:00.000Z", duration: 90 },
    });
    expect(unrelated.send.mock.calls).toHaveLength(0);
    expect(legacy.send.mock.calls).toHaveLength(0);
    expect(panel.send.mock.calls).toHaveLength(0);
  });

  it("keeps module overlay messages off panel sockets", async () => {
    const overlay = overlaySocketFor({
      v: 1, kind: "overlay", channelId: "kanal-a", tokenId: "token-a", overlayId: "overlay-a", expiresAt: null,
    });
    const panel = socketFor(validPrincipal());
    const object = objectFor([overlay, panel]);
    const overlayMessageTypes = [
      "modul.chat_voting.opened",
      "modul.chat_voting.tally",
      "modul.belabox.state_changed",
      "modul.belabox.sample",
      "modul.votekick.opened",
      "modul.votekick.tally",
      "modul.text_library.blocks_updated",
    ];
    const messages = overlayMessageTypes.map((type, index) => ({
      version: 1,
      id: `module-message-${String(index)}`,
      createdAt: "2026-10-09T08:00:00.000Z",
      channelId: "kanal-a",
      type,
      overlayIds: ["overlay-a"],
      payload: { messageType: type },
    } as unknown as RealtimeMessage));

    await object.publish(messages);

    expect(panel.send.mock.calls).toHaveLength(0);
    expect(overlay.send.mock.calls.map(([serialized]) => typeOfSerializedMessage(serialized))).toEqual([
      ...overlayMessageTypes,
    ]);
  });

  it("routes overlay changes by the durable overlay tag after a fresh object instance", async () => {
    const firstOverlay = overlaySocketFor({
      v: 1, kind: "overlay", channelId: "kanal-a", tokenId: "token-a", overlayId: "overlay-a", expiresAt: null,
    });
    const secondOverlay = overlaySocketFor({
      v: 1, kind: "overlay", channelId: "kanal-a", tokenId: "token-b", overlayId: "overlay-b", expiresAt: null,
    });
    const legacyOverlay = overlaySocketFor({
      v: 1, kind: "overlay", channelId: "kanal-a", tokenId: "token-legacy", overlayId: null, expiresAt: null,
    });
    const panel = socketFor(validPrincipal());
    // A new ChannelObject is constructed for each wake from hibernation. Only
    // socket tags and attachments are shared with the fresh instance.
    const previousInstance = objectFor([firstOverlay, secondOverlay, legacyOverlay, panel]);
    const internals = previousInstance as unknown as { ctx: DurableObjectState; env: Env };
    // Miniflare's DurableObject base constructor requires a branded state, so
    // model its newly allocated subclass instance while reusing hibernated
    // state exactly as the runtime does.
    const objectAfterWake = Object.create(ChannelObject.prototype) as ChannelObject;
    (objectAfterWake as unknown as { ctx: DurableObjectState }).ctx = internals.ctx;
    (objectAfterWake as unknown as { env: Env }).env = internals.env;
    (objectAfterWake as unknown as { recentlyBoundOverlayTokenIds: Set<string> }).recentlyBoundOverlayTokenIds = new Set();
    (objectAfterWake as unknown as { statisticsWordRankingScopesCache: null }).statisticsWordRankingScopesCache = null;
    (objectAfterWake as unknown as { statisticsWordRankingScopesGeneration: number }).statisticsWordRankingScopesGeneration = 0;
    const changed: RealtimeEnvelope<"overlay.changed"> = {
      version: 1,
      id: "overlay-change-1",
      createdAt: "2026-09-24T12:00:00.000Z",
      channelId: "kanal-a",
      type: "overlay.changed",
      payload: { overlayId: "overlay-a", revision: 2 },
    };

    await objectAfterWake.publish([changed]);

    expect(firstOverlay.send.mock.calls.map(([message]) => typeOfSerializedMessage(message))).toEqual(["overlay.changed"]);
    expect(secondOverlay.send.mock.calls).toHaveLength(0);
    expect(legacyOverlay.send.mock.calls).toHaveLength(0);
    expect(panel.send.mock.calls.map(([message]) => typeOfSerializedMessage(message))).toEqual(["overlay.changed"]);
  });

  it("coalesces ad-schedule refreshes and publishes a revision hint without a custom panel message", async () => {
    const panel = socketFor(validPrincipal());
    const overlay = overlaySocketFor({ v: 1, kind: "overlay", channelId: "kanal-a", tokenId: "token-1", expiresAt: null });
    const object = objectFor([panel, overlay]);
    const schedule = adSchedule("2026-09-24T19:00:00.000Z");
    let resolveFetch: ((result: { fetched: boolean; reason: string | null; detail: Record<string, string | number | boolean | null>; schedule: AdsSchedule }) => void) | undefined;
    mocks.getAdSchedule.mockImplementationOnce(() => new Promise((resolve) => { resolveFetch = resolve; }));

    const firstRefresh = object.refreshAdSchedule();
    const coalescedRefresh = object.refreshAdSchedule();
    await vi.waitFor(() => { expect(mocks.getAdSchedule).toHaveBeenCalledTimes(1); });
    resolveFetch?.({ fetched: true, reason: null, detail: {}, schedule });
    const [first, coalesced] = await Promise.all([firstRefresh, coalescedRefresh]);
    expect(first).toEqual(coalesced);
    expect(first.changed).toBe(true);
    expect(mocks.refreshAdPrewarningAlarm).toHaveBeenCalledTimes(1);
    expect(panel.send.mock.calls.map(([message]) => typeOfSerializedMessage(message))).toEqual(["panel.resources.changed"]);
    expect(JSON.parse(panel.send.mock.calls[0]?.[0] ?? "null")).toMatchObject({
      payload: { resources: ["module:ads:schedule"] },
    });
    expect(overlay.send.mock.calls).toHaveLength(0);

    mocks.getAdSchedule.mockResolvedValueOnce({ fetched: true, reason: null, detail: {}, schedule });
    const second = await object.refreshAdSchedule();
    expect(second.changed).toBe(false);
    expect(mocks.refreshAdPrewarningAlarm).toHaveBeenCalledTimes(2);
    expect(panel.send.mock.calls).toHaveLength(2);
    expect(JSON.parse(panel.send.mock.calls[1]?.[0] ?? "null")).toMatchObject({
      payload: { resources: ["module:ads:schedule"], revisions: { "module:ads:schedule": 2 } },
    });
    expect(overlay.send.mock.calls).toHaveLength(0);
  });

  it("emits an ads revision when an uncached schedule read is rate limited", async () => {
    const panel = socketFor(validPrincipal());
    const object = objectFor([panel]);
    mocks.getAdSchedule.mockResolvedValueOnce({
      fetched: false,
      reason: "rate_limited",
      detail: { retryAfter: 30 },
      schedule: null,
    });

    await expect(object.refreshAdSchedule()).resolves.toMatchObject({ cache: null, reason: "rate_limited" });

    expect(await object.getPanelResourceRevisions()).toEqual({ "module:ads:schedule": 1 });
    expect(panel.send.mock.calls.map(([message]) => typeOfSerializedMessage(message))).toContain("panel.resources.changed");
    expect(JSON.parse(panel.send.mock.calls.find(([message]) =>
      typeOfSerializedMessage(message) === "panel.resources.changed")?.[0] ?? "null")).toMatchObject({
      payload: { resources: ["module:ads:schedule"] },
    });
  });

  it("closes panel sockets whose current D1 membership no longer authorizes delivery", async () => {
    const panel = socketFor(validPrincipal());
    const database = {
      prepare: () => ({
        bind: () => ({ all: () => Promise.resolve({ results: [] }) }),
      }),
    } as unknown as D1Database;
    const object = objectFor([panel], database);
    const hint: RealtimeEnvelope<"panel.resources.changed"> = {
      version: 1,
      id: "revoked-member-hint",
      createdAt: "2026-10-10T00:00:00.000Z",
      channelId: "kanal-a",
      type: "panel.resources.changed",
      payload: { resources: ["channel.events"], revisions: { "channel.events": 1 } },
    };

    await object.publish([hint]);

    expect(panel.close.mock.calls).toEqual([[4003, "authorization revoked"]]);
    expect(panel.send.mock.calls).toHaveLength(0);
  });

  it("counts accepted chat messages in both stream states", async () => {
    const object = objectFor([]);

    await object.recordChatActivity();
    expect(await object.getChatActivityCount()).toBe(1);

    await object.recordChatActivity();
    await object.recordChatActivity();
    expect(await object.getChatActivityCount()).toBe(3);
  });

  it("stores only absolute aggregate counters and no per-window chatter identity", async () => {
    const object = objectFor([]);
    const window = {
      windowStart: "2026-09-27T12:00:00.000Z",
      receivedAt: "2026-09-27T12:01:00.000Z",
      emotes: 2,
      streamId: "stream-1",
    };
    vi.spyOn(object, "getModuleAlarmDeadline").mockResolvedValue(null);
    vi.spyOn(object, "scheduleModuleAlarm").mockResolvedValue();

    await object.recordChatActivity("viewer-1", true, window);
    await object.recordChatActivity("viewer-1", true, window);

    await expect(object.readStatisticsWindow(window.windowStart)).resolves.toMatchObject({ messages: 2, emotes: 4 });
    const sql = storageOf(object).sql.exec.mock.calls.map(([query]) => query).join("\n");
    expect(sql).toContain("CREATE TABLE IF NOT EXISTS active_chatters");
    expect(sql).toContain("CREATE TABLE IF NOT EXISTS statistics_chat_windows");
  });

  it("initializes rolling-chatter and statistics schemas independently", async () => {
    const rolling = objectFor([]);
    await rolling.recordChatActivity("viewer-1", true);
    const rollingSql = storageOf(rolling).sql.exec.mock.calls.map(([query]) => query).join("\n");
    expect(rollingSql).toContain("CREATE TABLE IF NOT EXISTS active_chatters");
    expect(rollingSql).not.toContain("CREATE TABLE IF NOT EXISTS statistics_chat_windows");

    const statistics = objectFor([]);
    vi.spyOn(statistics, "getModuleAlarmDeadline").mockResolvedValue(null);
    vi.spyOn(statistics, "scheduleModuleAlarm").mockResolvedValue();
    await statistics.recordChatActivity(null, false, {
      windowStart: "2026-09-27T12:00:00.000Z",
      receivedAt: "2026-09-27T12:01:00.000Z",
      emotes: 0,
      streamId: "stream-1",
    });
    const statisticsSql = storageOf(statistics).sql.exec.mock.calls.map(([query]) => query).join("\n");
    expect(statisticsSql).toContain("CREATE TABLE IF NOT EXISTS statistics_chat_windows");
    expect(statisticsSql).not.toContain("CREATE TABLE IF NOT EXISTS active_chatters");
  });

  it("merges an offline/online flap into one absolute window", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse("2026-09-27T12:04:00.000Z"));
    const object = objectFor([]);
    vi.spyOn(object, "getModuleAlarmDeadline").mockResolvedValue(null);
    vi.spyOn(object, "scheduleModuleAlarm").mockResolvedValue();
    const window = {
      windowStart: "2026-09-27T12:00:00.000Z",
      receivedAt: "2026-09-27T12:01:00.000Z",
      emotes: 1,
      streamId: "stream-1",
    };

    await object.recordChatActivity(null, false, window);
    await object.recordChatActivity(null, false, { ...window, receivedAt: "2026-09-27T12:03:30.000Z", emotes: 2, streamId: "stream-2" });
    await object.advanceStatisticsToBoundary(Date.parse("2026-09-27T12:05:00.000Z"), false, null);

    const rows = await object.listDirtyCompletedStatisticsWindows();
    expect(rows).toEqual([window.windowStart]);
    await expect(object.readStatisticsWindow(window.windowStart)).resolves.toMatchObject({
      messages: 2,
      emotes: 3,
    });
  });

  it("samples approximate distinct chatters at a window boundary and leaves an unsampled partial window null", async () => {
    vi.useFakeTimers();
    const windowStart = "2026-09-27T12:00:00.000Z";
    const boundary = "2026-09-27T12:05:00.000Z";
    const object = objectFor([]);
    vi.setSystemTime(Date.parse("2026-09-27T12:04:59.000Z"));
    await object.recordChatActivity("viewer-1", true);
    await object.recordChatActivity("viewer-1", true);
    await object.recordChatActivity("viewer-2", true);
    await object.advanceStatisticsToBoundary(Date.parse(boundary), true, "stream-1");

    await expect(object.readStatisticsWindow(windowStart)).resolves.toMatchObject({ activeChatters: 2 });

    const offline = objectFor([]);
    vi.spyOn(offline, "getModuleAlarmDeadline").mockResolvedValue(Date.parse(boundary));
    await offline.recordChatActivity(null, false, {
      windowStart,
      receivedAt: "2026-09-27T12:02:17.000Z",
      emotes: 0,
      streamId: "stream-1",
    });
    await offline.advanceStatisticsToBoundary(Date.parse(boundary), false, null);

    await expect(offline.readStatisticsWindow(windowStart)).resolves.toMatchObject({
      activeChatters: null,
    });
  });

  it("self-heals the window alarm when live statistics chat arrives without an online event", async () => {
    vi.useFakeTimers();
    const now = Date.parse("2026-09-27T12:01:00.000Z");
    vi.setSystemTime(now);
    const object = objectFor([]);
    const getDeadline = vi.spyOn(object, "getModuleAlarmDeadline").mockResolvedValue(null);
    const schedule = vi.spyOn(object, "scheduleModuleAlarm").mockResolvedValue();

    await object.recordChatActivity(null, false, {
      windowStart: "2026-09-27T12:00:00.000Z",
      receivedAt: new Date(now).toISOString(),
      emotes: 0,
      streamId: "stream-1",
    });

    expect(getDeadline).toHaveBeenCalledWith("statistics", "window");
    expect(schedule).toHaveBeenCalledWith("statistics", "window", "window", Date.parse("2026-09-27T12:05:00.000Z"));
  });

  it("prunes only after the 60-minute window horizon", async () => {
    const object = objectFor([]);
    const start = Date.parse("2026-09-27T12:00:00.000Z");
    vi.spyOn(object, "getModuleAlarmDeadline").mockResolvedValue(start + 300_000);
    await object.recordChatActivity(null, false, {
      windowStart: new Date(start).toISOString(),
      receivedAt: new Date(start + 137_000).toISOString(),
      emotes: 0,
      streamId: "stream-1",
    });
    const expiresAt = start + 300_000 + 60 * 60_000;

    await object.pruneExpiredStatisticsWindows(expiresAt);
    await expect(object.hasStatisticsWindows()).resolves.toBe(true);
    await object.pruneExpiredStatisticsWindows(expiresAt + 1);
    await expect(object.hasStatisticsWindows()).resolves.toBe(false);
  });

  it("stores active-chatter count identities only as HMACs", async () => {
    vi.useFakeTimers();
    const startedAt = "2026-09-27T12:00:00.000Z";
    vi.setSystemTime(Date.parse(startedAt));
    const statement = {
      bind: vi.fn(() => statement),
      first: vi.fn().mockResolvedValue({ state: "online", source: "eventsub", changed_at: startedAt,
        started_at: null, stream_id: null, checked_at: null }),
    };
    const object = objectFor([], { prepare: vi.fn(() => statement) } as unknown as D1Database);
    const storage = storageOf(object);

    await object.recordChatActivity("viewer-1", true);
    expect(await object.getActiveChatter("viewer-1")).toEqual({ firstSeenAt: startedAt, lastSeenAt: startedAt });
    vi.setSystemTime(Date.parse(startedAt) + 2_000);
    await object.recordChatActivity("viewer-1", true);
    await object.recordChatActivity("viewer-2", true);

    expect(await object.getActiveChatterCount(10_000)).toBe(2);
    expect(storage.sql.exec.mock.calls.some(([query]) =>
      typeof query === "string" && query.includes("active_chatters_last_seen_at_idx"),
    )).toBe(true);
    expect(await object.getActiveChatter("viewer-1")).toEqual({
      firstSeenAt: startedAt,
      lastSeenAt: "2026-09-27T12:00:02.000Z",
    });
    const chatterRows = storage.sql.exec("SELECT hmac FROM active_chatters").toArray() as Array<{ hmac: string }>;
    expect(chatterRows).toHaveLength(2);
    expect(JSON.stringify(chatterRows)).not.toContain("viewer-1");
    expect(JSON.stringify(chatterRows)).not.toContain("viewer-2");
    expect(storage.list).not.toHaveBeenCalledWith(expect.objectContaining({ prefix: "chatter:" }));
  });

  it("matches recent chatter logins and display names, survives stream clearing, and expires after 60 minutes", async () => {
    vi.useFakeTimers();
    const startedAt = Date.parse("2026-09-27T12:00:00.000Z");
    vi.setSystemTime(startedAt);
    const object = objectFor([]);

    await object.recordChatActivity("viewer-1", true);
    await object.recordRecentChatter({ userId: "viewer-1", login: "chatfreund", displayName: "Chatfreund" });
    await object.recordRecentChatter({ userId: "viewer-2", login: "zuschauer", displayName: "Beispiel Gast" });

    await expect(object.getRecentChatters("chat")).resolves.toEqual([{
      userId: "viewer-1", login: "chatfreund", displayName: "Chatfreund", profileImageUrl: null,
    }]);
    await expect(object.getRecentChatters("beispiel")).resolves.toEqual([{
      userId: "viewer-2", login: "zuschauer", displayName: "Beispiel Gast", profileImageUrl: null,
    }]);

    await object.clearActiveChatters();
    expect(await object.getActiveChatterCount(60_000)).toBe(0);
    await expect(object.getRecentChatters("chat")).resolves.toHaveLength(1);
    const activeRows = storageOf(object).sql.exec("SELECT hmac FROM active_chatters").toArray();
    expect(JSON.stringify(activeRows)).not.toContain("viewer-1");

    vi.setSystemTime(startedAt + 60 * 60 * 1_000);
    await object.alarm();
    await expect(object.getRecentChatters("chat")).resolves.toEqual([]);
    await expect(object.getRecentChatters("beispiel")).resolves.toEqual([]);
  });

  it("retains EventSub IDs for the full ten minute replay window at ten messages per second", async () => {
    vi.useFakeTimers();
    const base = Date.parse("2026-09-27T12:00:00.000Z");
    const object = objectFor([]);

    for (let index = 0; index < 6_000; index += 1) {
      await expect(object.claimEventSubMessage(`chat-message-${String(index)}`, base + index * 100)).resolves.toBe("claimed");
    }
    await expect(object.claimEventSubMessage("chat-message-0", base + 10 * 60_000)).resolves.toBe("duplicate");
    const retained = storageOf(object).sql.exec("SELECT message_id, received_at FROM eventsub_message_ids").toArray();
    expect(retained).toHaveLength(6_000);

    await object.claimEventSubMessage("after-replay", base + 11 * 60_000 + 1);
    const pruned = storageOf(object).sql.exec("SELECT message_id, received_at FROM eventsub_message_ids").toArray() as Array<{ message_id: string }>;
    expect(pruned.some(({ message_id }) => message_id === "chat-message-0")).toBe(false);
    expect(pruned).toHaveLength(6_000);
  });

  it("schedules the keyed sweep in the same transaction as its first chatter row", async () => {
    vi.useFakeTimers();
    const now = Date.parse("2026-09-27T12:00:00.000Z");
    vi.setSystemTime(now);
    const statement = { bind: vi.fn(() => statement), first: vi.fn().mockResolvedValue({ state: "online" }) };
    const object = objectFor([], { prepare: vi.fn(() => statement) } as unknown as D1Database);
    const storage = storageOf(object);
    const transaction = storage.transactionSync.bind(storage);
    const writeSnapshot = vi.fn();
    storage.transactionSync = <T>(closure: () => T): T => transaction(() => {
      const result = closure();
      const rows = storage.sql.exec("SELECT COUNT(*) AS count FROM active_chatters").one() as { count: number };
      const alarmTable = storage.values.get("channel:alarm_schedule") as Record<string, { deadline: number }> | undefined;
      if (rows.count > 0) writeSnapshot(rows.count, alarmTable?.["host:active_chatters_expiry"]?.deadline);
      return result;
    });

    await object.recordChatActivity("viewer-1", true);

    expect(writeSnapshot).toHaveBeenCalledWith(1, now + 60 * 60 * 1_000);
    expect(await storage.getAlarm()).toBe(now + 60 * 60 * 1_000);
  });

  it("removes expired rows and deletes the key when the table becomes empty", async () => {
    vi.useFakeTimers();
    const start = Date.parse("2026-09-27T12:00:00.000Z");
    vi.setSystemTime(start);
    const statement = { bind: vi.fn(() => statement), first: vi.fn().mockResolvedValue({ state: "online" }), all: vi.fn().mockResolvedValue({ results: [] }) };
    const object = objectFor([], { prepare: vi.fn(() => statement) } as unknown as D1Database);
    const storage = storageOf(object);
    await object.recordChatActivity("viewer-1", true);
    vi.setSystemTime(start + 30 * 60 * 1_000);
    await object.recordChatActivity("viewer-2", true);

    vi.setSystemTime(start + 60 * 60 * 1_000);
    await object.alarm();
    expect(await object.getActiveChatter("viewer-1")).toBeNull();
    expect(await object.getActiveChatter("viewer-2")).not.toBeNull();
    expect(await storage.sql.exec("SELECT COUNT(*) AS count FROM active_chatters").one()).toMatchObject({ count: 1 });
    expect(await storage.getAlarm()).toBe(start + 90 * 60 * 1_000);

    vi.setSystemTime(start + 90 * 60 * 1_000);
    await object.alarm();
    expect(await storage.sql.exec("SELECT COUNT(*) AS count FROM active_chatters").one()).toMatchObject({ count: 0 });
    expect(await storage.sql.exec("SELECT key_hex, created_at FROM active_chatter_key WHERE slot = 1").one()).toBeUndefined();
    expect((storage.values.get("channel:alarm_schedule") as Record<string, unknown> | undefined)?.["host:active_chatters_expiry"])
      .toBeUndefined();
  });

  it("rotates the per-channel key and clears old rows after 24 hours", async () => {
    vi.useFakeTimers();
    const start = Date.parse("2026-09-27T12:00:00.000Z");
    vi.setSystemTime(start);
    const statement = { bind: vi.fn(() => statement), first: vi.fn().mockResolvedValue({ state: "online" }) };
    const object = objectFor([], { prepare: vi.fn(() => statement) } as unknown as D1Database);
    const storage = storageOf(object);
    await object.recordChatActivity("viewer-old", true);
    const oldKey = storage.sql.exec("SELECT key_hex, created_at FROM active_chatter_key WHERE slot = 1").one() as { key_hex: string };

    vi.setSystemTime(start + 24 * 60 * 60 * 1_000);
    await object.recordChatActivity("viewer-new", true);

    const newKey = storage.sql.exec("SELECT key_hex, created_at FROM active_chatter_key WHERE slot = 1").one() as { key_hex: string };
    expect(newKey.key_hex).not.toBe(oldKey.key_hex);
    expect(await object.getActiveChatter("viewer-old")).toBeNull();
    expect(await object.getActiveChatter("viewer-new")).toEqual({
      firstSeenAt: new Date(start + 24 * 60 * 60 * 1_000).toISOString(),
      lastSeenAt: new Date(start + 24 * 60 * 60 * 1_000).toISOString(),
    });
  });

  it("retries a failed sweep idempotently", async () => {
    vi.useFakeTimers();
    const start = Date.parse("2026-09-27T12:00:00.000Z");
    vi.setSystemTime(start);
    const statement = { bind: vi.fn(() => statement), first: vi.fn().mockResolvedValue({ state: "online" }), all: vi.fn().mockResolvedValue({ results: [] }) };
    const object = objectFor([], { prepare: vi.fn(() => statement) } as unknown as D1Database);
    const storage = storageOf(object);
    await object.recordChatActivity("viewer-1", true);
    vi.setSystemTime(start + 60 * 60 * 1_000);
    storage.failNextChatterDelete();

    await object.alarm();
    expect(await object.getActiveChatter("viewer-1")).not.toBeNull();
    expect(await storage.sql.exec("SELECT COUNT(*) AS count FROM active_chatters").one()).toMatchObject({ count: 1 });
    const retryAt = await storage.getAlarm();
    expect(retryAt).toBeGreaterThan(start + 60 * 60 * 1_000);
    vi.setSystemTime(retryAt ?? start + 61 * 60 * 1_000);
    await object.alarm();
    await object.alarm();

    expect(await storage.sql.exec("SELECT COUNT(*) AS count FROM active_chatters").one()).toMatchObject({ count: 0 });
    expect(await storage.sql.exec("SELECT key_hex, created_at FROM active_chatter_key WHERE slot = 1").one()).toBeUndefined();
  });

  it("wipes every chatter row and the key on offline cleanup", async () => {
    vi.useFakeTimers();
    const start = Date.parse("2026-09-27T12:00:00.000Z");
    vi.setSystemTime(start);
    const statement = { bind: vi.fn(() => statement), first: vi.fn().mockResolvedValue({ state: "online" }) };
    const object = objectFor([], { prepare: vi.fn(() => statement) } as unknown as D1Database);
    const storage = storageOf(object);
    await object.recordChatActivity("viewer-1", true);
    await object.recordChatActivity("viewer-2", true);
    storage.values.set("chatter:stream", { key: [1, 2, 3], streamId: "legacy", expiresAt: start });

    await object.clearActiveChatters();

    expect(await storage.sql.exec("SELECT COUNT(*) AS count FROM active_chatters").one()).toMatchObject({ count: 0 });
    expect(await storage.sql.exec("SELECT key_hex, created_at FROM active_chatter_key WHERE slot = 1").one()).toBeUndefined();
    expect(storage.values.has("chatter:stream")).toBe(false);
    expect((storage.values.get("channel:alarm_schedule") as Record<string, unknown> | undefined)?.["host:active_chatters_expiry"])
      .toBeUndefined();
  });

  it("counts and clears a large chatter set with SQL operations", async () => {
    vi.useFakeTimers();
    const startedAt = "2026-09-27T12:00:00.000Z";
    vi.setSystemTime(Date.parse(startedAt));
    const statement = { bind: vi.fn(() => statement), first: vi.fn().mockResolvedValue({ state: "online" }) };
    const object = objectFor([], { prepare: vi.fn(() => statement) } as unknown as D1Database);
    const storage = storageOf(object);
    await object.recordChatActivity("viewer-initial", true);
    for (let index = 0; index < 9_999; index += 1) {
      storage.sql.exec(
        "INSERT INTO active_chatters (hmac, first_seen_at, last_seen_at) VALUES (?, ?, ?) ON CONFLICT(hmac) DO UPDATE SET last_seen_at = excluded.last_seen_at",
        `hmac-${String(index)}`,
        startedAt,
        startedAt,
      );
    }

    expect(await object.getActiveChatterCount(10_000)).toBe(10_000);
    storage.sql.exec.mockClear();
    await object.clearActiveChatters();

    expect(storage.sql.exec.mock.calls.filter(([query]) => query === "DELETE FROM active_chatters")).toHaveLength(1);
    expect(await storage.sql.exec("SELECT COUNT(*) AS count FROM active_chatters").one()).toMatchObject({ count: 0 });
  });

  it("does not write chatter records unless an enabled module requests them", async () => {
    const startedAt = "2026-09-27T12:00:00.000Z";
    const statement = {
      bind: vi.fn(() => statement),
      first: vi.fn().mockResolvedValue({
        state: "online",
        source: "eventsub",
        changed_at: startedAt,
        started_at: startedAt,
        stream_id: "stream-1",
        checked_at: null,
      }),
    };
    const object = objectFor([], { prepare: vi.fn(() => statement) } as unknown as D1Database);

    await object.recordChatActivity("viewer-1", false);

    expect([...storageOf(object).values.keys()].some((key) => key.startsWith("chatter:"))).toBe(false);
    expect(await object.getChatActivityCount()).toBe(1);
  });

  it("allows an in-flight chat after offline cleanup and expires it in the rolling window", async () => {
    vi.useFakeTimers();
    const startedAt = "2026-09-27T12:00:00.000Z";
    vi.setSystemTime(Date.parse(startedAt));
    const statement = {
      bind: vi.fn(() => statement),
      first: vi.fn().mockResolvedValue({ state: "offline", source: "eventsub", changed_at: startedAt,
        started_at: null, stream_id: null, checked_at: null }),
      all: vi.fn().mockResolvedValue({ results: [] }),
    };
    const object = objectFor([], { prepare: vi.fn(() => statement) } as unknown as D1Database);
    const storage = storageOf(object);
    await object.clearActiveChatters();
    await object.recordChatActivity("viewer-1", true);
    expect(await object.getActiveChatterCount(10_000)).toBe(1);
    expect(await object.getActiveChatter("viewer-1")).not.toBeNull();
    vi.setSystemTime(Date.parse(startedAt) + 60 * 60 * 1_000);
    await object.alarm();

    expect(await storage.sql.exec("SELECT COUNT(*) AS count FROM active_chatters").one()).toMatchObject({ count: 0 });
    expect(await storage.sql.exec("SELECT key_hex, created_at FROM active_chatter_key WHERE slot = 1").one()).toBeUndefined();
  });

  it("shares automated output claims and remembers recent bot messages per channel", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(20_000);
    const object = objectFor([]);

    expect(await object.claimAutomatedChatOutput()).toBe(true);
    expect(await object.claimAutomatedChatOutput()).toBe(false);
    await object.recordBotChatMessage("previous-bot", "The answer is 42.");
    expect(await object.isRecentBotChatMessage("previous-bot", "A different message")).toBe(true);
    // An ordinary viewer, identified by user id, is never treated as an echo
    // just because their text happens to match a recent bot reply.
    expect(await object.isRecentBotChatMessage("viewer", "The answer is 42.")).toBe(false);
    for (let index = 0; index < 21; index += 1) {
      await object.recordBotChatMessage("current-bot", `Current answer ${String(index)}.`);
    }
    expect(await object.isRecentBotChatMessage("previous-bot", "A different message")).toBe(true);
    expect(await object.isRecentBotChatMessage("viewer", "The answer is 42.")).toBe(false);

    vi.setSystemTime(20_000 + 10 * 60_000 + 1);
    expect(await object.isRecentBotChatMessage("previous-bot", "A different message")).toBe(false);
    expect(await object.isRecentBotChatMessage("viewer", "The answer is 42.")).toBe(false);
  });

  it("still guards an unverified sender by text, but never an identified viewer", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(20_000);
    const object = objectFor([]);

    await object.recordBotChatMessage("bot-1", "Thanks for the follow!");
    // No chatter id at all (e.g. a malformed or system message) still needs
    // the text guard, since it cannot be told apart from the bot itself.
    expect(await object.isRecentBotChatMessage(null, "Thanks for the follow!")).toBe(true);
    // A real, identified viewer asking the exact same short trigger phrase
    // must still get answered, not be treated as the bot echoing itself.
    expect(await object.isRecentBotChatMessage("viewer-1", "Thanks for the follow!")).toBe(false);
    // The bot's own (current) identity is still recognized regardless of text.
    expect(await object.isRecentBotChatMessage("bot-1", "Something else entirely")).toBe(true);
  });

  it("rejects stale module alarm revisions after a newer schedule or clear", async () => {
    const object = objectFor([]);
    const alarmKey = "module:timers:timer:timer-a";
    const alarmTableKey = "channel:alarm_schedule";

    await object.scheduleModuleAlarm("timers", "run", "timer:timer-a", 30_000, 3);
    await object.scheduleModuleAlarm("timers", "run", "timer:timer-a", 20_000, 2);
    expect(storageOf(object).values.get(alarmTableKey)).toMatchObject({
      [alarmKey]: { deadline: 30_000, ownerRevision: 3 },
    });

    await object.clearModuleAlarm("timers", "timer:timer-a", 4);
    await object.scheduleModuleAlarm("timers", "run", "timer:timer-a", 10_000, 3);
    expect(storageOf(object).values.get(alarmTableKey) ?? {}).not.toHaveProperty(alarmKey);
  });

  it("rejects timer alarm writes and clears from an older stream transition", async () => {
    const object = objectFor([]);
    const alarmKey = "module:timers:timer:timer-generation";
    const alarmTableKey = "channel:alarm_schedule";

    await object.scheduleModuleAlarm("timers", "run", "timer:timer-generation", 30_000, 1, 8);
    await object.scheduleModuleAlarm("timers", "run", "timer:timer-generation", 40_000, 1, 9);
    await object.scheduleModuleAlarm("timers", "run", "timer:timer-generation", 20_000, 1, 8);
    await object.clearModuleAlarm("timers", "timer:timer-generation", 1, 8);

    expect(storageOf(object).values.get(alarmTableKey)).toMatchObject({
      [alarmKey]: { deadline: 40_000, ownerRevision: 1, streamGeneration: 9 },
    });
  });

  it("keeps a newer statistics window alarm when an older offline transition clears", async () => {
    const object = objectFor([]);
    const alarmKey = "module:statistics:window";
    const alarmTableKey = "channel:alarm_schedule";

    await object.scheduleModuleAlarm("statistics", "window", "window", 30_000, undefined, 3);
    await object.clearModuleAlarm("statistics", "window", undefined, 2);

    expect(storageOf(object).values.get(alarmTableKey)).toMatchObject({
      [alarmKey]: { deadline: 30_000, streamGeneration: 3 },
    });
  });

  it("keeps a newer stream_start alarm when an old post-D1 clear arrives later", async () => {
    const object = objectFor([]);
    const alarmKey = "module:timers:timer:timer-stream-start-race";
    const alarmTableKey = "channel:alarm_schedule";
    const oldIdentity: ModuleAlarmIdentity = {
      timerId: "timer-stream-start-race",
      revision: 1,
      triggerType: "stream_start",
      state: null,
      streamId: "stream-old",
      generation: 8,
      deadline: 30_000,
    };
    const newIdentity: ModuleAlarmIdentity = {
      ...oldIdentity,
      streamId: "stream-new",
      generation: 10,
      deadline: 40_000,
    };

    await object.scheduleModuleAlarm("timers", "run", "timer:timer-stream-start-race",
      oldIdentity.deadline, oldIdentity.revision, oldIdentity.generation, oldIdentity, 1);
    await object.scheduleModuleAlarm("timers", "run", "timer:timer-stream-start-race",
      newIdentity.deadline, newIdentity.revision, newIdentity.generation, newIdentity, 3);
    await object.clearModuleAlarm("timers", "timer:timer-stream-start-race",
      oldIdentity.revision, null, oldIdentity, 2);

    expect(storageOf(object).values.get(alarmTableKey)).toMatchObject({
      [alarmKey]: { deadline: newIdentity.deadline, identity: newIdentity, planSequence: 3 },
    });
  });

  it("retains a clear sequence after deleting an alarm so a delayed set cannot restore it", async () => {
    const object = objectFor([]);
    const alarmKey = "module:timers:timer:timer-clear-fence";
    const alarmTableKey = "channel:alarm_schedule";
    const identity: ModuleAlarmIdentity = {
      timerId: "timer-clear-fence",
      revision: 2,
      triggerType: "time_of_day",
      state: null,
      streamId: null,
      generation: null,
      deadline: 30_000,
    };

    await object.scheduleModuleAlarm("timers", "run", "timer:timer-clear-fence",
      identity.deadline, identity.revision, null, identity, 4);
    await object.clearModuleAlarm("timers", "timer:timer-clear-fence",
      identity.revision, null, identity, 5);
    await object.scheduleModuleAlarm("timers", "run", "timer:timer-clear-fence",
      identity.deadline, identity.revision, null, identity, 4);

    expect(storageOf(object).values.get(alarmTableKey) ?? {}).not.toHaveProperty(alarmKey);
  });

  it("rejects identity-less timer writes and clears after a complete plan has been stored", async () => {
    const object = objectFor([]);
    const alarmKey = "module:timers:timer:timer-legacy-fence";
    const alarmTableKey = "channel:alarm_schedule";
    const identity: ModuleAlarmIdentity = {
      timerId: "timer-legacy-fence",
      revision: 4,
      triggerType: "stream_start",
      state: null,
      streamId: "stream-new",
      generation: 10,
      deadline: 40_000,
    };

    await object.scheduleModuleAlarm("timers", "run", "timer:timer-legacy-fence",
      identity.deadline, identity.revision, identity.generation, identity, 6);
    await object.clearModuleAlarm("timers", "timer:timer-legacy-fence", identity.revision, null);
    await object.scheduleModuleAlarm("timers", "run", "timer:timer-legacy-fence",
      30_000, identity.revision, 8);

    expect(storageOf(object).values.get(alarmTableKey)).toMatchObject({
      [alarmKey]: { deadline: identity.deadline, identity, planSequence: 6 },
    });
  });

  it("accepts stream-independent timer alarms without weakening newer generation guards", async () => {
    const object = objectFor([]);
    const alarmKey = "module:timers:timer:timer-independent";
    const alarmTableKey = "channel:alarm_schedule";

    await object.scheduleModuleAlarm("timers", "run", "timer:timer-independent", 30_000, 1, 9);
    await object.scheduleModuleAlarm("timers", "run", "timer:timer-independent", 40_000, 2, null);
    await object.scheduleModuleAlarm("timers", "run", "timer:timer-independent", 20_000, 2, 8);

    const alarms = storageOf(object).values.get(alarmTableKey) as Record<string, Record<string, unknown>>;
    expect(alarms[alarmKey]).toEqual({
      deadline: 40_000,
      handler: "module:timers:run",
      revision: 2,
      ownerRevision: 2,
    });
  });

  it("preserves an online ensure that arrives while a claimed poll decides to stop", async () => {
    vi.useFakeTimers();
    const now = Date.parse("2026-10-05T12:00:00.000Z");
    const nowIso = new Date(now).toISOString();
    vi.setSystemTime(now);
    const database = (env as unknown as { DB: D1Database }).DB;
    const channelId = `belabox-claimed-poll-${crypto.randomUUID()}`;
    await database.prepare(
      `CREATE TABLE IF NOT EXISTS channels (
        channel_id TEXT PRIMARY KEY, login TEXT NOT NULL, display_name TEXT NOT NULL,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      )`,
    ).run();
    await database.prepare(
      `CREATE TABLE IF NOT EXISTS channel_modules (
        channel_id TEXT NOT NULL, module_id TEXT NOT NULL, enabled INTEGER NOT NULL, settings TEXT NOT NULL,
        revision INTEGER NOT NULL DEFAULT 1,
        PRIMARY KEY (channel_id, module_id)
      )`,
    ).run();
    await database.prepare(
      `CREATE TABLE IF NOT EXISTS channel_stream_state (
        channel_id TEXT PRIMARY KEY, state TEXT NOT NULL, changed_at TEXT NOT NULL,
        source TEXT NOT NULL, started_at TEXT, stream_id TEXT, checked_at TEXT
      )`,
    ).run();
    await database.prepare(
      `CREATE TABLE IF NOT EXISTS module_secrets (
        channel_id TEXT NOT NULL, module_id TEXT NOT NULL, name TEXT NOT NULL, ciphertext TEXT NOT NULL,
        key_id TEXT NOT NULL, revision INTEGER NOT NULL, updated_at TEXT NOT NULL, updated_by TEXT NOT NULL,
        PRIMARY KEY (channel_id, module_id, name)
      )`,
    ).run();
    await database.prepare(
      `CREATE TABLE IF NOT EXISTS panel_resource_revisions (
        channel_id TEXT NOT NULL, resource TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1,
        PRIMARY KEY (channel_id, resource)
      )`,
    ).run();
    await database.prepare(
      `CREATE TABLE IF NOT EXISTS panel_resource_dependencies (
        source_table TEXT NOT NULL, resource TEXT NOT NULL, PRIMARY KEY (source_table, resource)
      )`,
    ).run();
    await database.prepare(
      `CREATE TABLE IF NOT EXISTS belabox_status (
        channel_id TEXT PRIMARY KEY, sampled_at TEXT, sample_json TEXT, error_code TEXT,
        polling INTEGER NOT NULL DEFAULT 0, stream_id TEXT, belabox_stream_id TEXT,
        fetch_phase_json TEXT NOT NULL DEFAULT '{}', recent_json TEXT NOT NULL DEFAULT '[]',
        history_sample_json TEXT, history_module_revision INTEGER,
        alert_json TEXT NOT NULL DEFAULT '{}',
        stream_session_key TEXT,
        revision INTEGER NOT NULL DEFAULT 1
      )`,
    ).run();
    await database.prepare(
      `CREATE TABLE IF NOT EXISTS belabox_minutes (
        channel_id TEXT NOT NULL, minute_at TEXT NOT NULL, stream_id TEXT NOT NULL, samples INTEGER NOT NULL,
        connected_samples INTEGER NOT NULL, bitrate_min REAL NOT NULL, bitrate_max REAL NOT NULL,
        bitrate_sum REAL NOT NULL, rtt_max REAL NOT NULL, rtt_sum REAL NOT NULL, dropped_delta REAL NOT NULL,
        rolled_up_at TEXT,
        PRIMARY KEY (channel_id, minute_at, stream_id)
      )`,
    ).run();
    await database.prepare(
      `CREATE TABLE IF NOT EXISTS belabox_streams (
        channel_id TEXT NOT NULL, stream_id TEXT NOT NULL, started_at TEXT NOT NULL, ended_at TEXT,
        samples INTEGER NOT NULL, bitrate_avg REAL NOT NULL, bitrate_p10 REAL, low_seconds REAL NOT NULL,
        disconnected_seconds REAL NOT NULL, disconnect_count INTEGER NOT NULL, dropped_total REAL NOT NULL,
        PRIMARY KEY (channel_id, stream_id)
      )`,
    ).run();
    await database.prepare(
      `INSERT INTO channels (channel_id, login, display_name, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?)`,
    ).bind(channelId, channelId, channelId, nowIso, nowIso).run();
    await database.prepare(
      "INSERT INTO channel_modules (channel_id, module_id, enabled, settings) VALUES (?, 'belabox', 1, ?)",
    ).bind(channelId, JSON.stringify(BELABOX_DEFAULT_SETTINGS)).run();
    await database.prepare(
      `INSERT INTO channel_stream_state (channel_id, state, changed_at, source, started_at, stream_id)
       VALUES (?, 'offline', ?, 'eventsub', NULL, NULL)`,
    ).bind(channelId, nowIso).run();
    await database.prepare(
      `INSERT INTO belabox_status
        (channel_id, polling, stream_id, belabox_stream_id, fetch_phase_json, recent_json, revision)
       VALUES (?, 1, 'old-stream', 'old-stream', '{}', '[]', 1)`,
    ).bind(channelId).run();
    await database.prepare(
      `INSERT INTO module_secrets
        (channel_id, module_id, name, ciphertext, key_id, revision, updated_at, updated_by)
       VALUES (?, 'belabox', ?, 'belabox-secret-version', 'test', 1, ?, 'tester')`,
    ).bind(channelId, BELABOX_STATS_URL_SECRET, nowIso).run();

    let releaseStreamRead!: () => void;
    let streamReadStarted!: () => void;
    let observedStreamRow: unknown;
    let holdStreamRead = true;
    const streamReadBlocked = new Promise<void>((resolve) => { releaseStreamRead = resolve; });
    const streamReadStartedPromise = new Promise<void>((resolve) => { streamReadStarted = resolve; });
    const databaseBinding = {
      prepare: (sql: string) => {
        const statement = database.prepare(sql);
        if (!sql.includes("SELECT state, changed_at, started_at, stream_id") || !sql.includes("FROM channel_stream_state")) return statement;
        return {
          bind: (...values: unknown[]) => {
            const bound = statement.bind(...values);
            return {
              first: async <Value>() => {
                const row = await bound.first<Value>();
                if (holdStreamRead) {
                  holdStreamRead = false;
                  observedStreamRow = row;
                  streamReadStarted();
                  await streamReadBlocked;
                }
                return row;
              },
              run: () => bound.run(),
            };
          },
        } as unknown as D1PreparedStatement;
      },
      batch: database.batch.bind(database),
    } as unknown as D1Database;
    const object = objectFor([], databaseBinding, new Map(), channelId);
    const pollRegistration = belaboxModule.alarms?.find(({ key }) => key === "poll");
    if (pollRegistration === undefined) throw new Error("BELABOX poll alarm registration missing.");
    const pollAlarmHandler = vi.spyOn(pollRegistration, "handle");
    await object.scheduleModuleAlarm("belabox", "poll", "poll", now);

    const alarmErrors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const stoppingRun = object.alarm();
    await streamReadStartedPromise;
    await database.prepare(
      `UPDATE channel_stream_state
          SET state = 'online', changed_at = ?, source = 'eventsub', started_at = ?, stream_id = ?
        WHERE channel_id = ?`,
    ).bind(nowIso, nowIso, "stream-321", channelId).run();
    const handleEvent = belaboxModule.handleEvent;
    if (handleEvent === undefined) throw new Error("BELABOX event handler missing.");
    await handleEvent({
      channelId,
      subscriptionType: "stream.online",
      triggerId: "online-during-stop",
      payload: { id: "stream-321" },
      settings: BELABOX_DEFAULT_SETTINGS,
      receivedAt: nowIso,
      actor: null,
      chatStatus: null,
    }, {
      DB: databaseBinding,
      streamStateTransitionAccepted: true,
      streamState: () => Promise.resolve("online"),
      getAlarmDeadline: (key: string) => object.getModuleAlarmDeadline("belabox", key),
      scheduleAlarm: (handlerKey: string, alarmKey: string, deadline: number, ownerRevision?: number) =>
        object.scheduleModuleAlarm("belabox", handlerKey, alarmKey, deadline, ownerRevision),
      clearAlarm: (key: string, ownerRevision?: number) => object.clearModuleAlarm("belabox", key, ownerRevision),
    } as unknown as ModuleExecutionContext);
    releaseStreamRead();
    await stoppingRun;

    expect(pollAlarmHandler).toHaveBeenCalledOnce();
    expect(pollAlarmHandler.mock.calls[0]?.[1]).toBe("poll");
    expect(observedStreamRow).toMatchObject({ state: "offline" });
    expect(alarmErrors).not.toHaveBeenCalled();
    expect(storageOf(object).values.get("channel:alarm_schedule")).toMatchObject({
      "module:belabox:poll": { deadline: now, handler: "module:belabox:poll" },
    });
    expect(storageOf(object).values.get("channel:alarm_schedule")).not.toHaveProperty("module:belabox:poll.nextAttemptAt");
    expect(await getBelaboxStatus(databaseBinding, channelId)).toMatchObject({
      polling: true,
      streamId: "old-stream",
    });

    const fetcher = vi.fn<typeof fetch>(() => Promise.resolve(jsonResponse({
      publishers: {
        "relay-key": {
          connected: true,
          bitrate: 3_200,
          rtt: 41,
          latency: 115,
          network: 2,
          dropped_pkts: 7,
        },
      },
    })));
    vi.stubGlobal("fetch", fetcher);
    await object.alarm();

    expect(alarmErrors).not.toHaveBeenCalled();
    expect(pollAlarmHandler).toHaveBeenCalledTimes(2);
    expect(fetcher).toHaveBeenCalledOnce();
    expect(await getBelaboxStatus(databaseBinding, channelId)).toMatchObject({
      polling: true,
      streamId: "stream-321",
    });
    expect(fetcher).toHaveBeenCalledOnce();
    expect(storageOf(object).values.get("channel:alarm_schedule")).toMatchObject({
      "module:belabox:poll": { deadline: now + 15_000 },
    });
  });

  it("suppresses a recovered module timeout after the module is disabled", async () => {
    const statement = {
      bind: vi.fn(() => statement),
      first: vi.fn(() => Promise.resolve({ enabled: 0 })),
    };
    const prepare = vi.fn(() => statement);
    const database = { prepare } as unknown as D1Database;
    const object = objectFor([], database);
    const registration = votekickModule.alarms?.find((alarm) => alarm.key === "close");
    if (registration === undefined) throw new Error("Votekick close alarm registration is missing.");
    const moduleAlarmContext = (object as unknown as {
      moduleAlarmContext: (
        moduleId: string,
        alarm: ModuleAlarmDefinition,
        fetchBudget: ModuleExternalFetchBudget,
      ) => ModuleAlarmContext;
    }).moduleAlarmContext("votekick", registration, {} as ModuleExternalFetchBudget);
    mocks.getAppAccessToken.mockClear();
    mocks.helixRequest.mockClear();

    await expect(moduleAlarmContext.executeTimeout({
      kind: "timeout",
      userId: "target-user",
      durationSeconds: 120,
      reason: "Votekick passed",
    })).resolves.toBe("suppressed");

    expect(prepare).toHaveBeenCalledWith(
      "SELECT enabled FROM channel_modules WHERE channel_id = ? AND module_id = ?",
    );
    expect(mocks.getAppAccessToken).not.toHaveBeenCalled();
    expect(mocks.helixRequest).not.toHaveBeenCalled();
  });

  it("keeps a manual chat vote close ahead of a late initial deadline", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    const object = objectFor([]);
    const alarmKey = "module:chat_voting:poll-a";

    await object.scheduleModuleAlarm("chat_voting", "close", "poll-a", 14_410_000, 0);
    await object.scheduleModuleAlarm("chat_voting", "close", "poll-a", 10_000, 1);
    await object.scheduleModuleAlarm("chat_voting", "close", "poll-a", 14_410_000, 0);
    await Promise.all([
      object.scheduleModuleAlarm("chat_voting", "close", "poll-a", 10_000, 1),
      object.scheduleModuleAlarm("chat_voting", "close", "poll-a", 10_000, 1),
    ]);

    expect(storageOf(object).values.get("channel:alarm_schedule")).toMatchObject({
      [alarmKey]: { deadline: 10_000, ownerRevision: 1 },
    });
    expect(Object.keys(storageOf(object).values.get("channel:alarm_schedule") as Record<string, unknown>)
      .filter((key) => key === alarmKey)).toHaveLength(1);
  });

  it("stores the vote close and start announcement under distinct module alarm keys", async () => {
    const object = objectFor([]);
    const pollId = "poll-a";

    await object.scheduleModuleAlarm("chat_voting", "close", pollId, 14_410_000, 0);
    await object.scheduleModuleAlarm(
      "chat_voting",
      "announce_start",
      chatVotingStartAnnouncementAlarmKey(pollId),
      10_000,
      0,
    );

    const alarmTable = storageOf(object).values.get("channel:alarm_schedule") as Record<string, { deadline: number; handler: string }>;
    expect(alarmTable).toMatchObject({
      "module:chat_voting:poll-a": { deadline: 14_410_000, handler: "module:chat_voting:close" },
      "module:chat_voting:start:poll-a": { deadline: 10_000, handler: "module:chat_voting:announce_start" },
    });
  });

  it("allows only one open ballot per channel across modules", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    const object = objectFor([]);

    await expect(object.openBallot("chat_voting", "poll-a", 3, 20_000)).resolves.toEqual({ status: "opened" });
    expect(await object.getPanelResourceRevisions()).toMatchObject({ "module:chat_voting:panel": 1 });
    await expect(object.openBallot("votekick", "kick-a", 2, 20_000)).resolves.toEqual({
      status: "busy",
      moduleId: "chat_voting",
    });
    expect(await object.getPanelResourceRevisions()).toMatchObject({ "module:chat_voting:panel": 1 });
  });

  it("reports whether a shared ballot is open without requiring its module id", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    const object = objectFor([]);

    await expect(object.hasOpenBallot()).resolves.toBe(false);
    await object.openBallot("votekick", "kick-a", 2, 20_000);
    await expect(object.hasOpenBallot()).resolves.toBe(true);
    await object.closeBallot("votekick", "kick-a");
    await expect(object.hasOpenBallot()).resolves.toBe(false);
  });

  it.each([
    ["chat_voting", "expired-poll"],
    ["votekick", "expired-kick"],
  ])("reads an expired %s ballot snapshot and availability without committing changes", async (moduleId, ballotId) => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    const panel = socketFor(validPrincipal());
    const object = objectFor([panel]);
    await object.openBallot(moduleId, ballotId, 2, 20_000);
    await object.castBallot(moduleId, ballotId, "viewer-1", 1);

    const storage = storageOf(object);
    const key = `ballot:${moduleId}:${ballotId}`;
    const ballotBefore = structuredClone(storage.values.get(key));
    const activeBefore = structuredClone(storage.values.get("ballot:active"));
    const revisionsBefore = await object.getPanelResourceRevisions();
    panel.send.mockClear();
    vi.setSystemTime(20_000);

    const [snapshot, available] = await Promise.all([
      object.readBallotSnapshot(moduleId, ballotId),
      object.hasOpenBallotSnapshot(),
    ]);

    expect(snapshot).toEqual({ counts: [1, 0], revision: 1, outcome: "expired" });
    expect(available).toBe(false);
    expect(storage.values.get(key)).toEqual(ballotBefore);
    expect(storage.values.get("ballot:active")).toEqual(activeBefore);
    expect(await object.getPanelResourceRevisions()).toEqual(revisionsBefore);
    expect(panel.send.mock.calls).toEqual([]);
  });

  it("preserves an active ballot alarm when another open uses the same id or invalid arguments", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    const object = objectFor([]);
    await object.openBallot("chat_voting", "poll-a", 3, 20_000);
    const storage = storageOf(object);
    const alarmKey = "host:ballot_expiry:chat_voting:poll-a";
    const originalEntry = structuredClone(
      (storage.values.get("channel:alarm_schedule") as Record<string, unknown>)[alarmKey],
    );
    storage.setAlarm.mockClear();
    storage.deleteAlarm.mockClear();

    await expect(object.openBallot("chat_voting", "poll-a", 3, 30_000)).resolves.toEqual({
      status: "busy",
      moduleId: "chat_voting",
    });
    await expect(object.openBallot("chat_voting", "poll-a", -1, 30_000)).rejects.toThrow(RangeError);

    expect((storage.values.get("channel:alarm_schedule") as Record<string, unknown>)[alarmKey]).toEqual(originalEntry);
    expect(storage.setAlarm).not.toHaveBeenCalled();
    expect(storage.deleteAlarm).not.toHaveBeenCalled();
  });

  it("preserves an active ballot alarm when a same-id open is interrupted", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    const object = objectFor([]);
    await object.openBallot("chat_voting", "poll-a", 3, 20_000);
    const storage = storageOf(object);
    const alarmKey = "host:ballot_expiry:chat_voting:poll-a";
    const originalEntry = structuredClone(
      (storage.values.get("channel:alarm_schedule") as Record<string, unknown>)[alarmKey],
    );
    storage.setAlarm.mockClear();
    storage.deleteAlarm.mockClear();
    storage.transaction.mockRejectedValueOnce(new Error("storage interrupted"));

    await expect(object.openBallot("chat_voting", "poll-a", 3, 30_000)).rejects.toThrow("storage interrupted");

    expect((storage.values.get("channel:alarm_schedule") as Record<string, unknown>)[alarmKey]).toEqual(originalEntry);
    expect(await object.getPanelResourceRevisions()).toMatchObject({ "module:chat_voting:panel": 1 });
    expect(storage.setAlarm).not.toHaveBeenCalled();
    expect(storage.deleteAlarm).not.toHaveBeenCalled();
  });

  it("isolates ballot reads and closes between modules", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    const object = objectFor([]);
    await object.openBallot("module_a", "poll-a", 2, 20_000);
    await object.castBallot("module_a", "poll-a", "viewer-1", 1);

    await expect(object.readBallot("module_b", "poll-a")).resolves.toBeNull();
    await expect(object.closeBallot("module_b", "poll-a")).resolves.toBeNull();
    await expect(object.readBallot("module_a", "poll-a")).resolves.toEqual({ counts: [1, 0], revision: 1 });
  });

  it("moves a changed vote between options and advances revisions monotonically", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    const object = objectFor([]);
    await object.openBallot("chat_voting", "poll-a", 3, 20_000);

    await expect(object.castBallot("chat_voting", "poll-a", "viewer-1", 1)).resolves.toEqual({
      status: "counted",
      counts: [1, 0, 0],
      revision: 1,
    });
    await expect(object.castBallot("chat_voting", "poll-a", "viewer-1", 3)).resolves.toEqual({
      status: "changed",
      counts: [0, 0, 1],
      revision: 2,
    });
    await expect(object.castBallot("chat_voting", "poll-a", "viewer-1", 3)).resolves.toEqual({
      status: "unchanged",
      counts: [0, 0, 1],
      revision: 2,
    });
    await expect(object.castBallot("chat_voting", "other-poll", "viewer-2", 1)).resolves.toEqual({
      status: "not_open",
      counts: [],
      revision: 0,
    });
    expect(await object.getPanelResourceRevisions()).toMatchObject({ "module:chat_voting:panel": 3 });
  });

  it("stores only hashed term voters, applies blocked filters, and approves terms for one ballot", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    const object = objectFor([], databaseWithTermApprovals("text-poll", ["beta"]));
    await object.openBallot("chat_voting", "text-poll", 0, 20_000, undefined, { blockedTerms: ["blocked"] });

    await expect(object.castBallotTerm("chat_voting", "text-poll", "fictional-viewer", "alpha")).resolves.toMatchObject({
      status: "counted",
      terms: [{ term: "alpha", count: 1, approved: false }],
      termFilterReady: true,
    });
    await expect(object.castBallotTerm("chat_voting", "text-poll", "fictional-viewer", "beta")).resolves.toMatchObject({
      status: "changed",
      terms: [{ term: "beta", count: 1, approved: false }],
    });
    await expect(object.castBallotTerm("chat_voting", "text-poll", "another-viewer", "blocked")).resolves.toMatchObject({
      status: "blocked",
      terms: [{ term: "beta", count: 1, approved: false }],
    });

    await object.setBlockedTerms("chat_voting", "text-poll", ["blocked"]);
    const approval = await object.approveTerm("chat_voting", "text-poll", "beta");
    expect(approval).toMatchObject({
      status: "approved",
      snapshot: { terms: [{ term: "beta", count: 1, approved: true }], termFilterReady: true },
    });
    const voterKeys = [...storageOf(object).values.keys()].filter((key) => key.startsWith("ballot:chat_voting:text-poll:v:"));
    expect(voterKeys).toHaveLength(1);
    expect(voterKeys[0]).not.toContain("fictional-viewer");
    expect(storageOf(object).values.get(voterKeys[0] ?? "")).toBe("beta");
  });

  it("blocks phrases and wildcard variations before counting or approval", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    const object = objectFor([], databaseWithTermApprovals("blocked-pattern-poll", ["bad phrase"]));
    await object.openBallot("chat_voting", "blocked-pattern-poll", 0, 20_000, undefined, {
      blockedTerms: ["bad phrase", "shoot*", "*hound", "*middle*"],
    });

    for (const [term, message] of [
      ["fine", "a bad, phrase in context"],
      ["shooting", "shooting"],
      ["bloodhound", "bloodhound"],
      ["middlepiece", "middlepiece"],
    ] as const) {
      await expect(object.castBallotTerm("chat_voting", "blocked-pattern-poll", `blocked-${term}`, term, message))
        .resolves.toMatchObject({ status: "blocked", terms: [] });
    }
    await expect(object.approveTerm("chat_voting", "blocked-pattern-poll", "bad phrase"))
      .resolves.toMatchObject({ status: "blocked" });

    await expect(object.castBallotTerm("chat_voting", "blocked-pattern-poll", "fictional-viewer", "clean", "clean words"))
      .resolves.toMatchObject({ status: "counted", terms: [{ term: "clean", count: 1, approved: false }] });
    await expect(object.setBlockedTerms("chat_voting", "blocked-pattern-poll", ["cl*"]))
      .resolves.toMatchObject({ terms: [], revision: 2 });
  });

  it("uses stable term keys when changing votes and keeps approvals after counts reach zero", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    const object = objectFor([], databaseWithTermApprovals("stable-term-poll", ["beta"]));
    await object.openBallot("chat_voting", "stable-term-poll", 0, 20_000, undefined, { blockedTerms: [] });

    await object.castBallotTerm("chat_voting", "stable-term-poll", "viewer-alpha", "alpha");
    await object.castBallotTerm("chat_voting", "stable-term-poll", "viewer-beta", "beta");
    await object.castBallotTerm("chat_voting", "stable-term-poll", "viewer-gamma", "gamma");
    await expect(object.castBallotTerm("chat_voting", "stable-term-poll", "viewer-alpha", "beta"))
      .resolves.toMatchObject({ terms: [
        { term: "beta", count: 2, approved: false },
        { term: "gamma", count: 1, approved: false },
      ] });

    await object.approveTerm("chat_voting", "stable-term-poll", "beta");
    await object.castBallotTerm("chat_voting", "stable-term-poll", "viewer-alpha", "gamma");
    await object.castBallotTerm("chat_voting", "stable-term-poll", "viewer-beta", "gamma");
    await expect(object.readBallot("chat_voting", "stable-term-poll"))
      .resolves.toMatchObject({ terms: [{ term: "gamma", count: 3, approved: false }] });

    const recountedBeta = await object.castBallotTerm("chat_voting", "stable-term-poll", "viewer-new", "beta");
    expect(recountedBeta.terms?.find(({ term }) => term === "beta")).toEqual({ term: "beta", count: 1, approved: true });
    expect(recountedBeta.terms?.find(({ term }) => term === "gamma")).toEqual({ term: "gamma", count: 3, approved: false });
  });

  it("does not apply a Durable Object approval without the D1 record for that poll", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    const object = objectFor([], databaseWithTermApprovals("unapproved-poll", []));
    await object.openBallot("chat_voting", "unapproved-poll", 0, 20_000, undefined, { blockedTerms: [] });
    await object.castBallotTerm("chat_voting", "unapproved-poll", "viewer-alpha", "alpha");

    await expect(object.approveTerm("chat_voting", "unapproved-poll", "alpha"))
      .resolves.toMatchObject({ status: "not_open" });
    await expect(object.readBallot("chat_voting", "unapproved-poll"))
      .resolves.toMatchObject({ terms: [{ term: "alpha", count: 1, approved: false }] });
  });

  it("deletes voter records when a refreshed filter removes their term", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    const object = objectFor([]);
    await object.openBallot("chat_voting", "filtered-voters-poll", 0, 20_000, undefined, { blockedTerms: [] });
    await object.castBallotTerm("chat_voting", "filtered-voters-poll", "viewer-alpha", "alpha");

    await expect(object.setBlockedTerms("chat_voting", "filtered-voters-poll", ["alpha"]))
      .resolves.toMatchObject({ terms: [] });
    await object.setBlockedTerms("chat_voting", "filtered-voters-poll", []);
    await object.castBallotTerm("chat_voting", "filtered-voters-poll", "viewer-beta", "alpha");

    await expect(object.castBallotTerm("chat_voting", "filtered-voters-poll", "viewer-alpha", "alpha"))
      .resolves.toMatchObject({ status: "counted", terms: [{ term: "alpha", count: 2, approved: false }] });
    await expect(object.castBallotTerm("chat_voting", "filtered-voters-poll", "viewer-alpha", "beta"))
      .resolves.toMatchObject({ status: "changed", terms: [
        { term: "alpha", count: 1, approved: false },
        { term: "beta", count: 1, approved: false },
      ] });
  });

  it("carries approvals forward from running ballots created before approval history was stored separately", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    const object = objectFor([]);
    await object.openBallot("chat_voting", "legacy-approval-poll", 0, 20_000, undefined, { blockedTerms: [] });
    await object.castBallotTerm("chat_voting", "legacy-approval-poll", "viewer-alpha", "alpha");
    const key = "ballot:chat_voting:legacy-approval-poll";
    const stored = storageOf(object).values.get(key) as { termCounts: { term: string; count: number; approved: boolean }[] };
    storageOf(object).values.set(key, {
      ...stored,
      termCounts: [{ term: "alpha", count: 1, approved: true }],
      approvedTerms: undefined,
    });

    await object.castBallotTerm("chat_voting", "legacy-approval-poll", "viewer-alpha", "beta");
    const recountedAlpha = await object.castBallotTerm("chat_voting", "legacy-approval-poll", "viewer-new", "alpha");
    expect(recountedAlpha.terms?.find(({ term }) => term === "alpha")).toEqual({ term: "alpha", count: 1, approved: true });
  });

  it("bounds distinct text terms, counts overflow, and deletes hashed voters on close", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    const object = objectFor([]);
    await object.openBallot("chat_voting", "bounded-poll", 0, 20_000, undefined, { blockedTerms: [] });
    for (let index = 0; index < 200; index += 1) {
      const result = await object.castBallotTerm("chat_voting", "bounded-poll", `viewer-${String(index)}`, `term-${String(index)}`);
      expect(result.status).toBe("counted");
    }

    const overflow = await object.castBallotTerm("chat_voting", "bounded-poll", "viewer-overflow", "overflow-term");
    expect(overflow.status).toBe("overflow");
    expect(overflow.terms?.find(({ term }) => term === "term-0")).toEqual({ term: "term-0", count: 1, approved: false });
    expect(overflow.more).toBe(1);
    expect(overflow.terms).toHaveLength(200);
    const closed = await object.closeBallot("chat_voting", "bounded-poll");
    expect(closed?.terms).toHaveLength(200);
    expect(closed?.more).toBe(1);
    expect(closed?.termFilterReady).toBe(true);
    expect([...storageOf(object).values.keys()].filter((key) => key.startsWith("ballot:chat_voting:bounded-poll:v:"))).toEqual([]);
  });

  it("deletes voter entries and the per-ballot key when the ballot closes", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    const object = objectFor([]);
    await object.openBallot("chat_voting", "poll-a", 2, 20_000);
    await object.castBallot("chat_voting", "poll-a", "viewer-1", 1);
    await object.castBallot("chat_voting", "poll-a", "viewer-2", 2);
    const values = storageOf(object).values;
    for (let index = 0; index < 260; index += 1) {
      values.set(`ballot:chat_voting:poll-a:v:seed-${String(index).padStart(3, "0")}`, index % 2 + 1);
    }

    await expect(object.closeBallot("chat_voting", "poll-a")).resolves.toEqual({ counts: [1, 1], revision: 2 });
    expect([...storageOf(object).values.keys()].filter((key) => key.startsWith("ballot:"))).toEqual([
      "ballot:closed:chat_voting:poll-a",
    ]);
    expect(storageOf(object).values.get("channel:alarm_schedule")).toBeUndefined();
    await expect(object.readBallot("chat_voting", "poll-a")).resolves.toBeNull();
  });

  it("finalizes atomically, replays the same outcome and releases the open slot", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    const object = objectFor([]);
    const rule = { passIf: { yes: 0, no: 1, netAtLeast: 3 } };
    await object.openBallot("votekick", "kick-a", 2, 20_000, rule);
    await object.castBallot("votekick", "kick-a", "yes-1", 1);
    await object.castBallot("votekick", "kick-a", "yes-2", 1);
    await object.castBallot("votekick", "kick-a", "yes-3", 1);
    await object.castBallot("votekick", "kick-a", "no-1", 2);

    await expect(object.finalizeBallot("votekick", "kick-a")).resolves.toEqual({
      outcome: "open",
      counts: [3, 1],
      revision: 4,
    });
    await expect(object.readBallot("votekick", "kick-a")).resolves.toEqual({ counts: [3, 1], revision: 4 });
    await object.castBallot("votekick", "kick-a", "yes-4", 1);
    await expect(object.finalizeBallot("votekick", "kick-a")).resolves.toEqual({
      outcome: "passed",
      counts: [4, 1],
      revision: 5,
    });
    await expect(object.castBallot("votekick", "kick-a", "late-voter", 2)).resolves.toEqual({
      status: "not_open",
      counts: [],
      revision: 0,
    });
    await expect(object.readBallot("votekick", "kick-a")).resolves.toEqual({ counts: [4, 1], revision: 5, outcome: "passed" });
    vi.setSystemTime(20_000);
    await expect(object.finalizeBallot("votekick", "kick-a")).resolves.toEqual({
      outcome: "passed",
      counts: [4, 1],
      revision: 5,
    });
    await expect(object.openBallot("chat_voting", "poll-after-finalize", 2, 30_000)).resolves.toEqual({ status: "opened" });
    await expect(object.closeBallot("votekick", "kick-a")).resolves.toEqual({ counts: [4, 1], revision: 5 });
    await expect(object.readBallot("votekick", "kick-a")).resolves.toBeNull();
  });

  it("finalizes expiry with its last tally and hard deletes after retention", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    const object = objectFor([]);
    await object.openBallot("votekick", "kick-a", 2, 20_000);
    await object.castBallot("votekick", "kick-a", "yes-1", 1);
    await object.castBallot("votekick", "kick-a", "yes-2", 1);
    vi.setSystemTime(20_000);
    await object.alarm();
    await expect(object.readBallot("votekick", "kick-a")).resolves.toEqual({
      counts: [2, 0],
      revision: 2,
      outcome: "expired",
    });
    await expect(object.castBallot("votekick", "kick-a", "late-voter", 2)).resolves.toEqual({
      status: "not_open",
      counts: [],
      revision: 0,
    });
    await expect(object.openBallot("another_module", "another-ballot", 2, 30_000)).resolves.toEqual({ status: "opened" });

    const table = storageOf(object).values.get("channel:alarm_schedule") as Record<string, { handler: string; deadline: number }>;
    expect(table["host:ballot_expiry:votekick:kick-a"]).toMatchObject({
      handler: "host:ballot_hard_delete",
      deadline: 20_000 + 24 * 60 * 60 * 1_000,
    });
    vi.setSystemTime(20_000 + 24 * 60 * 60 * 1_000);
    await object.alarm();
    expect(storageOf(object).values.has("ballot:votekick:kick-a")).toBe(false);
  });

  it("returns the same closed ballot snapshot on retry until the module acknowledges persistence", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    const object = objectFor([]);
    await object.openBallot("chat_voting", "poll-a", 2, 20_000);
    await object.castBallot("chat_voting", "poll-a", "viewer-1", 1);

    await expect(object.closeBallot("chat_voting", "poll-a")).resolves.toEqual({ counts: [1, 0], revision: 1 });
    await expect(object.closeBallot("chat_voting", "poll-a")).resolves.toEqual({ counts: [1, 0], revision: 1 });

    await object.openBallot("chat_voting", "poll-b", 2, 30_000);
    expect(storageOf(object).values.has("ballot:closed:chat_voting:poll-a")).toBe(true);
    await expect(object.closeBallot("chat_voting", "poll-a")).resolves.toEqual({ counts: [1, 0], revision: 1 });
    await object.acknowledgeClosedBallot("chat_voting", "poll-a");
    await expect(object.closeBallot("chat_voting", "poll-a")).resolves.toBeNull();
  });

  it("uses a fresh random voter key for each ballot and never stores the user id", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    const object = objectFor([]);
    await object.openBallot("chat_voting", "poll-a", 2, 20_000);
    await object.castBallot("chat_voting", "poll-a", "fictional-viewer", 1);
    const firstVoteKey = [...storageOf(object).values.keys()].find((key) => key.includes(":v:"));
    await object.closeBallot("chat_voting", "poll-a");

    await object.openBallot("chat_voting", "poll-b", 2, 20_000);
    await object.castBallot("chat_voting", "poll-b", "fictional-viewer", 1);
    const secondVoteKey = [...storageOf(object).values.keys()].find((key) => key.includes(":v:"));

    expect(firstVoteKey).toBeDefined();
    expect(secondVoteKey).toBeDefined();
    expect(firstVoteKey?.split(":v:")[1]).not.toBe(secondVoteKey?.split(":v:")[1]);
    expect(secondVoteKey).not.toContain("fictional-viewer");
  });

  it("finalizes an unclosed ballot at expiry and arms the host hard-delete backstop", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    const object = objectFor([]);
    await object.openBallot("chat_voting", "poll-a", 2, 20_000);
    await object.castBallot("chat_voting", "poll-a", "viewer-1", 1);
    expect(storageOf(object).values.get("channel:alarm_schedule")).toMatchObject({
      "host:ballot_expiry:chat_voting:poll-a": { deadline: 20_000, handler: "host:ballot_expiry" },
    });

    vi.setSystemTime(20_000);
    await object.alarm();

    await expect(object.readBallot("chat_voting", "poll-a")).resolves.toEqual({
      counts: [1, 0], revision: 1, outcome: "expired",
    });
    expect([...storageOf(object).values.keys()].filter((key) => key.includes(":v:"))).toEqual([]);
    expect(storageOf(object).values.get("channel:alarm_schedule")).toMatchObject({
      "host:ballot_expiry:chat_voting:poll-a": {
        deadline: 20_000 + 24 * 60 * 60 * 1_000,
        handler: "host:ballot_hard_delete",
      },
    });
  });

  it("publishes a DO-only ballot revision on top of the D1 baseline", async () => {
    const resource = "module:chat_voting:panel";
    const panel = socketFor(validPrincipal());
    const values = new Map<string, unknown>([
      ["ballot:active", { moduleId: "chat_voting", ballotId: "published-ballot" }],
      ["ballot:chat_voting:published-ballot", {
        moduleId: "chat_voting",
        ballotId: "published-ballot",
        key: new Uint8Array(32),
        optionCount: 2,
        counts: [0, 0],
        revision: 1,
        openedAt: 10_000,
        expiresAt: Date.now() + 60_000,
      }],
      ["channel:panel_resource_revisions", { [resource]: 1 }],
      ["panel:published_resource_revisions", { [resource]: 6 }],
    ]);
    const object = objectFor([panel], undefined, values);
    const internals = object as unknown as { env: Env };
    const database = internals.env.DB;
    const originalPrepare = database.prepare.bind(database);
    internals.env.DB = new Proxy(database, {
      get(target, property, receiver) {
        if (property === "prepare") {
          return (sql: string) => {
            if (/SELECT resource, revision[\s\S]*FROM panel_resource_revisions/u.test(sql)) {
              return {
                bind: () => ({ all: () => Promise.resolve({ results: [{ resource, revision: 5 }] }) }),
              };
            }
            return originalPrepare(sql);
          };
        }
        const value: unknown = Reflect.get(target, property, receiver);
        return typeof value === "function" ? value.bind(target) as unknown : value;
      },
    });

    await expect(object.castBallot("chat_voting", "published-ballot", "viewer-1", 1)).resolves.toMatchObject({
      status: "counted",
      revision: 2,
    });

    expect(panel.send.mock.calls).toHaveLength(1);
    expect(JSON.parse(panel.send.mock.calls[0]?.[0] ?? "null")).toMatchObject({
      type: "panel.resources.changed",
      payload: { resources: [resource], revisions: { [resource]: 7 } },
    });
  });

  it("rejects a post-deadline cast without deleting its unfinalized tally", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    const object = objectFor([]);
    await object.openBallot("chat_voting", "poll-a", 2, 20_000);
    await object.castBallot("chat_voting", "poll-a", "viewer-1", 1);

    vi.setSystemTime(20_000);
    await expect(object.castBallot("chat_voting", "poll-a", "viewer-2", 2)).resolves.toEqual({
      status: "not_open",
      counts: [],
      revision: 0,
    });
    expect(storageOf(object).values.get("ballot:chat_voting:poll-a")).toMatchObject({ counts: [1, 0], revision: 1 });
    expect(storageOf(object).values.get("ballot:active")).toEqual({ moduleId: "chat_voting", ballotId: "poll-a" });
  });

  it("finalizes a post-deadline read with the last counts", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    const object = objectFor([]);
    await object.openBallot("chat_voting", "poll-a", 2, 20_000);
    await object.castBallot("chat_voting", "poll-a", "viewer-1", 1);

    vi.setSystemTime(20_000);
    await expect(object.readBallot("chat_voting", "poll-a")).resolves.toEqual({
      counts: [1, 0], revision: 1, outcome: "expired",
    });
    expect(storageOf(object).values.has("ballot:chat_voting:poll-a")).toBe(true);
    expect(storageOf(object).values.get("ballot:active")).toBeUndefined();
  });

  it("does not alter expiry alarms when another module finds a live ballot", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    const object = objectFor([]);
    await object.openBallot("module_a", "poll-a", 2, 20_000);
    const storage = storageOf(object);
    storage.values.delete("channel:alarm_schedule");
    storage.deleteAlarm.mockClear();
    storage.setAlarm.mockClear();

    vi.setSystemTime(15_000);
    await expect(object.openBallot("module_b", "poll-b", 2, 30_000)).resolves.toEqual({
      status: "busy",
      moduleId: "module_a",
    });
    expect(storage.values.get("channel:alarm_schedule")).toBeUndefined();
    expect(storage.setAlarm).not.toHaveBeenCalled();
  });

  it("finalizes an expired ballot during open when its host expiry alarm is missing", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    const object = objectFor([]);
    await object.openBallot("module_a", "poll-a", 2, 20_000);
    await object.castBallot("module_a", "poll-a", "viewer-1", 1);
    const storage = storageOf(object);
    storage.values.delete("channel:alarm_schedule");

    vi.setSystemTime(20_000);
    await expect(object.openBallot("module_b", "poll-b", 2, 30_000)).resolves.toEqual({ status: "opened" });
    expect(storage.values.get("ballot:module_a:poll-a")).toMatchObject({
      counts: [1, 0], revision: 1, finalization: { outcome: "expired" },
    });
    expect(storage.values.get("ballot:active")).toEqual({ moduleId: "module_b", ballotId: "poll-b" });
  });

  it("passes a threshold ballot during post-deadline host reclamation", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    const object = objectFor([]);
    await object.openBallot("votekick", "kick-a", 2, 20_000, {
      passIf: { yes: 0, no: 1, netAtLeast: 3 },
    });
    await object.castBallot("votekick", "kick-a", "yes-1", 1);
    await object.castBallot("votekick", "kick-a", "yes-2", 1);
    await object.castBallot("votekick", "kick-a", "yes-3", 1);

    vi.setSystemTime(20_000);
    await expect(object.openBallot("chat_voting", "poll-a", 2, 30_000)).resolves.toEqual({ status: "opened" });

    expect(storageOf(object).values.get("ballot:votekick:kick-a")).toMatchObject({
      finalization: { outcome: "passed", snapshot: { counts: [3, 0], revision: 3 } },
    });
    await expect(object.finalizeBallot("votekick", "kick-a")).resolves.toEqual({
      outcome: "passed", counts: [3, 0], revision: 3,
    });
    expect(storageOf(object).values.get("ballot:active")).toEqual({ moduleId: "chat_voting", ballotId: "poll-a" });
  });

  it("uses a length-prefixed channel id in ballot voter HMAC inputs", async () => {
    const key = Uint8Array.from({ length: 32 }, (_, index) => index);

    await expect(ballotVoterHash(key, "12", "345")).resolves.toBe(
      "3c8979f2ba8a2a557317290c437d58356a5f60886ce3810dc87500455fa0ba28",
    );
    await expect(ballotVoterHash(key, "123", "45")).resolves.toBe(
      "ea74bcf785957dd5a0e2cf9e6c064aeb45b8ad1142a09044212a4db84c4cc6da",
    );
  });

  it("refreshes missing countdown schedules once per channel throttle window", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-25T12:00:00.000Z"));
    const object = objectFor([]);
    const schedule = adSchedule("2026-09-25T12:01:00.000Z");
    mocks.getAdSchedule.mockResolvedValue({ fetched: true, reason: null, detail: {}, schedule });

    const first = await object.refreshAdScheduleForCountdown();
    expect(first).toMatchObject({ reason: null, cache: { schedule } });
    expect(mocks.getAdSchedule).toHaveBeenCalledOnce();
    expect(await object.getPanelResourceRevisions()).toMatchObject({ "module:ads:schedule": 1 });

    await object.storeAdSchedule(schedule, "2026-09-25T11:00:00.000Z");
    expect(await object.getPanelResourceRevisions()).toMatchObject({ "module:ads:schedule": 2 });
    await expect(object.refreshAdScheduleForCountdown()).resolves.toBeNull();
    expect(mocks.getAdSchedule).toHaveBeenCalledOnce();
    expect(storageOf(object).values.get("ads:countdown_refresh_attempt")).toBe(Date.now());
  });

  it("schedules a countdown refresh after ad end without replacing earlier alarms", async () => {
    vi.useFakeTimers();
    const now = Date.parse("2026-09-25T12:00:00.000Z");
    vi.setSystemTime(now);
    const object = objectFor([], databaseWithCountdownOverlay());
    const storage = storageOf(object);
    storage.values.set("security_round", now + 2_000);
    storage.values.set("ad_prewarning", now + 1_000);
    const schedule = adSchedule("2026-09-25T12:02:00.000Z");

    await object.storeAdSchedule(schedule, new Date(now).toISOString());

    expect(storage.values.get("ads:countdown_refresh_deadline")).toBe(now + 210_000);
    expect(storage.values.get("security_round")).toBe(now + 2_000);
    expect(storage.values.get("ad_prewarning")).toBe(now + 1_000);
    expect(storage.values.get("channel:alarm_schedule")).toMatchObject({
      "host:schedule_inputs_changed:event_times": { deadline: now },
    });
    expect(storage.setAlarm).toHaveBeenLastCalledWith(now);
  });

  it("runs concurrent prewarning and countdown deadlines when one handler fails", async () => {
    vi.useFakeTimers();
    const now = Date.parse("2026-09-25T12:00:00.000Z");
    vi.setSystemTime(now);
    const object = objectFor([], databaseWithCountdownOverlay());
    const storage = storageOf(object);
    const nextSchedule = adSchedule("2026-09-25T12:15:00.000Z");
    mocks.getAdSchedule.mockResolvedValue({ fetched: true, reason: null, detail: {}, schedule: nextSchedule });
    await object.storeAdSchedule({ ...adSchedule(new Date(now).toISOString()), duration: 0 }, new Date(now).toISOString());
    await object.scheduleAdPrewarning(now + 30_000);
    mocks.processAdPrewarning.mockRejectedValueOnce(new Error("prewarning store unavailable"));
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => undefined);

    try {
      vi.setSystemTime(now + 30_000);
      await object.alarm();

      expect(mocks.processAdPrewarning).toHaveBeenCalledOnce();
      expect(mocks.getAdSchedule).toHaveBeenCalledOnce();
      // Ad prewarning uses its own short backoff (not the generic 60s default):
      // a retry that slow would itself consume the prewarning lead time.
      expect(storage.values.get("ad_prewarning")).toBe(now + 35_000);
      expect(storage.values.get("ads:countdown_refresh_deadline")).toBe(
        Date.parse(nextSchedule.nextAdAt as string) + (nextSchedule.duration ?? 0) * 1_000 + 30_000,
      );
      expect(storage.values.get("channel:alarm_schedule")).toMatchObject({
        ad_prewarning: { deadline: now + 30_000, nextAttemptAt: now + 35_000, failures: 1 },
      });
      expect(errorLog).toHaveBeenCalled();

      vi.setSystemTime(now + 35_000);
      await object.alarm();
      expect(mocks.processAdPrewarning).toHaveBeenCalledTimes(2);
      expect(mocks.processAdPrewarning.mock.calls[1]?.[2]).toBe(now + 30_000);
    } finally {
      errorLog.mockRestore();
    }
  });

  it("uses each registered module handler's backoff and keeps sibling deadlines", async () => {
    vi.useFakeTimers();
    const now = Date.parse("2026-09-25T12:00:00.000Z");
    vi.setSystemTime(now);
    const object = objectFor([]);
    const storage = storageOf(object);
    const completed = vi.fn();
    const shortDeadlines: number[] = [];
    let shortAttempts = 0;
    const module = {
      id: "timers",
      alarms: [
        { key: "short", retryDelaysMs: [1_000], handle: (_context: unknown, _key: string, deadline: number) => {
          shortDeadlines.push(deadline);
          shortAttempts += 1;
          return shortAttempts === 1 ? Promise.reject(new Error("short failure")) : Promise.resolve();
        } },
        { key: "long", retryDelaysMs: [5_000], handle: () => Promise.reject(new Error("long failure")) },
        { key: "complete", handle: () => { completed(); return Promise.resolve(undefined); } },
      ],
    } as unknown as BotModule;
    type HandlerMap = ReadonlyMap<string, {
      handle: (key: string, entry: { deadline: number; handler: string }, now: number, nowIso: string) => Promise<undefined | "retain">;
      retryDelaysMs?: readonly number[];
    }>;
    const internal = object as unknown as {
      alarmHandlers: (modules: readonly BotModule[]) => HandlerMap;
      dispatchDueAlarmEntries: (at: number, atIso: string, handlers: HandlerMap) => Promise<void>;
    };
    storage.values.set("channel:alarm_schedule", {
      "module:timers:short:timer-a": { deadline: now - 1, handler: "module:timers:short" },
      "module:timers:long:timer-b": { deadline: now - 1, handler: "module:timers:long" },
      "module:timers:complete:timer-c": { deadline: now - 1, handler: "module:timers:complete" },
    });
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => undefined);

    try {
      await internal.dispatchDueAlarmEntries(now, new Date(now).toISOString(), internal.alarmHandlers([module]));

      const table = storage.values.get("channel:alarm_schedule") as Record<string, { deadline: number; failures?: number }>;
      expect(table["module:timers:short:timer-a"]).toMatchObject({ deadline: now - 1, nextAttemptAt: now + 1_000, failures: 1 });
      expect(table["module:timers:long:timer-b"]).toMatchObject({ deadline: now - 1, nextAttemptAt: now + 5_000, failures: 1 });
      expect(table["module:timers:complete:timer-c"]).toBeUndefined();
      expect(completed).toHaveBeenCalledOnce();
      expect(errorLog).toHaveBeenCalledTimes(2);
      expect(storage.setAlarm).toHaveBeenLastCalledWith(now + 1_000);

      vi.setSystemTime(now + 1_000);
      await internal.dispatchDueAlarmEntries(now + 1_000, new Date(now + 1_000).toISOString(), internal.alarmHandlers([module]));
      expect(shortDeadlines).toEqual([now - 1, now - 1]);
      expect((storage.values.get("channel:alarm_schedule") as Record<string, unknown>)["module:timers:short:timer-a"]).toBeUndefined();
    } finally {
      errorLog.mockRestore();
    }
  });

  it("does not schedule countdown refreshes without a countdown overlay", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-25T12:00:00.000Z"));
    const object = objectFor([]);

    await object.storeAdSchedule(adSchedule("2026-09-25T12:01:00.000Z"), new Date().toISOString());

    expect(storageOf(object).values.has("ads:countdown_refresh_deadline")).toBe(false);
    expect(storageOf(object).values.get("channel:alarm_schedule")).toMatchObject({
      "host:schedule_inputs_changed:event_times": { deadline: Date.now() },
    });
    expect(storageOf(object).setAlarm).toHaveBeenLastCalledWith(Date.now());
  });

  it("refreshes and publishes the new countdown schedule from its alarm", async () => {
    vi.useFakeTimers();
    const now = Date.parse("2026-09-25T12:00:00.000Z");
    vi.setSystemTime(now);
    const overlay = overlaySocketFor({
      v: 1,
      kind: "overlay",
      channelId: "kanal-a",
      tokenId: "token-countdown",
      overlayId: "overlay-countdown",
      expiresAt: null,
    });
    const object = objectFor([overlay], databaseWithCountdownOverlay());
    const endedSchedule = { ...adSchedule(new Date(now).toISOString()), duration: 30 };
    const nextSchedule = adSchedule("2026-09-25T12:15:00.000Z");
    mocks.getAdSchedule.mockResolvedValue({ fetched: true, reason: null, detail: {}, schedule: nextSchedule });
    await object.storeAdSchedule(endedSchedule, new Date(now).toISOString());
    vi.setSystemTime(now + 60_000);

    await object.alarm();

    const messages = overlay.send.mock.calls.map(([serialized]) => JSON.parse(serialized) as {
      type?: string;
      payload?: { nextAdAt?: string };
    });
    expect(messages.some((message) => message.type === "modul.ads.countdown" &&
      message.payload?.nextAdAt === nextSchedule.nextAdAt)).toBe(true);
    expect(mocks.getAdSchedule).toHaveBeenCalledOnce();
    expect(storageOf(object).values.get("ads:countdown_refresh_deadline"))
      .toBe(Date.parse(nextSchedule.nextAdAt as string) + (nextSchedule.duration ?? 0) * 1_000 + 30_000);
  });

  it("retries the countdown refresh after a D1 overlay lookup failure, then refreshes on retry", async () => {
    vi.useFakeTimers();
    const now = Date.parse("2026-09-25T12:00:00.000Z");
    vi.setSystemTime(now);
    const overlay = overlaySocketFor({
      v: 1,
      kind: "overlay",
      channelId: "kanal-a",
      tokenId: "token-countdown",
      overlayId: "overlay-countdown",
      expiresAt: null,
    });
    // Lookup #1 (reconcileAdCountdownRefresh during storeAdSchedule) succeeds;
    // lookup #2 (the alarm's refreshCountdownScheduleFromAlarm) fails.
    const object = objectFor([overlay], databaseWithFailingOverlayLookup(2));
    const endedSchedule = { ...adSchedule(new Date(now).toISOString()), duration: 30 };
    const nextSchedule = adSchedule("2026-09-25T12:15:00.000Z");
    mocks.getAdSchedule.mockResolvedValue({ fetched: true, reason: null, detail: {}, schedule: nextSchedule });
    await object.storeAdSchedule(endedSchedule, new Date(now).toISOString());
    vi.setSystemTime(now + 60_000);

    await object.alarm();

    expect(mocks.getAdSchedule).not.toHaveBeenCalled();
    expect(storageOf(object).values.get("ads:countdown_refresh_deadline")).toBe(now + 60_000 + 60_000);
    expect(storageOf(object).values.get("ads:countdown_refresh_retry_count")).toBe(1);

    vi.setSystemTime(now + 60_000 + 60_000);
    await object.alarm();

    const messages = overlay.send.mock.calls.map(([serialized]) => JSON.parse(serialized) as {
      type?: string;
      payload?: { nextAdAt?: string };
    });
    expect(messages.some((message) => message.type === "modul.ads.countdown" &&
      message.payload?.nextAdAt === nextSchedule.nextAdAt)).toBe(true);
    expect(mocks.getAdSchedule).toHaveBeenCalledOnce();
    expect(storageOf(object).values.get("ads:countdown_refresh_deadline"))
      .toBe(Date.parse(nextSchedule.nextAdAt as string) + (nextSchedule.duration ?? 0) * 1_000 + 30_000);
  });

  it("backs off countdown refresh retries and stops after the retry limit", async () => {
    vi.useFakeTimers();
    const now = Date.parse("2026-09-25T12:00:00.000Z");
    vi.setSystemTime(now);
    const object = objectFor([], databaseWithCountdownOverlay());
    mocks.getAdSchedule.mockResolvedValue({ fetched: false, reason: "unavailable", detail: {}, schedule: null });
    await object.storeAdSchedule({ ...adSchedule(new Date(now).toISOString()), duration: 0 }, new Date(now).toISOString());
    const retryDelays = [60_000, 5 * 60_000, 15 * 60_000];

    for (let attempt = 0; attempt < 4; attempt += 1) {
      const deadline = storageOf(object).values.get("ads:countdown_refresh_deadline");
      expect(typeof deadline).toBe("number");
      vi.setSystemTime(deadline as number);
      await object.alarm();
      const retryDelay = retryDelays[attempt];
      if (retryDelay !== undefined) {
        expect(storageOf(object).values.get("ads:countdown_refresh_deadline"))
          .toBe(Date.now() + retryDelay);
      }
    }

    expect(mocks.getAdSchedule).toHaveBeenCalledTimes(4);
    expect(storageOf(object).values.has("ads:countdown_refresh_deadline")).toBe(false);
    expect(storageOf(object).values.has("ads:countdown_refresh_retry_count")).toBe(false);
  });

  it("refreshes the next countdown schedule as soon as the cached ad ends", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-25T12:00:00.000Z"));
    const object = objectFor([]);
    const runningAd = { ...adSchedule("2026-09-25T12:00:00.000Z"), duration: 30 };
    const nextSchedule = adSchedule("2026-09-25T12:15:00.000Z");
    mocks.getAdSchedule.mockResolvedValue({ fetched: true, reason: null, detail: {}, schedule: nextSchedule });
    await object.storeAdSchedule(runningAd, "2026-09-25T12:00:00.000Z");

    await expect(object.refreshAdScheduleForCountdown()).resolves.toBeNull();
    expect(mocks.getAdSchedule).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(31_000);

    await expect(object.refreshAdScheduleForCountdown()).resolves.toMatchObject({ reason: null, cache: { schedule: nextSchedule } });
    expect(mocks.getAdSchedule).toHaveBeenCalledOnce();
  });

  it("sets countdown server time when publishing the realtime payload", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-25T12:00:00.000Z"));
    const overlay = overlaySocketFor({
      v: 1,
      kind: "overlay",
      channelId: "kanal-a",
      tokenId: "token-1",
      overlayId: "overlay-a",
      expiresAt: null,
    });
    const statement = {
      bind: vi.fn(() => statement),
      all: vi.fn().mockResolvedValue({ results: [{ overlay_id: "overlay-a" }] }),
      run: vi.fn().mockResolvedValue({ success: true }),
    };
    const database = { prepare: vi.fn(() => statement) } as unknown as D1Database;
    const object = objectFor([overlay], database);

    await object.storeAdSchedule(adSchedule("2026-09-25T12:01:00.000Z"), "2026-09-25T11:59:55.000Z");

    const message = JSON.parse(overlay.send.mock.calls[0]?.[0] ?? "{}") as {
      payload?: { serverNow?: string };
    };
    expect(message.payload?.serverNow).toBe("2026-09-25T12:00:00.000Z");
  });

  it("does not let an in-flight schedule fetch overwrite a newer snooze", async () => {
    const object = objectFor([]);
    const original = adSchedule("2026-09-24T19:00:00.000Z");
    const snoozed = adSchedule("2026-09-24T19:15:00.000Z");
    await object.storeAdSchedule(original, "2026-09-24T12:00:00.000Z");
    let resolveFetch: ((result: { fetched: boolean; reason: string | null; detail: Record<string, string | number | boolean | null>; schedule: AdsSchedule }) => void) | undefined;
    mocks.getAdSchedule.mockImplementationOnce(() => new Promise((resolve) => {
      resolveFetch = resolve;
    }));

    const refresh = object.refreshAdSchedule();
    await vi.waitFor(() => { expect(mocks.getAdSchedule).toHaveBeenCalledTimes(1); });
    await object.storeAdSchedule(snoozed, "2026-09-24T12:01:00.000Z");
    resolveFetch?.({ fetched: true, reason: null, detail: {}, schedule: original });

    const result = await refresh;
    expect(result.changed).toBe(false);
    await expect(object.getCachedAdSchedule()).resolves.toEqual({ schedule: snoozed, asOf: "2026-09-24T12:01:00.000Z" });
  });

  it("rejects an EventSub schedule save based on an older cache generation", async () => {
    const object = objectFor([]);
    const initial = adSchedule("2026-09-24T19:00:00.000Z");
    const latest = adSchedule("2026-09-24T19:30:00.000Z");
    const staleFetch = adSchedule("2026-09-24T18:45:00.000Z");
    await object.storeAdSchedule(initial, "2026-09-24T12:00:00.000Z");
    const fetchGeneration = await object.getAdScheduleGeneration();
    await object.storeAdSchedule(latest, "2026-09-24T12:01:00.000Z");

    await expect(object.storeAdSchedule(
      staleFetch,
      "2026-09-24T12:02:00.000Z",
      undefined,
      fetchGeneration,
    )).resolves.toBeNull();
    await expect(object.getCachedAdSchedule()).resolves.toEqual({ schedule: latest, asOf: "2026-09-24T12:01:00.000Z" });
  });

  it("serializes cached alarm reconciliation with a newer schedule save", async () => {
    const object = objectFor([]);
    const older = adSchedule("2026-09-24T19:00:00.000Z");
    const newer = adSchedule("2026-09-24T19:30:00.000Z");
    await object.storeAdSchedule(older, "2026-09-24T12:00:00.000Z");
    mocks.refreshAdPrewarningAlarm.mockClear();
    let finishOlderReconcile!: () => void;
    const olderReconcileBlocked = new Promise<void>((resolve) => { finishOlderReconcile = resolve; });
    const alarmScheduleWrites: Array<string | null> = [];
    mocks.refreshAdPrewarningAlarm.mockImplementation(async (_env: unknown, _channelId: string, schedule: AdsSchedule) => {
      if (schedule.nextAdAt === older.nextAdAt) await olderReconcileBlocked;
      alarmScheduleWrites.push(schedule.nextAdAt);
    });

    const olderReconcile = object.reconcileCachedAdPrewarning();
    await vi.waitFor(() => { expect(mocks.refreshAdPrewarningAlarm).toHaveBeenCalledTimes(1); });
    const newerSave = object.storeAdSchedule(newer, "2026-09-24T12:01:00.000Z");
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(mocks.refreshAdPrewarningAlarm).toHaveBeenCalledTimes(1);

    finishOlderReconcile();
    await Promise.all([olderReconcile, newerSave]);

    expect(alarmScheduleWrites).toEqual([older.nextAdAt, newer.nextAdAt]);
    await expect(object.getCachedAdSchedule()).resolves.toEqual({ schedule: newer, asOf: "2026-09-24T12:01:00.000Z" });
  });

  it("runs the ads settings-change hook against the cached schedule at the current time", async () => {
    vi.useFakeTimers();
    const now = Date.parse("2026-09-24T12:00:00.000Z");
    vi.setSystemTime(now);
    const object = objectFor([]);
    const schedule = adSchedule("2026-09-24T12:08:00.000Z");
    await object.storeAdSchedule(schedule, new Date(now - 60_000).toISOString(), undefined, undefined, false);
    mocks.refreshAdPrewarningAlarm.mockClear();

    await object.runModuleAlarm("ads", "settings-changed", "settings");

    expect(mocks.refreshAdPrewarningAlarm).toHaveBeenCalledOnce();
    expect(mocks.refreshAdPrewarningAlarm.mock.calls[0]?.[2]).toEqual(schedule);
    expect(mocks.refreshAdPrewarningAlarm.mock.calls[0]?.[6]).toBe(new Date(now).toISOString());
  });

  it("retries failed alarm reconciliation independently of schedule changes and notices scope changes", async () => {
    const object = objectFor([]);
    const schedule = adSchedule("2026-09-24T19:00:00.000Z");
    mocks.refreshAdPrewarningAlarm.mockRejectedValueOnce(new Error("D1 unavailable"));

    await expect(object.storeAdSchedule(schedule, "2026-09-24T12:00:00.000Z", ["channel:manage:ads"])).resolves.toEqual({
      schedule,
      asOf: "2026-09-24T12:00:00.000Z",
    });
    await object.reconcileCachedAdPrewarning(["channel:manage:ads"]);
    await object.reconcileCachedAdPrewarning([]);

    expect(mocks.refreshAdPrewarningAlarm).toHaveBeenCalledTimes(3);
    expect(storageOf(object).values.has("ads:prewarning_reconciled")).toBe(true);
  });

  it("expires a stuck refresh coalescer so a later caller can start another fetch", async () => {
    vi.useFakeTimers();
    const object = objectFor([]);
    mocks.getAdSchedule.mockImplementation(() => new Promise(() => undefined));

    const first = object.refreshAdSchedule();
    await vi.waitFor(() => { expect(mocks.getAdSchedule).toHaveBeenCalledTimes(1); });
    await vi.advanceTimersByTimeAsync(15_000);
    await expect(first).resolves.toMatchObject({ reason: "timeout" });

    const second = object.refreshAdSchedule();
    await vi.waitFor(() => { expect(mocks.getAdSchedule).toHaveBeenCalledTimes(2); });
    await vi.advanceTimersByTimeAsync(15_000);
    await expect(second).resolves.toMatchObject({ reason: "timeout" });
  });

  it("leases stream-state refreshes durably for one channel at a time", async () => {
    const object = objectFor([]);
    const first = await object.beginStreamStateRefresh(100);
    expect(first).toEqual(expect.any(String));
    await expect(object.beginStreamStateRefresh(101)).resolves.toBeNull();
    await object.endStreamStateRefresh(first ?? "");
    const next = await object.beginStreamStateRefresh(102);
    expect(next).toEqual(expect.any(String));
    await object.endStreamStateRefresh(next ?? "");
  });

  it("closes an expired overlay socket before considering its recipient type", async () => {
    const overlay = overlaySocketFor({
      v: 1,
      kind: "overlay",
      channelId: "kanal-a",
      tokenId: "token-1",
      expiresAt: "2000-01-01T00:00:00.000Z",
    });
    const object = objectFor([overlay]);

    await object.publish([eventMessage]);

    expect(overlay.send.mock.calls).toHaveLength(0);
    expect(overlay.close.mock.calls).toEqual([[4001, "authorization expired"]]);
  });

  it("closes every open socket for a revoked overlay token", async () => {
    const affected = overlaySocketFor({
      v: 1,
      kind: "overlay",
      channelId: "kanal-a",
      tokenId: "token-1",
      expiresAt: null,
    });
    const other = overlaySocketFor({
      v: 1,
      kind: "overlay",
      channelId: "kanal-a",
      tokenId: "token-2",
      expiresAt: null,
    });
    const sockets = [affected, other];
    const object = objectFor(sockets);
    affected.close.mockImplementation(() => { sockets.splice(sockets.indexOf(affected), 1); });

    await object.revokeToken("token-1");

    expect(affected.close.mock.calls).toEqual([[4003, "Overlay token revoked"]]);
    expect(other.close.mock.calls).toHaveLength(0);
  });

  it("rejects a handshake that is still in flight when its token is revoked", async () => {
    const token = {
      v: 1 as const,
      kind: "overlay" as const,
      channelId: "kanal-a",
      tokenId: "token-in-flight",
      overlayId: null,
      expiresAt: null,
    };
    const object = objectFor([]);
    let releaseHandshake!: () => void;
    let signalHandshakeStarted!: () => void;
    const handshakeGate = new Promise<void>((resolve) => { releaseHandshake = resolve; });
    const handshakeStarted = new Promise<void>((resolve) => { signalHandshakeStarted = resolve; });
    vi.spyOn(object as unknown as { allowOverlayHandshake: (tokenId: string, now: number) => Promise<boolean> }, "allowOverlayHandshake")
      .mockImplementation(async () => {
        signalHandshakeStarted();
        await handshakeGate;
        return true;
      });
    const accept = (object as unknown as { ctx: { acceptWebSocket: ReturnType<typeof vi.fn> } }).ctx.acceptWebSocket;

    const handshake = object.fetch(upgradeRequest(token));
    await handshakeStarted;
    await object.revokeToken(token.tokenId);
    releaseHandshake();
    const response = await handshake;

    expect(response.status).toBe(403);
    expect(accept).not.toHaveBeenCalled();
    const marker = storageOf(object).values.get(`overlay_revoked:${token.tokenId}`);
    expect(typeof (marker as { revokedAt?: unknown }).revokedAt).toBe("number");
  });

  it("prunes old revoke markers on alarms and writes, then rejects revoked tokens through D1", async () => {
    vi.useFakeTimers();
    const now = Date.parse("2026-09-24T12:00:00.000Z");
    vi.setSystemTime(now);
    const token = {
      v: 1 as const,
      kind: "overlay" as const,
      channelId: "kanal-a",
      tokenId: "token-old-revoked",
      overlayId: null,
      expiresAt: null,
    };
    const prepare = vi.fn(() => ({
        bind: vi.fn(() => ({
          first: vi.fn().mockResolvedValue(null),
          all: vi.fn().mockResolvedValue({ results: [] }),
        })),
      }));
    const database = { prepare } as unknown as D1Database;
    const object = objectFor([], database);
    const storage = storageOf(object);
    for (let index = 0; index < 1_001; index += 1) {
      storage.values.set(`overlay_revoked:old-${String(index).padStart(4, "0")}`, { revokedAt: now - 10 * 60_000 - 1 });
    }
    storage.values.set(`overlay_revoked:${token.tokenId}`, { revokedAt: now - 10 * 60_000 - 1 });

    await object.alarm();

    expect(storage.values.has(`overlay_revoked:${token.tokenId}`)).toBe(false);
    expect([...storage.values.keys()].some((key) => key.startsWith("overlay_revoked:"))).toBe(false);
    expect(storage.list).toHaveBeenNthCalledWith(2, {
      prefix: "overlay_revoked:", limit: 1_000, startAfter: "overlay_revoked:old-0999",
    });

    storage.values.set(`overlay_revoked:${token.tokenId}`, { revokedAt: now - 10 * 60_000 - 1 });
    await object.revokeToken("token-new-revoke");
    expect(storage.values.has(`overlay_revoked:${token.tokenId}`)).toBe(false);
    expect(storage.values.get("overlay_revoked:token-new-revoke")).toEqual({ revokedAt: now });

    const response = await object.fetch(upgradeRequest(token));

    expect(response.status).toBe(403);
    expect(storage.values.has(`overlay_revoked:${token.tokenId}`)).toBe(false);
    expect(prepare).toHaveBeenCalledWith(expect.stringContaining("FROM overlay_tokens"));
  });

  it("retries a failed overlay socket close from its durable revocation marker", async () => {
    vi.useFakeTimers();
    const now = Date.parse("2026-09-24T12:00:00.000Z");
    vi.setSystemTime(now);
    const token = {
      v: 1 as const,
      kind: "overlay" as const,
      channelId: "kanal-a",
      tokenId: "token-retry",
      overlayId: null,
      expiresAt: null,
    };
    const socket = overlaySocketFor(token);
    const sockets = [socket];
    socket.close.mockImplementationOnce(() => { throw new Error("socket close failed"); })
      .mockImplementation(() => { sockets.splice(sockets.indexOf(socket), 1); });
    const object = objectFor(sockets);

    await expect(object.revokeToken(token.tokenId)).resolves.toBe(false);
    expect(storageOf(object).values.get(`overlay_revoked:${token.tokenId}`)).toEqual({ revokedAt: now });
    expect(storageOf(object).values.get("security_retry")).toBe(now + 60_000);

    vi.setSystemTime(now + 60_000);
    await object.alarm();

    expect(socket.close.mock.calls).toEqual([
      [4003, "Overlay token revoked"],
      [4003, "Authorization revoked"],
    ]);
    expect(sockets).toHaveLength(0);
  });

  it("preserves the earlier security deadline when a connection joins", async () => {
    vi.useFakeTimers();
    const now = Date.parse("2026-09-21T12:00:00.000Z");
    vi.setSystemTime(now);
    const object = objectFor([socketFor(validPrincipal())]);
    const storage = storageOf(object);
    storage.values.set("security_round", now + 2_000);

    await (object as unknown as { scheduleSecurityAlarm: () => Promise<void> }).scheduleSecurityAlarm();

    expect(storage.values.get("security_round")).toBe(now + 2_000);
    expect(storage.setAlarm).toHaveBeenLastCalledWith(now + 2_000);
  });

  it("closes sockets in a failed authorization batch with the transient code and retries", async () => {
    vi.useFakeTimers();
    const now = Date.parse("2026-09-21T12:00:00.000Z");
    vi.setSystemTime(now);
    const socket = overlaySocketFor({
      v: 1,
      kind: "overlay",
      channelId: "kanal-a",
      tokenId: "token-1",
      expiresAt: null,
    });
    const panel = socketFor(validPrincipal());
    const sockets = [socket, panel];
    let sessionChecks = 0;
    const database = {
      prepare: vi.fn((query: string) => ({
        bind: vi.fn(() => ({
          all: vi.fn(() => {
            if (!query.includes("auth_sessions")) return Promise.resolve({ results: [] });
            sessionChecks += 1;
            return sessionChecks === 1
              ? Promise.reject(new Error("D1 temporarily unavailable"))
              : Promise.resolve({ results: [{ session_id: "session-1", user_id: "user-1", role: "operator" }] });
          }),
        })),
      })),
    } as unknown as D1Database;
    const object = objectFor(sockets, database);
    const storage = storageOf(object);
    storage.values.set("security_round", now - 1);
    socket.close.mockImplementation(() => { sockets.splice(sockets.indexOf(socket), 1); });
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => undefined);

    try {
      await object.alarm();
      // The panel's session batch failed to query D1: its socket is closed
      // with the transient code so the client reconnects and is
      // re-authorized on handshake, instead of staying subscribed.
      expect(panel.close.mock.calls).toEqual([[4008, "authorization check unavailable"]]);
      expect(socket.close.mock.calls).toEqual([[4003, "Authorization revoked"]]);
      expect(storage.values.get("security_round")).toBe(now + 60_000);
      expect(storage.values.get("security_retry")).toBe(now + 60_000);
      expect(errorLog).toHaveBeenCalled();

      vi.setSystemTime(now + 60_000);
      await object.alarm();
      // The retry's session batch succeeds, so no further close.
      expect(panel.close.mock.calls).toHaveLength(1);
      expect(storage.values.get("security_round")).toBe(now + 16 * 60_000);
      expect(storage.values.has("security_retry")).toBe(false);
    } finally {
      errorLog.mockRestore();
    }
  });

  it("closes only the sockets in a failed batch, leaving other batches untouched", async () => {
    vi.useFakeTimers();
    const now = Date.parse("2026-09-21T12:00:00.000Z");
    vi.setSystemTime(now);
    const failingBatch = Array.from({ length: 98 }, (_, index) => socketFor(validPrincipal({
      userId: `user-${String(index)}`,
      sessionId: `session-${String(index)}`,
    })));
    const okSocket = socketFor(validPrincipal({ userId: "user-ok", sessionId: "session-ok" }));
    const sockets = [...failingBatch, okSocket];
    let sessionCallCount = 0;
    const database = {
      prepare: vi.fn(() => ({
        bind: vi.fn(() => ({
          all: vi.fn(() => {
            sessionCallCount += 1;
            return sessionCallCount === 1
              ? Promise.reject(new Error("D1 unavailable"))
              : Promise.resolve({ results: [{ session_id: "session-ok", user_id: "user-ok", role: "operator" }] });
          }),
        })),
      })),
    } as unknown as D1Database;
    const object = objectFor(sockets, database);
    storageOf(object).values.set("security_round", now - 1);
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => undefined);

    try {
      await object.alarm();
      // Batch 1 (98 sessions, the D1 parameter chunk size) failed to query;
      // its sockets are closed with the transient code so their clients
      // reconnect and are re-authorized on handshake.
      for (const socket of failingBatch) {
        expect(socket.close.mock.calls).toEqual([[4008, "authorization check unavailable"]]);
      }
      // Batch 2's query succeeded and found the session still valid.
      expect(okSocket.close.mock.calls).toHaveLength(0);
    } finally {
      errorLog.mockRestore();
    }
  });

  it("chunks session and token checks below D1's 100-parameter limit", async () => {
    vi.useFakeTimers();
    const now = Date.parse("2026-09-21T12:00:00.000Z");
    vi.setSystemTime(now);
    const panels = Array.from({ length: 101 }, (_, index) => socketFor(validPrincipal({
      userId: `user-${String(index)}`,
      sessionId: `session-${String(index)}`,
    })));
    const overlays = Array.from({ length: 101 }, (_, index) => overlaySocketFor({
      v: 1,
      kind: "overlay",
      channelId: "kanal-a",
      tokenId: `token-${String(index)}`,
      expiresAt: null,
    }));
    const binds: unknown[][] = [];
    const database = {
      prepare: vi.fn((query: string) => {
        const statement = {
          bind: vi.fn((...values: unknown[]) => {
            if (query.includes("auth_sessions") || query.includes("overlay_tokens")) binds.push(values);
            return {
              all: () => Promise.resolve({
                results: query.includes("auth_sessions")
                  ? values.slice(1, -1).map((sessionId) => ({
                    session_id: sessionId,
                    user_id: `user-${String(sessionId).slice("session-".length)}`,
                    role: "operator",
                  }))
                  : values.slice(1, -1).map((tokenId) => ({ token_id: tokenId, overlay_id: null })),
              }),
              first: () => Promise.resolve(null),
            };
          }),
        };
        return statement;
      }),
    } as unknown as D1Database;
    const object = objectFor([...panels, ...overlays], database);
    storageOf(object).values.set("security_round", now - 1);

    await object.alarm();

    expect(binds).toHaveLength(4);
    expect(Math.max(...binds.map((values) => values.length))).toBeLessThanOrEqual(100);
    expect([...panels, ...overlays].every((socket) => socket.close.mock.calls.length === 0)).toBe(true);
  });

  it("enforces socket capacity before accepting and reserves room for panels", async () => {
    const token = { v: 1 as const, kind: "overlay" as const, channelId: "kanal-a", tokenId: "token-1", overlayId: null, expiresAt: null };
    const sameTokenSockets = Array.from({ length: 10 }, () => overlaySocketFor(token));
    const object = objectFor(sameTokenSockets);
    const response = await object.fetch(upgradeRequest(token));
    const state = (object as unknown as { ctx: { acceptWebSocket: ReturnType<typeof vi.fn> } }).ctx;

    expect(response.status).toBe(503);
    expect(state.acceptWebSocket).not.toHaveBeenCalled();

    const overlays = Array.from({ length: 384 }, (_, index) => overlaySocketFor({ ...token, tokenId: `token-${String(index)}` }));
    const panelSockets = Array.from({ length: 127 }, (_, index) => socketFor(validPrincipal({
      userId: `panel-${String(index)}`,
      sessionId: `panel-session-${String(index)}`,
    })));
    const nearlyFull = objectFor([...overlays, ...panelSockets]);
    const hasCapacity = (target: ChannelObject, principal: RealtimePrincipal): boolean =>
      (target as unknown as { hasConnectionCapacity: (value: RealtimePrincipal) => boolean })
        .hasConnectionCapacity(principal);

    expect(hasCapacity(nearlyFull, validPrincipal())).toBe(true);
    expect(hasCapacity(nearlyFull, { ...token, tokenId: "new-token" })).toBe(false);

    const full = objectFor(Array.from({ length: 512 }, (_, index) => socketFor(validPrincipal({
      userId: `panel-${String(index)}`,
      sessionId: `full-session-${String(index)}`,
    }))));
    expect(hasCapacity(full, validPrincipal({ userId: "late-panel", sessionId: "late-session" }))).toBe(false);
  });

  it("caps panel sockets per user without locking out other panels or overlays", async () => {
    const sameUserSockets = Array.from({ length: 10 }, (_, index) => socketFor(validPrincipal({
      sessionId: `session-${String(index)}`,
    })));
    const object = objectFor(sameUserSockets);
    const state = (object as unknown as { ctx: { acceptWebSocket: ReturnType<typeof vi.fn> } }).ctx;

    const response = await object.fetch(upgradeRequest(validPrincipal({ sessionId: "session-11" })));

    expect(response.status).toBe(503);
    expect(state.acceptWebSocket).not.toHaveBeenCalled();

    const hasCapacity = (principal: RealtimePrincipal): boolean =>
      (object as unknown as { hasConnectionCapacity: (value: RealtimePrincipal) => boolean })
        .hasConnectionCapacity(principal);
    expect(hasCapacity(validPrincipal({ userId: "user-2", sessionId: "user-2-session" }))).toBe(true);
    expect(hasCapacity({ v: 1, kind: "overlay", channelId: "kanal-a", tokenId: "token-1", overlayId: null, expiresAt: null })).toBe(true);
  });

  it("rechecks the panel socket cap after concurrent authorization reads", async () => {
    const pendingAuthorizations: Array<() => void> = [];
    let deferredAuthorizationReads = 0;
    const database = {
      prepare: vi.fn((query: string) => {
        let bindings: unknown[] = [];
        const statement = {
          bind: vi.fn((...values: unknown[]) => { bindings = values; return statement; }),
          first: vi.fn(() => {
            if (!query.includes("FROM auth_sessions AS session")) return Promise.resolve(null);
            const row = {
              session_id: bindings[1],
              user_id: bindings[2],
              role: bindings[3],
            };
            return deferredAuthorizationReads < 11
              ? new Promise((resolve: (value: unknown) => void) => {
                deferredAuthorizationReads += 1;
                pendingAuthorizations.push(() => {
                  resolve(row);
                });
              })
              : Promise.resolve(row);
          }),
          all: vi.fn(() => Promise.resolve({ results: [] })),
          run: vi.fn(() => Promise.resolve({ success: true })),
        };
        return statement;
      }),
    } as unknown as D1Database;
    const object = objectFor([], database);
    const pairs = Array.from({ length: 11 }, (_, index) => ({
      0: new WebSocketPair()[0],
      1: {
        tags: ["kind:panel", "user:shared-panel-user", `session:session-${String(index)}`],
        accept: vi.fn(),
        close: vi.fn(),
        send: vi.fn(),
        serializeAttachment: vi.fn(),
        deserializeAttachment: vi.fn(),
      } as unknown as WebSocket,
    }));
    let nextPair = 0;
    vi.stubGlobal("WebSocketPair", function WebSocketPairDouble() {
      const pair = pairs[nextPair];
      nextPair += 1;
      if (pair === undefined) throw new Error("No test socket pair remains.");
      return pair;
    });

    const handshakes = Array.from({ length: 11 }, (_, index) => object.fetch(upgradeRequest(validPrincipal({
      userId: "shared-panel-user",
      sessionId: `session-${String(index)}`,
    }))));
    await vi.waitFor(() => { expect(pendingAuthorizations).toHaveLength(11); });
    pendingAuthorizations.splice(0).forEach((release) => { release(); });
    const responses = await Promise.all(handshakes);
    const state = (object as unknown as { ctx: { acceptWebSocket: ReturnType<typeof vi.fn> } }).ctx;

    expect(state.acceptWebSocket).toHaveBeenCalledTimes(10);
    expect(responses.filter(({ status }) => status === 101)).toHaveLength(10);
    expect(responses.filter(({ status }) => status === 503)).toHaveLength(1);
  });

  it("rate-limits repeated overlay handshakes per token", async () => {
    vi.useFakeTimers();
    const now = Date.parse("2026-09-21T12:00:00.000Z");
    vi.setSystemTime(now);
    const object = objectFor([]);
    const allow = (object as unknown as {
      allowOverlayHandshake: (tokenId: string, at: number) => Promise<boolean>;
    }).allowOverlayHandshake;

    const attempts = await Promise.all(Array.from({ length: 30 }, () => allow.call(object, "token-1", now)));
    expect(attempts.every(Boolean)).toBe(true);
    await expect(allow.call(object, "token-1", now)).resolves.toBe(false);
    await expect(allow.call(object, "token-2", now)).resolves.toBe(true);
    await expect(allow.call(object, "token-1", now + 60_000)).resolves.toBe(true);
  });

  it("closes sockets that send application data", () => {
    const socket = overlaySocketFor({
      v: 1,
      kind: "overlay",
      channelId: "kanal-a",
      tokenId: "token-1",
      expiresAt: null,
    });
    const object = objectFor([socket]);

    object.webSocketMessage(socket, JSON.stringify({ type: "client.message" }));

    expect(socket.close.mock.calls).toEqual([[1008, "Realtime channel is one-way"]]);
  });

  it("revokes only the connection of the affected user", async () => {
    const affected = socketFor(validPrincipal());
    const other = socketFor(validPrincipal({ userId: "user-2", sessionId: "session-2" }));
    const database = {
      prepare: () => ({ bind: () => ({ first: () => Promise.resolve(null) }) }),
    } as unknown as D1Database;
    const object = objectFor([affected, other], database);

    await object.revokeUser("user-1");

    expect(affected.close.mock.calls).toEqual([[4003, "Channel access revoked"]]);
    expect(other.close.mock.calls).toHaveLength(0);
  });

  it("does not let a delayed user revocation close a newly authorized session", async () => {
    const oldSession = socketFor(validPrincipal({ sessionId: "old-session" }));
    const newSession = socketFor(validPrincipal({ sessionId: "new-session" }));
    let bindings: unknown[] = [];
    const statement = {
      bind: vi.fn((...values: unknown[]) => {
        bindings = values;
        return statement;
      }),
      first: vi.fn(() => Promise.resolve(bindings[1] === "new-session" ? {
        session_id: "new-session",
        user_id: "user-1",
        role: "operator",
      } : null)),
    };
    const database = { prepare: vi.fn(() => statement) } as unknown as D1Database;
    const object = objectFor([oldSession, newSession], database);

    await object.revokeUser("user-1");

    expect(oldSession.close.mock.calls).toEqual([[4003, "Channel access revoked"]]);
    expect(newSession.close.mock.calls).toHaveLength(0);
  });

  it("checks the runtime alarm registry against scheduled host and module handlers", () => {
    const object = objectFor([]);
    const runtimeHandlers = (object as unknown as {
      alarmHandlers: (modules: readonly BotModule[]) => Map<string, unknown>;
    }).alarmHandlers(MODULES);
    const scheduledModuleHandlers = moduleAlarmHandlerEntries(MODULES)
      .map(({ moduleId, registration }) => `module:${moduleId}:${registration.key}`);
    const scheduledHandlers = [...CHANNEL_HOST_ALARM_HANDLER_KEYS, ...scheduledModuleHandlers];

    expect(missingAlarmHandlerKeys(scheduledHandlers, runtimeHandlers.keys())).toEqual([]);
    expect(missingAlarmHandlerKeys(
      scheduledHandlers,
      [...runtimeHandlers.keys()].filter((key) => key !== `module:chat_voting:${CHAT_VOTING_ALARM_HANDLER}`),
    )).toContain(`module:chat_voting:${CHAT_VOTING_ALARM_HANDLER}`);
    expect(missingAlarmHandlerKeys(
      scheduledHandlers,
      [...runtimeHandlers.keys()].filter((key) => key !== "channel.security_round"),
    )).toContain("channel.security_round");
  });

  it("keeps two deadlines separate, processes the earlier one and keeps the later one", async () => {
    vi.useFakeTimers();
    const jetzt = Date.parse("2026-09-21T12:00:00.000Z");
    vi.setSystemTime(jetzt);
    const object = objectFor([]);
    const storage = storageOf(object);

    storage.values.set("security_round", jetzt + 2_000);
    await object.scheduleAdPrewarning(jetzt + 4_000);
    expect(storage.setAlarm).toHaveBeenLastCalledWith(jetzt + 2_000);

    vi.setSystemTime(jetzt + 2_000);
    await object.alarm();
    expect(mocks.processAdPrewarning).not.toHaveBeenCalled();
    expect(storage.values.get("ad_prewarning")).toBe(jetzt + 4_000);
    expect(Object.keys(storage.values.get("channel:alarm_schedule") as object)).toEqual(["ad_prewarning"]);
    expect(storage.setAlarm).toHaveBeenLastCalledWith(jetzt + 4_000);

    vi.setSystemTime(jetzt + 4_000);
    await object.alarm();
    expect(mocks.processAdPrewarning).toHaveBeenCalledTimes(1);
    expect(storage.values.size).toBe(0);
    expect(storage.deleteAlarm).toHaveBeenCalled();
  });

  it("recovers a claimed alarm after the Durable Object restarts", async () => {
    vi.useFakeTimers();
    const now = Date.parse("2026-09-21T12:00:00.000Z");
    vi.setSystemTime(now);
    const firstInstance = objectFor([]);
    const storage = storageOf(firstInstance);
    const dueAt = now - 1;
    await firstInstance.scheduleAdPrewarning(dueAt);
    const entry = (storage.values.get("channel:alarm_schedule") as Record<string, {
      deadline: number;
      handler: string;
      revision?: number;
    }>).ad_prewarning;
    const internals = firstInstance as unknown as {
      claimAlarmEntry: (key: string, expected: typeof entry) => Promise<{
        deadline: number;
        claimUntil?: number;
      } | null>;
    };

    const claimed = await internals.claimAlarmEntry("ad_prewarning", entry);
    expect(claimed).toMatchObject({ deadline: dueAt, claimUntil: now + 60_000 });
    expect(storage.values.get("ad_prewarning")).toBe(now + 60_000);

    // A new instance sees the durable claim and waits for its recovery lease.
    const restarted = objectFor([], undefined, storage.values);
    await restarted.alarm();
    expect(mocks.processAdPrewarning).not.toHaveBeenCalled();
    expect(storageOf(restarted).setAlarm).toHaveBeenLastCalledWith(now + 60_000);

    vi.setSystemTime(now + 60_000);
    await restarted.alarm();

    expect(mocks.processAdPrewarning).toHaveBeenCalledOnce();
    expect(mocks.processAdPrewarning.mock.calls[0]?.[2]).toBe(dueAt);
    expect(storage.values.has("ad_prewarning")).toBe(false);
    expect(storage.values.get("channel:alarm_schedule")).toBeUndefined();
  });

  it("reconciles legacy deadline changes and deletions after a rollback", async () => {
    vi.useFakeTimers();
    const now = Date.parse("2026-09-21T12:00:00.000Z");
    vi.setSystemTime(now);
    const firstUpgrade = objectFor([]);
    const sharedDurableStorage = storageOf(firstUpgrade).values;
    await firstUpgrade.scheduleAdPrewarning(now + 10_000);

    // The old implementation changes only its legacy mirror during rollback.
    sharedDurableStorage.set("ad_prewarning", now + 20_000);
    const secondUpgrade = objectFor([], undefined, sharedDurableStorage);
    const ensureTable = (secondUpgrade as unknown as {
      ensureAlarmScheduleTable: () => Promise<Record<string, { deadline: number }>>;
    }).ensureAlarmScheduleTable;
    await expect(ensureTable.call(secondUpgrade)).resolves.toMatchObject({
      ad_prewarning: { deadline: now + 20_000 },
    });

    // A subsequent old-version clear must remove the stale table occurrence.
    await secondUpgrade.scheduleAdPrewarning(now + 30_000);
    sharedDurableStorage.delete("ad_prewarning");
    const thirdUpgrade = objectFor([], undefined, sharedDurableStorage);
    const thirdTable = await (thirdUpgrade as unknown as {
      ensureAlarmScheduleTable: () => Promise<Record<string, unknown>>;
    }).ensureAlarmScheduleTable();
    expect(thirdTable.ad_prewarning).toBeUndefined();
  });

  it("runs the security round even with an open pre-warning deadline", async () => {
    vi.useFakeTimers();
    const jetzt = Date.parse("2026-09-21T12:00:00.000Z");
    vi.setSystemTime(jetzt);
    const socket = socketFor(validPrincipal());
    const sockets = [socket];
    const prepare = vi.fn(() => {
      const statement = {
        bind: vi.fn(() => statement),
        all: vi.fn().mockResolvedValue({ results: [] }),
        first: vi.fn().mockResolvedValue(null),
      };
      return statement;
    });
    const database = { prepare } as unknown as D1Database;
    const object = objectFor(sockets, database);
    const storage = storageOf(object);
    socket.close.mockImplementation(() => { sockets.length = 0; });
    storage.values.set("security_round", jetzt - 1);
    await object.scheduleAdPrewarning(jetzt + 60_000);

    await object.alarm();

    expect(prepare).toHaveBeenCalled();
    const close = Reflect.get(socket, "close") as ReturnType<typeof vi.fn>;
    expect(close).toHaveBeenCalledWith(4003, "Authorization revoked");
    expect([...storage.values.entries()]
      .filter(([key]) => key !== "channel:alarm_schedule")
      .map(([, value]) => value)).toEqual([jetzt + 60_000]);
  });

  describe("timer scheduling interleavings (channel Durable Object)", () => {
    afterEach(() => vi.useRealTimers());

    const scheduleValuesByDatabase = new WeakMap<D1Database, Map<string, unknown>>();

    const mirrorDatabase = (): {
      database: D1Database;
      mirrors: Map<string, { nextRunAt: string | null; nextRunState: string | null; sequence: number }>;
    } => {
      let query = "";
      let bindings: unknown[] = [];
      const mirrors = new Map<string, { nextRunAt: string | null; nextRunState: string | null; sequence: number }>();
      const statement = {
        bind: vi.fn((...values: unknown[]) => { bindings = values; return statement; }),
        all: vi.fn(() => Promise.resolve({ results: [] })),
        first: vi.fn(() => {
          const values = scheduleValuesByDatabase.get(database);
          const schedule = values?.get(TIMER_DURABLE_STATE_KEY) as DurableTimerState | undefined;
          if (/FROM channel_stream_state/iu.test(query)) {
            const stream = schedule?.stream;
            return Promise.resolve(stream === undefined ? null : {
              state: stream.state,
              stream_id: stream.streamId,
              started_at: stream.startedAt,
              transition_generation: stream.generation,
            });
          }
          if (/FROM channels/iu.test(query)) return Promise.resolve({ time_zone: "Europe/Berlin" });
          const timerId = bindings[1];
          const config = typeof timerId === "string" ? schedule?.timers[timerId]?.config : undefined;
          return Promise.resolve(config === undefined ? null : {
            timer_id: config.id,
            name: config.name,
            enabled: config.enabled ? 1 : 0,
            message_text: config.messageText,
            trigger_type: config.trigger.type,
            trigger_json: JSON.stringify(config.trigger),
            chat_target: config.chatTarget ?? "source_only",
            use_channel_default_target: config.chatTarget === null ? 1 : 0,
            revision: config.revision,
            created_at: "2026-01-01T00:00:00.000Z",
            updated_at: "2026-01-01T00:00:00.000Z",
          });
        }),
        run: vi.fn(() => {
          if (/UPDATE timers\s+SET next_run_at/iu.test(query)) {
            const [nextRunAt, nextRunState, , sequence, , timerId] = bindings as [string | null, string | null, string | null, number, string, string];
            const current = mirrors.get(timerId);
            if (current === undefined || current.sequence < sequence) {
              mirrors.set(timerId, { nextRunAt, nextRunState, sequence });
            }
          }
          return Promise.resolve({ success: true, meta: { changes: 1 } });
        }),
      };
      const database = {
        prepare: vi.fn((sql: string) => { query = sql; return statement; }),
        batch: vi.fn(() => Promise.resolve([])),
      } as unknown as D1Database;
      return { database, mirrors };
    };

    const initializedTimerObject = (
      database: D1Database,
      stream: DurableTimerState["stream"],
      values = new Map<string, unknown>(),
    ): ChannelObject => {
      scheduleValuesByDatabase.set(database, values);
      const object = objectFor([], database, values);
      const state = emptyDurableTimerState();
      state.initialized = true;
      state.stream = stream;
      values.set(TIMER_DURABLE_STATE_KEY, state);
      return object;
    };

    const timerConfig = (
      id: string,
      trigger: DurableTimerConfig["trigger"],
      revision = 1,
    ): DurableTimerConfig => ({
      id,
      name: id,
      enabled: true,
      messageText: "Scheduled reminder",
      chatTarget: "all_chats",
      trigger,
      revision,
    });

    const timerStateOf = (object: ChannelObject): DurableTimerState =>
      storageOf(object).values.get(TIMER_DURABLE_STATE_KEY) as DurableTimerState;

    const timerAlarmContext = (sendChat: ModuleAlarmContext["sendChat"]): ModuleAlarmContext => ({
      renderTemplate: (text: string) => Promise.resolve({ text }),
      sendChat,
    } as unknown as ModuleAlarmContext);

    const deferred = (): { promise: Promise<void>; resolve: () => void } => {
      let resolve!: () => void;
      const promise = new Promise<void>((complete) => { resolve = complete; });
      return { promise, resolve };
    };

    const dueOccurrence = (object: ChannelObject, timerId: string) => {
      const occurrence = timerStateOf(object).timers[timerId]?.plannedOccurrence;
      if (occurrence === null || occurrence === undefined) throw new Error(`Timer ${timerId} has no planned occurrence.`);
      return occurrence;
    };

    const plannedOccurrences = (object: ChannelObject): number =>
      Object.values(timerStateOf(object).timers).filter((entry) => entry.plannedOccurrence !== null).length;

    it("keeps a newer stream_start plan when the stale send handler resumes", async () => {
      vi.useFakeTimers();
      const now = Date.parse("2026-10-12T12:00:00.000Z");
      vi.setSystemTime(now);
      const { database, mirrors } = mirrorDatabase();
      const object = initializedTimerObject(database, {
        state: "online",
        streamId: "stream-1",
        startedAt: new Date(now - 59_999).toISOString(),
        generation: 1,
      });
      const config = timerConfig("stale-stream-start", { type: "stream_start", minutes: 1 });
      await object.upsertTimerConfig(config);
      const first = dueOccurrence(object, config.id);
      vi.setSystemTime(first.identity.deadline);
      const sendEntered = deferred();
      const releaseSend = deferred();
      const acceptedPosts: string[] = [];
      const context = timerAlarmContext(async (_text, key, _attributions, stillValid) => {
        sendEntered.resolve();
        await releaseSend.promise;
        const valid = await (stillValid?.() ?? Promise.resolve(true));
        if (valid) acceptedPosts.push(key);
        return { sent: valid, reason: valid ? null : "stale_before_send", retryable: false, delivery: valid ? "delivered" : "failed" };
      });
      const firing = object.runTimerOccurrence(context, `timer:${config.id}`, first.identity.deadline,
        config.revision, first.identity, first.sequence);

      await sendEntered.promise;
      await object.transitionTimerStream({ state: "offline", streamId: null, startedAt: null, generation: 2 });
      await object.transitionTimerStream({
        state: "online",
        streamId: "stream-2",
        startedAt: new Date(Date.now()).toISOString(),
        generation: 3,
      });
      const current = dueOccurrence(object, config.id);
      releaseSend.resolve();
      await firing;

      expect(acceptedPosts).toEqual([]);
      expect(dueOccurrence(object, config.id)).toEqual(current);
      expect(plannedOccurrences(object)).toBe(1);
      expect(mirrors.get(config.id)).toEqual({
        nextRunAt: new Date(current.identity.deadline).toISOString(),
        nextRunState: null,
        sequence: timerStateOf(object).timers[config.id]?.mirrorSequence,
      });
    });

    it("does not restart interval cadence when a claimed alarm resumes after a generation change", async () => {
      vi.useFakeTimers();
      const now = Date.parse("2026-10-12T12:00:00.000Z");
      vi.setSystemTime(now);
      const { database, mirrors } = mirrorDatabase();
      const object = initializedTimerObject(database, {
        state: "online",
        streamId: "stream-1",
        startedAt: new Date(now - 60_000).toISOString(),
        generation: 1,
      });
      const config = timerConfig("stale-interval", { type: "interval", live: { minutes: 10 } });
      await object.upsertTimerConfig(config);
      const first = dueOccurrence(object, config.id);
      vi.setSystemTime(first.identity.deadline);
      const sendEntered = deferred();
      const releaseSend = deferred();
      const acceptedPosts: string[] = [];
      const context = timerAlarmContext(async (_text, key, _attributions, stillValid) => {
        sendEntered.resolve();
        await releaseSend.promise;
        const valid = await (stillValid?.() ?? Promise.resolve(true));
        if (valid) acceptedPosts.push(key);
        return { sent: valid, reason: valid ? null : "stale_before_send", retryable: false, delivery: valid ? "delivered" : "failed" };
      });
      const firing = object.runTimerOccurrence(context, `timer:${config.id}`, first.identity.deadline,
        config.revision, first.identity, first.sequence);

      await sendEntered.promise;
      await object.transitionTimerStream({ state: "offline", streamId: null, startedAt: null, generation: 2 });
      await object.transitionTimerStream({
        state: "online",
        streamId: "stream-2",
        startedAt: new Date(Date.now()).toISOString(),
        generation: 3,
      });
      const current = dueOccurrence(object, config.id);
      releaseSend.resolve();
      await firing;

      expect(acceptedPosts).toEqual([]);
      expect(dueOccurrence(object, config.id)).toEqual(current);
      expect(current.identity.deadline).toBe(Date.now() + 10 * 60_000);
      expect(plannedOccurrences(object)).toBe(1);
      expect(mirrors.get(config.id)).toEqual({
        nextRunAt: new Date(current.identity.deadline).toISOString(),
        nextRunState: "live",
        sequence: timerStateOf(object).timers[config.id]?.mirrorSequence,
      });
    });

    it("preserves time-of-day and before-event plans across stream transitions", async () => {
      vi.useFakeTimers();
      const now = Date.parse("2026-10-12T12:00:00.000Z");
      vi.setSystemTime(now);
      const { database } = mirrorDatabase();
      const object = initializedTimerObject(database, {
        state: "online",
        streamId: "stream-1",
        startedAt: new Date(now - 60_000).toISOString(),
        generation: 1,
      });
      await object.upsertTimerConfig(timerConfig("daily-plan", {
        type: "time_of_day", time: "14:00", weekdays: [], alsoOffline: true,
      }));
      const daily = dueOccurrence(object, "daily-plan");
      const eventConfig = timerConfig("event-plan", {
        type: "before_event", sourceId: "schedule.release", minutes: 10,
      });
      const eventOccurrence = {
        identity: {
          timerId: eventConfig.id,
          revision: eventConfig.revision,
          triggerType: "before_event",
          state: null,
          streamId: null,
          generation: null,
          deadline: now + 60 * 60_000,
        },
        sequence: 1,
      };
      const state = timerStateOf(object);
      state.timers[eventConfig.id] = {
        config: eventConfig,
        plannedOccurrence: eventOccurrence,
        inFlightClaim: null,
        planSequence: 1,
        mirrorSequence: 1,
        activityBaselines: { ...state.activityCounts },
        lastRunAt: null,
        refreshAt: null,
      };

      await object.transitionTimerStream({ state: "offline", streamId: null, startedAt: null, generation: 2 });

      expect(dueOccurrence(object, "daily-plan")).toEqual(daily);
      expect(dueOccurrence(object, "event-plan")).toEqual(eventOccurrence);
      expect(plannedOccurrences(object)).toBe(2);
    });

    it("does not count offline chat toward a live interval's activity threshold", async () => {
      vi.useFakeTimers();
      const now = Date.parse("2026-10-12T12:00:00.000Z");
      vi.setSystemTime(now);
      const { database } = mirrorDatabase();
      const object = initializedTimerObject(database, {
        state: "offline",
        streamId: null,
        startedAt: null,
        generation: 1,
      });
      await object.recordChatActivity();
      const config = timerConfig("live-threshold", {
        type: "interval", live: { minutes: 1, minimumMessages: 1 },
      });
      await object.upsertTimerConfig(config);
      await object.transitionTimerStream({
        state: "online", streamId: "stream-1", startedAt: new Date(now).toISOString(), generation: 2,
      });
      const occurrence = dueOccurrence(object, config.id);
      vi.setSystemTime(occurrence.identity.deadline);
      const sends: string[] = [];
      const context = timerAlarmContext((_text, key) => {
        sends.push(key);
        return Promise.resolve({ sent: true, reason: null, retryable: false, delivery: "delivered" });
      });

      await object.runTimerOccurrence(context, `timer:${config.id}`, occurrence.identity.deadline,
        config.revision, occurrence.identity, occurrence.sequence);

      expect(sends).toEqual([]);
      expect(timerStateOf(object).timers[config.id]?.lastRunAt).toBeNull();
      expect(timerStateOf(object).timers[config.id]?.plannedOccurrence).not.toBeNull();
    });
  });
});

const CHANNEL_JOBS_TEST_MODULE_ID = "channel_jobs_test";
const CHANNEL_JOBS_TEST_ALARM_KEY = "run";
const channelJobsTestRegistration: ChannelJobRegistration = {
  id: `module:${CHANNEL_JOBS_TEST_MODULE_ID}:${CHANNEL_JOBS_TEST_ALARM_KEY}`,
  handlerKey: `module:${CHANNEL_JOBS_TEST_MODULE_ID}:${CHANNEL_JOBS_TEST_ALARM_KEY}`,
  intervalMs: 60_000,
  label: { de: "Test job", en: "Test job" },
  requiredScopes: [],
  retryDelaysMs: [1_000],
};

const channelJobsTestModule = (handle: () => Promise<unknown>): BotModule => ({
  id: CHANNEL_JOBS_TEST_MODULE_ID,
  alarms: [{
    key: CHANNEL_JOBS_TEST_ALARM_KEY,
    job: {
      intervalMs: channelJobsTestRegistration.intervalMs,
      label: channelJobsTestRegistration.label,
      requiredScopes: channelJobsTestRegistration.requiredScopes,
    },
    retryDelaysMs: [1_000],
    handle: async () => await handle(),
    onScheduleInputsChanged: () => Promise.resolve(),
  }],
} as unknown as BotModule);

type ChannelJobsTestInternals = {
  registeredChannelJobs: () => Promise<ChannelJobRegistration[]>;
  channelJobStore: () => ChannelJobStore;
  publishChannelJobStatusChanged: () => Promise<void>;
  alarmHandlers: (modules: readonly BotModule[]) => ReadonlyMap<string, unknown>;
  dispatchDueAlarmEntries: (now: number, nowIso: string, handlers: ReadonlyMap<string, unknown>) => Promise<void>;
  claimAlarmEntry: (key: string, entry: unknown) => Promise<unknown>;
};

describe("ChannelObject channel jobs", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("skips Discord schema access when disabled and memoizes it when lifecycle recovery may be needed", async () => {
    const enabledModules: { results: Array<{ module_id: string }> } = { results: [] };
    const database = {
      prepare: vi.fn(() => ({
        bind: vi.fn(() => ({ all: vi.fn(() => Promise.resolve(enabledModules)) })),
      })),
    } as unknown as D1Database;
    const object = objectFor([], database, new Map(), "discord-job-registration");
    const internals = object as unknown as ChannelJobsTestInternals;
    const schemaCreateCount = (): number => storageOf(object).sql.exec.mock.calls.filter(([query]) =>
      /CREATE (?:TABLE|INDEX) IF NOT EXISTS discord_/iu.test(query),
    ).length;

    await internals.registeredChannelJobs();
    expect(schemaCreateCount()).toBe(0);

    storageOf(object).kv.put("discord:lifecycle_may_exist", true);
    await internals.registeredChannelJobs();
    expect(schemaCreateCount()).toBeGreaterThan(0);
    expect(storageOf(object).kv.get("discord:lifecycle_may_exist")).toBeUndefined();
    const initializedSchemaCreateCount = schemaCreateCount();

    enabledModules.results = [{ module_id: "discord" }];
    await internals.registeredChannelJobs();
    expect(schemaCreateCount()).toBe(initializedSchemaCreateCount);
  });

  it("does not run a due job after its module has been disabled", async () => {
    vi.useFakeTimers();
    const now = Date.parse("2026-11-24T12:00:00.000Z");
    vi.setSystemTime(now);
    const handler = vi.fn(() => Promise.resolve({ summary: { de: "Reconciled", en: "Reconciled" } }));
    const object = objectFor([]);
    const internals = object as unknown as ChannelJobsTestInternals;
    internals.registeredChannelJobs = vi.fn(() => Promise.resolve([]));
    const handlers = internals.alarmHandlers([channelJobsTestModule(handler)]);
    internals.alarmHandlers = vi.fn(() => handlers);
    const claim = vi.spyOn(internals, "claimAlarmEntry");
    const moduleJobCheck = vi.spyOn(MODULES, "some").mockReturnValue(true);
    const alarmKey = channelJobAlarmKey(channelJobsTestRegistration.id);
    storageOf(object).values.set("channel:alarm_schedule", {
      [alarmKey]: { deadline: now, handler: channelJobsTestRegistration.handlerKey, revision: 1 },
    });

    try {
      await object.alarm();

      expect(handler).not.toHaveBeenCalled();
      expect(claim).not.toHaveBeenCalled();
      const alarmTable = storageOf(object).values.get("channel:alarm_schedule") as Record<string, unknown> | undefined;
      expect(alarmTable?.[alarmKey]).toBeUndefined();
    } finally {
      moduleJobCheck.mockRestore();
    }
  });

  it("dispatches a due non-job alarm while channel job reconciliation is locked", async () => {
    vi.useFakeTimers();
    const now = Date.parse("2026-11-24T12:00:00.000Z");
    vi.setSystemTime(now);
    const object = objectFor([]);
    const internals = object as unknown as ChannelJobsTestInternals;
    let releaseRegistrationRead!: (registrations: ChannelJobRegistration[]) => void;
    const registrationRead = new Promise<ChannelJobRegistration[]>((resolve) => {
      releaseRegistrationRead = resolve;
    });
    let registrationReadStarted = false as boolean;
    internals.registeredChannelJobs = vi.fn(() => {
      registrationReadStarted = true;
      return registrationRead;
    });
    internals.publishChannelJobStatusChanged = vi.fn().mockResolvedValue(undefined);
    internals.channelJobStore().ensureJob(channelJobsTestRegistration, now);
    internals.channelJobStore().pause(channelJobsTestRegistration.id, now);
    const handlers = internals.alarmHandlers([channelJobsTestModule(() => Promise.resolve({
      summary: { de: "Reconciled", en: "Reconciled" },
    }))]);
    internals.alarmHandlers = vi.fn(() => handlers);
    mocks.processAdPrewarning.mockClear();
    const moduleJobCheck = vi.spyOn(MODULES, "some").mockReturnValue(true);
    let pendingList: Promise<unknown> | undefined;
    let alarm: Promise<void> | undefined;

    try {
      await object.scheduleAdPrewarning(now - 1);
      const alarmTable = storageOf(object).values.get("channel:alarm_schedule") as Record<string, unknown>;
      storageOf(object).values.set("channel:alarm_schedule", {
        ...alarmTable,
        "host:schedule_inputs_changed:event_times": {
          deadline: now - 3,
          handler: MODULE_SCHEDULE_INPUTS_CHANGED_HANDLER,
          revision: 1,
        },
        [channelJobAlarmKey(channelJobsTestRegistration.id)]: {
          deadline: now - 2,
          handler: channelJobsTestRegistration.handlerKey,
          revision: 1,
        },
      });
      pendingList = object.listChannelJobs();
      for (let turn = 0; turn < 20 && !registrationReadStarted; turn += 1) await Promise.resolve();
      expect(registrationReadStarted).toBe(true);

      alarm = object.alarm();
      for (let turn = 0; turn < 1000 && !mocks.processAdPrewarning.mock.calls.length; turn += 1) {
        await Promise.resolve();
      }
      expect(mocks.processAdPrewarning).toHaveBeenCalledOnce();
    } finally {
      releaseRegistrationRead([]);
      await Promise.all([
        ...(pendingList === undefined ? [] : [pendingList]),
        ...(alarm === undefined ? [] : [alarm]),
      ]);
      moduleJobCheck.mockRestore();
    }
    expect(internals.channelJobStore().status(channelJobsTestRegistration.id)).toMatchObject({
      state: "paused",
      reconcileNeeded: true,
    });
  });

  it("serializes a stale disabled registration read before activation and pause reconciliation", async () => {
    vi.useFakeTimers();
    const now = Date.parse("2026-11-24T12:00:00.000Z");
    vi.setSystemTime(now);
    const object = objectFor([]);
    const internals = object as unknown as ChannelJobsTestInternals;
    let resolveStaleRead!: (registrations: ChannelJobRegistration[]) => void;
    const staleRegistrationRead = new Promise<ChannelJobRegistration[]>((resolve) => { resolveStaleRead = resolve; });
    let firstReadStarted = false as boolean;
    let registrationReadCount = 0;
    internals.registeredChannelJobs = vi.fn(() => {
      registrationReadCount += 1;
      if (!firstReadStarted) {
        firstReadStarted = true;
        return staleRegistrationRead;
      }
      return Promise.resolve([channelJobsTestRegistration]);
    });
    internals.publishChannelJobStatusChanged = vi.fn().mockResolvedValue(undefined);
    const moduleJobCheck = vi.spyOn(MODULES, "some").mockReturnValue(true);
    try {
      const staleList = object.listChannelJobs();
      while (!firstReadStarted) await Promise.resolve();

      const activation = object.syncChannelJobSchedules();
      let pauseCompleted = false;
      const pause = object.pauseChannelJob(channelJobsTestRegistration.id).then((status) => {
        pauseCompleted = true;
        return status;
      });
      for (let turn = 0; turn < 20; turn += 1) await Promise.resolve();
      expect(registrationReadCount).toBe(1);
      expect(pauseCompleted).toBe(false);

      resolveStaleRead([]);
      await Promise.all([staleList, activation, pause]);

      expect(internals.channelJobStore().status(channelJobsTestRegistration.id)).toMatchObject({ state: "paused" });
      const alarmTable = storageOf(object).values.get("channel:alarm_schedule") as Record<string, unknown> | undefined;
      expect(alarmTable?.[channelJobAlarmKey(channelJobsTestRegistration.id)]).toBeUndefined();
    } finally {
      moduleJobCheck.mockRestore();
    }
  });

  it("keeps a paused row through disable and re-enable reconciliation", async () => {
    vi.useFakeTimers();
    const now = Date.parse("2026-11-24T12:00:00.000Z");
    vi.setSystemTime(now);
    const object = objectFor([]);
    const internals = object as unknown as ChannelJobsTestInternals;
    let enabled = true;
    internals.registeredChannelJobs = vi.fn(() =>
      Promise.resolve(enabled ? [channelJobsTestRegistration] : []),
    );
    internals.publishChannelJobStatusChanged = vi.fn().mockResolvedValue(undefined);
    const moduleJobCheck = vi.spyOn(MODULES, "some").mockReturnValue(true);
    try {
      await object.pauseChannelJob(channelJobsTestRegistration.id);
      expect(internals.channelJobStore().status(channelJobsTestRegistration.id)?.state).toBe("paused");

      enabled = false;
      await object.syncChannelJobSchedules();
      expect(internals.channelJobStore().status(channelJobsTestRegistration.id)?.state).toBe("paused");
      await expect(object.listChannelJobs()).resolves.toEqual([]);

      enabled = true;
      await object.syncChannelJobSchedules();
      expect(internals.channelJobStore().status(channelJobsTestRegistration.id)?.state).toBe("paused");
      const reenabledJobs = await object.listChannelJobs();
      expect(reenabledJobs).toHaveLength(1);
      expect(reenabledJobs[0]).toMatchObject({
        id: channelJobsTestRegistration.id,
        state: "paused",
      });
      const alarmTable = storageOf(object).values.get("channel:alarm_schedule") as Record<string, unknown> | undefined;
      expect(alarmTable?.[channelJobAlarmKey(channelJobsTestRegistration.id)]).toBeUndefined();
    } finally {
      moduleJobCheck.mockRestore();
    }
  });

  it("retries a failed handler that returns after its lease expires", async () => {
    vi.useFakeTimers();
    const now = Date.parse("2026-11-24T12:00:00.000Z");
    vi.setSystemTime(now);
    const handler = vi.fn(() => {
      vi.setSystemTime(now + 60_001);
      return Promise.resolve({ ok: false, code: "unknown" });
    });
    const object = objectFor([]);
    const internals = object as unknown as ChannelJobsTestInternals;
    internals.publishChannelJobStatusChanged = vi.fn().mockResolvedValue(undefined);
    internals.registeredChannelJobs = vi.fn(() => Promise.resolve([channelJobsTestRegistration]));
    const handlers = internals.alarmHandlers([channelJobsTestModule(handler)]);
    const alarmKey = channelJobAlarmKey(channelJobsTestRegistration.id);
    storageOf(object).values.set("channel:alarm_schedule", {
      [alarmKey]: { deadline: now, handler: channelJobsTestRegistration.handlerKey, revision: 1 },
    });

    await internals.dispatchDueAlarmEntries(now, new Date(now).toISOString(), handlers);

    expect(handler).toHaveBeenCalledOnce();
    expect(internals.channelJobStore().status(channelJobsTestRegistration.id)).toMatchObject({
      state: "failed",
      errorCode: "lease_expired",
      errorTextKey: "lease_expired",
    });
    expect(storageOf(object).values.get("channel:alarm_schedule")).toMatchObject({
      [alarmKey]: { nextAttemptAt: now + 61_001, failures: 1 },
    });
    expect(storageOf(object).setAlarm).toHaveBeenLastCalledWith(now + 61_001);
  });

  it("skips a due paused job and runs it once after resume", async () => {
    vi.useFakeTimers();
    const now = Date.parse("2026-11-24T12:00:00.000Z");
    vi.setSystemTime(now);
    const handler = vi.fn(() => Promise.resolve({ summary: { de: "Reconciled", en: "Reconciled" } }));
    const object = objectFor([]);
    const internals = object as unknown as ChannelJobsTestInternals;
    internals.registeredChannelJobs = vi.fn(() => Promise.resolve([channelJobsTestRegistration]));
    internals.publishChannelJobStatusChanged = vi.fn().mockResolvedValue(undefined);
    const moduleJobCheck = vi.spyOn(MODULES, "some").mockReturnValue(true);
    try {
      await object.pauseChannelJob(channelJobsTestRegistration.id);
      const alarmKey = channelJobAlarmKey(channelJobsTestRegistration.id);
      const handlers = internals.alarmHandlers([channelJobsTestModule(handler)]);
      storageOf(object).values.set("channel:alarm_schedule", {
        [alarmKey]: { deadline: now, handler: channelJobsTestRegistration.handlerKey, revision: 1 },
      });

      const claim = vi.spyOn(internals, "claimAlarmEntry");

      await internals.dispatchDueAlarmEntries(now, new Date(now).toISOString(), handlers);
      expect(handler).not.toHaveBeenCalled();
      // The dispatcher itself must skip a paused job; the store guard alone would still claim the alarm.
      expect(claim).not.toHaveBeenCalled();

      await expect(object.resumeChannelJob(channelJobsTestRegistration.id)).resolves.toBe("scheduled");
      await internals.dispatchDueAlarmEntries(now, new Date(now).toISOString(), handlers);

      expect(handler).toHaveBeenCalledOnce();
      expect(internals.channelJobStore().status(channelJobsTestRegistration.id)).toMatchObject({ state: "idle" });
    } finally {
      moduleJobCheck.mockRestore();
    }
  });
});
