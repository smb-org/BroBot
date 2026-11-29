import type { ModuleLanguage } from "../../modules/contract";
import { tempVipChatText } from "../../modules/temp_vips/chat-locale";
import type { TempVipOutboxEvent } from "./temp-vips";

const EXPIRY_ANNOUNCEMENT_MAX_AGE_MS = 10 * 60_000;

const nonEmptyString = (value: unknown): string | null =>
  typeof value === "string" && value.length > 0 ? value : null;

export const tempVipExpiryAnnouncementKey = (event: TempVipOutboxEvent): string | null => {
  if (event.code !== "temp_vips.ended" || event.detail.reason !== "expired") return null;
  const userId = nonEmptyString(event.detail.userId);
  const expiresAt = nonEmptyString(event.detail.expiresAt);
  return userId === null || expiresAt === null ? null : `temp-vip-expired:${userId}:${expiresAt}`;
};

export type TempVipExpiryAnnouncementOutcome = "done" | "retry";

const inFlightExpiryAnnouncements = new Map<string, Promise<TempVipExpiryAnnouncementOutcome>>();

const announceExpiryOnce = (
  event: TempVipOutboxEvent,
  announceExpiry: (event: TempVipOutboxEvent) => Promise<TempVipExpiryAnnouncementOutcome>,
): Promise<TempVipExpiryAnnouncementOutcome> => {
  const inFlight = inFlightExpiryAnnouncements.get(event.eventId);
  if (inFlight !== undefined) return inFlight;

  const announcement = Promise.resolve().then(() => announceExpiry(event));
  inFlightExpiryAnnouncements.set(event.eventId, announcement);
  void announcement.then(
    () => {
      if (inFlightExpiryAnnouncements.get(event.eventId) === announcement) {
        inFlightExpiryAnnouncements.delete(event.eventId);
      }
    },
    () => {
      if (inFlightExpiryAnnouncements.get(event.eventId) === announcement) {
        inFlightExpiryAnnouncements.delete(event.eventId);
      }
    },
  );
  return announcement;
};

export const sendTempVipExpiryAnnouncement = async (
  event: TempVipOutboxEvent,
  dependencies: {
    now: () => number;
    isEnabled: () => Promise<boolean>;
    language: () => Promise<ModuleLanguage>;
    send: (
      text: string,
      idempotencyKey: string,
      stillValid: () => Promise<boolean>,
    ) => Promise<{ retryable: boolean; delivery: string }>;
  },
): Promise<TempVipExpiryAnnouncementOutcome> => {
  const idempotencyKey = tempVipExpiryAnnouncementKey(event);
  if (idempotencyKey === null) return "done";
  const expiresAt = nonEmptyString(event.detail.expiresAt);
  if (expiresAt === null) return "done";
  const expiresAtMs = Date.parse(expiresAt);
  if (!Number.isFinite(expiresAtMs) || dependencies.now() > expiresAtMs + EXPIRY_ANNOUNCEMENT_MAX_AGE_MS) return "done";
  if (!await dependencies.isEnabled()) return "done";

  const name = nonEmptyString(event.detail.displayName) ?? nonEmptyString(event.detail.login);
  if (name === null) return "done";
  const language = await dependencies.language();
  const stillValid = async (): Promise<boolean> =>
    dependencies.now() <= expiresAtMs + EXPIRY_ANNOUNCEMENT_MAX_AGE_MS && await dependencies.isEnabled();
  const delivery = await dependencies.send(
    tempVipChatText(language, "expiryAnnouncement", name),
    idempotencyKey,
    stillValid,
  );
  return delivery.retryable || delivery.delivery === "rate_limited" ? "retry" : "done";
};

export const flushTempVipOutboxEvents = async (
  events: readonly TempVipOutboxEvent[],
  dependencies: {
    writeEventLog: (events: readonly TempVipOutboxEvent[]) => Promise<void>;
    acknowledge: (eventIds: readonly string[]) => Promise<void>;
    announceExpiry: (event: TempVipOutboxEvent) => Promise<TempVipExpiryAnnouncementOutcome>;
  },
): Promise<void> => {
  if (events.length === 0) return;
  await dependencies.writeEventLog(events);
  const acknowledged: string[] = [];
  for (const event of events) {
    if (tempVipExpiryAnnouncementKey(event) !== null &&
        await announceExpiryOnce(event, dependencies.announceExpiry) === "retry") continue;
    acknowledged.push(event.eventId);
  }
  if (acknowledged.length > 0) await dependencies.acknowledge(acknowledged);
};
