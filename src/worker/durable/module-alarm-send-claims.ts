import { claimAutomatedChatOutputInTransaction } from "./automated-chat-output";

const MODULE_ALARM_SEND_CLAIMS_STORAGE_KEY = "module_alarm:send_claims";
const MODULE_ALARM_SEND_CLAIM_RETENTION_MS = 7 * 24 * 60 * 60 * 1_000;

export type ModuleAlarmDelivery = "sent" | "rejected" | "ambiguous";
export type ModuleAlarmSendClaim = {
  status: "sending" | "sent" | "rate_limited" | "failed";
  at: number;
  retryAt?: number;
  giveUpAt?: number;
  retryFailureLogged?: boolean;
  failureReason?: string;
  terminalDiagnostic?: {
    triggerId: string;
    detail: Record<string, unknown>;
  };
  welcomeClaimId?: string;
  welcomeOperationId?: string;
};

export interface ModuleAlarmSendClaimTransaction {
  get(key: string): Promise<unknown>;
  put(key: string, value: unknown): Promise<void>;
}

export interface ClaimStorage {
  get(key: string): Promise<unknown>;
  transaction<Result>(closure: (transaction: ModuleAlarmSendClaimTransaction) => Promise<Result>): Promise<Result>;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const timestampOf = (value: unknown): number => typeof value === "number"
  ? value
  : isRecord(value) && typeof value.at === "number" ? value.at : Number.NaN;

export const claimModuleAlarmSend = async (
  storage: ClaimStorage,
  occurrenceKey: string,
  now: number,
  retrySendingAfterMs?: number,
  options: { automated?: boolean } = {},
): Promise<boolean | "rate_limited"> => storage.transaction(async (transaction) => {
  const stored = await transaction.get(MODULE_ALARM_SEND_CLAIMS_STORAGE_KEY);
  const previousClaims = isRecord(stored) ? stored : {};
  const cutoff = now - MODULE_ALARM_SEND_CLAIM_RETENTION_MS;
  const claims = Object.fromEntries(Object.entries(previousClaims).filter(([, value]) => timestampOf(value) >= cutoff));
  const previous = claims[occurrenceKey];
  if (Object.hasOwn(claims, occurrenceKey)) {
    // Round results retry an uncertain delivery after the send window; confirmed sends remain final.
    if (retrySendingAfterMs === undefined || !isRecord(previous) || previous.status !== "sending" ||
        now - timestampOf(previous) < retrySendingAfterMs) return false;
  }
  if (options.automated !== false && !await claimAutomatedChatOutputInTransaction(transaction, now)) return "rate_limited";
  claims[occurrenceKey] = { status: "sending", at: now } satisfies ModuleAlarmSendClaim;
  await transaction.put(MODULE_ALARM_SEND_CLAIMS_STORAGE_KEY, claims);
  return true;
});

export const finishModuleAlarmSend = async (
  storage: ClaimStorage,
  occurrenceKey: string,
  delivery: ModuleAlarmDelivery,
  now: number,
  welcomeClaimId?: string,
  welcomeOperationId?: string,
): Promise<void> => storage.transaction(async (transaction) => {
  const stored = await transaction.get(MODULE_ALARM_SEND_CLAIMS_STORAGE_KEY);
  const claims = isRecord(stored) ? stored : {};
  const current = claims[occurrenceKey];
  if (!isRecord(current) || current.status !== "sending") return;
  if (delivery === "rejected") Reflect.deleteProperty(claims, occurrenceKey);
  else if (delivery === "sent") claims[occurrenceKey] = {
    status: "sent",
    at: now,
    ...(welcomeClaimId === undefined ? {} : { welcomeClaimId }),
    ...(welcomeOperationId === undefined ? {} : { welcomeOperationId }),
  } satisfies ModuleAlarmSendClaim;
  await transaction.put(MODULE_ALARM_SEND_CLAIMS_STORAGE_KEY, claims);
});

/** Records a known cooldown rejection with its retry time. */
export const markModuleAlarmSendRateLimited = async (
  storage: ClaimStorage,
  occurrenceKey: string,
  now: number,
  retryAt: number,
  retry?: { giveUpAt?: number; retryFailureLogged?: boolean; failureReason?: string },
): Promise<boolean> => storage.transaction((transaction) =>
  markModuleAlarmSendRateLimitedInTransaction(transaction, occurrenceKey, now, retryAt, retry));

/** Records a cooldown claim inside a larger storage transaction. */
export const markModuleAlarmSendRateLimitedInTransaction = async (
  transaction: ModuleAlarmSendClaimTransaction,
  occurrenceKey: string,
  now: number,
  retryAt: number,
  retry?: { giveUpAt?: number; retryFailureLogged?: boolean; failureReason?: string },
): Promise<boolean> => {
  const stored = await transaction.get(MODULE_ALARM_SEND_CLAIMS_STORAGE_KEY);
  const claims = isRecord(stored) ? stored : {};
  const current = claims[occurrenceKey];
  if (!isRecord(current) || (current.status !== "sending" && current.status !== "rate_limited")) return false;
  claims[occurrenceKey] = {
    status: "rate_limited",
    at: now,
    retryAt,
    ...(retry?.giveUpAt === undefined ? {} : { giveUpAt: retry.giveUpAt }),
    ...(retry?.retryFailureLogged === undefined ? {} : { retryFailureLogged: retry.retryFailureLogged }),
    ...(retry?.failureReason === undefined ? {} : { failureReason: retry.failureReason }),
  } satisfies ModuleAlarmSendClaim;
  await transaction.put(MODULE_ALARM_SEND_CLAIMS_STORAGE_KEY, claims);
  return true;
};

/** Finishes raid retry claims after a send or a terminal failure. */
export const finishModuleAlarmSendClaims = async (
  storage: ClaimStorage,
  occurrenceKeys: readonly string[],
  outcome: { status: "sent" } | {
    status: "failed";
    failureReason: string;
    terminalDiagnostic?: ModuleAlarmSendClaim["terminalDiagnostic"];
  },
  now: number,
): Promise<void> => storage.transaction(async (transaction) => {
  const stored = await transaction.get(MODULE_ALARM_SEND_CLAIMS_STORAGE_KEY);
  const claims = isRecord(stored) ? stored : {};
  for (const occurrenceKey of occurrenceKeys) {
    if (outcome.status === "failed") {
      claims[occurrenceKey] = {
        status: "failed",
        at: now,
        failureReason: outcome.failureReason,
        ...(occurrenceKey === occurrenceKeys[0] && outcome.terminalDiagnostic !== undefined
          ? { terminalDiagnostic: outcome.terminalDiagnostic }
          : {}),
      } satisfies ModuleAlarmSendClaim;
      continue;
    }
    const current = claims[occurrenceKey];
    if (isRecord(current) && (current.status === "sending" || current.status === "rate_limited")) {
      claims[occurrenceKey] = { status: "sent", at: now } satisfies ModuleAlarmSendClaim;
    }
  }
  await transaction.put(MODULE_ALARM_SEND_CLAIMS_STORAGE_KEY, claims);
});

/** Clears a terminal diagnostic marker after its idempotent event-log write succeeds. */
export const clearModuleAlarmSendTerminalDiagnostic = async (
  storage: ClaimStorage,
  occurrenceKey: string,
): Promise<void> => storage.transaction(async (transaction) => {
  const stored = await transaction.get(MODULE_ALARM_SEND_CLAIMS_STORAGE_KEY);
  const claims = isRecord(stored) ? stored : {};
  const current = claims[occurrenceKey];
  if (!isRecord(current) || current.status !== "failed" || !Object.hasOwn(current, "terminalDiagnostic")) return;
  const updated = { ...current };
  Reflect.deleteProperty(updated, "terminalDiagnostic");
  claims[occurrenceKey] = updated;
  await transaction.put(MODULE_ALARM_SEND_CLAIMS_STORAGE_KEY, claims);
});

export const readModuleAlarmSendClaim = async (
  storage: ClaimStorage,
  occurrenceKey: string,
): Promise<ModuleAlarmSendClaim | null> => {
  const stored = await storage.get(MODULE_ALARM_SEND_CLAIMS_STORAGE_KEY);
  if (!isRecord(stored)) return null;
  const claim = stored[occurrenceKey];
  if (!isRecord(claim) ||
      (claim.status !== "sending" && claim.status !== "sent" && claim.status !== "rate_limited" && claim.status !== "failed") ||
      typeof claim.at !== "number") return null;
  return {
    status: claim.status,
    at: claim.at,
    ...(typeof claim.retryAt === "number" ? { retryAt: claim.retryAt } : {}),
    ...(typeof claim.giveUpAt === "number" ? { giveUpAt: claim.giveUpAt } : {}),
    ...(typeof claim.retryFailureLogged === "boolean" ? { retryFailureLogged: claim.retryFailureLogged } : {}),
    ...(typeof claim.failureReason === "string" ? { failureReason: claim.failureReason } : {}),
    ...(isRecord(claim.terminalDiagnostic) && typeof claim.terminalDiagnostic.triggerId === "string" &&
        isRecord(claim.terminalDiagnostic.detail)
      ? {
        terminalDiagnostic: {
          triggerId: claim.terminalDiagnostic.triggerId,
          detail: claim.terminalDiagnostic.detail,
        },
      }
      : {}),
    ...(typeof claim.welcomeClaimId === "string" ? { welcomeClaimId: claim.welcomeClaimId } : {}),
    ...(typeof claim.welcomeOperationId === "string" ? { welcomeOperationId: claim.welcomeOperationId } : {}),
  };
};
