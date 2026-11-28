import { expect, test } from "@playwright/test";

import { installLiveCockpitMocks } from "./live-cockpit-regression-fixtures";
import { e2eWorkerOrigin } from "./worker-fixtures";

const channelId = "ads-cards-overlay-e2e";
const cardText = "Ad break in 5 minutes. Be right back!";

test("a scheduled five-minute ad pre-warning appears in the overlay alert card", async ({ page }) => {
  const nextAdAt = new Date(Date.now() + 5 * 60_000).toISOString();
  await installLiveCockpitMocks(page, {
    channelId,
    modules: [{
      id: "ads",
      enabled: true,
      settings: JSON.stringify({
        automatic: "Automatic ad break: {ads.duration} seconds.",
        manual: "Ad break: {ads.duration} seconds.",
        prewarningTextEnabled: false,
        overlayCardsEnabled: true,
        overlayCardMarks: [5, 1],
        overlayCardText: "Ad break in {ads.minutes} minutes. Be right back!",
      }),
    }],
    upcomingAd: true,
    upcomingAdMinutes: 5,
    upcomingAdAt: nextAdAt,
  });

  await page.route("**/__e2e/ads-overlay-cards", async (route) => {
    await route.fulfill({
      contentType: "text/html",
      body: `<!doctype html><html lang="en"><body>
        <iframe id="ads-overlay" sandbox="allow-scripts" src="${e2eWorkerOrigin}/overlay.html#token=ads-cards-token"></iframe>
      </body></html>`,
    });
  });

  let bootstrapRequests = 0;
  let stateChangeSent = false;
  await page.route("**/api/overlay/bootstrap", async (route) => {
    if (route.request().method() === "OPTIONS") {
      await route.fulfill({
        status: 204,
        headers: {
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Methods": "GET, OPTIONS",
          "Access-Control-Allow-Headers": "Authorization",
        },
      });
      return;
    }
    bootstrapRequests += 1;
    const now = Date.now();
    const current = bootstrapRequests < 2 ? null : {
      operationId: `ads-card:${nextAdAt}:5`,
      text: cardText,
      durationSeconds: 15,
      volumePercent: 0,
      startedAt: new Date(now).toISOString(),
      endsAt: new Date(now + 15_000).toISOString(),
    };
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      headers: { "Access-Control-Allow-Origin": "*", "Cache-Control": "no-store" },
      body: JSON.stringify({
        language: "en",
        overlay: {
          id: "ads-cards-overlay",
          revision: 1,
          width: 1920,
          height: 1080,
          css: "",
          elements: [{
            id: "ads-cards-alert",
            kind: "overlay_alerts.alert",
            label: "Alerts",
            variableName: null,
            text: "",
            config: { fontSize: 32 },
            moduleEnabled: true,
            state: {
              revision: bootstrapRequests,
              serverNow: new Date(now).toISOString(),
              current,
              queue: [],
              operationIds: current === null ? [] : [`ads-card:${nextAdAt}:5`],
            },
            x: 0,
            y: 0,
            scalePercent: 100,
            z: 0,
            inComposition: true,
          }],
        },
        variables: {},
      }),
    });
  });

  await page.routeWebSocket(/\/ws\/overlay(\?.*)?$/u, (socket) => {
    const now = new Date().toISOString();
    socket.send(JSON.stringify({
      version: 1,
      id: "ads-cards-overlay-hello",
      createdAt: now,
      channelId,
      type: "system.hello",
      payload: {},
    }));
    setTimeout(() => {
      socket.send(JSON.stringify({
        version: 1,
        id: "ads-cards-prewarning-enqueued",
        createdAt: new Date().toISOString(),
        channelId,
        type: "modul.overlay_alerts.state_changed",
        payload: { revision: 2 },
      }));
      stateChangeSent = true;
    }, 50);
  });

  await page.goto(`${e2eWorkerOrigin}/__e2e/ads-overlay-cards`);
  const schedule = await page.evaluate<{ schedule: { nextAdAt: string | null } }, string>(async (id) => {
    const response = await fetch(`/api/channels/${id}/modules/ads/schedule`);
    return await response.json();
  }, channelId);
  expect(schedule.schedule.nextAdAt).not.toBeNull();
  expect(Date.parse(schedule.schedule.nextAdAt ?? "") - Date.now()).toBeGreaterThan(4 * 60_000);

  const overlay = page.frameLocator("#ads-overlay");
  await expect(overlay.getByRole("status")).toContainText(cardText);
  await expect.poll(() => stateChangeSent).toBe(true);
  expect(bootstrapRequests).toBeGreaterThanOrEqual(2);
});
