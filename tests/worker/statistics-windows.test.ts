import { env } from "cloudflare:workers";
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { statisticsTextFragments } from "../../src/modules/statistics/domain";
import { statisticsSettingsSchema } from "../../src/modules/statistics/contracts";
import { statisticsModule } from "../../src/modules/statistics";
import { mergeStatisticsWordBatch } from "../../src/modules/statistics/service";
import { ChannelObject } from "../../src/worker/durable/ChannelObject";
import { dispatchEventSubNotification } from "../../src/worker/dispatch";
import { writeEventSubStreamState } from "../../src/worker/db/stream-state";
import { notifyModuleScheduleInputsChanged } from "../../src/worker/module-schedules";
import { insertPointChannel, runMigrations } from "./points-test-helpers";

// These tests run the real Durable Object SQLite statements and the real module alarm handler.
const worker = env as unknown as Env;
const WINDOW_MS = 300_000;
// The faked clock sits in the platform's near future, so an alarm armed for "the next boundary" or for the
// current window is never already due and cannot fire between two steps of a test; only explicit runs flush.
// It sits exactly on a window boundary: runModuleAlarm passes the clock as the alarm deadline, and the handler
// only completes windows for a boundary-aligned deadline. Off a boundary an explicit run flushes nothing, and
// the test would depend on the platform alarm for the already-past window winning the race against it.
const TEST_NOW = (Math.floor(Date.now() / WINDOW_MS) + 1) * WINDOW_MS;
const currentWindowStart = (): number => Math.floor(Date.now() / WINDOW_MS) * WINDOW_MS;
const iso = (time: number): string => new Date(time).toISOString();
const stubs = new Set<DurableObjectStub>();
const deferred = (): { promise: Promise<void>; resolve: () => void } => {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
};

const statisticsObject = (channelId: string) => {
  const stub = worker.CHANNEL.get(worker.CHANNEL.idFromName(channelId));
  stubs.add(stub);
  return stub;
};

interface StatisticsWordObject {
  recordChatActivity(
    chatterUserId: string | null,
    needsActiveChatters: boolean,
    statistics: {
      windowStart: string; receivedAt: string; emotes: number; streamId: string; textFragments: readonly string[];
      chatterUserId?: string | null; chatterUserLogin?: string | null; messageText?: string | null;
    },
  ): Promise<number>;
  readStatisticsWordCounts(streamId: string): Promise<Array<{ word: string; count: number; lastSeenAt: string }>>;
  readStatisticsWordStreamCounts(streamId?: string): Promise<{
    streamId: string;
    words: readonly { word: string; displayWord: string; count: number; lastSeenAt: string }[];
  } | null>;
  readStatisticsWordCountsByBatch(streamId: string): Promise<readonly {
    batch: number;
    words: readonly { word: string; displayWord: string; count: number; lastSeenAt: string }[];
  }[]>;
  readStatisticsWordCountForLookup(streamId: string, word: string): Promise<{
    batches: readonly {
      batch: number;
      words: readonly { word: string; displayWord: string; count: number; lastSeenAt: string }[];
    }[];
    streamWord: { word: string; displayWord: string; count: number; lastSeenAt: string } | null;
    bufferedWord: { word: string; displayWord: string; count: number; lastSeenAt: string } | null;
  }>;
  readStatisticsWindow(windowStart: string): Promise<{
    messages: number;
    emotes: number;
  } | null>;
  markStatisticsWordStreamEnded(streamId: string, endedAt: string): Promise<void>;
  listMergeableStatisticsWordBuckets(
    streamState: "online" | "offline" | "unknown",
    streamId: string | null,
    idleBefore: number,
  ): Promise<Array<{ streamId: string; batch: number }>>;
  prepareStatisticsWordBucketForMerge(
    bucket: { streamId: string; batch: number },
    streamState: "online" | "offline" | "unknown",
    streamId: string | null,
    idleBefore: number,
  ): Promise<{ words: Array<{ word: string; displayWord: string; count: number; lastSeenAt: string }> } | null>;
  deleteStatisticsWordBucket(bucket: { streamId: string; batch: number }): Promise<void>;
  pruneExpiredStatisticsWordStreams(now: number): Promise<void>;
  hasStatisticsWordStreams(): Promise<boolean>;
}

interface StatisticsClipImportObject {
  markStatisticsClipImportPending(streamId: string, startedAt: string | null, endedAt: string): Promise<void>;
  listReadyStatisticsClipImports(now: number): Promise<readonly { streamId: string; startedAt: string | null; endedAt: string }[]>;
  completeStatisticsClipImport(streamId: string, endedAt: string): Promise<void>;
  pruneExpiredStatisticsClipImports(now: number): Promise<void>;
  hasStatisticsClipImports(): Promise<boolean>;
}

interface StatisticsStreamTransitionObject {
  getModuleAlarmDeadline(moduleId: string, alarmKey: string): Promise<number | null>;
  scheduleModuleAlarm(moduleId: string, handlerKey: string, alarmKey: string, deadline: number): Promise<void>;
  transitionTimerStream(stream: {
    state: "offline";
    streamId: null;
    startedAt: null;
    generation: number;
    endedSession: { streamId: string; startedAt: string | null; endedAt: string };
  }): Promise<void>;
  listReadyStatisticsClipImports(now: number): Promise<readonly { streamId: string; startedAt: string | null; endedAt: string }[]>;
  hasStatisticsClipImports(): Promise<boolean>;
}

// The RPC type of an `unknown` result is not thenable for the linter, but the call is a promise.
const runWindowAlarm = async (object: ReturnType<typeof statisticsObject>): Promise<void> => {
  await (object.runModuleAlarm("statistics", "window", "window") as unknown as Promise<unknown>);
};

// The platform fires the refresh alarm on its own as soon as it is queued, so runDurableObjectAlarm can
// find nothing left to run while that invocation is still mid-flight. Wait until the host has retired
// the schedule-input entry, which only happens after the module handlers finished.
const settleScheduleRefresh = async (object: ReturnType<typeof statisticsObject>): Promise<void> => {
  await vi.waitFor(async () => {
    const pending = await runInDurableObject(object, async (_instance, state) => {
      const table = await state.storage.get<Record<string, unknown>>("channel:alarm_schedule");
      return Object.keys(table ?? {}).filter((key) => key.startsWith("host:schedule_inputs_changed"));
    });
    expect(pending).toEqual([]);
  }, { timeout: 5_000, interval: 10 });
};

const pastWindowStart = (): number => Math.floor((Date.now() - 20 * 60_000) / WINDOW_MS) * WINDOW_MS;

const statisticsRows = async (channelId: string) => (await worker.DB.prepare(
  `SELECT stream_id, window_start, messages, emotes, viewer_count, chatters, active_chatters
     FROM channel_statistics WHERE channel_id = ? ORDER BY window_start`,
).bind(channelId).all()).results;

describe("statistics windows in the channel object", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(TEST_NOW);
  });

  beforeAll(async () => {
    await runMigrations();
  });

  afterEach(async () => {
    // A scheduled platform alarm must not fire after the test body.
    await Promise.all([...stubs].map((stub) => runInDurableObject(stub, async (_object, state) => {
      await state.storage.deleteAlarm();
    })));
    stubs.clear();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("executes a leading-space word command without counting either command token", async () => {
    const channelId = `statistics-leading-command-${crypto.randomUUID()}`;
    await insertPointChannel(channelId);
    const streamId = `word-stream-leading-command-${crypto.randomUUID()}`;
    const userId = `fictional-viewer-${crypto.randomUUID()}`;
    const messageId = `fictional-message-${crypto.randomUUID()}`;
    const receivedAt = iso(Date.now());
    await writeEventSubStreamState(worker.DB, channelId, "online", receivedAt, receivedAt, streamId);
    const settings = statisticsSettingsSchema.parse({ wordCommand: { enabled: true } });
    await worker.DB.prepare(
      "INSERT INTO channel_modules (channel_id, module_id, enabled, settings, revision) VALUES (?, 'statistics', 1, ?, 1)",
    ).bind(channelId, JSON.stringify(settings)).run();
    const stub = statisticsObject(channelId);
    const object = stub as unknown as StatisticsWordObject;
    const recordChatActivity = vi.spyOn(ChannelObject.prototype, "recordChatActivity");
    const readWordCount = vi.spyOn(ChannelObject.prototype, "readStatisticsWordCountForLookup");
    const text = " !wort faaak";

    await dispatchEventSubNotification(worker, {
      channelId,
      subscriptionType: "channel.chat.message",
      triggerId: messageId,
      receivedAt,
      payload: {
        broadcaster_user_id: channelId,
        broadcaster_user_login: "statisticschannel",
        chatter_user_id: userId,
          chatter_user_login: "viewer_anna",
          chatter_user_name: "Viewer Anna",
        message_id: messageId,
        message: { text, fragments: [{ type: "text", text }] },
        badges: [],
      },
    }, () => Promise.resolve(new Response(null, { status: 200 })), [statisticsModule]);

    expect(recordChatActivity).toHaveBeenCalledWith(userId, true, expect.objectContaining({
      textFragments: [text.trim()],
      chatterUserId: userId,
      chatterUserLogin: "viewer_anna",
      messageText: text.trim(),
    }));
    expect(readWordCount).toHaveBeenCalledWith(streamId, "fak");
    await expect(object.readStatisticsWordCountsByBatch(streamId)).resolves.toEqual([]);
  });

  it("writes an offline window with absolute totals and raises it for a late message", async () => {
    const channelId = "statistics-window-offline";
    await insertPointChannel(channelId);
    const windowStart = pastWindowStart();
    const endedAt = windowStart + 200_000;
    await writeEventSubStreamState(worker.DB, channelId, "offline", iso(endedAt), null);
    const object = statisticsObject(channelId);
    const message = (offset: number, emotes: number) => ({
      windowStart: iso(windowStart),
      receivedAt: iso(windowStart + offset),
      emotes,
      streamId: "stream-1",
    });

    await object.recordChatActivity("viewer-1", true, message(90_000, 2));
    await object.recordChatActivity("viewer-2", true, message(120_000, 2));
    await runWindowAlarm(object);

    const first = await statisticsRows(channelId);
    expect(first).toEqual([{
      stream_id: "stream-1",
      window_start: iso(windowStart),
      messages: 2,
      emotes: 4,
      viewer_count: null,
      chatters: null,
      active_chatters: null,
    }]);

    // A repeated alarm run writes the same absolute totals, never a doubled or lowered row.
    await runWindowAlarm(object);
    expect(await statisticsRows(channelId)).toEqual(first);

    await object.recordChatActivity("viewer-3", true, message(150_000, 1));
    await runWindowAlarm(object);
    const [late] = await statisticsRows(channelId);
    expect(late).toMatchObject({ messages: 3, emotes: 5 });
  });

  it("keeps one window per epoch slot across an offline/online flap", async () => {
    const channelId = "statistics-window-flap";
    await insertPointChannel(channelId);
    const windowStart = pastWindowStart();
    await writeEventSubStreamState(worker.DB, channelId, "offline", iso(windowStart + 250_000), null);
    const object = statisticsObject(channelId);
    const message = (offset: number) => ({
      windowStart: iso(windowStart),
      receivedAt: iso(windowStart + offset),
      emotes: 0,
      streamId: "stream-2",
    });

    await object.recordChatActivity(null, false, message(20_000));
    await object.recordChatActivity(null, false, message(160_000));
    await runWindowAlarm(object);

    expect(await statisticsRows(channelId)).toMatchObject([{
      window_start: iso(windowStart),
      messages: 2,
    }]);
  });

  it("buffers counts until the alarm and enforces the persisted 20,000-word stream cap", async () => {
    const channelId = "statistics-word-cap";
    await insertPointChannel(channelId);
    const stub = statisticsObject(channelId);
    const object = statisticsObject(channelId) as unknown as StatisticsWordObject;
    const streamId = "word-stream-cap";
    const timestamp = iso(Date.now());
    await object.recordChatActivity(null, false, {
      windowStart: iso(pastWindowStart()), receivedAt: timestamp, emotes: 0, streamId, textFragments: [],
    });
    await runInDurableObject(stub, (_object, state) => {
      state.storage.sql.exec(
        `INSERT OR REPLACE INTO statistics_word_streams (stream_id, distinct_words, ended_at, expires_at, current_batch)
         VALUES (?, 20000, NULL, ?, 1)`,
        streamId,
        Date.now() + 24 * 60 * 60_000,
      );
      state.storage.sql.exec(
        `WITH RECURSIVE sequence(value) AS (
           VALUES (0) UNION ALL SELECT value + 1 FROM sequence WHERE value < 19999
         )
         INSERT INTO statistics_word_seen (stream_id, word)
         SELECT ?, 'term' || printf('%05d', value) FROM sequence`,
        streamId,
      );
      state.storage.sql.exec(
        `INSERT INTO statistics_word_counts
           (stream_id, batch, word, count, last_seen_at, last_increment_at)
         VALUES (?, 1, 'term00000', 1, ?, ?)`,
        streamId,
        timestamp,
        Date.now() - 1,
      );
    });
    await object.recordChatActivity(null, false, {
      windowStart: iso(pastWindowStart()),
      receivedAt: timestamp,
      emotes: 0,
      streamId,
      textFragments: ["term00000 overflowword"],
    });

    // Only the seeded row is persisted; the new increment waits in memory for the alarm.
    await expect(object.readStatisticsWordCounts(streamId)).resolves.toEqual([
      { word: "term00000", count: 1, lastSeenAt: timestamp },
    ]);
    await runWindowAlarm(stub);

    await expect(object.readStatisticsWordCounts(streamId)).resolves.toEqual([
      { word: "term00000", count: 2, lastSeenAt: timestamp },
    ]);
    await expect(runInDurableObject(stub, (_object, state) =>
      state.storage.sql.exec<{ count: number }>(
        "SELECT COUNT(*) AS count FROM statistics_word_seen WHERE stream_id = ?", streamId,
      ).one().count)).resolves.toBe(20_000);
  });

  it("flushes more than 100 buffered words through bounded multi-row upserts", async () => {
    const channelId = "statistics-word-flush-batches";
    await insertPointChannel(channelId);
    const stub = statisticsObject(channelId);
    const object = stub as unknown as StatisticsWordObject;
    const streamId = "word-stream-flush-batches";
    const words = Array.from({ length: 120 }, (_unused, index) => `chunkword${String(index).padStart(3, "0")}`);

    for (let offset = 0; offset < words.length; offset += 20) {
      await object.recordChatActivity(null, false, {
        windowStart: iso(pastWindowStart()),
        receivedAt: iso(Date.now()),
        emotes: 0,
        streamId,
        textFragments: [words.slice(offset, offset + 20).join(" ")],
      });
    }
    await runWindowAlarm(stub);

    await expect(runInDurableObject(stub, (_object, state) =>
      state.storage.sql.exec<{ count: number; max_batch: number }>(
        "SELECT COUNT(*) AS count, MAX(batch) AS max_batch FROM statistics_word_counts WHERE stream_id = ?",
        streamId,
      ).one())).resolves.toEqual({ count: 120, max_batch: 1 });
  });

  it("persists Unicode words once per message at the alarm and loses only unflushed counts on eviction", async () => {
    const channelId = "statistics-word-eviction";
    await insertPointChannel(channelId);
    const stub = statisticsObject(channelId);
    const object = stub as unknown as StatisticsWordObject;
    const streamId = "word-stream-eviction";
    const receivedAt = iso(Date.now());
    const record = (text: string) => object.recordChatActivity(null, false, {
      windowStart: iso(pastWindowStart()), receivedAt, emotes: 0, streamId, textFragments: [text],
    });

    await record("İstanbul नमस्ते हिन्दी groß Straße 😊 😊 heute heute");
    await record("heute");
    await runWindowAlarm(stub);
    await expect(object.readStatisticsWordCounts(streamId)).resolves.toEqual([
      { word: "heute", count: 2, lastSeenAt: receivedAt },
      { word: "groß", count: 1, lastSeenAt: receivedAt },
      { word: "straße", count: 1, lastSeenAt: receivedAt },
      { word: "i̇stanbul", count: 1, lastSeenAt: receivedAt },
      { word: "नमस्ते", count: 1, lastSeenAt: receivedAt },
      { word: "हिन्दी", count: 1, lastSeenAt: receivedAt },
    ].sort((left, right) => right.count - left.count || (left.word < right.word ? -1 : 1)));

    await record("lostword lostword");
    // Eviction drops every in-memory field and keeps the SQLite rows; emulate exactly that.
    await runInDurableObject(stub, (instance) => {
      const buffers = instance as unknown as Record<string, Map<string, unknown>>;
      for (const name of ["statisticsWordCounts", "statisticsWordWordsByStream", "statisticsWordNewDistinctByStream",
        "statisticsWordStreamEndedAt"]) buffers[name]?.clear();
    });
    await runWindowAlarm(stub);
    const words = await object.readStatisticsWordCounts(streamId);
    expect(words.map(({ word }) => word)).not.toContain("lostword");
    expect(words).toHaveLength(6);
  });

  it("keeps one first-seen display spelling in the buffer across later variants", async () => {
    const channelId = "statistics-word-first-display";
    await insertPointChannel(channelId);
    const stub = statisticsObject(channelId);
    const streamId = "word-stream-first-display";
    const receivedAt = iso(Date.now());
    const base = "bcdfghjklmnpqr";
    const variants = Array.from({ length: 10 }, (_unused, index) =>
      Array.from(base, (letter, bit) => (index & (1 << bit)) === 0 ? letter : letter.toUpperCase()).join(""));
    const object = stub as unknown as StatisticsWordObject;
    const recordVariants = (variantList: readonly string[]) => runInDurableObject(stub, (instance, state) => {
      const object = instance as unknown as {
        recordStatisticsWordCountsSync: (id: string, fragments: readonly string[], time: string) => void;
        statisticsWordCounts: Map<string, { displayWord: string; count: number }>;
      };
      state.storage.transactionSync(() => {
        for (const spelling of variantList) object.recordStatisticsWordCountsSync(streamId, [spelling], receivedAt);
      });
      const buffered = object.statisticsWordCounts.get(`${streamId}\u0000${base}`);
      return buffered === undefined ? null : { displayWord: buffered.displayWord, count: buffered.count };
    });

    expect(await recordVariants(variants.slice(0, 4))).toEqual({ displayWord: variants[0], count: 4 });
    const beforeFlush = await recordVariants(Array.from({ length: 100 }, (_unused, index) => variants[index % variants.length] ?? base));
    expect(beforeFlush).toEqual({ displayWord: variants[0], count: 104 });
    await expect(object.readStatisticsWordStreamCounts(streamId)).resolves.toMatchObject({
      words: [{ word: base, displayWord: variants[0], count: 104 }],
    });
    const nextBuffer = await recordVariants(Array.from({ length: 100 }, (_unused, index) => variants[(index + 1) % variants.length] ?? base));
    expect(nextBuffer).toEqual({ displayWord: variants[1], count: 100 });
    await expect(object.readStatisticsWordStreamCounts(streamId)).resolves.toMatchObject({
      words: [{ word: base, displayWord: variants[0], count: 204 }],
    });
    await expect(runInDurableObject(stub, (_object, state) => {
      const row = state.storage.sql.exec<{ display_word: string }>(
        "SELECT display_word FROM statistics_word_stream_totals WHERE stream_id = ? AND word = ?",
        streamId,
        base,
      ).one();
      return row;
    })).resolves.toEqual({ display_word: variants[0] });
  });

  it("folds legacy word tables and keeps the highest-count original spelling", async () => {
    const channelId = "statistics-word-populated-upgrade";
    await insertPointChannel(channelId);
    const stub = statisticsObject(channelId);
    const streamId = "word-stream-populated-upgrade";
    await runInDurableObject(stub, (_object, state) => {
      state.storage.sql.exec(
        `CREATE TABLE statistics_word_counts (
          stream_id TEXT NOT NULL, batch INTEGER NOT NULL, word TEXT NOT NULL, count INTEGER NOT NULL,
          last_seen_at TEXT NOT NULL, last_increment_at INTEGER NOT NULL,
          PRIMARY KEY (stream_id, batch, word)
        ) WITHOUT ROWID`,
      );
      state.storage.sql.exec(
        `CREATE TABLE statistics_word_seen (
          stream_id TEXT NOT NULL, word TEXT NOT NULL, PRIMARY KEY (stream_id, word)
        ) WITHOUT ROWID`,
      );
      state.storage.sql.exec(
        `CREATE TABLE statistics_word_stream_totals (
          stream_id TEXT NOT NULL, word TEXT NOT NULL, count INTEGER NOT NULL, last_seen_at TEXT NOT NULL,
          PRIMARY KEY (stream_id, word)
        ) WITHOUT ROWID`,
      );
      state.storage.sql.exec(
        `INSERT INTO statistics_word_counts VALUES
           (?, 1, 'faaak', 5, '2026-10-25T12:00:00.000Z', 1),
           (?, 1, 'fak', 2, '2026-10-25T12:01:00.000Z', 2),
           (?, 1, 'baaaak', 4, '2026-10-25T12:00:00.000Z', 3),
           (?, 1, 'bak', 4, '2026-10-25T12:01:00.000Z', 4)`,
        streamId,
        streamId,
        streamId,
        streamId,
      );
      state.storage.sql.exec(
        "INSERT INTO statistics_word_seen VALUES (?, 'faaak'), (?, 'fak'), (?, 'baaaak'), (?, 'bak')",
        streamId,
        streamId,
        streamId,
        streamId,
      );
      state.storage.sql.exec(
        `INSERT INTO statistics_word_stream_totals VALUES
           (?, 'faaak', 5, '2026-10-25T12:00:00.000Z'),
           (?, 'fak', 2, '2026-10-25T12:01:00.000Z'),
           (?, 'baaaak', 4, '2026-10-25T12:00:00.000Z'),
           (?, 'bak', 4, '2026-10-25T12:01:00.000Z')`,
        streamId,
        streamId,
        streamId,
        streamId,
      );
      expect(state.storage.sql.exec<{ name: string }>(
        `SELECT name FROM pragma_table_info('statistics_word_counts') WHERE name = 'display_word'`,
      ).toArray()).toEqual([]);
      expect(state.storage.sql.exec<{ name: string }>(
        `SELECT name FROM pragma_table_info('statistics_word_stream_totals') WHERE name = 'display_word'`,
      ).toArray()).toEqual([]);
    });

    const object = stub as unknown as StatisticsWordObject;
    await expect(object.readStatisticsWordCounts(streamId)).resolves.toEqual([
      { word: "bak", count: 8, lastSeenAt: "2026-10-25T12:01:00.000Z" },
      { word: "fak", count: 7, lastSeenAt: "2026-10-25T12:01:00.000Z" },
    ]);
    await expect(object.readStatisticsWordCountsByBatch(streamId)).resolves.toEqual([{
      batch: 1,
      words: [
        { word: "bak", displayWord: "baaaak", count: 8, lastSeenAt: "2026-10-25T12:01:00.000Z" },
        { word: "fak", displayWord: "faaak", count: 7, lastSeenAt: "2026-10-25T12:01:00.000Z" },
      ],
    }]);
    await expect(object.readStatisticsWordCountForLookup(streamId, "FAAAK")).resolves.toEqual({
      streamId,
      batches: [{
        batch: 1,
        words: [{ word: "fak", displayWord: "faaak", count: 7, lastSeenAt: "2026-10-25T12:01:00.000Z" }],
      }],
      streamWord: {
        word: "fak",
        displayWord: "faaak",
        count: 7,
        lastSeenAt: "2026-10-25T12:01:00.000Z",
      },
      bufferedWord: null,
    });
    await object.recordChatActivity(null, false, {
      windowStart: iso(pastWindowStart()),
      receivedAt: "2026-10-25T12:02:00.000Z",
      emotes: 0,
      streamId,
      textFragments: ["FAAK"],
    });
    await runWindowAlarm(stub);

    await expect(object.readStatisticsWordCounts(streamId)).resolves.toEqual([
      { word: "bak", count: 8, lastSeenAt: "2026-10-25T12:01:00.000Z" },
      { word: "fak", count: 8, lastSeenAt: "2026-10-25T12:02:00.000Z" },
    ]);
    await expect(runInDurableObject(stub, (_object, state) => ({
      seen: state.storage.sql.exec<{ word: string }>(
        "SELECT word FROM statistics_word_seen WHERE stream_id = ? ORDER BY word", streamId,
      ).toArray(),
      total: state.storage.sql.exec<{ word: string; display_word: string; count: number; last_seen_at: string }>(
        "SELECT word, display_word, count, last_seen_at FROM statistics_word_stream_totals WHERE stream_id = ? ORDER BY word", streamId,
      ).toArray(),
      version: state.storage.sql.exec<{ version: number }>(
        "SELECT version FROM statistics_word_schema_version",
      ).one().version,
    }))).resolves.toEqual({
      seen: [{ word: "bak" }, { word: "fak" }],
      total: [
        { word: "bak", display_word: "baaaak", count: 8, last_seen_at: "2026-10-25T12:01:00.000Z" },
        { word: "fak", display_word: "faaak", count: 8, last_seen_at: "2026-10-25T12:02:00.000Z" },
      ],
      version: 2,
    });
  });

  it("adds only the requested buffered word to a persisted lookup without flushing others", async () => {
    const channelId = `statistics-word-lookup-buffer-${crypto.randomUUID()}`;
    await insertPointChannel(channelId);
    const stub = statisticsObject(channelId);
    const object = stub as unknown as StatisticsWordObject;
    const streamId = `word-stream-lookup-buffer-${crypto.randomUUID()}`;
    const receivedAt = iso(Date.now());

    await object.recordChatActivity(null, false, {
      windowStart: iso(pastWindowStart()), receivedAt, emotes: 0, streamId, textFragments: ["faaak"],
    });
    await runWindowAlarm(stub);
    await object.recordChatActivity(null, false, {
      windowStart: iso(pastWindowStart()), receivedAt, emotes: 0, streamId, textFragments: ["faaak spareword"],
    });

    await expect(object.readStatisticsWordCountForLookup(streamId, "fak")).resolves.toMatchObject({
      streamWord: { word: "fak", count: 1 },
      bufferedWord: { word: "fak", count: 1 },
    });
    await expect(object.readStatisticsWordCountForLookup(streamId, "spareword")).resolves.toMatchObject({
      streamWord: null,
      bufferedWord: { word: "spareword", count: 1 },
    });
    await expect(runInDurableObject(stub, (_object, state) => state.storage.sql.exec<{ count: number }>(
      "SELECT COUNT(*) AS count FROM statistics_word_counts WHERE stream_id = ? AND word = 'spareword'",
      streamId,
    ).one().count)).resolves.toBe(0);
  });

  it("sums each legacy spelling across batches before choosing the display spelling", async () => {
    const channelId = "statistics-word-summed-upgrade";
    await insertPointChannel(channelId);
    const stub = statisticsObject(channelId);
    const streamId = "word-stream-summed-upgrade";
    await runInDurableObject(stub, (_object, state) => {
      state.storage.sql.exec(
        `CREATE TABLE statistics_word_counts (
          stream_id TEXT NOT NULL, batch INTEGER NOT NULL, word TEXT NOT NULL, count INTEGER NOT NULL,
          last_seen_at TEXT NOT NULL, last_increment_at INTEGER NOT NULL,
          PRIMARY KEY (stream_id, batch, word)
        ) WITHOUT ROWID`,
      );
      state.storage.sql.exec(
        `CREATE TABLE statistics_word_seen (
          stream_id TEXT NOT NULL, word TEXT NOT NULL, PRIMARY KEY (stream_id, word)
        ) WITHOUT ROWID`,
      );
      state.storage.sql.exec(
        `INSERT INTO statistics_word_counts VALUES
           (?, 1, 'faaak', 4, '2026-10-25T12:00:00.000Z', 1),
           (?, 1, 'fak', 5, '2026-10-25T12:00:00.000Z', 2),
           (?, 2, 'faaak', 4, '2026-10-25T12:01:00.000Z', 3)`,
        streamId,
        streamId,
        streamId,
      );
    });

    await (stub as unknown as StatisticsWordObject).readStatisticsWordCounts(streamId);
    await expect(runInDurableObject(stub, (_object, state) => state.storage.sql.exec<{
      word: string; display_word: string; count: number;
    }>(
      "SELECT word, display_word, count FROM statistics_word_stream_totals WHERE stream_id = ?", streamId,
    ).toArray())).resolves.toEqual([{ word: "fak", display_word: "faaak", count: 13 }]);
  });

  it("treats a word buffered after the alarm's flush as fresh activity before sealing a bucket", async () => {
    const channelId = "statistics-word-buffered-idle";
    await insertPointChannel(channelId);
    const stub = statisticsObject(channelId);
    const object = stub as unknown as StatisticsWordObject;
    const streamId = "word-stream-buffered-idle";
    const record = (text: string) => object.recordChatActivity(null, false, {
      windowStart: iso(currentWindowStart()), receivedAt: iso(Date.now()), emotes: 0, streamId, textFragments: [text],
    });
    await writeEventSubStreamState(worker.DB, channelId, "offline", iso(Date.now()), null);
    await record("oldword");
    await runWindowAlarm(stub);
    vi.advanceTimersByTime(16 * 60_000);
    const idleBefore = () => Date.now() - 15 * 60_000;
    // Control: the persisted bucket alone is idle and mergeable.
    await expect(object.listMergeableStatisticsWordBuckets("offline", null, idleBefore()))
      .resolves.toEqual([{ streamId, batch: 1 }]);

    // This message arrives while the alarm's D1 work is pending: it is buffered, not yet persisted.
    await record("freshword");

    await expect(object.listMergeableStatisticsWordBuckets("offline", null, idleBefore())).resolves.toEqual([]);
    await expect(object.prepareStatisticsWordBucketForMerge({ streamId, batch: 1 }, "offline", null, idleBefore()))
      .resolves.toBeNull();
    // The batch was not sealed, so nothing rotated and the next flush stays in batch 1.
    await runWindowAlarm(stub);
    await expect(object.listMergeableStatisticsWordBuckets("offline", null, idleBefore())).resolves.toEqual([]);
    await expect(runInDurableObject(stub, (_object, state) =>
      state.storage.sql.exec<{ batch: number }>(
        "SELECT DISTINCT batch FROM statistics_word_counts WHERE stream_id = ?", streamId,
      ).toArray())).resolves.toEqual([{ batch: 1 }]);
    vi.advanceTimersByTime(16 * 60_000);
    await expect(object.listMergeableStatisticsWordBuckets("offline", null, idleBefore()))
      .resolves.toEqual([{ streamId, batch: 1 }]);
  });

  it("looks up only the message's own words however large the stream buffer is", async () => {
    const channelId = "statistics-word-message-lookup";
    await insertPointChannel(channelId);
    const stub = statisticsObject(channelId);
    const object = stub as unknown as StatisticsWordObject;
    const streamId = "word-stream-message-lookup";
    const record = (text: string) => object.recordChatActivity(null, false, {
      windowStart: iso(pastWindowStart()), receivedAt: iso(Date.now()), emotes: 0, streamId, textFragments: [text],
    });
    for (let offset = 0; offset < 2_000; offset += 20) {
      await record(Array.from({ length: 20 }, (_unused, index) => `bulk${String(offset + index).padStart(5, "0")}`).join(" "));
    }

    const maxBindings = await runInDurableObject(stub, async (instance) => {
      const sql = (instance as unknown as { ctx: { storage: { sql: { exec: (...args: unknown[]) => unknown } } } }).ctx.storage.sql;
      const original = sql.exec.bind(sql);
      let most = 0;
      sql.exec = (...args: unknown[]) => {
        // Only the per-message lookups count; the stream-row upsert is a fixed-size write.
        if (/^\s*SELECT\b/iu.test(String(args[0])) && /statistics_word/u.test(String(args[0]))) most = Math.max(most, args.length - 1);
        return original(...args);
      };
      try {
        await (instance as unknown as StatisticsWordObject).recordChatActivity(null, false, {
          windowStart: iso(pastWindowStart()), receivedAt: iso(Date.now()), emotes: 0, streamId,
          textFragments: ["bulk00000 bulk00001 brandnew"],
        });
      } finally {
        sql.exec = original;
      }
      return most;
    });
    // Stream id, current batch and the one word that is not already buffered; buffered words never reach SQL.
    expect(maxBindings).toBeLessThanOrEqual(3);

    await runWindowAlarm(stub);
    const counts = await object.readStatisticsWordCounts(streamId);
    expect(counts.slice(0, 3).map(({ word, count }) => [word, count])).toEqual([
      ["bulk00000", 2], ["bulk00001", 2], ["brandnew", 1],
    ]);
  });

  it("never merges a different stream while its word bucket keeps receiving increments", async () => {
    const channelId = "statistics-word-stale-stream-read";
    await insertPointChannel(channelId);
    const staleStreamId = "stream-a";
    const activeStreamId = "stream-b";
    await writeEventSubStreamState(worker.DB, channelId, "online", iso(Date.now()), iso(Date.now()), staleStreamId);
    const object = statisticsObject(channelId);
    const windowStart = pastWindowStart();

    for (let interval = 0; interval < 4; interval += 1) {
      if (interval > 0) vi.advanceTimersByTime(5 * 60_000);
      await object.recordChatActivity(null, false, {
        windowStart: iso(windowStart),
        receivedAt: iso(Date.now()),
        emotes: 0,
        streamId: activeStreamId,
        textFragments: ["activeword"],
      });
      await runWindowAlarm(object);
    }

    await expect(worker.DB.prepare(
      "SELECT total_count FROM channel_word_frequency_baseline WHERE channel_id = ? AND word = ?",
    ).bind(channelId, "activeword").first()).resolves.toBeNull();
    await expect((object as unknown as StatisticsWordObject).readStatisticsWordCounts(activeStreamId))
      .resolves.toEqual([{ word: "activeword", count: 4, lastSeenAt: iso(Date.now()) }]);
  });

  it("merges idle ended buckets once across later batches", async () => {
    const channelId = "statistics-word-merge-success";
    await insertPointChannel(channelId);
    const object = statisticsObject(channelId) as unknown as StatisticsWordObject;
    const windowStart = Math.floor((Date.now() - 2 * 60 * 60_000) / WINDOW_MS) * WINDOW_MS;
    const receivedAt = iso(windowStart + 90_000);
    const streamId = "word-stream-success";
    await object.recordChatActivity(null, false, {
      windowStart: iso(windowStart), receivedAt, emotes: 0, streamId, textFragments: ["bonjour bonjour monde"],
    });
    await object.markStatisticsWordStreamEnded(streamId, iso(windowStart + 240_000));
    await writeEventSubStreamState(worker.DB, channelId, "offline", iso(windowStart + 240_000), null);
    vi.advanceTimersByTime(15 * 60_000);
    await runWindowAlarm(statisticsObject(channelId));

    await expect(worker.DB.prepare(
      `SELECT total_count FROM channel_word_frequency_baseline
        WHERE channel_id = ? AND word = ?`,
    ).bind(channelId, "bonjour").first()).resolves.toEqual({ total_count: 1 });
    await expect(object.readStatisticsWordCounts(streamId)).resolves.toEqual([]);
    await expect(object.readStatisticsWordStreamCounts(streamId)).resolves.toMatchObject({
      words: [
        { word: "bonjour", count: 1 },
        { word: "monde", count: 1 },
      ],
    });
    await expect(object.hasStatisticsWordStreams()).resolves.toBe(true);

    const lateAt = Date.now();
    await object.recordChatActivity(null, false, {
      windowStart: iso(pastWindowStart()),
      receivedAt: iso(lateAt),
      emotes: 0,
      streamId,
      textFragments: ["bonjour"],
    });
    await runWindowAlarm(statisticsObject(channelId));
    await expect(runInDurableObject(statisticsObject(channelId), (_object, state) =>
      state.storage.sql.exec<{ batch: number; count: number }>(
        "SELECT batch, count FROM statistics_word_counts WHERE stream_id = ?", streamId,
      ).toArray())).resolves.toEqual([{ batch: 2, count: 1 }]);

    vi.advanceTimersByTime(15 * 60_000);
    await runWindowAlarm(statisticsObject(channelId));
    await runWindowAlarm(statisticsObject(channelId));
    await expect(worker.DB.prepare(
      `SELECT total_count FROM channel_word_frequency_baseline
        WHERE channel_id = ? AND word = ?`,
    ).bind(channelId, "bonjour").first()).resolves.toEqual({ total_count: 2 });
    await expect(worker.DB.prepare(
      "SELECT COUNT(*) AS count FROM channel_word_frequency_streams WHERE channel_id = ? AND stream_id = ?",
    ).bind(channelId, streamId).first()).resolves.toEqual({ count: 2 });
  });

  it("deletes ended per-stream words when their 24-hour age limit expires", async () => {
    const channelId = "statistics-word-age-prune";
    await insertPointChannel(channelId);
    const object = statisticsObject(channelId) as unknown as StatisticsWordObject;
    const windowStart = pastWindowStart();
    const streamId = "word-stream-age";
    await object.recordChatActivity(null, false, {
      windowStart: iso(windowStart),
      receivedAt: iso(windowStart + 90_000),
      emotes: 0,
      streamId,
      textFragments: ["ageword"],
    });
    const endedAt = Date.now();
    await object.markStatisticsWordStreamEnded(streamId, iso(endedAt));

    await object.pruneExpiredStatisticsWordStreams(endedAt + 24 * 60 * 60_000 + 1);

    await expect(object.readStatisticsWordCounts(streamId)).resolves.toEqual([]);
    await expect(object.hasStatisticsWordStreams()).resolves.toBe(false);
  });

  it("counts text and emote fragments and persists only anonymous word counts", async () => {
    const channelId = "statistics-word-privacy";
    await insertPointChannel(channelId);
    await worker.DB.prepare(
      "INSERT INTO channel_modules (channel_id, module_id, enabled, settings, revision) VALUES (?, 'statistics', 1, ?, 1)",
    ).bind(channelId, JSON.stringify(statisticsSettingsSchema.parse({ countWordsOncePerPerson: true }))).run();
    const stub = statisticsObject(channelId);
    const object = stub as unknown as StatisticsWordObject;
    const windowStart = currentWindowStart();
    const textFragments = statisticsTextFragments({
      message: {
        fragments: [
          { type: "text", text: "Hello world, hello!! https://example.com/secretlink ich 42 ab " },
          { type: "emote", text: "KappaEmote" },
          { type: "mention", text: "mentioneduser" },
          { type: "cheermote", text: "Cheer100" },
          { type: "text", text: " @typedmention :colonemote: again" },
        ],
      },
    });
    await object.recordChatActivity("user-id-4711", false, {
      windowStart: iso(windowStart),
      receivedAt: iso(windowStart + 30_000),
      emotes: 1,
      streamId: "word-stream-privacy",
      textFragments,
      chatterUserId: "user-id-4711",
      chatterUserLogin: null,
      messageText: null,
    });

    await expect(object.readStatisticsWordCounts("word-stream-privacy")).resolves.toEqual([]);
    await expect(runInDurableObject(stub, (_object, state) =>
      state.storage.sql.exec("SELECT * FROM statistics_word_counts").toArray())).resolves.toEqual([]);
    await runWindowAlarm(stub);

    await expect(object.readStatisticsWordCounts("word-stream-privacy")).resolves.toEqual([
      { word: "again", count: 1, lastSeenAt: iso(windowStart + 30_000) },
      { word: "helo", count: 1, lastSeenAt: iso(windowStart + 30_000) },
      { word: "kapaemote", count: 1, lastSeenAt: iso(windowStart + 30_000) },
      { word: "world", count: 1, lastSeenAt: iso(windowStart + 30_000) },
    ]);
    const stored = await runInDurableObject(stub, (_object, state) => JSON.stringify([
      ...state.storage.sql.exec("SELECT * FROM statistics_word_streams").toArray(),
      ...state.storage.sql.exec("SELECT * FROM statistics_word_counts").toArray(),
      ...state.storage.sql.exec("SELECT * FROM statistics_word_seen").toArray(),
    ]));
    for (const forbidden of ["mentioneduser", "Cheer100", "typedmention", "colonemote", "secretlink", "user-id-4711", "Hello world"]) {
      expect(stored.toLowerCase()).not.toContain(forbidden.toLowerCase());
    }
  });

  it("counts a word once per chatter and five-minute window when enabled", async () => {
    const channelId = `statistics-word-once-per-person-${crypto.randomUUID()}`;
    await insertPointChannel(channelId);
    await worker.DB.prepare(
      "INSERT INTO channel_modules (channel_id, module_id, enabled, settings, revision) VALUES (?, 'statistics', 1, ?, 1)",
    ).bind(channelId, JSON.stringify(statisticsSettingsSchema.parse({ countWordsOncePerPerson: true }))).run();
    const object = statisticsObject(channelId) as unknown as StatisticsWordObject;
    const streamId = `word-stream-once-per-person-${crypto.randomUUID()}`;
    const firstWindow = currentWindowStart();
    const record = (userId: string, windowStart: number): Promise<number> => object.recordChatActivity(userId, false, {
      windowStart: iso(windowStart),
      receivedAt: iso(windowStart + 30_000),
      emotes: 0,
      streamId,
      textFragments: ["repeatword"],
      chatterUserId: userId,
    });

    await record("fictional-viewer-anna", firstWindow);
    await record("fictional-viewer-anna", firstWindow);
    await record("fictional-viewer-ben", firstWindow);
    await record("fictional-viewer-anna", firstWindow + WINDOW_MS);

    await expect(object.readStatisticsWordStreamCounts(streamId)).resolves.toMatchObject({
      words: [{ word: "repeatword", count: 3 }],
    });
  });

  it("deduplicates repeated late messages in the previous window", async () => {
    const channelId = `statistics-word-late-window-${crypto.randomUUID()}`;
    await insertPointChannel(channelId);
    await worker.DB.prepare(
      "INSERT INTO channel_modules (channel_id, module_id, enabled, settings, revision) VALUES (?, 'statistics', 1, ?, 1)",
    ).bind(channelId, JSON.stringify(statisticsSettingsSchema.parse({ countWordsOncePerPerson: true }))).run();
    const object = statisticsObject(channelId) as unknown as StatisticsWordObject;
    const streamId = `word-stream-late-window-${crypto.randomUUID()}`;
    const activeWindow = currentWindowStart();
    const previousWindow = activeWindow - WINDOW_MS;
    const record = (windowStart: number): Promise<number> => object.recordChatActivity("fictional-viewer-anna", false, {
      windowStart: iso(windowStart),
      receivedAt: iso(windowStart + 30_000),
      emotes: 0,
      streamId,
      textFragments: ["repeatword"],
      chatterUserId: "fictional-viewer-anna",
    });

    await record(previousWindow);
    await record(activeWindow);
    await record(previousWindow);
    await record(previousWindow);

    await expect(object.readStatisticsWordStreamCounts(streamId)).resolves.toMatchObject({
      words: [{ word: "repeatword", count: 2 }],
    });
  });

  it("caps once-per-person state at 50,000 pairs across retained windows", async () => {
    const channelId = `statistics-word-seen-bound-${crypto.randomUUID()}`;
    await insertPointChannel(channelId);
    await worker.DB.prepare(
      "INSERT INTO channel_modules (channel_id, module_id, enabled, settings, revision) VALUES (?, 'statistics', 1, ?, 1)",
    ).bind(channelId, JSON.stringify(statisticsSettingsSchema.parse({ countWordsOncePerPerson: true }))).run();
    const stub = statisticsObject(channelId);
    const activeWindow = currentWindowStart();
    const previousWords = new Set(Array.from({ length: 49_999 }, (_, index) => `seedword${String(index)}`));
    await runInDurableObject(stub, (durableObject) => {
      const state = durableObject as unknown as {
        statisticsWordSeenByWindow: Map<number, {
          byChatter: Map<string, Set<string>>;
          pairCount: number;
        }>;
        statisticsWordSeenWindowStart: number | null;
        statisticsWordSeenPairCount: number;
      };
      state.statisticsWordSeenWindowStart = activeWindow;
      state.statisticsWordSeenByWindow = new Map([
        [activeWindow - WINDOW_MS, {
          byChatter: new Map([["fictional-viewer-anna", previousWords]]),
          pairCount: previousWords.size,
        }],
        [activeWindow, {
          byChatter: new Map([["fictional-viewer-ben", new Set(["activeword"])]]),
          pairCount: 1,
        }],
      ]);
      state.statisticsWordSeenPairCount = 50_000;
    });

    const object = stub as unknown as StatisticsWordObject;
    const streamId = `word-stream-seen-bound-${crypto.randomUUID()}`;
    const record = (): Promise<number> => object.recordChatActivity("fictional-viewer-anna", false, {
      windowStart: iso(activeWindow),
      receivedAt: iso(activeWindow + 30_000),
      emotes: 0,
      streamId,
      textFragments: ["repeatword"],
      chatterUserId: "fictional-viewer-anna",
    });

    await record();
    await record();

    await runInDurableObject(stub, (durableObject) => {
      expect((durableObject as unknown as { statisticsWordSeenPairCount: number }).statisticsWordSeenPairCount).toBe(50_000);
    });
    await expect(object.readStatisticsWordStreamCounts(streamId)).resolves.toMatchObject({
      words: [{ word: "repeatword", count: 2 }],
    });
  });

  it("does not let a delayed old-window alarm clear current once-per-person state", async () => {
    const channelId = `statistics-word-old-alarm-${crypto.randomUUID()}`;
    await insertPointChannel(channelId);
    await worker.DB.prepare(
      "INSERT INTO channel_modules (channel_id, module_id, enabled, settings, revision) VALUES (?, 'statistics', 1, ?, 1)",
    ).bind(channelId, JSON.stringify(statisticsSettingsSchema.parse({ countWordsOncePerPerson: true }))).run();
    const object = statisticsObject(channelId) as unknown as StatisticsWordObject & {
      advanceStatisticsToBoundary(boundary: number, streamIsOnline: boolean, streamId: string | null): Promise<void>;
    };
    const streamId = `word-stream-old-alarm-${crypto.randomUUID()}`;
    const activeWindow = currentWindowStart();
    const record = (): Promise<number> => object.recordChatActivity("fictional-viewer-anna", false, {
      windowStart: iso(activeWindow),
      receivedAt: iso(activeWindow + 30_000),
      emotes: 0,
      streamId,
      textFragments: ["repeatword"],
      chatterUserId: "fictional-viewer-anna",
    });

    await record();
    await object.advanceStatisticsToBoundary(activeWindow - WINDOW_MS, false, null);
    await record();

    await expect(object.readStatisticsWordStreamCounts(streamId)).resolves.toMatchObject({
      words: [{ word: "repeatword", count: 1 }],
    });
  });

  it("keeps once-per-person state when a superseded settings refresh completes", async () => {
    const channelId = `statistics-word-refresh-race-${crypto.randomUUID()}`;
    await insertPointChannel(channelId);
    await worker.DB.prepare(
      "INSERT INTO channel_modules (channel_id, module_id, enabled, settings, revision) VALUES (?, 'statistics', 1, ?, 1)",
    ).bind(channelId, JSON.stringify(statisticsSettingsSchema.parse({ countWordsOncePerPerson: false }))).run();
    const stub = statisticsObject(channelId);
    await runInDurableObject(stub, async (durableObject) => {
      const object = durableObject as unknown as {
        env: Env;
        recordChatActivity: StatisticsWordObject["recordChatActivity"];
        readStatisticsWordStreamCounts(streamId: string): Promise<{
          words: readonly { word: string; count: number }[];
        } | null>;
        refreshStatisticsWordRankingAfterSettingsChange(): Promise<void>;
      };
      const database = object.env.DB;
      const originalPrepare = database.prepare.bind(database);
      const settingsReadStarted = deferred();
      const releaseSettingsRead = deferred();
      let deferNextSettingsRead = false;
      vi.spyOn(database, "prepare").mockImplementation((sql) => {
        const statement = originalPrepare(sql);
        if (!sql.includes("SELECT settings FROM channel_modules") || !deferNextSettingsRead) return statement;
        deferNextSettingsRead = false;
        return new Proxy(statement, {
          get(target, property) {
            if (property !== "bind") return Reflect.get(target, property, target) as unknown;
            return (...values: unknown[]) => {
              const bound = target.bind(...values);
              const originalFirst = bound.first.bind(bound);
              return new Proxy(bound, {
                get(boundTarget, boundProperty) {
                  if (boundProperty === "first") {
                    return async () => {
                      const row = await originalFirst();
                      settingsReadStarted.resolve();
                      await releaseSettingsRead.promise;
                      return row;
                    };
                  }
                  return Reflect.get(boundTarget, boundProperty, boundTarget) as unknown;
                },
              });
            };
          },
        });
      });
      const streamId = `word-stream-refresh-race-${crypto.randomUUID()}`;
      const windowStart = currentWindowStart();
      const receivedAt = iso(windowStart + 30_000);
      const record = (word: string): Promise<number> => object.recordChatActivity("fictional-viewer-anna", false, {
        windowStart: iso(windowStart),
        receivedAt,
        emotes: 0,
        streamId,
        textFragments: [word],
        chatterUserId: "fictional-viewer-anna",
      });

      await record("warmword");
      deferNextSettingsRead = true;
      const supersededRefresh = object.refreshStatisticsWordRankingAfterSettingsChange();
      await settingsReadStarted.promise;
      await database.prepare("UPDATE channel_modules SET settings = ?, revision = revision + 1 WHERE channel_id = ? AND module_id = 'statistics'")
        .bind(JSON.stringify(statisticsSettingsSchema.parse({ countWordsOncePerPerson: true })), channelId).run();
      await object.refreshStatisticsWordRankingAfterSettingsChange();
      await record("repeatword");
      releaseSettingsRead.resolve();
      await supersededRefresh;
      await record("repeatword");

      const counts = await object.readStatisticsWordStreamCounts(streamId);
      expect(counts?.words.find(({ word }) => word === "repeatword")?.count).toBe(1);
    });
  });

  it("re-reads ingest settings at the 60-second cache ceiling", async () => {
    const channelId = `statistics-word-ingest-ttl-${crypto.randomUUID()}`;
    await insertPointChannel(channelId);
    const settings = (countWordsOncePerPerson: boolean): string =>
      JSON.stringify(statisticsSettingsSchema.parse({ countWordsOncePerPerson }));
    await worker.DB.prepare(
      "INSERT INTO channel_modules (channel_id, module_id, enabled, settings, revision) VALUES (?, 'statistics', 1, ?, 1)",
    ).bind(channelId, settings(false)).run();
    const stub = statisticsObject(channelId);
    await runInDurableObject(stub, async (durableObject) => {
      const object = durableObject as unknown as {
        env: Env;
        recordChatActivity: StatisticsWordObject["recordChatActivity"];
        readStatisticsWordStreamCounts(streamId: string): Promise<{
          words: readonly { word: string; count: number }[];
        } | null>;
      };
      const databasePrepare = vi.spyOn(object.env.DB, "prepare");
      const streamId = `word-stream-ingest-ttl-${crypto.randomUUID()}`;
      const windowStart = currentWindowStart();
      const receivedAt = iso(windowStart + 30_000);
      const record = (): Promise<number> => object.recordChatActivity("fictional-viewer-anna", false, {
        windowStart: iso(windowStart),
        receivedAt,
        emotes: 0,
        streamId,
        textFragments: ["repeatword"],
        chatterUserId: "fictional-viewer-anna",
      });
      const ingestSettingsReadCount = (): number => databasePrepare.mock.calls.filter(([sql]) =>
        sql.includes("SELECT settings FROM channel_modules")
      ).length;

      await record();
      await record();
      expect(ingestSettingsReadCount()).toBe(1);
      vi.setSystemTime(TEST_NOW + 59_000);
      await record();
      expect(ingestSettingsReadCount()).toBe(1);

      await object.env.DB.prepare("UPDATE channel_modules SET settings = ?, revision = revision + 1 WHERE channel_id = ? AND module_id = 'statistics'")
        .bind(settings(true), channelId).run();
      vi.setSystemTime(TEST_NOW + 60_001);
      await record();
      await record();

      expect(ingestSettingsReadCount()).toBe(2);
      const counts = await object.readStatisticsWordStreamCounts(streamId);
      expect(counts?.words.find(({ word }) => word === "repeatword")?.count).toBe(4);
    });
  });

  it("uses installed settings after a TTL read failure and retries on the next message", async () => {
    const channelId = `statistics-word-ingest-ttl-recovery-${crypto.randomUUID()}`;
    await insertPointChannel(channelId);
    const settings = (excludedLogins: string[]): string =>
      JSON.stringify(statisticsSettingsSchema.parse({ excludedLogins }));
    await worker.DB.prepare(
      "INSERT INTO channel_modules (channel_id, module_id, enabled, settings, revision) VALUES (?, 'statistics', 1, ?, 1)",
    ).bind(channelId, settings(["fictional_viewer_anna"])).run();
    const stub = statisticsObject(channelId);
    await runInDurableObject(stub, async (durableObject) => {
      const object = durableObject as unknown as {
        env: Env;
        recordChatActivity: StatisticsWordObject["recordChatActivity"];
        readStatisticsWordStreamCounts(streamId: string): Promise<{
          words: readonly { word: string; count: number }[];
        } | null>;
        readStatisticsWindow(windowStart: string): Promise<{ messages: number; emotes: number } | null>;
      };
      const database = object.env.DB;
      const originalPrepare = database.prepare.bind(database);
      let settingsReadFailuresRemaining = 0;
      const settingsReadCount = vi.spyOn(database, "prepare").mockImplementation((sql) => {
        const statement = originalPrepare(sql);
        if (!sql.includes("SELECT settings FROM channel_modules")) return statement;
        return new Proxy(statement, {
          get(target, property) {
            if (property !== "bind") return Reflect.get(target, property, target) as unknown;
            return (...values: unknown[]) => {
              const bound = target.bind(...values);
              const originalFirst = bound.first.bind(bound);
              return new Proxy(bound, {
                get(boundTarget, boundProperty) {
                  if (boundProperty !== "first") return Reflect.get(boundTarget, boundProperty, boundTarget) as unknown;
                  return async () => {
                    if (settingsReadFailuresRemaining > 0) {
                      settingsReadFailuresRemaining -= 1;
                      throw new Error("temporary settings read failure");
                    }
                    return originalFirst();
                  };
                },
              });
            };
          },
        });
      });
      const loggedErrors = vi.spyOn(console, "error").mockImplementation(() => undefined);
      const streamId = `word-stream-ingest-ttl-recovery-${crypto.randomUUID()}`;
      const windowStart = currentWindowStart();
      const receivedAt = iso(windowStart + 30_000);
      const record = (word: string, emotes: number): Promise<number> => object.recordChatActivity("fictional-viewer-anna", false, {
        windowStart: iso(windowStart),
        receivedAt,
        emotes,
        streamId,
        textFragments: [word],
        chatterUserId: "fictional-viewer-anna",
        chatterUserLogin: "fictional_viewer_anna",
      });

      await record("warmword", 1);
      await database.prepare("UPDATE channel_modules SET settings = ?, revision = revision + 1 WHERE channel_id = ? AND module_id = 'statistics'")
        .bind(settings([]), channelId).run();
      vi.setSystemTime(TEST_NOW + 60_001);
      settingsReadFailuresRemaining = 1;

      await expect(record("repeatword", 2)).resolves.toBe(2);
      await expect(object.readStatisticsWindow(iso(windowStart))).resolves.toMatchObject({ messages: 2, emotes: 3 });
      expect(loggedErrors.mock.calls.filter(([message]) => String(message).includes("Statistics word ingest settings read failed.")).length)
        .toBe(1);

      await record("repeatword", 2);
      await record("repeatword", 2);

      expect(settingsReadCount.mock.calls.filter(([sql]) =>
        sql.includes("SELECT settings FROM channel_modules")
      )).toHaveLength(3);
      await expect(object.readStatisticsWordStreamCounts(streamId)).resolves.toMatchObject({
        words: [{ word: "repeatword", count: 2 }],
      });
      await expect(object.readStatisticsWindow(iso(windowStart))).resolves.toMatchObject({ messages: 4, emotes: 7 });
    });
  });

  it("keeps counting repeats when once-per-person mode is off", async () => {
    const channelId = `statistics-word-repeat-off-${crypto.randomUUID()}`;
    await insertPointChannel(channelId);
    await worker.DB.prepare(
      "INSERT INTO channel_modules (channel_id, module_id, enabled, settings, revision) VALUES (?, 'statistics', 1, ?, 1)",
    ).bind(channelId, JSON.stringify(statisticsSettingsSchema.parse({ countWordsOncePerPerson: false }))).run();
    const object = statisticsObject(channelId) as unknown as StatisticsWordObject;
    const streamId = `word-stream-repeat-off-${crypto.randomUUID()}`;
    const windowStart = currentWindowStart();
    const record = (): Promise<number> => object.recordChatActivity("fictional-viewer-anna", false, {
      windowStart: iso(windowStart),
      receivedAt: iso(windowStart + 30_000),
      emotes: 0,
      streamId,
      textFragments: ["repeatword"],
      chatterUserId: "fictional-viewer-anna",
    });

    await record();
    await record();

    await expect(object.readStatisticsWordStreamCounts(streamId)).resolves.toMatchObject({
      words: [{ word: "repeatword", count: 2 }],
    });
  });

  it("counts an emote once when it shares a folded word with typed text and keeps its display case", async () => {
    const channelId = "statistics-word-emote-fold";
    await insertPointChannel(channelId);
    const object = statisticsObject(channelId) as unknown as StatisticsWordObject;
    const streamId = "word-stream-emote-fold";
    const windowStart = currentWindowStart();
    const payload = {
      chatter_user_login: "fictional_viewer",
      message: { text: "KEKW kekw KEKW", fragments: [
        { type: "text", text: "KEKW kekw" },
        { type: "emote", text: "KEKW", emote: { id: "25", emote_set_id: "0", owner_id: "1" } },
      ] },
    };
    await object.recordChatActivity(null, false, {
      windowStart: iso(windowStart),
      receivedAt: iso(windowStart + 30_000),
      emotes: 1,
      streamId,
      textFragments: statisticsTextFragments(payload),
    });
    await runWindowAlarm(statisticsObject(channelId));

    await expect(object.readStatisticsWordStreamCounts(streamId)).resolves.toMatchObject({
      words: [{ word: "kekw", displayWord: "KEKW", count: 1 }],
    });
  });

  it("selects the latest retained stream even when that stream has no countable words", async () => {
    const channelId = "statistics-word-empty-latest-stream";
    await insertPointChannel(channelId);
    const object = statisticsObject(channelId) as unknown as StatisticsWordObject;
    const olderStreamId = "word-stream-older";
    const latestStreamId = "word-stream-latest-empty";
    const receivedAt = Date.now();
    await object.recordChatActivity(null, false, {
      windowStart: iso(currentWindowStart()),
      receivedAt: iso(receivedAt),
      emotes: 0,
      streamId: olderStreamId,
      textFragments: ["olderword"],
    });
    await runWindowAlarm(statisticsObject(channelId));
    await object.markStatisticsWordStreamEnded(olderStreamId, iso(receivedAt));

    const latestAt = receivedAt + 1_000;
    vi.setSystemTime(latestAt);
    await object.markStatisticsWordStreamEnded(latestStreamId, iso(latestAt));

    await expect(object.readStatisticsWordStreamCounts()).resolves.toEqual({ streamId: latestStreamId, words: [] });
  });

  it("merges a stream into the real D1 baseline once and trims it to 5,000 words", async () => {
    const channelId = "statistics-word-d1-merge";
    await insertPointChannel(channelId);
    await worker.DB.prepare(
      `WITH RECURSIVE sequence(value) AS (
         VALUES (0) UNION ALL SELECT value + 1 FROM sequence WHERE value < 4999
       )
       INSERT INTO channel_word_frequency_baseline (channel_id, word, total_count, last_seen_at)
       SELECT ?, 'seed' || printf('%05d', value), value + 2, '2026-10-25T12:00:00.000Z' FROM sequence`,
    ).bind(channelId).run();
    const words = [{ word: "freshword", displayWord: "FreshWord", count: 3, lastSeenAt: "2026-10-25T12:05:00.000Z" }];

    await mergeStatisticsWordBatch(worker.DB, channelId, "d1-stream", 1, words, "2026-10-25T12:06:00.000Z");
    await mergeStatisticsWordBatch(worker.DB, channelId, "d1-stream", 1, words, "2026-10-25T12:07:00.000Z");

    const total = await worker.DB.prepare(
      "SELECT COUNT(*) AS count FROM channel_word_frequency_baseline WHERE channel_id = ?",
    ).bind(channelId).first<{ count: number }>();
    expect(total?.count).toBe(5_000);
    await expect(worker.DB.prepare(
      "SELECT word FROM channel_word_frequency_baseline WHERE channel_id = ? AND word = 'seed00000'",
    ).bind(channelId).first()).resolves.toBeNull();
    await expect(worker.DB.prepare(
      "SELECT total_count FROM channel_word_frequency_baseline WHERE channel_id = ? AND word = 'freshword'",
    ).bind(channelId).first()).resolves.toEqual({ total_count: 3 });
  });

  it("reaches a failed word merge and lets the alarm prune the bucket at 24 hours", async () => {
    const channelId = "statistics-word-d1-failure";
    await insertPointChannel(channelId);
    const stub = statisticsObject(channelId);
    const object = stub as unknown as StatisticsWordObject;
    const windowStart = pastWindowStart();
    const streamId = "word-stream-d1-failure";
    const trigger = "fail_statistics_word_baseline";
    await worker.DB.prepare(
      `CREATE TRIGGER ${trigger} BEFORE INSERT ON channel_word_frequency_baseline
       BEGIN SELECT RAISE(ABORT, 'Injected word baseline merge failure.'); END`,
    ).run();
    try {
      await object.recordChatActivity(null, false, {
        windowStart: iso(windowStart),
        receivedAt: iso(windowStart + 30_000),
        emotes: 0,
        streamId,
        textFragments: ["retryword retryword"],
      });
      const endedAt = Date.now();
      await object.markStatisticsWordStreamEnded(streamId, iso(endedAt));
      await writeEventSubStreamState(worker.DB, channelId, "offline", iso(endedAt), null);
      vi.advanceTimersByTime(15 * 60_000);

      await expect(runWindowAlarm(stub)).rejects.toThrow("Injected word baseline merge failure.");
      await expect(worker.DB.prepare(
        "SELECT COUNT(*) AS count FROM channel_statistics WHERE channel_id = ?",
      ).bind(channelId).first()).resolves.toEqual({ count: 1 });
      await expect(object.listMergeableStatisticsWordBuckets("offline", null, Date.now()))
        .resolves.toEqual([{ streamId, batch: 1 }]);
      await expect(object.readStatisticsWordCounts(streamId)).resolves.toHaveLength(1);
      await expect(worker.DB.prepare(
        "SELECT COUNT(*) AS count FROM channel_word_frequency_baseline WHERE channel_id = ?",
      ).bind(channelId).first()).resolves.toEqual({ count: 0 });

      vi.setSystemTime(endedAt + 24 * 60 * 60_000 + 1);
      await runWindowAlarm(stub);
      await expect(object.readStatisticsWordCounts(streamId)).resolves.toEqual([]);
      await expect(object.hasStatisticsWordStreams()).resolves.toBe(false);
    } finally {
      await worker.DB.prepare(`DROP TRIGGER IF EXISTS ${trigger}`).run();
    }
  });

  it("arms exactly one window alarm for an already-live channel from the stream-state refresh", async () => {
    const channelId = "statistics-window-refresh";
    await insertPointChannel(channelId);
    const startedAt = Date.now() - 20 * 60_000;
    await writeEventSubStreamState(worker.DB, channelId, "online", iso(startedAt), iso(startedAt), "stream-1");
    const object = statisticsObject(channelId);

    await expect(object.getModuleAlarmDeadline("statistics", "window")).resolves.toBeNull();
    await notifyModuleScheduleInputsChanged(worker.CHANNEL, channelId, "stream_state");
    await runDurableObjectAlarm(object);
    await settleScheduleRefresh(object);
    const deadline = await object.getModuleAlarmDeadline("statistics", "window");
    expect(deadline).not.toBeNull();
    expect((deadline ?? 1) % WINDOW_MS).toBe(0);

    // A second refresh with the alarm already armed leaves the deadline untouched.
    await notifyModuleScheduleInputsChanged(worker.CHANNEL, channelId, "stream_state");
    await runDurableObjectAlarm(object);
    await settleScheduleRefresh(object);
    await expect(object.getModuleAlarmDeadline("statistics", "window")).resolves.toBe(deadline);
  });

  it("advances same-id reconnect cutoffs and preserves the earliest start", async () => {
    const channelId = "statistics-clip-import-state";
    await insertPointChannel(channelId);
    const stub = statisticsObject(channelId);
    const object = stub as unknown as StatisticsClipImportObject;
    vi.setSystemTime(Date.parse("2026-10-25T10:30:00.000Z"));
    const startedAt = "2026-10-25T08:00:00.000Z";
    const firstEnd = "2026-10-25T10:06:00.000Z";
    const reconnectEnd = "2026-10-25T10:08:00.000Z";
    const finalEnd = "2026-10-25T10:12:00.000Z";
    const expiresAt = Date.parse(finalEnd) + 24 * 60 * 60_000;

    await object.markStatisticsClipImportPending("clip-stream-state", startedAt, firstEnd);
    await object.markStatisticsClipImportPending("clip-stream-state", "2026-10-25T09:00:00.000Z", reconnectEnd);
    await object.markStatisticsClipImportPending("clip-stream-state", "2026-10-25T09:30:00.000Z", finalEnd);
    await object.markStatisticsClipImportPending("clip-stream-state", "2026-10-25T10:00:00.000Z", finalEnd);

    await expect(object.hasStatisticsClipImports()).resolves.toBe(true);
    await expect(object.listReadyStatisticsClipImports(Date.parse("2026-10-25T10:26:59.999Z"))).resolves.toEqual([]);
    await expect(object.listReadyStatisticsClipImports(Date.parse("2026-10-25T10:27:00.000Z"))).resolves.toEqual([
      { streamId: "clip-stream-state", startedAt, endedAt: finalEnd },
    ]);
    await object.pruneExpiredStatisticsClipImports(Date.parse("2026-10-26T10:06:00.000Z"));
    await expect(object.hasStatisticsClipImports()).resolves.toBe(true);
    await object.completeStatisticsClipImport("clip-stream-state", finalEnd);
    await expect(object.hasStatisticsClipImports()).resolves.toBe(false);
    const storedRowsAfterCompletion = await runInDurableObject(stub, (_instance, state) =>
      state.storage.sql.exec("SELECT COUNT(*) AS count FROM statistics_clip_imports").one(),
    ) as { count: number };
    expect(storedRowsAfterCompletion.count).toBe(0);
    await object.markStatisticsClipImportPending("clip-stream-state", startedAt, finalEnd);
    await object.pruneExpiredStatisticsClipImports(expiresAt - 1);
    await expect(object.hasStatisticsClipImports()).resolves.toBe(true);
    await object.pruneExpiredStatisticsClipImports(expiresAt);
    await expect(object.listReadyStatisticsClipImports(expiresAt)).resolves.toEqual([]);
    await expect(object.hasStatisticsClipImports()).resolves.toBe(false);
  });

  it("does not delete a newer pending cutoff when an older import completes", async () => {
    const channelId = "statistics-clip-import-completion-race";
    await insertPointChannel(channelId);
    const object = statisticsObject(channelId) as unknown as StatisticsClipImportObject;
    vi.setSystemTime(Date.parse("2026-10-25T10:30:00.000Z"));
    const startedAt = "2026-10-25T08:00:00.000Z";
    const importedEnd = "2026-10-25T10:06:00.000Z";
    const newerEnd = "2026-10-25T10:12:00.000Z";

    await object.markStatisticsClipImportPending("clip-stream-race", startedAt, importedEnd);
    await expect(object.listReadyStatisticsClipImports(Date.parse("2026-10-25T10:21:00.000Z"))).resolves.toEqual([
      { streamId: "clip-stream-race", startedAt, endedAt: importedEnd },
    ]);
    await object.markStatisticsClipImportPending("clip-stream-race", "2026-10-25T09:00:00.000Z", newerEnd);
    await object.completeStatisticsClipImport("clip-stream-race", importedEnd);

    await expect(object.listReadyStatisticsClipImports(Date.parse("2026-10-25T10:27:00.000Z"))).resolves.toEqual([
      { streamId: "clip-stream-race", startedAt, endedAt: newerEnd },
    ]);
  });

  it("enqueues a recovered ended stream with its original start", async () => {
    const channelId = "statistics-recovered-clip-import";
    await insertPointChannel(channelId);
    const object = statisticsObject(channelId) as unknown as StatisticsStreamTransitionObject;
    const startedAt = iso(Date.now() - 60 * 60_000);
    const endedAt = iso(Date.now());

    await object.transitionTimerStream({
      state: "offline",
      streamId: null,
      startedAt: null,
      generation: 2,
      endedSession: { streamId: "recovered-stream", startedAt, endedAt },
    });

    expect(await object.hasStatisticsClipImports()).toBe(true);
    expect(await object.listReadyStatisticsClipImports(Date.now())).toEqual([]);
    const scheduledAt = await object.getModuleAlarmDeadline("statistics", "window");
    expect(scheduledAt).not.toBeNull();
    expect((scheduledAt ?? 1) % WINDOW_MS).toBe(0);
  });

  it("keeps an existing statistics deadline when a clip import is enqueued", async () => {
    const channelId = "statistics-clip-enqueue-keeps-deadline";
    await insertPointChannel(channelId);
    const object = statisticsObject(channelId) as unknown as StatisticsStreamTransitionObject;
    // A real overdue alarm would fire at once and replace itself, so the stored deadline lies ahead;
    // an overwrite to the next boundary is observable either way.
    const overdue = Math.floor((Date.now() + 30 * 60_000) / WINDOW_MS) * WINDOW_MS;
    await object.scheduleModuleAlarm("statistics", "window", "window", overdue);

    await object.transitionTimerStream({
      state: "offline",
      streamId: null,
      startedAt: null,
      generation: 3,
      endedSession: { streamId: "kept-deadline-stream", startedAt: iso(overdue - 60 * 60_000), endedAt: iso(overdue) },
    });

    expect(await object.hasStatisticsClipImports()).toBe(true);
    expect(await object.getModuleAlarmDeadline("statistics", "window")).toBe(overdue);
  });
});
