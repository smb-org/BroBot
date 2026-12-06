import { Hono, type Context } from "hono";
import { z } from "zod";

import {
  createChannelModuleWithAudit,
  getChannelModuleForChannel,
  updateChannelModuleEnabledStateWithAudit,
  updateChannelModuleSettingsWithAudit,
} from "../db/channel-modules";
import {
  requireChannelAuthorization,
  type ChannelAuthorizationVariables,
} from "../auth/guards";
import { canManage, type AuditAction } from "../../contracts/values";
import type { ModuleChannelVariable, ModuleEvent, ModuleExternalFetchBudget, ModuleLanguage, ModuleOverlayHostEvent, ModuleRouteVariables, ModuleStreamState, ModuleTemplateConditionContext } from "../../modules/contract";
import { MODULES } from "../../modules/registry";
import {
  combineCommandCollisionWriteGuards,
  effectiveModuleCommandTokens,
  findModuleCommandCollision,
  moduleCommandCollisionWriteGuard,
  textCommandCollisionWriteGuard,
} from "../../modules/contracts/module-command-collision";
import { BELABOX_MODULE_ID, BELABOX_STATS_URL_SECRET } from "../../modules/belabox/contracts";
import { validateBelaboxStatsUrl } from "../../modules/belabox/domain/stats-url";
import { resetSampleAfterStatsUrlChangeBestEffort } from "../../modules/belabox/routes";
import type { PanelModuleState } from "../../panel-contract";
import type { StreamMarkerResult } from "../../contracts/quick-actions";
import { moduleBroadcasterScopeState, moduleOptionalBroadcasterScopeState } from "../module-scopes";
import { getPanelModuleStates } from "./module-repository";
import { actorOf, readJsonBody } from "./member-routes";
import { broadcasterHasScope, broadcasterScopesForChannel } from "../broadcaster-scope";
import { getAppAccessToken } from "../app-token";
import { getLoginIdentity, type LoginIdentityRecord } from "../db/login-identity";
import { getBotIdentity } from "../db/bot-identity";
import { decryptStoredToken } from "../bot-maintenance";
import { getTokenEncryptionKeys } from "../auth/crypto";
import { withBroadcasterToken } from "../auth/broadcaster-token";
import { recordAudit } from "../db/audit";
import { writeModuleDiagnostics } from "../event-log";
import { getGlobalEmotes, getUserEmotes, helixRequest } from "../twitch/helix";
import { readChannelBlockedTerms } from "../twitch/blocked-terms";
import { effectiveTemplateVariables, templateTextLength, templateWarnings, type TemplateVariable } from "../../template";
import { SYSTEM_TEMPLATE_VARIABLE_LIST } from "../../template-variables";
import { listChannelVariables } from "../db/channel-variables";
import { findChannelVariable } from "../db/channel-variables";
import { measureServerTiming, recordServerTiming, scheduleBackgroundWork } from "../server-timing";
import { publishOverlayHostEvent as publishOverlayHostEventHint, publishRealtimeMessages } from "../realtime";
import { prepareModuleOverlayRealtimeMessage } from "../module-overlay-realtime";
import { DEFAULT_CHANNEL_TIME_ZONE } from "../../modules/contract";
import { readChannelLocation } from "../db/channel-settings";
import { readCachedGameList, readRecentChannelGames, writeCachedGameList, type TwitchGameCategory } from "../db/game-search-cache";
import { createSimulatedTemplateRenderer, registeredTemplateVariablesForChannel } from "../simulated-template-renderer";
export { registeredTemplateVariablesForChannel } from "../simulated-template-renderer";
import { moduleEventTimeOptions, resolveModuleEventTimes } from "../module-event-times";
import { notifyModuleScheduleInputsChanged, reconcileChannelTimerSchedules } from "../module-schedules";
import { createModuleExternalFetchBudget } from "../external-fetch-budget";
import { moduleBallots } from "../module-ballots";
import { modulePoints } from "../module-points";
import { moduleTempVipRoutes } from "../module-temp-vips";
import { listChannelVips } from "../twitch/vips";
import { createModuleSecretAccess } from "../module-secrets";
import { createModuleActionExecutionContext } from "../module-action-context";
import { beginSpotifyOAuth, spotifyOAuthStateCookie } from "../auth/spotify-oauth";
import { beginDiscordServerOAuth, discordServerOAuthStateCookie } from "../auth/discord-server-oauth";
import { liftModerationBan } from "../moderation";
import { fetchTwitchUsersById } from "../twitch/user-resolution";
import { readTextBlockGraphRevision, textBlockWriteGuard } from "../../modules/contracts/text-block-write-guard";
import { effectiveEventTemplateDeclarations } from "../../modules/contracts/text-block-validation";
import { defaultModuleActivationOperations, runModuleActivationPostCommit } from "../module-activation";
import {
  isDiscordConfigured,
  listDiscordGuildRoles,
  listDiscordTextChannels,
} from "../../modules/discord/adapters/discord";
import { getDiscordServerConnection } from "../../modules/discord/repository";

interface ModuleRouteEnvironment {
  Bindings: Env;
  Variables: ChannelAuthorizationVariables & Pick<
    ModuleRouteVariables,
    "writeModuleDiagnostics" | "broadcasterHasScope" | "broadcasterScopesForChannel"
    | "measureServerTiming" | "recordServerTiming" | "scheduleBackgroundWork" | "getAppAccessToken" | "helixRequest"
    | "listChannelVariables" | "findChannelVariable" | "secrets"
    | "overlayAlertQueue" | "resolveTwitchUserById"
    | "channelLocation"
    | "externalFetchBudget"
    | "ballots"
    | "points"
    | "tempVips"
    | "botCredentials" | "getUserEmotes" | "getGlobalEmotes"
    | "readChannelBlockedTerms"
    | "runModuleAlarm" | "scheduleModuleAlarm" | "scheduleModuleAlarmIfEarlier" | "startChatVote" | "beginSpotifyOAuth" | "beginDiscordServerOAuth"
    | "listTextBlockConditions"
    | "listEventTimeSources" | "resolveEventTimes"
    | "notifyScheduleInputsChanged" | "reconcileTimerSchedules" | "validateTemplateContentMutation"
    | "afterTextBlockRename"
    | "resolveTextBlockConditions"
    | "publishModuleOverlayMessage"
    | "publishOverlayHostEvent"
    | "templateUsageSources" | "listRegisteredTemplateVariables"
    | "liftModerationBan"
  >;
}

const nowIso = (): string => new Date().toISOString();
const normalizedGameSearchQuery = (query: string): string => query.trim().replace(/\s+/gu, " ").toLowerCase();

const logPostCommitFailure = (moduleId: string, step: string, error: unknown): void => {
  console.error("Module activation post-commit step failed.", {
    moduleId,
    step,
    error: error instanceof Error ? error.message : String(error),
  });
};

const runPostCommitStep = async (moduleId: string, step: string, action: () => Promise<unknown>): Promise<unknown> => {
  try {
    return await action();
  } catch (error) {
    logPostCommitFailure(moduleId, step, error);
    return undefined;
  }
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const moduleCommandCollision = async (
  db: D1Database,
  channelId: string,
  moduleId: string,
  candidateSettings: unknown,
): Promise<string | null> => {
  const module = MODULES.find((candidate) => candidate.id === moduleId);
  if (module === undefined) return null;
  return findModuleCommandCollision(db, channelId, effectiveModuleCommandTokens(module, candidateSettings), MODULES, {
    excludeModuleId: moduleId,
  });
};

const validBoxArtTemplate = (value: unknown): value is string => {
  if (typeof value !== "string" || value.length > 500) return false;
  try {
    const url = new URL(value.replaceAll("{width}", "100").replaceAll("{height}", "100"));
    return url.protocol === "https:" && url.hostname === "static-cdn.jtvnw.net";
  } catch {
    return false;
  }
};

const parseTwitchGame = (value: unknown): TwitchGameCategory | null => {
  if (!isRecord(value) || typeof value.id !== "string" || !/^\d{1,20}$/u.test(value.id) ||
      typeof value.name !== "string" || value.name.trim().length === 0) return null;
  return {
    id: value.id,
    name: value.name.trim().slice(0, 100),
    ...(validBoxArtTemplate(value.box_art_url) ? { boxArtUrlTemplate: value.box_art_url } : {}),
  };
};

const parseTwitchGames = (value: unknown): TwitchGameCategory[] =>
  Array.isArray(value) ? value.flatMap((entry) => {
    const game = parseTwitchGame(entry);
    return game === null ? [] : [game];
  }) : [];

const fetchGamesById = async (
  context: Context<ModuleRouteEnvironment>,
  ids: readonly string[],
  now: number,
): Promise<TwitchGameCategory[]> => {
  const uniqueIds = [...new Set(ids)];
  const cachedGames = await Promise.all(uniqueIds.map((id) =>
    context.get("measureServerTiming")("d1", () => readCachedGameList(context.env.DB, `id:${id}`, now)),
  ));
  const cachedById = new Map<string, TwitchGameCategory>();
  uniqueIds.forEach((id, index) => {
    const cached = cachedGames[index]?.find((game) => game.id === id);
    if (cached !== undefined) cachedById.set(id, cached);
  });
  const missingIds = uniqueIds.filter((id) => !cachedById.has(id));
  if (missingIds.length > 0) {
    const token = await context.get("measureServerTiming")("helix", () =>
      context.get("getAppAccessToken")(context.env, new Date(now).toISOString()),
    );
    const responses = await Promise.all(missingIds.map(async (id) => {
      const result = await context.get("measureServerTiming")("helix", () => context.get("helixRequest")<{ data?: unknown }>({
        url: "https://api.twitch.tv/helix/games",
        query: { id },
        accessToken: token,
        clientId: context.env.TWITCH_CLIENT_ID,
      }));
      if (!result.ok || !Array.isArray(result.data.data)) throw new Error("Twitch game ID lookup failed.");
      const game = parseTwitchGames(result.data.data).find((entry) => entry.id === id) ?? null;
      if (game !== null) {
        await context.get("measureServerTiming")("d1", () =>
          writeCachedGameList(context.env.DB, `id:${id}`, [game], now),
        );
      }
      return game;
    }));
    missingIds.forEach((id, index) => {
      const game = responses[index];
      if (game !== null && game !== undefined) cachedById.set(id, game);
    });
  }
  return uniqueIds.flatMap((id) => {
    const game = cachedById.get(id);
    return game === undefined ? [] : [game];
  });
};

const runModuleAlarmAfterMutation = async (
  context: {
    get: (key: "runModuleAlarm") => ModuleRouteVariables["runModuleAlarm"];
    env: Env;
  },
  channelId: string,
  moduleId: string,
  handlerKey: string,
  alarmKey: string,
): Promise<void> => {
  try {
    await context.get("runModuleAlarm")(channelId, moduleId, handlerKey, alarmKey);
  } catch (error) {
    logPostCommitFailure(moduleId, "module_alarm", error);
    if (moduleId !== "belabox") return;
    try {
      await writeModuleDiagnostics(
        context.env.DB,
        channelId,
        moduleId,
        "belabox:polling_ensure",
        null,
        [{ code: "belabox.polling_ensure_failed" }],
        nowIso(),
      );
    } catch {
      // A committed module mutation remains successful if its diagnostic cannot be stored.
    }
  }
};

const previewSchema = z.object({
  text: z.string().refine((value) => templateTextLength(value) <= 500),
  templateContext: z.enum(["event", "chat_command"]),
  streamState: z.enum(["online", "offline", "unknown"]),
  game: z.object({ id: z.string().regex(/^[0-9]{1,20}$/u), name: z.string().trim().max(100) }).nullable(),
  chatStatus: z.array(z.enum(["viewer", "subscriber", "vip", "moderator", "broadcaster"])).nullable(),
});

const broadcastUpdateSchema = z.object({
  title: z.string().trim().min(1).max(140).optional(),
  gameId: z.string().regex(/^[0-9]{1,20}$/u).or(z.literal("")).optional(),
}).strict().refine((update) => update.title !== undefined || update.gameId !== undefined);

const BROADCAST_MANAGE_SCOPE = "channel:manage:broadcast";

const loginIdentityHasBroadcastScope = (identity: LoginIdentityRecord | null): boolean => {
  if (identity === null || identity.status !== "connected") return false;
  try {
    const scopes: unknown = JSON.parse(identity.tokenScopesJson);
    return Array.isArray(scopes) && scopes.includes(BROADCAST_MANAGE_SCOPE);
  } catch {
    return false;
  }
};

const canManageModules = canManage;

const manageDenied = (context: { json: (body: { error: string }, status: 403) => Response }): Response =>
  context.json({ error: "module_management_denied" }, 403);

const moduleState = (
  id: string,
  enabled: boolean,
  settings: string,
  mandatory: boolean,
  requiredBroadcasterScopes: readonly string[] = [],
  missingBroadcasterScopes: readonly string[] = [],
  optionalBroadcasterScopes: readonly string[] = [],
  missingOptionalBroadcasterScopes: readonly string[] = [],
): PanelModuleState => ({
  id,
  enabled: mandatory || enabled,
  settings,
  mandatory,
  ...(requiredBroadcasterScopes.length === 0 ? {} : {
    requiredBroadcasterScopes: [...requiredBroadcasterScopes],
    missingBroadcasterScopes: [...missingBroadcasterScopes],
  }),
  ...(optionalBroadcasterScopes.length === 0 ? {} : {
    optionalBroadcasterScopes: [...optionalBroadcasterScopes],
    missingOptionalBroadcasterScopes: [...missingOptionalBroadcasterScopes],
  }),
});

const moduleStateFor = async (
  db: D1Database,
  channelId: string,
  module: (typeof MODULES)[number],
  enabled: boolean,
  settings: string,
): Promise<PanelModuleState> => {
  const [scopes, optionalScopes] = await Promise.all([
    moduleBroadcasterScopeState(db, channelId, module),
    moduleOptionalBroadcasterScopeState(db, channelId, module),
  ]);
  return moduleState(module.id, enabled, settings, module.mandatory === true,
    scopes.required, scopes.missing, optionalScopes.optional, optionalScopes.missingOptional);
};

export const moduleRouter = new Hono<ModuleRouteEnvironment>();

moduleRouter.use("/api/channels/:channelId/modules", requireChannelAuthorization());
moduleRouter.use("/api/channels/:channelId/modules/*", requireChannelAuthorization());

moduleRouter.use("/api/channels/:channelId/*", (context, next) => {
  const externalFetchBudget: ModuleExternalFetchBudget = createModuleExternalFetchBudget();
  context.set("externalFetchBudget", externalFetchBudget);
  context.set("channelLocation", (channelId) => {
    if (channelId !== context.req.param("channelId")) throw new Error("Channel location access must use the authorized route channel.");
    return readChannelLocation(context.env.DB, channelId);
  });
  context.set("ballots", (channelId) => {
    if (channelId !== context.req.param("channelId")) throw new Error("Ballot access must use the authorized route channel.");
    const marker = "/modules/";
    const suffix = new URL(context.req.url).pathname.split(marker, 2)[1];
    const moduleId = suffix === undefined ? "" : decodeURIComponent(suffix.split("/", 1)[0] ?? "");
    if (!MODULES.some((module) => module.id === moduleId)) throw new Error("Ballot access requires a registered module route.");
    return moduleBallots(context.env.CHANNEL, channelId, moduleId);
  });
  context.set("points", (channelId) => {
    if (channelId !== context.req.param("channelId")) throw new Error("Point access must use the authorized route channel.");
    const marker = "/modules/";
    const suffix = new URL(context.req.url).pathname.split(marker, 2)[1];
    const moduleId = suffix === undefined ? "" : decodeURIComponent(suffix.split("/", 1)[0] ?? "");
    if (!MODULES.some((module) => module.id === moduleId)) throw new Error("Point access requires a registered module route.");
    return modulePoints(context.env.CHANNEL, channelId, moduleId);
  });
  context.set("tempVips", (channelId) => {
    if (channelId !== context.req.param("channelId")) throw new Error("Temporary VIP access must use the authorized route channel.");
    const marker = "/modules/";
    const suffix = new URL(context.req.url).pathname.split(marker, 2)[1];
    const moduleId = suffix === undefined ? "" : decodeURIComponent(suffix.split("/", 1)[0] ?? "");
    if (moduleId !== "temp_vips") throw new Error("Temporary VIP access requires the temporary VIP route.");
    return moduleTempVipRoutes(context.env.CHANNEL, channelId, () =>
      measureServerTiming(context, "helix", () => listChannelVips(context.env, channelId, fetch)));
  });
  context.set("botCredentials", async (channelId) => {
    if (channelId !== context.req.param("channelId")) throw new Error("Bot credentials must use the authorized route channel.");
    const identity = await getBotIdentity(context.env.DB);
    if (identity === null) return null;
    const accessToken = await decryptStoredToken(identity.accessTokenCiphertext, getTokenEncryptionKeys(context.env));
    if (accessToken === null) return null;
    let scopes: string[] = [];
    try {
      const parsed: unknown = JSON.parse(identity.scopesJson);
      if (Array.isArray(parsed)) scopes = parsed.filter((scope): scope is string => typeof scope === "string");
    } catch { scopes = []; }
    return { userId: identity.userId, accessToken, scopes };
  });
  context.set("getUserEmotes", (options) => getUserEmotes(options));
  context.set("getGlobalEmotes", (options) => getGlobalEmotes(options));
  context.set("secrets", (channelId) => {
    if (channelId !== context.req.param("channelId")) throw new Error("Module secret access must use the authorized route channel.");
    const marker = "/modules/";
    const suffix = new URL(context.req.url).pathname.split(marker, 2)[1];
    const moduleId = suffix === undefined ? "" : decodeURIComponent(suffix.split("/", 1)[0] ?? "");
    if (!MODULES.some((module) => module.id === moduleId && module.routes !== undefined)) {
      throw new Error("Module secret access requires a registered module route.");
    }
    return createModuleSecretAccess(context.env, channelId, moduleId);
  });
  context.set("resolveTwitchUserById", async (channelId, userId) => {
    if (channelId !== context.req.param("channelId")) throw new Error("Twitch user resolution must use the authorized route channel.");
    return (await fetchTwitchUsersById(fetch, context.env, [userId])).get(userId) ?? null;
  });
  context.set("overlayAlertQueue", (channelId) => {
    if (channelId !== context.req.param("channelId")) throw new Error("Overlay alerts must use the authorized route channel.");
    const object = context.env.CHANNEL.get(context.env.CHANNEL.idFromName(channelId));
    return { enqueue: (operationId, alert) => object.enqueueOverlayAlert(operationId, alert) };
  });
  context.set("runModuleAlarm", (channelId, moduleId, handlerKey, alarmKey, invocation) => {
    if (channelId !== context.req.param("channelId")) throw new Error("Module alarm access must use the authorized route channel.");
    const marker = "/modules/";
    const suffix = new URL(context.req.url).pathname.split(marker, 2)[1];
    const routedModuleId = suffix === undefined ? "" : decodeURIComponent(suffix.split("/", 1)[0] ?? "");
    if (routedModuleId !== moduleId) throw new Error("Module alarm access must use the mounted module route.");
    const object = context.env.CHANNEL.get(context.env.CHANNEL.idFromName(channelId));
    return invocation === undefined
      ? object.runModuleAlarm(moduleId, handlerKey, alarmKey)
      : object.runModuleAlarm(moduleId, handlerKey, alarmKey, invocation);
  });
  context.set("scheduleModuleAlarm", (channelId, moduleId, handlerKey, alarmKey, deadline, streamGeneration) => {
    if (channelId !== context.req.param("channelId")) throw new Error("Module alarm access must use the authorized route channel.");
    const marker = "/modules/";
    const suffix = new URL(context.req.url).pathname.split(marker, 2)[1];
    const routedModuleId = suffix === undefined ? "" : decodeURIComponent(suffix.split("/", 1)[0] ?? "");
    if (routedModuleId !== moduleId) throw new Error("Module alarm access must use the mounted module route.");
    const object = context.env.CHANNEL.get(context.env.CHANNEL.idFromName(channelId));
    return object.scheduleModuleAlarm(moduleId, handlerKey, alarmKey, deadline, undefined, streamGeneration);
  });
  context.set("scheduleModuleAlarmIfEarlier", (channelId, moduleId, handlerKey, alarmKey, deadline, streamGeneration) => {
    if (channelId !== context.req.param("channelId")) throw new Error("Module alarm access must use the authorized route channel.");
    const marker = "/modules/";
    const suffix = new URL(context.req.url).pathname.split(marker, 2)[1];
    const routedModuleId = suffix === undefined ? "" : decodeURIComponent(suffix.split("/", 1)[0] ?? "");
    if (routedModuleId !== moduleId) throw new Error("Module alarm access must use the mounted module route.");
    const object = context.env.CHANNEL.get(context.env.CHANNEL.idFromName(channelId));
    return object.scheduleModuleAlarmIfEarlier(moduleId, handlerKey, alarmKey, deadline, undefined, streamGeneration);
  });
  context.set("beginSpotifyOAuth", async (channelId, memberUserId) => {
    if (channelId !== context.req.param("channelId")) throw new Error("Spotify OAuth must use the authorized route channel.");
    const redirectUri = `${context.env.PUBLIC_ORIGIN.replace(/\/+$/u, "")}/auth/spotify/callback`;
    const transaction = await beginSpotifyOAuth(context.env.DB, context.env, channelId, memberUserId, redirectUri, new Date().toISOString());
    return { authorizationUrl: transaction.authorizationUrl, stateCookie: spotifyOAuthStateCookie(transaction.stateNonce) };
  });
  context.set("beginDiscordServerOAuth", async (channelId, memberUserId) => {
    if (channelId !== context.req.param("channelId")) throw new Error("Discord server OAuth must use the authorized route channel.");
    const callbackUri = new URL("/auth/discord/server/callback", context.env.PUBLIC_ORIGIN).toString();
    const now = new Date().toISOString();
    const authorization = context.get("authorizeManagementMutation")(channelId, context.get("actor"), now);
    const transaction = await beginDiscordServerOAuth(context.env, channelId, memberUserId, callbackUri, now, authorization);
    return { authorizationUrl: transaction.authorizationUrl, stateCookie: discordServerOAuthStateCookie(transaction.stateNonce) };
  });
  context.set("startChatVote", async (channelId, request) => {
    if (channelId !== context.req.param("channelId")) throw new Error("Chat vote access must use the authorized route channel.");
    const chatVoting = MODULES.find((module) => module.id === "chat_voting");
    if (chatVoting?.startChatVote === undefined) throw new Error("The chat vote service is unavailable.");
    return await chatVoting.startChatVote(
      createModuleActionExecutionContext(context.env, channelId, "chat_voting"),
      request,
      actorOf(context),
    );
  });
  context.set("writeModuleDiagnostics", writeModuleDiagnostics);
  context.set("broadcasterHasScope", broadcasterHasScope);
  context.set("broadcasterScopesForChannel", broadcasterScopesForChannel);
  context.set("measureServerTiming", (phase, run) => measureServerTiming(context, phase, run));
  context.set("recordServerTiming", (phase, durationMs) => { recordServerTiming(context, phase, durationMs); });
  context.set("scheduleBackgroundWork", (work) => { scheduleBackgroundWork(context, work); });
  context.set("getAppAccessToken", getAppAccessToken);
  context.set("helixRequest", helixRequest);
  context.set("readChannelBlockedTerms", async (channelId) => {
    if (channelId !== context.req.param("channelId")) {
      throw new Error("Blocked-term access must use the authorized route channel.");
    }
    return await readChannelBlockedTerms(context.env, channelId);
  });
  context.set("liftModerationBan", async (channelId, userId, expected) => {
    if (channelId !== context.req.param("channelId")) {
      return { outcome: "rejected", reason: "invalid_request", detail: { target: userId } };
    }
    return liftModerationBan(context.env, channelId, userId, expected);
  });
  context.set("listChannelVariables", async (channelId): Promise<readonly ModuleChannelVariable[]> =>
    (await listChannelVariables(context.env.DB, channelId)).map(({ name, value, description }) => ({ name, value, description })),
  );
  context.set("findChannelVariable", async (channelId, name): Promise<ModuleChannelVariable | null> => {
    const variable = await findChannelVariable(context.env.DB, channelId, name);
    return variable === null ? null : { name: variable.name, value: variable.value, description: variable.description };
  });
  context.set("listRegisteredTemplateVariables", async (channelId) => {
    return registeredTemplateVariablesForChannel(context.env.DB, channelId);
  });
  context.set("listTextBlockConditions", async (channelId) => {
    const conditions = await Promise.all(MODULES.map(async (module) => [
      ...(module.textBlockConditions ?? []),
      ...(await module.textBlockConditionsForChannel?.(context.env.DB, channelId) ?? []),
    ]));
    return conditions.flat();
  });
  context.set("listEventTimeSources", moduleEventTimeOptions);
  context.set("resolveEventTimes", (channelId, now) => resolveModuleEventTimes(context.env.DB, channelId, now));
  context.set("notifyScheduleInputsChanged", (channelId, reason) =>
    notifyModuleScheduleInputsChanged(context.env.CHANNEL, channelId, reason));
  context.set("reconcileTimerSchedules", (channelId) =>
    reconcileChannelTimerSchedules(context.env.CHANNEL, channelId));
  context.set("validateTemplateContentMutation", async (channelId, candidate) => {
    const registeredVariables = await registeredTemplateVariablesForChannel(context.env.DB, channelId);
    const validationContext = { DB: context.env.DB, channelId, candidate, registeredVariables };
    const issues = await Promise.all(MODULES.map((module) =>
      module.validateTemplateContent?.(validationContext) ?? Promise.resolve([]),
    ));
    return issues.flat();
  });
  context.set("afterTextBlockRename", (channelId) => {
    for (const module of MODULES) module.afterTextBlockRename?.(context.env.DB, channelId);
  });
  context.set("resolveTextBlockConditions", async (channelId, ids, now, options) => {
    const requested = new Set(ids);
    const channel = await context.env.DB.prepare("SELECT time_zone FROM channels WHERE channel_id = ?")
      .bind(channelId).first<{ time_zone: string }>();
    if (channel === null) return {};
    const resolveContext: ModuleTemplateConditionContext = {
      DB: context.env.DB,
      channelId,
      channelTimeZone: () => Promise.resolve(channel.time_zone),
      channelLocation: () => readChannelLocation(context.env.DB, channelId),
      publicOrigin: context.env.PUBLIC_ORIGIN,
      externalFetchBudget: context.get("externalFetchBudget"),
      readOnly: options?.readOnly ?? false,
      now,
    };
    const resolved: Record<string, string> = {};
    for (const module of MODULES) {
      if (module.resolveTemplateConditions === undefined) continue;
      const conditions = [
        ...(module.textBlockConditions ?? []),
        ...(await module.textBlockConditionsForChannel?.(context.env.DB, channelId) ?? []),
      ];
      const declared = new Set(conditions.map(({ id }) => id));
      const moduleIds = ids.filter((id) => requested.has(id) && declared.has(id));
      if (moduleIds.length === 0) continue;
      try {
        Object.assign(resolved, await module.resolveTemplateConditions(moduleIds, resolveContext));
      } catch {
        // A failed data source leaves its conditions unmatched in the editor preview.
      }
    }
    return resolved;
  });
  context.set("publishModuleOverlayMessage", async (channelId, moduleId, type, elementKind, payload, recipientConfig) => {
    try {
      const module = MODULES.find((candidate) => candidate.id === moduleId);
      if (module === undefined) return;
      if (moduleId === "quiz" && elementKind === "quiz.session") {
        const channelObject = context.env.CHANNEL.get(context.env.CHANNEL.idFromName(channelId)) as unknown as {
          deliverPendingQuizOverlaySnapshot: () => Promise<void>;
        };
        await channelObject.deliverPendingQuizOverlaySnapshot();
        return;
      }
      const prepared = await prepareModuleOverlayRealtimeMessage(
        context.env.DB,
        channelId,
        moduleId,
        {
          kind: "overlay",
          type,
          elementKind,
          payload,
          ...(recipientConfig === undefined ? {} : { recipientConfig }),
        },
        module.mandatory === true,
      );
      if (prepared.outcome === "ready") await publishRealtimeMessages(context.env.CHANNEL, [prepared.message]);
    } catch (error: unknown) {
      console.warn("Module overlay update could not be sent.", error);
    }
  });
  context.set("publishOverlayHostEvent", async (channelId: string, event: ModuleOverlayHostEvent) => {
    await publishOverlayHostEventHint(context.env.CHANNEL, context.env.DB, channelId, event);
  });
  context.set("templateUsageSources", async (channelId) => {
    const moduleSources = await Promise.all(MODULES.map((module) =>
      module.templateUsageSources?.(context.env.DB, channelId) ?? Promise.resolve([]),
    ));
    const overlayRows = await context.env.DB.prepare(
      `SELECT overlay.name AS overlay_name, element.label, element.text, element.config_json,
              CASE WHEN element.kind = 'text_library.block'
                   THEN COALESCE('{text.' || json_extract(element.config_json, '$.blockName') || '}', '')
                   ELSE '' END AS referenced_text_block
         FROM overlay_elements AS element JOIN overlays AS overlay
           ON overlay.channel_id = element.channel_id AND overlay.overlay_id = element.overlay_id
        WHERE element.channel_id = ? ORDER BY overlay.name, element.label`,
    ).bind(channelId).all<{ overlay_name: string; label: string; text: string; config_json: string; referenced_text_block: string }>();
    return [
      ...moduleSources.flat(),
      ...overlayRows.results.map((row) => ({
        text: `${row.text} ${row.config_json} ${row.referenced_text_block}`,
        kind: "overlay" as const,
        label: row.label || row.overlay_name,
      })),
    ];
  });
  return next();
});

moduleRouter.use("/api/channels/:channelId/games", requireChannelAuthorization());
moduleRouter.use("/api/channels/:channelId/broadcast", requireChannelAuthorization());
moduleRouter.use("/api/channels/:channelId/broadcast/*", requireChannelAuthorization());
moduleRouter.use("/api/channels/:channelId/template-variables", requireChannelAuthorization());
moduleRouter.use("/api/channels/:channelId/template-preview", requireChannelAuthorization());

moduleRouter.get("/api/channels/:channelId/games", async (context) => {
  const now = Date.now();
  const rawIds = context.req.query("ids");
  if (rawIds !== undefined) {
    const ids = [...new Set(rawIds.split(","))];
    if (ids.length === 0 || ids.length > 100 || ids.some((id) => !/^\d{1,20}$/u.test(id))) return context.json({ games: [] });
    try {
      const games = await fetchGamesById(context, ids, now);
      return context.json({ games });
    } catch {
      return context.json({ error: "games_unavailable" }, 503);
    }
  }

  const query = normalizedGameSearchQuery(context.req.query("q") ?? "");
  if (query.length === 0) {
    const channelId = context.req.param("channelId");
    const recentGamesPromise = context.get("measureServerTiming")("d1", () => readRecentChannelGames(context.env.DB, channelId));
    let currentGame: TwitchGameCategory | null = null;
    let helixUnavailable = false;
    try {
      const token = await context.get("measureServerTiming")("helix", () =>
        context.get("getAppAccessToken")(context.env, nowIso()),
      );
      const result = await context.get("measureServerTiming")("helix", () => context.get("helixRequest")<{ data?: unknown }>({
        url: "https://api.twitch.tv/helix/channels",
        query: { broadcaster_id: channelId },
        accessToken: token,
        clientId: context.env.TWITCH_CLIENT_ID,
      }));
      if (!result.ok || !Array.isArray(result.data.data)) {
        helixUnavailable = true;
      } else {
        const channel = result.data.data.find(isRecord);
        currentGame = channel === undefined ? null : parseTwitchGame({ id: channel.game_id, name: channel.game_name });
      }
    } catch {
      helixUnavailable = true;
    }
    try {
      const recentGames = await recentGamesPromise;
      if (currentGame === null && recentGames.length === 0 && helixUnavailable) {
        return context.json({ error: "games_unavailable" }, 503);
      }
      const suggestions = [
        ...(currentGame === null ? [] : [currentGame]),
        ...recentGames.filter((game) => game.id !== currentGame?.id),
      ];
      let gamesById = new Map<string, TwitchGameCategory>();
      try {
        gamesById = new Map((await fetchGamesById(context, suggestions.map(({ id }) => id), now))
          .map((game) => [game.id, game]));
      } catch {
        // Keep the channel and history names available while artwork is unavailable.
      }
      return context.json({ games: suggestions.map((game) => ({ ...game, ...gamesById.get(game.id) })) });
    } catch {
      return context.json({ error: "games_unavailable" }, 503);
    }
  }
  if (query.length < 2 || query.length > 100) return context.json({ games: [] });
  try {
    const cacheKey = `search:${query}`;
    const cached = await context.get("measureServerTiming")("d1", () =>
      readCachedGameList(context.env.DB, cacheKey, now),
    );
    if (cached !== null) return context.json({ games: cached });
    const token = await context.get("measureServerTiming")("helix", () =>
      context.get("getAppAccessToken")(context.env, new Date(now).toISOString()),
    );
    const result = await context.get("measureServerTiming")("helix", () => context.get("helixRequest")<{
      data?: unknown;
    }>({
      url: "https://api.twitch.tv/helix/search/categories",
      query: { query, first: "20" },
      accessToken: token,
      clientId: context.env.TWITCH_CLIENT_ID,
    }));
    if (!result.ok || !Array.isArray(result.data.data)) return context.json({ error: "games_unavailable" }, 503);
    const games = parseTwitchGames(result.data.data);
    await context.get("measureServerTiming")("d1", () => writeCachedGameList(context.env.DB, cacheKey, games, now));
    return context.json({ games });
  } catch {
    return context.json({ error: "games_unavailable" }, 503);
  }
});

moduleRouter.get("/api/channels/:channelId/broadcast", async (context) => {
  const channelId = context.req.param("channelId");
  const now = Date.now();
  try {
    const token = await context.get("measureServerTiming")("helix", () =>
      context.get("getAppAccessToken")(context.env, new Date(now).toISOString()),
    );
    const result = await context.get("measureServerTiming")("helix", () => context.get("helixRequest")<{ data?: unknown }>({
      url: "https://api.twitch.tv/helix/channels",
      query: { broadcaster_id: channelId },
      accessToken: token,
      clientId: context.env.TWITCH_CLIENT_ID,
    }));
    if (!result.ok || !Array.isArray(result.data.data)) return context.json({ error: "broadcast_unavailable" }, 503);
    const row = result.data.data.find(isRecord);
    if (row === undefined || typeof row.title !== "string") return context.json({ error: "broadcast_unavailable" }, 503);
    return context.json({
      title: row.title,
      game: parseTwitchGame({ id: row.game_id, name: row.game_name }),
      manageScopeAvailable: loginIdentityHasBroadcastScope(await getLoginIdentity(context.env.DB, channelId)),
    });
  } catch {
    return context.json({ error: "broadcast_unavailable" }, 503);
  }
});

moduleRouter.patch("/api/channels/:channelId/broadcast", async (context) => {
  const channelId = context.req.param("channelId");
  const parsed = broadcastUpdateSchema.safeParse(await readJsonBody(context.req.raw));
  if (!parsed.success) return context.json({ error: "broadcast_invalid" }, 400);

  const managementStillAuthorized = async (): Promise<boolean> => {
    const authorization = context.get("authorizeManagementMutation")(channelId, context.get("actor"), nowIso());
    const authorized = await context.env.DB.prepare(
      `SELECT channel_id FROM channels WHERE channel_id = ? ${authorization.sql}`,
    ).bind(channelId, ...authorization.values).first<{ channel_id: string }>();
    return authorized !== null;
  };
  if (!await managementStillAuthorized()) return context.json({ error: "broadcast_manage_denied" }, 403);

  const twitchUpdate = {
    ...(parsed.data.title === undefined ? {} : { title: parsed.data.title }),
    ...(parsed.data.gameId === undefined ? {} : { game_id: parsed.data.gameId }),
  };
  const updateBroadcast = (token: string) => context.get("measureServerTiming")("helix", () => context.get("helixRequest")({
    url: "https://api.twitch.tv/helix/channels",
    query: { broadcaster_id: channelId },
    accessToken: token,
    clientId: context.env.TWITCH_CLIENT_ID,
    method: "PATCH",
    body: twitchUpdate,
  }));
  const result = await withBroadcasterToken(
    context.env,
    channelId,
    [BROADCAST_MANAGE_SCOPE],
    updateBroadcast,
    { beforeCall: managementStillAuthorized },
  );
  if (result.kind === "precondition_failed") return context.json({ error: "broadcast_manage_denied" }, 403);
  if (result.kind === "revoked") {
    return result.source === "stored"
      ? context.json({ error: "broadcast_identity_missing" }, 409)
      : context.json({ error: "broadcast_update_failed" }, 502);
  }
  if (result.kind === "not_connected" || result.kind === "token_unavailable") {
    return context.json({ error: "broadcast_identity_missing" }, 409);
  }
  if (result.kind === "scope_missing") return context.json({ error: "broadcast_scope_missing" }, 403);
  if (result.kind === "refresh_failed" || result.kind === "request_failed") {
    return context.json({ error: "broadcast_update_failed" }, 502);
  }
  if (result.kind === "http_error") {
    if (result.result.status === 403) return context.json({ error: "broadcast_scope_missing" }, 403);
    return context.json({ error: "broadcast_update_failed" }, 502);
  }

  const actor = context.get("actor");
  const updatedAt = nowIso();
  const changed = parsed.data;
  await recordAudit(context.env.DB, actor.userId, updatedAt, channelId, null, "channel.broadcast.updated", null, changed);
  return context.body(null, 204);
});

moduleRouter.get("/api/channels/:channelId/broadcast/markers/availability", async (context) => {
  const identity = await getLoginIdentity(context.env.DB, context.req.param("channelId"));
  return context.json({ manageScopeAvailable: loginIdentityHasBroadcastScope(identity) });
});

moduleRouter.post("/api/channels/:channelId/broadcast/markers", async (context) => {
  const channelId = context.req.param("channelId");
  const actor = context.get("actor");
  const managementStillAuthorized = async (): Promise<boolean> => {
    const authorization = context.get("authorizeManagementMutation")(channelId, actor, nowIso());
    const authorized = await context.env.DB.prepare(
      `SELECT channel_id FROM channels WHERE channel_id = ? ${authorization.sql}`,
    ).bind(channelId, ...authorization.values).first<{ channel_id: string }>();
    return authorized !== null;
  };
  if (!await managementStillAuthorized()) return context.json({ error: "broadcast_manage_denied" }, 403);

  const grantHref = `/auth/channels/${encodeURIComponent(channelId)}/broadcaster-scopes/broadcast`;
  const createMarker = (token: string) =>
    context.get("measureServerTiming")("helix", () => context.get("helixRequest")<{ data?: unknown }>({
      url: "https://api.twitch.tv/helix/streams/markers",
      accessToken: token,
      clientId: context.env.TWITCH_CLIENT_ID,
      method: "POST",
      body: { user_id: channelId, description: "BroBot marker" },
    }));
  const outcome = await withBroadcasterToken(
    context.env,
    channelId,
    [BROADCAST_MANAGE_SCOPE],
    createMarker,
    { beforeCall: managementStillAuthorized },
  );
  if (outcome.kind === "precondition_failed") return context.json({ error: "broadcast_manage_denied" }, 403);
  if (outcome.kind === "not_connected") return context.json({ result: "failed" } satisfies StreamMarkerResult);
  if (outcome.kind === "revoked") {
    return context.json({ result: outcome.source === "stored" ? "failed" : "token_expired" } satisfies StreamMarkerResult);
  }
  if (outcome.kind === "token_unavailable" || outcome.kind === "refresh_failed") {
    return context.json({ result: "token_expired" } satisfies StreamMarkerResult);
  }
  if (outcome.kind === "scope_missing") {
    return context.json({ result: "scope_missing", error: "broadcast_scope_missing", grantHref } satisfies StreamMarkerResult);
  }
  if (outcome.kind === "request_failed") return context.json({ result: "failed" } satisfies StreamMarkerResult);
  if (outcome.kind === "http_error") {
    if (outcome.result.status === 404) return context.json({ result: "offline" } satisfies StreamMarkerResult);
    if (outcome.result.status === 401) return context.json({ result: "token_expired" } satisfies StreamMarkerResult);
    if (outcome.result.status === 403) return context.json({ result: "not_broadcaster" } satisfies StreamMarkerResult);
    if (outcome.result.status === 429) {
      const retryAfter = outcome.result.retryAfter == null
        ? 1
        : Math.max(1, Math.ceil((outcome.result.retryAfter - Date.now()) / 1_000));
      return context.json({ result: "rate_limited", retryAfter } satisfies StreamMarkerResult);
    }
    return context.json({ result: "failed" } satisfies StreamMarkerResult);
  }

  const rows = isRecord(outcome.value) ? outcome.value.data : undefined;
  const marker: unknown = Array.isArray(rows) ? (rows as unknown[])[0] : undefined;
  if (!isRecord(marker) || typeof marker.position_seconds !== "number" || !Number.isFinite(marker.position_seconds) || marker.position_seconds < 0) {
    return context.json({ result: "failed" } satisfies StreamMarkerResult);
  }
  return context.json({ result: "created", positionSeconds: marker.position_seconds } satisfies StreamMarkerResult);
});

moduleRouter.get("/api/channels/:channelId/template-variables", async (context) => {
  const channelId = context.req.param("channelId");
  const [moduleVariables, channelVariables] = await Promise.all([
    context.get("listRegisteredTemplateVariables")(channelId),
    context.get("listChannelVariables")(channelId),
  ]);
  const variables = effectiveEventTemplateDeclarations([
    ...SYSTEM_TEMPLATE_VARIABLE_LIST.map((variable) => ({ ...variable, moduleId: "host", isTextBlock: false })),
    ...moduleVariables,
    ...channelVariables.map((variable) => ({
      name: `var.${variable.name}`,
      moduleId: "host",
      isTextBlock: false,
      description: variable.description,
      group: "channel" as const,
      sample: String(variable.value),
      maxLength: 10,
      source: "channel" as const,
    })),
  ]);
  return context.json({ variables, defaultTimeZone: DEFAULT_CHANNEL_TIME_ZONE });
});

moduleRouter.post("/api/channels/:channelId/template-preview", async (context) => {
  const parsed = previewSchema.safeParse(await readJsonBody(context.req.raw));
  if (!parsed.success) return context.json({ error: "template_preview_invalid" }, 400);
  const channelId = context.req.param("channelId");
  const now = Date.now();
  const game = parsed.data.game;
  const streamState: ModuleStreamState = parsed.data.streamState;
  const event: ModuleEvent = {
    channelId,
    subscriptionType: "channel.chat.message",
    triggerId: "template-preview",
    payload: { chatter_user_login: "viewer", chatter_user_name: "Viewer", broadcaster_user_login: channelId },
    settings: {},
    receivedAt: new Date(now).toISOString(),
    actor: { userId: "template-preview-viewer", login: "viewer", role: null },
    chatStatus: parsed.data.chatStatus,
  };
  const render = await createSimulatedTemplateRenderer(context.env, channelId, {
    event,
    templateContext: parsed.data.templateContext,
    streamState,
    game,
    now,
  }, {
    externalFetchBudget: context.get("externalFetchBudget"),
    runModuleAlarm: (moduleId, handlerKey, alarmKey, invocation) => {
      const object = context.env.CHANNEL.get(context.env.CHANNEL.idFromName(channelId));
      return invocation === undefined
        ? object.runModuleAlarm(moduleId, handlerKey, alarmKey)
        : object.runModuleAlarm(moduleId, handlerKey, alarmKey, invocation);
    },
  });
  const textCommands = {
    args: parsed.data.templateContext === "chat_command" ? "viewer input" : "",
    target: "viewer",
    command: "preview",
  };
  return context.json(await render(parsed.data.text, textCommands, undefined, "preview"));
});

moduleRouter.get("/api/channels/:channelId/modules", async (context) => {
  const channelId = context.req.param("channelId");
  return context.json({ modules: await measureServerTiming(context, "d1", () => getPanelModuleStates(context.env.DB, channelId)) });
});

moduleRouter.get("/api/channels/:channelId/modules/:moduleId/settings", async (context) => {
  const module = MODULES.find((candidate) => candidate.id === context.req.param("moduleId"));
  if (module === undefined) return context.json({ error: "module_unknown" }, 404);
  const stored = await getChannelModuleForChannel(context.env.DB, context.req.param("channelId"), module.id);
  if (stored === null) return context.json({ error: "module_not_configured" }, 404);
  let rawSettings: unknown;
  try {
    rawSettings = JSON.parse(stored.settings);
  } catch {
    return context.json({ error: "module_settings_invalid" }, 500);
  }
  let defaults = module.defaultSettings;
  if (module.defaultSettingsForLanguage !== undefined) {
    const language = (await context.env.DB.prepare("SELECT language FROM channels WHERE channel_id = ?")
      .bind(context.req.param("channelId")).first<{ language: ModuleLanguage }>())?.language ?? "de";
    defaults = module.defaultSettingsForLanguage(language);
  }
  let settingsInput = rawSettings;
  if (module.id === "song_requests" && typeof rawSettings === "object" && rawSettings !== null && !Array.isArray(rawSettings)) {
    const storedSettings = rawSettings as Record<string, unknown>;
    const localizedDefaults = typeof defaults === "object" && defaults !== null
      ? defaults as Record<string, unknown>
      : {};
    settingsInput = {
      ...storedSettings,
      ...(storedSettings.queuedText === undefined ? { queuedText: localizedDefaults.queuedText } : {}),
      ...(storedSettings.waitingText === undefined ? { waitingText: localizedDefaults.waitingText } : {}),
      ...(storedSettings.requestAlertText === undefined ? { requestAlertText: localizedDefaults.requestAlertText } : {}),
    };
  } else if (module.id === "ads" && typeof rawSettings === "object" && rawSettings !== null && !Array.isArray(rawSettings)) {
    const storedSettings = rawSettings as Record<string, unknown>;
    const localizedDefaults = typeof defaults === "object" && defaults !== null
      ? defaults as Record<string, unknown>
      : {};
    settingsInput = {
      ...storedSettings,
      ...(storedSettings.overlayCardText === undefined ? { overlayCardText: localizedDefaults.overlayCardText } : {}),
      ...(storedSettings.breakOverCardText === undefined ? { breakOverCardText: localizedDefaults.breakOverCardText } : {}),
    };
  } else if (module.id === "discord" && typeof rawSettings === "object" && rawSettings !== null && !Array.isArray(rawSettings)) {
    const storedSettings = rawSettings as Record<string, unknown>;
    const localizedDefaults = typeof defaults === "object" && defaults !== null
      ? defaults as Record<string, unknown>
      : {};
    settingsInput = {
      ...storedSettings,
      ...(storedSettings.announcementText === undefined ? { announcementText: localizedDefaults.announcementText } : {}),
    };
  }
  const settings = (module.settingsReadSchema ?? module.settingsSchema).safeParse(settingsInput);
  if (!settings.success) return context.json({ error: "module_settings_invalid" }, 500);
  const channelId = context.req.param("channelId");
  const variables = (await listChannelVariables(context.env.DB, channelId)).map(({ name, value, description }) => ({ name, value, description }));
  return context.json({ settings: settings.data, revision: stored.settingsRevision, variables });
});

moduleRouter.patch("/api/channels/:channelId/modules/:moduleId/settings", async (context) => {
  if (!canManageModules(context.get("channelRole"))) return manageDenied(context);
  const module = MODULES.find((candidate) => candidate.id === context.req.param("moduleId"));
  if (module === undefined) return context.json({ error: "module_unknown" }, 404);
  if (module.id === "discord" && !isDiscordConfigured(context.env)) {
    return context.json({ error: "discord_not_available" }, 503);
  }
  const channelId = context.req.param("channelId");
  const stored = await getChannelModuleForChannel(context.env.DB, channelId, module.id);
  if (stored === null) return context.json({ error: "module_not_configured" }, 404);
  if (module.id === "clips" && !stored.enabled) return context.json({ error: "module_disabled" }, 409);
  if (module.id === "discord") {
    const state = await context.env.CHANNEL.get(context.env.CHANNEL.idFromName(channelId)).discordChannelState();
    if (state.teardown || state.disconnecting) return context.json({ error: "discord_cleanup_in_progress" }, 409);
  }
  const body = await readJsonBody(context.req.raw);
  if (body === null || typeof body !== "object" || Array.isArray(body)) return context.json({
    error: "module_settings_invalid",
    path: "settings",
    reasonCode: "settings_payload_invalid",
    reason: "Settings data and revision are required.",
  }, 400);
  if (!Number.isSafeInteger(Reflect.get(body, "revision")) || (Reflect.get(body, "revision") as number) < 1) return context.json({
    error: "module_settings_invalid",
    path: "revision",
    reasonCode: "settings_revision_invalid",
    reason: "A valid settings revision is required.",
  }, 400);
  const expectedRevision = Reflect.get(body, "revision") as number;
  const hasStatsUrl = Reflect.has(body, "statsUrl");
  const hasRemoveStatsUrl = Reflect.has(body, "removeStatsUrl");
  const removeStatsUrl = module.id === BELABOX_MODULE_ID && Reflect.get(body, "removeStatsUrl") === true;
  if (module.id !== BELABOX_MODULE_ID && (hasStatsUrl || hasRemoveStatsUrl)) return context.json({ error: "module_settings_invalid" }, 400);
  if (hasRemoveStatsUrl && !removeStatsUrl) return context.json({ error: "module_settings_invalid" }, 400);
  if (removeStatsUrl && hasStatsUrl) return context.json({ error: "module_settings_invalid" }, 400);
  let statsUrl: string | undefined;
  if (hasStatsUrl) {
    const submittedUrl = Reflect.get(body, "statsUrl");
    if (typeof submittedUrl !== "string") return context.json({ error: "belabox_stats_url_invalid" }, 400);
    const validation = validateBelaboxStatsUrl(submittedUrl);
    if (!validation.ok) return context.json({ error: `belabox_stats_url_${validation.reason}` }, 400);
    statsUrl = validation.url.href;
  }
  let settingsInput = Reflect.get(body, "settings");
  if (settingsInput === undefined) {
    if (!removeStatsUrl) return context.json({
      error: "module_settings_invalid",
      path: "settings",
      reasonCode: "settings_payload_invalid",
      reason: "Settings data and revision are required.",
    }, 400);
    try {
      settingsInput = JSON.parse(stored.settings) as unknown;
    } catch {
      return context.json({ error: "module_settings_invalid" }, 500);
    }
  }
  const settings = module.settingsSchema.safeParse(settingsInput);
  if (!settings.success) {
    const issue = settings.error.issues[0];
    const path = issue === undefined || issue.path.length === 0
      ? "settings"
      : `settings.${issue.path.map(String).join(".")}`;
    const templateField = typeof issue?.path[0] === "string" && Object.hasOwn(module.templateFields ?? {}, issue.path[0]);
    return context.json({
      error: "module_settings_invalid",
      path,
      reasonCode: issue === undefined ? "settings_invalid" : issue.code === "custom" && templateField ? "template_text_invalid" : issue.code,
      reason: issue?.message ?? "Settings do not match the module schema.",
    }, 400);
  }
  const semanticError = module.validateSettings?.(settings.data);
  if (semanticError !== undefined && semanticError !== null) return context.json({ error: semanticError }, 400);
  let expectedDiscordConnection: { guildId: string; connectedAt: string } | null = null;
  if (module.id === "discord") {
    const discordSettings = settings.data as Record<string, unknown>;
    let existingDiscordSettings: Record<string, unknown> | null = null;
    try {
      const parsed = module.settingsSchema.safeParse(JSON.parse(stored.settings) as unknown);
      if (parsed.success) existingDiscordSettings = parsed.data as Record<string, unknown>;
    } catch { /* Treat unreadable saved settings as requiring full destination validation. */ }
    const destinationChanged = existingDiscordSettings === null ||
      existingDiscordSettings.announcementChannelId !== discordSettings.announcementChannelId ||
      existingDiscordSettings.announcementPingRoleId !== discordSettings.announcementPingRoleId;
    const enablingAnnouncement = existingDiscordSettings?.announcementEnabled !== true && discordSettings.announcementEnabled === true;
    if (discordSettings.announcementEnabled === true && (destinationChanged || enablingAnnouncement)) {
      const channelError = (reason: string): Response => context.json({
        error: "module_settings_invalid",
        path: "settings.announcementChannelId",
        reasonCode: "custom",
        reason,
      }, 400);
      const roleError = (reason: string): Response => context.json({
        error: "module_settings_invalid",
        path: "settings.announcementPingRoleId",
        reasonCode: "custom",
        reason,
      }, 400);
      const connection = await getDiscordServerConnection(context.env.DB, channelId);
      if (connection === null) return channelError("Connect a Discord server before enabling announcements.");
      const announcementChannelId = discordSettings.announcementChannelId;
      if (typeof announcementChannelId !== "string") return channelError("Choose a postable text channel from the connected Discord server.");
      let channels;
      try {
        channels = await listDiscordTextChannels(context.env, connection.guildId);
      } catch {
        return channelError("Discord channels could not be checked. Try again.");
      }
      if (!channels.some(({ id }) => id === announcementChannelId)) {
        return channelError("Choose a postable text channel from the connected Discord server.");
      }
      const announcementPingRoleId = discordSettings.announcementPingRoleId;
      if (typeof announcementPingRoleId === "string") {
        let roles;
        try {
          roles = await listDiscordGuildRoles(context.env, connection.guildId);
        } catch {
          return roleError("Discord roles could not be checked. Try again.");
        }
        if (!roles.some(({ id }) => id === announcementPingRoleId)) {
          return roleError("Choose a role from the connected Discord server.");
        }
      }
      expectedDiscordConnection = connection;
    }
  }
  const commandCollision = await moduleCommandCollision(context.env.DB, channelId, module.id, settings.data);
  if (commandCollision !== null) return context.json({ error: "module_command_collision", command: commandCollision }, 409);
  const commandTokens = effectiveModuleCommandTokens(module, settings.data);
  const commandWriteGuard = combineCommandCollisionWriteGuards(
    moduleCommandCollisionWriteGuard(channelId, commandTokens, MODULES, { excludeModuleId: module.id }),
    textCommandCollisionWriteGuard(channelId, commandTokens),
  );
  if (module.id === "clips") {
    let rawStoredSettings: unknown;
    try {
      rawStoredSettings = JSON.parse(stored.settings);
    } catch {
      return context.json({ error: "module_settings_invalid" }, 500);
    }
    const storedSettings = (module.settingsReadSchema ?? module.settingsSchema).safeParse(rawStoredSettings);
    if (!storedSettings.success) return context.json({ error: "module_settings_invalid" }, 500);
    const lockedFields = [
      "automaticClipsEnabled",
      "automaticThresholdMultiplier",
      "automaticCooldownSeconds",
    ] as const;
    const storedRecord = storedSettings.data as Readonly<Record<string, unknown>>;
    const submittedRecord = settings.data as Readonly<Record<string, unknown>>;
    const changedLockedFields = lockedFields.filter((field) => !Object.is(storedRecord[field], submittedRecord[field]));
    if (changedLockedFields.length > 0) return context.json({ error: "clip_settings_locked", fields: changedLockedFields }, 409);
  }
  const graphRevision = await readTextBlockGraphRevision(context.env.DB, channelId);
  const settingsRecord = settings.data as Readonly<Record<string, unknown>>;
  const templateTexts = Object.keys(module.templateFields ?? {}).flatMap((field) => {
    const value = settingsRecord[field];
    return typeof value === "string" ? [value] : [];
  });
  const blockGuard = textBlockWriteGuard(channelId, graphRevision, templateTexts);
  const channelVariables = (await listChannelVariables(context.env.DB, channelId)).map((variable) => ({
    name: `var.${variable.name}`, group: "channel" as const, sample: String(variable.value), maxLength: 10, source: "channel" as const,
  }));
  const registeredVariables = (await context.get("listRegisteredTemplateVariables")(channelId)).map((variable) => variable.name);
  const warnings = module.templateFields === undefined ? [] : Object.entries(module.templateFields).flatMap(([field, variables]) => {
    const value = (settings.data as Readonly<Record<string, unknown>>)[field];
    if (typeof value !== "string") return [];
    const effective = effectiveTemplateVariables(module.templateContext ?? "event", (variables ?? []) as readonly TemplateVariable[], channelVariables, SYSTEM_TEMPLATE_VARIABLE_LIST);
    return templateWarnings(field, value, effective, registeredVariables);
  });
  const changedAt = nowIso();
  let dependentMutations: D1PreparedStatement[] = [];
  if (statsUrl !== undefined || removeStatsUrl) {
    const secretAccess = context.get("secrets")(channelId);
    const actor = actorOf(context);
    const secretMutation = statsUrl === undefined
      ? secretAccess.prepareDelete(BELABOX_STATS_URL_SECRET, actor, changedAt, true)
      : await secretAccess.prepareWrite(BELABOX_STATS_URL_SECRET, statsUrl, actor, changedAt, true);
    const secretAudit = context.get("prepareModuleAudit")({
      channelId,
      moduleId: BELABOX_MODULE_ID,
      action: statsUrl === undefined ? "module.secret.removed" : "module.secret.replaced",
      before: statsUrl === undefined ? { statsUrl: "configured" } : null,
      after: statsUrl === undefined ? { statsUrl: "removed" } : { statsUrl: "replaced" },
    }, changedAt);
    dependentMutations = [secretMutation, secretAudit];
  }
  const discordObject = module.id === "discord"
    ? context.env.CHANNEL.get(context.env.CHANNEL.idFromName(channelId))
    : null;
  const discordMutationToken = discordObject === null ? null : await discordObject.beginDiscordReconcileMutation();
  if (discordObject !== null && discordMutationToken === null) return context.json({ error: "discord_cleanup_in_progress" }, 409);
  let changed: boolean;
  try {
    if (expectedDiscordConnection !== null) {
      const latestConnection = await getDiscordServerConnection(context.env.DB, channelId);
      if (latestConnection === null || latestConnection.guildId !== expectedDiscordConnection.guildId ||
          latestConnection.connectedAt !== expectedDiscordConnection.connectedAt) {
        return context.json({
          error: "module_settings_invalid",
          path: "settings.announcementChannelId",
          reasonCode: "custom",
          reason: "The connected Discord server changed. Check the announcement destination and try again.",
        }, 400);
      }
    }
    changed = await updateChannelModuleSettingsWithAudit(
      context.env.DB,
      actorOf(context),
      channelId,
      module.id,
      JSON.stringify(settings.data),
      `${module.id}.settings_changed`,
      changedAt,
      dependentMutations,
      expectedRevision,
      blockGuard.references.length === 0 ? undefined : blockGuard,
      module.id === "clips",
      commandWriteGuard,
    );
  } finally {
    if (discordObject !== null && discordMutationToken !== null) await discordObject.endDiscordReconcileMutation(discordMutationToken);
  }
  if (!changed) {
    const collision = await moduleCommandCollision(context.env.DB, channelId, module.id, settings.data);
    if (collision !== null) return context.json({ error: "module_command_collision", command: collision }, 409);
    const current = await getChannelModuleForChannel(context.env.DB, channelId, module.id);
    let currentSettings: unknown = null;
    if (current !== null) {
      try {
        const parsed: unknown = JSON.parse(current.settings);
        const validated = (module.settingsReadSchema ?? module.settingsSchema).safeParse(parsed);
        currentSettings = validated.success ? validated.data : null;
      } catch {
        currentSettings = null;
      }
    }
    return context.json({
      error: "module_settings_changed_concurrently",
      current: current === null ? null : { settings: currentSettings, revision: current.settingsRevision },
    }, 409);
  }
  if (module.id === "statistics") {
    const channelObject = context.env.CHANNEL.get(context.env.CHANNEL.idFromName(channelId)) as unknown as {
      refreshStatisticsWordRankingAfterSettingsChange: () => Promise<void>;
    };
    await channelObject.refreshStatisticsWordRankingAfterSettingsChange();
  }
  if (module.id === BELABOX_MODULE_ID && (statsUrl !== undefined || removeStatsUrl)) {
    await resetSampleAfterStatsUrlChangeBestEffort(
      context.get("runModuleAlarm"),
      context.get("writeModuleDiagnostics"),
      context.env.DB,
      channelId,
    );
  }
  if (module.settingsChangedAlarm !== undefined) {
    await runModuleAlarmAfterMutation(
      context,
      channelId,
      module.id,
      module.settingsChangedAlarm.handlerKey,
      module.settingsChangedAlarm.alarmKey,
    );
  }
  return context.json({ settings: settings.data, revision: expectedRevision + 1, warnings });
});

moduleRouter.patch("/api/channels/:channelId/modules/:moduleId", async (context) => {
  if (!canManageModules(context.get("channelRole"))) return manageDenied(context);

  const moduleId = context.req.param("moduleId");
  const module = MODULES.find((candidate) => candidate.id === moduleId);
  if (module === undefined) return context.json({ error: "module_unknown" }, 404);
  if (module.id === "discord" && !isDiscordConfigured(context.env)) {
    return context.json({ error: "discord_not_available" }, 503);
  }

  const body = await readJsonBody(context.req.raw);
  const enabled = body?.enabled;
  if (typeof enabled !== "boolean") return context.json({ error: "module_enabled_field_invalid" }, 400);
  const expectedRevision = body?.expectedRevision;
  if (expectedRevision !== undefined && (!Number.isSafeInteger(expectedRevision) || Number(expectedRevision) < 1)) {
    return context.json({ error: "module_revision_invalid" }, 400);
  }
  if (module.mandatory === true && !enabled) return context.json({ error: "module_mandatory" }, 400);

  const channelId = context.req.param("channelId");
  const channelLanguage = module.defaultSettingsForLanguage === undefined
    ? "en"
    : (await context.env.DB.prepare("SELECT language FROM channels WHERE channel_id = ?")
      .bind(context.req.param("channelId")).first<{ language: ModuleLanguage }>())?.language ?? "de";
  const defaultSettingsJson = JSON.stringify(module.defaultSettingsForLanguage?.(channelLanguage) ?? module.defaultSettings);
  const now = nowIso();
  const action: AuditAction = enabled ? "module.enabled" : "module.disabled";
  const actor = actorOf(context);

  const existing = await getChannelModuleForChannel(context.env.DB, channelId, moduleId);
  let activationRevision = expectedRevision === undefined ? existing?.revision : Number(expectedRevision);
  const initialize = enabled && existing?.initialized !== true;
  const reusedTextCommandName = initialize && module.onEnableCommandTokens?.includes("!befehle") === true
    ? "befehle"
    : undefined;
  const collisionOptions = {
    excludeModuleId: module.id,
    ...(reusedTextCommandName === undefined ? {} : { excludeTextCommandName: reusedTextCommandName }),
  };
  let activationCommandTokens: string[] = [];
  if (enabled) {
    let currentSettings: unknown = JSON.parse(defaultSettingsJson) as unknown;
    if (existing !== null) {
      try {
        currentSettings = JSON.parse(existing.settings) as unknown;
      } catch {
        currentSettings = null;
      }
    }
    const parsedSettings = (module.settingsReadSchema ?? module.settingsSchema).safeParse(currentSettings);
    if (parsedSettings.success) {
      activationCommandTokens = [
        ...effectiveModuleCommandTokens(module, parsedSettings.data),
        ...(existing?.initialized === true ? [] : module.onEnableCommandTokens ?? []),
      ];
      const commandCollision = await findModuleCommandCollision(
        context.env.DB,
        channelId,
        activationCommandTokens,
        MODULES,
        collisionOptions,
      );
      if (commandCollision !== null) return context.json({ error: "module_command_collision", command: commandCollision }, 409);
    }
  }
  const requiredModules = enabled ? module.requiresModules ?? [] : [];
  const dependentModules = !enabled
    ? MODULES.filter((candidate) => candidate.requiresModules?.includes(moduleId)).map((candidate) => candidate.id)
    : [];
  const stateGuard = requiredModules.length > 0
    ? {
      sql: requiredModules.map(() => `AND EXISTS (
        SELECT 1 FROM channel_modules AS required_module
         WHERE required_module.channel_id = ? AND required_module.module_id = ? AND required_module.enabled = 1
      )`).join(" "),
      values: requiredModules.flatMap((requiredModule) => [channelId, requiredModule]),
    }
    : dependentModules.length > 0
      ? {
        sql: `AND NOT EXISTS (
          SELECT 1 FROM channel_modules AS dependent_module
           WHERE dependent_module.channel_id = ? AND dependent_module.enabled = 1
             AND dependent_module.module_id IN (${dependentModules.map(() => "?").join(", ")})
        )`,
        values: [channelId, ...dependentModules],
      }
      : undefined;
  const commandWriteGuard = enabled
    ? combineCommandCollisionWriteGuards(
      moduleCommandCollisionWriteGuard(channelId, activationCommandTokens, MODULES, { excludeModuleId: module.id }),
      textCommandCollisionWriteGuard(channelId, activationCommandTokens, collisionOptions),
    )
    : { sql: "", values: [] };
  const atomicStateGuard = combineCommandCollisionWriteGuards(stateGuard ?? { sql: "", values: [] }, commandWriteGuard);
  const retryingPostCommit = existing !== null && existing.enabled === enabled && expectedRevision !== undefined &&
    Number(expectedRevision) + 1 === existing.revision;
  let dependentMutations: readonly D1PreparedStatement[] = [];
  if (initialize && module.onEnable !== undefined) {
    dependentMutations = await module.onEnable({
      DB: context.env.DB,
      authorizeMutation: context.get("authorizeManagementMutation"),
      prepareModuleAudit: context.get("prepareModuleAudit"),
      actor,
      now,
    }, channelId) ?? [];
  }
  if (existing?.enabled === true && !enabled && expectedRevision !== undefined && Number(expectedRevision) !== existing.revision) {
    return context.json({ error: "module_changed_concurrently" }, 409);
  }
  if (existing?.enabled === true && !enabled && module.beforeDisable !== undefined) {
    const deferred = await module.beforeDisable({
      DB: context.env.DB,
      environment: context.env,
      authorizeMutation: context.get("authorizeManagementMutation"),
      prepareModuleAudit: context.get("prepareModuleAudit"),
      actor,
      now,
      expectedRevision: activationRevision ?? existing.revision,
    }, channelId);
    if (deferred.blocked) return context.json({ error: "module_cleanup_in_progress" }, 409);
    if (deferred.deferred) return context.json({ enabled: true, teardown: true, remaining: deferred.remaining ?? 0 }, 202);
    if (deferred.revision !== undefined) activationRevision = deferred.revision;
  }
  const settings = existing === null ? defaultSettingsJson : existing.settings;
  let revision: number | null;
  let lastDisabledRevision = existing?.lastDisabledRevision ?? null;
  if (module.id === "temp_vips" && existing?.enabled === true && !enabled) {
    const channelObject = context.env.CHANNEL.get(context.env.CHANNEL.idFromName(channelId));
    const result = await channelObject.disableTempVipModule({
      operationId: `disable:${crypto.randomUUID()}`,
      actor,
      expectedRevision: expectedRevision === undefined ? existing.revision : Number(expectedRevision),
    });
    if (result.status === "temp_vips_active") return context.json({ error: "temp_vips_active" }, 409);
    if (result.status !== "disabled" || result.revision === undefined) {
      return context.json({ error: result.status === "queued" ? "temp_vips_disable_pending" : "module_changed_concurrently" }, 409);
    }
    revision = result.revision;
    lastDisabledRevision = result.lastDisabledRevision ?? null;
  } else if (existing === null && enabled) {
    if (expectedRevision !== undefined) return context.json({ error: "module_changed_concurrently" }, 409);
    revision = await createChannelModuleWithAudit(
      context.env.DB,
      actor,
      { channelId, moduleId, enabled, settings },
      action,
      now,
      dependentMutations,
      atomicStateGuard,
    );
  } else if (existing !== null) {
    if (retryingPostCommit) revision = existing.revision;
    else {
      const activation = await updateChannelModuleEnabledStateWithAudit(
        context.env.DB,
        actor,
        channelId,
        moduleId,
        enabled,
        action,
        now,
        dependentMutations,
        activationRevision ?? existing.revision,
        initialize,
        atomicStateGuard,
      );
      revision = activation?.revision ?? null;
      lastDisabledRevision = activation?.lastDisabledRevision ?? null;
    }
  } else {
    return context.json({ error: "module_changed_concurrently" }, 409);
  }
  if (revision === null) {
    if (enabled) {
      const collision = await findModuleCommandCollision(
        context.env.DB,
        channelId,
        activationCommandTokens,
        MODULES,
        collisionOptions,
      );
      if (collision !== null) return context.json({ error: "module_command_collision", command: collision }, 409);
    }
    if (enabled && requiredModules.length > 0) {
      const placeholders = requiredModules.map(() => "?").join(", ");
      const enabledCount = await context.env.DB.prepare(
        `SELECT COUNT(*) AS count FROM channel_modules
          WHERE channel_id = ? AND module_id IN (${placeholders}) AND enabled = 1`,
      ).bind(channelId, ...requiredModules).first<{ count: number }>();
      if ((enabledCount?.count ?? 0) !== requiredModules.length) return context.json({ error: "module_requires" }, 409);
    }
    if (!enabled && dependentModules.length > 0) {
      const placeholders = dependentModules.map(() => "?").join(", ");
      const requiredBy = await context.env.DB.prepare(
        `SELECT module_id FROM channel_modules
          WHERE channel_id = ? AND module_id IN (${placeholders}) AND enabled = 1
          ORDER BY module_id`,
      ).bind(channelId, ...dependentModules).all<{ module_id: string }>();
      const enabledDependents = new Set(requiredBy.results.map(({ module_id }) => module_id));
      const enabledDependentModules = dependentModules.filter((dependentModule) => enabledDependents.has(dependentModule));
      if (enabledDependentModules.length > 0) return context.json({
        error: "module_required_by",
        dependentModules: enabledDependentModules,
      }, 409);
    }
    return context.json({ error: "module_changed_concurrently" }, 409);
  }
  if ((module.requiresModules?.length ?? 0) > 0 || module.id === "points") {
    await runPostCommitStep(module.id, "module_gate_update", async () => {
      const points = context.get("points")(channelId);
      await points.rounds.setGate(!enabled, revision, lastDisabledRevision);
    });
    if (!enabled && (module.requiresModules?.length ?? 0) > 0) {
      await runPostCommitStep(module.id, "dependent_round_cancellation", async () => {
        const points = context.get("points")(channelId);
        await points.rounds.cancelOpenRounds(revision);
      });
    }
  }
  const activationResult = await runModuleActivationPostCommit({
    environment: context.env,
    channelId,
    module,
    enabled,
    previousEnabled: existing?.enabled === true,
    actor,
    now,
    revision,
    runModuleAlarm: (handlerKey, alarmKey, invocation) => {
      const object = context.env.CHANNEL.get(context.env.CHANNEL.idFromName(channelId));
      return invocation === undefined
        ? object.runModuleAlarm(module.id, handlerKey, alarmKey)
        : object.runModuleAlarm(module.id, handlerKey, alarmKey, invocation);
    },
    operations: defaultModuleActivationOperations(context.env, channelId, module, now),
  });
  let updatedModule: PanelModuleState;
  try {
    updatedModule = await moduleStateFor(context.env.DB, channelId, module, enabled, settings);
  } catch (error) {
    logPostCommitFailure(module.id, "response_state", error);
    updatedModule = {
      ...moduleState(module.id, enabled, settings, module.mandatory === true),
      broadcasterScopeMetadataUnknown: true,
    };
  }
  return context.json({
    module: updatedModule,
    revision,
    ...(activationResult === undefined ? {} : { activationResult }),
  });
});

for (const module of MODULES) {
  if (module.routes !== undefined) {
    moduleRouter.route(`/api/channels/:channelId/modules/${module.id}`, module.routes);
  }
}
