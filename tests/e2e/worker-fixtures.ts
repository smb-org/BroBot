import { createCipheriv, createHash, createHmac, randomBytes } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { splitSqlStatements } from "./split-sql";

interface TestKeyRing {
  active: { id: string; key: string };
  retired: [];
}

const testKey = (byte: number): string => Buffer.from(new Uint8Array(32).fill(byte)).toString("base64url");
const keyRing = (id: string, byte: number): string => JSON.stringify({
  active: { id, key: testKey(byte) },
  retired: [],
});

/** Port of the e2e wrangler worker; override with WORKER_PORT to run checks in parallel. */
export const e2eWorkerPort = process.env.WORKER_PORT ?? "8787";
export const e2eWorkerOrigin = `http://127.0.0.1:${e2eWorkerPort}`;
export const e2eSpotifyMockPort = process.env.SPOTIFY_MOCK_PORT ?? "8791";
export const e2eDiscordMockPort = process.env.DISCORD_MOCK_PORT ?? "8792";
export const e2eWorkerPersist = process.env.E2E_WORKER_PERSIST ??
  mkdtempSync(join(tmpdir(), "brobot-e2e-worker-"));
process.env.E2E_WORKER_PERSIST = e2eWorkerPersist;
export const e2eOverlayToken = testKey(7);
export const e2eChannelId = "channel-e2e";
const e2eOverlayId = "overlay-e2e";
export const e2eWorkerEnvironment: Record<string, string> = {
  E2E_SQL_TOKEN: "e2e-sql-token-for-local-worker",
  TWITCH_CLIENT_ID: "e2e-twitch-client-id",
  TWITCH_CLIENT_SECRET: "e2e-twitch-client-secret",
  TWITCH_EVENTSUB_SECRET: keyRing("e2e-eventsub", 3),
  PUBLIC_ORIGIN: e2eWorkerOrigin,
  SESSION_COOKIE_KEYS: keyRing("e2e-cookie", 1),
  TOKEN_ENCRYPTION_KEYS: keyRing("e2e-encryption", 2),
  OVERLAY_TOKEN_PEPPER: testKey(4),
  PLATFORM_USER_IDS: "[]",
  SPOTIFY_CLIENT_ID: "e2e-spotify-client-id",
  SPOTIFY_CLIENT_SECRET: "e2e-spotify-client-secret",
  DISCORD_CLIENT_ID: "e2e-discord-client-id",
  DISCORD_CLIENT_SECRET: "e2e-discord-client-secret",
  DISCORD_BOT_TOKEN: "e2e-discord-bot-token",
  DISCORD_API_BASE: `http://127.0.0.1:${e2eDiscordMockPort}/api/v10`,
  SPOTIFY_API_BASE: `http://127.0.0.1:${e2eSpotifyMockPort}/v1`,
  SPOTIFY_ACCOUNTS_BASE: `http://127.0.0.1:${e2eSpotifyMockPort}`,
  TWITCH_API_BASE: `http://127.0.0.1:${e2eSpotifyMockPort}`,
};

export const executeE2ESql = async (
  sql: string,
  failureMessage = "E2E database setup failed.",
): Promise<void> => {
  let response: Response;
  try {
    response = await fetch(`${e2eWorkerOrigin}/api/__e2e/sql`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-E2E-SQL-Token": e2eWorkerEnvironment.E2E_SQL_TOKEN ?? "",
      },
      body: JSON.stringify({ statements: splitSqlStatements(sql) }),
    });
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`${failureMessage}\n${message}`, { cause: error });
  }
  const responseBody = await response.text();
  if (!response.ok) {
    throw new Error(`${failureMessage}\n${responseBody || `Worker returned HTTP ${String(response.status)}`}`);
  }
};

interface SeededE2EOverlay {
  channelId: string;
  overlayId: string;
  overlayToken: string;
  channelLogin: string;
}

const encodeJson = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString("base64url");
const activeKey = (serialized: string): TestKeyRing["active"] =>
  (JSON.parse(serialized) as TestKeyRing).active;

const signJson = (value: unknown, serializedKeyRing: string): string => {
  const key = activeKey(serializedKeyRing);
  const payload = encodeJson({ keyId: key.id, payload: encodeJson(value) });
  const signature = createHmac("sha256", Buffer.from(key.key, "base64url"))
    .update(payload).digest("base64url");
  return `${payload}.${signature}`;
};

const encryptJson = (value: unknown, serializedKeyRing: string): string => {
  const key = activeKey(serializedKeyRing);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", Buffer.from(key.key, "base64url"), iv);
  const ciphertext = Buffer.concat([
    cipher.update(JSON.stringify(value), "utf8"),
    cipher.final(),
    cipher.getAuthTag(),
  ]);
  return encodeJson({ keyId: key.id, iv: iv.toString("base64url"), ciphertext: ciphertext.toString("base64url") });
};

export const createE2ESessionCredentials = (): { cookie: string; csrfToken: string } => {
  const sessionId = "session-e2e";
  const encryptedSession = encryptJson(
    { sessionId },
    e2eWorkerEnvironment.TOKEN_ENCRYPTION_KEYS ?? "",
  );
  const cookie = signJson(encryptedSession, e2eWorkerEnvironment.SESSION_COOKIE_KEYS ?? "");
  const csrfToken = signJson({
    sessionId,
    expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(),
  }, e2eWorkerEnvironment.SESSION_COOKIE_KEYS ?? "");
  return { cookie, csrfToken };
};

export const seedE2EOverlay = async (channelId = e2eChannelId): Promise<SeededE2EOverlay> => {
  const overlayId = channelId === e2eChannelId ? e2eOverlayId : `overlay-${channelId}`;
  const channelLogin = channelId === e2eChannelId ? "kanal-e2e" :
    `e2e${channelId.slice(-12).replaceAll(/[^a-z0-9]/giu, "").toLowerCase()}`;
  const overlayToken = channelId === e2eChannelId ? e2eOverlayToken :
    // The realtime socket only accepts tokens of exactly 43 base64url characters.
    createHash("sha256").update(`${e2eOverlayToken}-${channelId}`).digest("base64url");
  const pepper = Buffer.from(e2eWorkerEnvironment.OVERLAY_TOKEN_PEPPER ?? "", "base64url");
  const tokenHash = createHmac("sha256", pepper).update(overlayToken).digest("base64url");
  const createdAt = new Date().toISOString();
  const sql = `
    DELETE FROM channels WHERE channel_id = '${channelId}';
    DELETE FROM auth_sessions WHERE session_id = 'session-e2e';
    DELETE FROM twitch_login_identity WHERE user_id = 'user-e2e';
    INSERT INTO channels (channel_id, login, display_name, language, created_at, updated_at)
      VALUES ('${channelId}', '${channelLogin}', 'E2E Kanal', 'en', '${createdAt}', '${createdAt}');
    INSERT INTO channel_members (channel_id, user_id, role, created_at, updated_at)
      VALUES ('${channelId}', 'user-e2e', 'manager', '${createdAt}', '${createdAt}');
    INSERT INTO twitch_login_identity
      (user_id, login, scopes_json, access_token_ciphertext, refresh_token_ciphertext,
       expires_at, status, created_at, updated_at)
      VALUES ('user-e2e', 'e2e-tester', '[]', 'test-access', 'test-refresh',
        '2099-01-01T00:00:00.000Z', 'connected', '${createdAt}', '${createdAt}');
    INSERT INTO auth_sessions (session_id, user_id, login, expires_at, created_at, updated_at)
      VALUES ('session-e2e', 'user-e2e', 'e2e-tester', '2099-01-01T00:00:00.000Z', '${createdAt}', '${createdAt}');
    INSERT INTO overlays (overlay_id, channel_id, name, width, height, css, revision, created_at, updated_at)
      VALUES ('${overlayId}', '${channelId}', 'E2E Overlay', 1920, 1080, '', 1, '${createdAt}', '${createdAt}');
    INSERT INTO channel_variables (channel_id, name, value, description, reset_on_stream_start, created_at, updated_at)
      VALUES ('${channelId}', 'score', 7, '', 0, '${createdAt}', '${createdAt}');
    INSERT INTO overlay_elements
      (element_id, channel_id, overlay_id, kind, label, variable_name, text, config_json,
       x, y, scale_percent, z, in_composition)
      VALUES ('element-e2e-${channelId}', '${channelId}', '${overlayId}', 'variable', 'Score', 'score',
        'Score {value}', '{}', 0, 0, 100, 0, 1);
    INSERT INTO overlay_tokens
      (token_id, channel_id, token_hash, expires_at, created_at, revoked_at, revocation_reason,
       last_used_at, overlay_id, label, secret_envelope)
      VALUES ('token-e2e-${channelId}', '${channelId}', '${tokenHash}', NULL, '${createdAt}', NULL, NULL,
        NULL, '${overlayId}', 'Playwright E2E', NULL);
  `;
  await executeE2ESql(sql, "E2E database setup failed.");
  return { channelId, overlayId, overlayToken, channelLogin };
};

/** Seeds a manager, enabled vote modules, one Spotify allowlist slot, and the live now-playing element. */
export const seedE2ESongRequests = async (
  channelId: string,
  settings: Readonly<Record<string, unknown>> = {},
): Promise<SeededE2EOverlay> => {
  const overlay = await seedE2EOverlay(channelId);
  const createdAt = new Date().toISOString();
  const settingsJson = JSON.stringify(settings).replaceAll("'", "''");
  const sql = `
    INSERT INTO channel_modules (channel_id, module_id, enabled, settings, revision)
      VALUES ('${channelId}', 'chat_voting', 1, '{}', 1), ('${channelId}', 'song_requests', 1, '${settingsJson}', 1);
    INSERT OR REPLACE INTO bot_identity
      (id, user_id, login, scopes_json, access_token_ciphertext, refresh_token_ciphertext, expires_at, created_at, updated_at)
      VALUES (1, 'bot-e2e', 'brobot-e2e', '[]', 'test-access', 'test-refresh', '2099-01-01T00:00:00.000Z', '${createdAt}', '${createdAt}');
    INSERT OR REPLACE INTO bot_identity_status (id, status, reason, updated_at)
      VALUES (1, 'connected', NULL, '${createdAt}');
    DELETE FROM spotify_channel_access;
    INSERT INTO spotify_channel_access (slot, channel_id, enabled_by, enabled_at)
      VALUES (1, '${channelId}', 'user-e2e', '${createdAt}');
    INSERT INTO overlay_elements
      (element_id, channel_id, overlay_id, kind, label, config_json, x, y, scale_percent, z, in_composition)
      VALUES ('element-song-requests-${channelId}', '${channelId}', '${overlay.overlayId}', 'song_requests.now_playing',
        'Now playing', '{"showCover":true,"showRequester":true}', 520, 340, 100, 10, 1);
    INSERT INTO overlay_elements
      (element_id, channel_id, overlay_id, kind, label, config_json, x, y, scale_percent, z, in_composition)
      VALUES ('element-song-request-queue-${channelId}', '${channelId}', '${overlay.overlayId}', 'song_requests.queue',
        'Song requests', '{}', 520, 470, 100, 11, 1);
    UPDATE overlays SET revision = revision + 1, updated_at = '${createdAt}' WHERE overlay_id = '${overlay.overlayId}';
  `;
  await executeE2ESql(sql, "Song request e2e setup failed.");
  return overlay;
};

/** Seeds a manager channel with the Discord module available on its module page. */
export const seedE2EDiscordServer = async (channelId: string): Promise<void> => {
  await seedE2EOverlay(channelId);
  const createdAt = new Date().toISOString();
  const accessToken = encryptJson({ token: "fictional-twitch-access-token" }, e2eWorkerEnvironment.TOKEN_ENCRYPTION_KEYS ?? "");
  const refreshToken = encryptJson({ token: "fictional-twitch-refresh-token" }, e2eWorkerEnvironment.TOKEN_ENCRYPTION_KEYS ?? "");
  const rankSubscriptionTypes = ["channel.vip.add", "channel.vip.remove", "channel.moderator.add", "channel.moderator.remove"];
  const rankSubscriptions = rankSubscriptionTypes.map((subscriptionType) =>
    `('${channelId}', '${subscriptionType}', '', '1', 'e2e-${channelId}-${subscriptionType}', 'e2e-eventsub', 'enabled', NULL, NULL, NULL, '${createdAt}')`,
  ).join(",\n");
  // The mock guild is shared; an earlier spec may have left it connected to another channel.
  const sql = `DELETE FROM discord_guilds WHERE guild_id = '990000000000000101';
    INSERT INTO channel_modules (channel_id, module_id, enabled, settings, revision)
    VALUES ('${channelId}', 'discord', 1, '{}', 1);
    INSERT OR REPLACE INTO twitch_login_identity
      (user_id, login, scopes_json, token_scopes_json, access_token_ciphertext, refresh_token_ciphertext,
       expires_at, status, reason, created_at, updated_at)
      VALUES ('${channelId}', 'e2e-discord-broadcaster', '["channel:read:vips","moderation:read"]',
        '["channel:read:vips","moderation:read"]', '${accessToken}', '${refreshToken}',
        '2099-01-01T00:00:00.000Z', 'connected', NULL, '${createdAt}', '${createdAt}');
    INSERT OR REPLACE INTO eventsub_subscriptions
      (channel_id, subscription_type, variant, version, subscription_id, secret_id, status, reason, error_message, error_status, updated_at)
      VALUES ${rankSubscriptions};
    INSERT OR REPLACE INTO bot_identity
      (id, user_id, login, scopes_json, access_token_ciphertext, refresh_token_ciphertext, expires_at, created_at, updated_at)
      VALUES (1, 'bot-e2e', 'brobot-e2e', '[]', 'test-access', 'test-refresh', '2099-01-01T00:00:00.000Z', '${createdAt}', '${createdAt}');
    INSERT OR REPLACE INTO bot_identity_status (id, status, reason, updated_at)
      VALUES (1, 'connected', NULL, '${createdAt}');`;
  await executeE2ESql(sql, "Discord server e2e setup failed.");
};

/** Adds a page of fictional requests to a seeded channel for request-list E2E coverage. */
export const seedE2ESongRequestPages = async (channelId: string, openRequestCount: number): Promise<void> => {
  const createdAt = new Date();
  const roundId = `stream-requests-page-${channelId}`;
  const sqlString = (value: string): string => `'${value.replaceAll("'", "''")}'`;
  const requests = Array.from({ length: openRequestCount }, (_, index) => ({
    id: `page-request-${String(index).padStart(2, "0")}`,
    title: `Page Track ${String(index).padStart(2, "0")}`,
    state: "pending_review",
    minutesAgo: index,
  }));
  requests.push({ id: "played-request", title: "Played Track", state: "not_observed", minutesAgo: openRequestCount + 1 });
  const values = requests.map(({ id, title, state, minutesAgo }) => {
    const requestId = `${channelId}-${id}`;
    const at = new Date(createdAt.valueOf() - minutesAgo * 60_000).toISOString();
    return `(${sqlString(requestId)}, ${sqlString(channelId)}, 'points', ${sqlString(requestId)}, ${sqlString(`spotify:track:${requestId}`)}, ${sqlString(title)}, '["Mira Vale"]', 180000, 0, NULL, ${sqlString(`https://open.spotify.com/track/${requestId}`)}, ${sqlString(state)}, ${sqlString(`operation-${requestId}`)}, ${sqlString(roundId)}, ${sqlString(roundId)}, 'free', 0, ${sqlString(at)}, ${sqlString(at)})`;
  }).join(",\n");
  const sql = `INSERT INTO song_requests (
    id, channel_id, source, track_id, track_uri, title, artists_json, duration_ms, explicit, cover_url, spotify_url,
    state, operation_id, stream_id, round_id, request_type, charged_amount, created_at, updated_at
  ) VALUES ${values};`;
  await executeE2ESql(sql, "Song request page fixture setup failed.");
};

/** Seeds an automatic channel-points reward provider and a valid broadcaster token for lifecycle calls. */
export const seedE2EChannelPointsSongRequests = async (
  channelId: string,
  settings: Readonly<Record<string, unknown>> = {},
): Promise<SeededE2EOverlay> => {
  const overlay = await seedE2ESongRequests(channelId, settings);
  const createdAt = new Date().toISOString();
  const accessToken = encryptJson({ token: "fictional-twitch-access-token" }, e2eWorkerEnvironment.TOKEN_ENCRYPTION_KEYS ?? "");
  const refreshToken = encryptJson({ token: "fictional-twitch-refresh-token" }, e2eWorkerEnvironment.TOKEN_ENCRYPTION_KEYS ?? "");
  const tokenScopes = JSON.stringify(["channel:read:redemptions", "channel:manage:redemptions"]);
  const sql = `
    INSERT INTO channel_modules (channel_id, module_id, enabled, settings, revision)
      VALUES ('${channelId}', 'channel_points', 1, '{}', 1);
    INSERT INTO twitch_login_identity
      (user_id, login, scopes_json, token_scopes_json, access_token_ciphertext, refresh_token_ciphertext,
       expires_at, status, created_at, updated_at)
      VALUES ('${channelId}', '${overlay.channelLogin}', '[]', '${tokenScopes}', '${accessToken}', '${refreshToken}',
        '2099-01-01T00:00:00.000Z', 'connected', '${createdAt}', '${createdAt}');
    INSERT INTO channel_points_rewards
      (channel_id, id, twitch_reward_id, title, prompt, cost, background_color, is_user_input_required,
       global_cooldown_seconds, max_per_stream, max_per_user_per_stream, action_module_id, action_id,
       action_config_json, mode, enabled, twitch_state, created_at, updated_at)
      VALUES ('${channelId}', 'reward-song-request-${channelId}', 'reward-twitch-${channelId}', 'Request a song',
        'Enter a track', 500, NULL, 1, NULL, NULL, NULL, 'song_requests', 'request-song', '{}',
        'auto', 1, 'active', '${createdAt}', '${createdAt}');
  `;
  await executeE2ESql(sql, "Channel-points song request setup failed.");
  return overlay;
};

/** Seeds one real statistics word counter in the worker-backed overlay sandbox. */
export const seedE2EWordCounterOverlay = async (channelId = e2eChannelId): Promise<SeededE2EOverlay> => {
  const overlay = await seedE2EOverlay(channelId);
  const now = new Date().toISOString();
  const sql = `
    INSERT INTO channel_modules (channel_id, module_id, enabled, settings, revision)
      VALUES ('${channelId}', 'statistics', 1, '{}', 1)
      ON CONFLICT(channel_id, module_id) DO UPDATE SET enabled = 1, settings = '{}';
    INSERT INTO overlay_elements
      (element_id, channel_id, overlay_id, kind, label, config_json, x, y, scale_percent, z, in_composition)
      VALUES ('element-word-counter-${channelId}', '${channelId}', '${overlay.overlayId}', 'statistics.word_counter',
        'Fak', '{"word":"fak","label":"Fak","show":"both"}', 520, 340, 100, 10, 1);
    UPDATE overlays SET revision = revision + 1, updated_at = '${now}' WHERE overlay_id = '${overlay.overlayId}';
  `;
  await executeE2ESql(sql, "Word counter e2e setup failed.");
  return overlay;
};

/** Seeds one real statistics word ranking in the worker-backed overlay sandbox. */
export const seedE2EWordRankingOverlay = async (channelId = e2eChannelId): Promise<SeededE2EOverlay> => {
  const overlay = await seedE2EOverlay(channelId);
  const now = new Date().toISOString();
  const sql = `
    INSERT INTO channel_modules (channel_id, module_id, enabled, settings, revision)
      VALUES ('${channelId}', 'statistics', 1, '{}', 1)
      ON CONFLICT(channel_id, module_id) DO UPDATE SET enabled = 1, settings = '{}';
    INSERT INTO overlay_elements
      (element_id, channel_id, overlay_id, kind, label, config_json, x, y, scale_percent, z, in_composition)
      VALUES ('element-word-ranking-${channelId}', '${channelId}', '${overlay.overlayId}', 'statistics.word_ranking',
        'Top words', '{"scope":"stream","count":3,"bars":true}', 520, 340, 100, 10, 1);
    UPDATE overlays SET revision = revision + 1, updated_at = '${now}' WHERE overlay_id = '${overlay.overlayId}';
  `;
  await executeE2ESql(sql, "Word ranking e2e setup failed.");
  return overlay;
};

/** Seeds one real alert element, media asset, and channel-points reward for the worker-backed alert flow. */
export const seedE2EOverlayAlert = async (imageBytes: Uint8Array, soundBytes: Uint8Array): Promise<void> => {
  await seedE2EOverlay();
  const createdAt = new Date().toISOString();
  const png = Buffer.from(imageBytes);
  const wav = Buffer.from(soundBytes);
  const sha256 = createHash("sha256").update(png).digest("hex");
  const soundSha256 = createHash("sha256").update(wav).digest("hex");
  const sql = `
    INSERT INTO channel_modules (channel_id, module_id, enabled, settings)
      VALUES ('${e2eChannelId}', 'channel_points', 1, '{}'), ('${e2eChannelId}', 'overlay_alerts', 1, '{}');
    INSERT INTO overlay_elements
      (element_id, channel_id, overlay_id, kind, label, config_json, x, y, scale_percent, z, in_composition)
      VALUES ('element-alert-e2e', '${e2eChannelId}', 'overlay-e2e', 'overlay_alerts.alert', 'Alert',
        '{"fontSize":32,"textColor":"#ffffff"}', 640, 400, 100, 10, 1);
    INSERT INTO media_assets
      (channel_id, id, kind, mime_type, byte_size, sha256, file_name, data, created_at)
      VALUES ('${e2eChannelId}', 'image-alert-e2e', 'image', 'image/png', ${String(png.byteLength)},
        '${sha256}', 'alert.png', X'${png.toString("hex")}', '${createdAt}');
    INSERT INTO media_assets
      (channel_id, id, kind, mime_type, byte_size, sha256, file_name, data, created_at)
      VALUES ('${e2eChannelId}', 'sound-alert-e2e', 'sound', 'audio/wav', ${String(wav.byteLength)},
        '${soundSha256}', 'alert.wav', X'${wav.toString("hex")}', '${createdAt}');
    INSERT INTO channel_points_rewards
      (channel_id, id, twitch_reward_id, title, prompt, cost, is_user_input_required, action_module_id,
       action_id, action_config_json, mode, enabled, twitch_state, created_at, updated_at)
      VALUES ('${e2eChannelId}', 'reward-alert-e2e', 'twitch-reward-alert-e2e', 'Einblendung testen',
        'Schreibe einen Gruß', 100, 1, 'overlay_alerts', 'show-alert',
        '{"imageAssetId":"image-alert-e2e","soundAssetId":"sound-alert-e2e","text":"{user}: {input}","durationSeconds":15,"volumePercent":0}',
        'auto', 1, 'active', '${createdAt}', '${createdAt}');
  `;
  await executeE2ESql(sql, "Overlay alert e2e setup failed.");
};

export const seedE2ETestArea = async (channelId = e2eChannelId): Promise<void> => {
  await seedE2EOverlay(channelId);
  const createdAt = new Date().toISOString();
  const sql = `
    INSERT INTO channel_modules (channel_id, module_id, enabled, settings)
      VALUES ('${channelId}', 'text_commands', 1, '{}');
    INSERT INTO text_commands (channel_id, command_name, response_text, aliases_json, created_at, updated_at)
      VALUES ('${channelId}', 'discord', 'Discord: discord.gg/e2e', '["dc"]', '${createdAt}', '${createdAt}');
    INSERT INTO text_command_aliases (channel_id, alias, command_name)
      VALUES ('${channelId}', 'dc', 'discord');
  `;
  await executeE2ESql(sql, "Test area setup failed.");
};

export const seedE2EStatisticsStreams = async (channelId = e2eChannelId): Promise<void> => {
  await seedE2EOverlay(channelId);
  const streamId = "e2e-stream-574";
  const firstWindow = Math.floor((Date.now() - 15 * 60_000) / 300_000) * 300_000;
  const windowStart = (offset: number): string => new Date(firstWindow + offset).toISOString();
  const startMillis = firstWindow;
  const createdAt = new Date().toISOString();
  const sql = `
    INSERT OR REPLACE INTO bot_identity
      (id, user_id, login, scopes_json, access_token_ciphertext, refresh_token_ciphertext, expires_at, created_at, updated_at)
      VALUES (1, 'bot-e2e', 'brobot-e2e', '[]', 'test-access', 'test-refresh', '2099-01-01T00:00:00.000Z', '${createdAt}', '${createdAt}');
    INSERT OR REPLACE INTO bot_identity_status (id, status, reason, updated_at)
      VALUES (1, 'connected', NULL, '${createdAt}');
    INSERT INTO channel_modules (channel_id, module_id, enabled, settings)
      VALUES ('${channelId}', 'statistics', 1, '{}')
      ON CONFLICT(channel_id, module_id) DO UPDATE SET enabled = 1;
    INSERT INTO channel_statistics
      (channel_id, stream_id, window_start, messages, emotes, viewer_count, chatters, active_chatters)
      VALUES
      ('${channelId}', '${streamId}', '${windowStart(0)}', 84, 12, 105, 31, 24),
      ('${channelId}', '${streamId}', '${windowStart(300_000)}', 132, 25, 148, 44, 37),
      ('${channelId}', '${streamId}', '${windowStart(600_000)}', 119, 18, 181, 51, 42);
    INSERT INTO channel_timeline_events (channel_id, event_key, stream_id, occurred_at, kind, detail_json)
      VALUES
      ('${channelId}', 'e2e-statistics-online', '${streamId}', '${windowStart(0)}', 'stream_online', '{}'),
      ('${channelId}', 'e2e-statistics-meta-one', NULL, '${windowStart(60_000)}', 'channel_metadata', '{"title":"E2E Stream","category":{"id":"game-1","name":"Game One"}}'),
      ('${channelId}', 'raid_incoming:e2e-raid-in', NULL, '${windowStart(150_000)}', 'raid_incoming', '{"viewers":37,"partner":{"id":"e2e-partner-a","login":"e2e_partner_a","displayName":"E2E Partner A"}}'),
      ('${channelId}', 'raid_outgoing:e2e-raid-out', NULL, '${windowStart(300_000)}', 'raid_outgoing', '{"viewers":52,"partner":{"id":"e2e-partner-b","login":"e2e_partner_b","displayName":"E2E Partner B"}}'),
      ('${channelId}', 'e2e-statistics-clip', NULL, '${windowStart(420_000)}', 'clip_created', '{"clipId":"e2e-clip","title":"E2E highlight"}'),
      ('${channelId}', 'e2e-statistics-meta-two', NULL, '${windowStart(480_000)}', 'channel_metadata', '{"title":"E2E Stream","category":{"id":"game-2","name":"Game Two"}}'),
      ('${channelId}', 'e2e-statistics-offline', NULL, '${windowStart(540_000)}', 'stream_offline', '{}'),
      ('${channelId}', 'e2e-statistics-reconnect', '${streamId}', '${windowStart(780_000)}', 'stream_online', '{}');
    INSERT INTO belabox_bitrate_windows
      (channel_id, stream_id, window_start, bitrate_min, bitrate_max, bitrate_avg, bitrate_p10, rtt_avg, dropped_delta, sample_count)
      VALUES
      ('${channelId}', 'e2e-belabox-stream', ${String(startMillis)}, 4000, 6000, 5400, 5000, 40, 0, 6),
      ('${channelId}', 'e2e-belabox-stream', ${String(startMillis + 300_000)}, 4100, 6100, 5500, 5100, 42, 1, 6);
  `;
  await executeE2ESql(sql, "Statistics streams e2e setup failed.");
};

export const seedE2EStatisticsWords = async (channelId = e2eChannelId): Promise<void> => {
  await seedE2EStatisticsStreams(channelId);
  const observedAt = new Date().toISOString();
  const sql = `
    INSERT OR REPLACE INTO channel_word_frequency_baseline (channel_id, word, total_count, last_seen_at)
      VALUES
      ('${channelId}', 'halloween', 20, '${observedAt}'),
      ('${channelId}', 'hallway', 12, '${observedAt}'),
      ('${channelId}', 'lol', 10, '${observedAt}');
  `;
  await executeE2ESql(sql, "Statistics words e2e setup failed.");
};
