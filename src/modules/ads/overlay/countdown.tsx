import { useEffect, useState, type CSSProperties, type ReactElement } from "react";
import { adsCountdownLabels } from "./countdown-locale";

import "./countdown.css";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isPositiveInteger = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0;

const formatClock = (seconds: number): string => {
  const minutes = Math.floor(seconds / 60);
  const remainder = String(seconds % 60).padStart(2, "0");
  return `${String(minutes)}:${remainder}`;
};

interface AdsCountdownProperties {
  config: Readonly<Record<string, unknown>>;
  state: Readonly<Record<string, unknown>> | null;
  now: number;
  language?: "de" | "en";
}

const AdsCountdown = ({ config, state, language = "en" }: AdsCountdownProperties): ReactElement | null => {
  const serverNow = isRecord(state) && typeof state.serverNow === "string" ? Date.parse(state.serverNow) : Number.NaN;
  const [clock, setClock] = useState(() => ({
    serverNow,
    offset: Number.isFinite(serverNow) ? serverNow - performance.now() : Number.NaN,
    currentTime: Number.isFinite(serverNow) ? serverNow : 0,
  }));

  useEffect(() => {
    if (!Number.isFinite(serverNow)) return;
    const timer = window.setInterval(() => {
      const monotonicNow = performance.now();
      setClock((previous) => {
        const offset = previous.serverNow === serverNow ? previous.offset : serverNow - monotonicNow;
        return { serverNow, offset, currentTime: monotonicNow + offset };
      });
    }, 1_000);
    return () => window.clearInterval(timer);
  }, [serverNow]);

  const currentTime = clock.serverNow === serverNow ? clock.currentTime : serverNow;

  if (state === null || !isRecord(state)) return null;
  const nextAdAt = state.nextAdAt;
  if (typeof nextAdAt !== "string" || !Number.isFinite(Date.parse(nextAdAt)) || !Number.isFinite(serverNow)) return null;

  const nextAdAtMs = Date.parse(nextAdAt);
  const durationSeconds = isPositiveInteger(state.duration) ? state.duration : null;
  const labels = adsCountdownLabels(language);
  const remainingAdSeconds = Math.ceil((nextAdAtMs - currentTime) / 1_000);
  let timerFill: number;
  let mainText: string;
  if (remainingAdSeconds > 0) {
    // ponytail: Ring and bar show the remaining share of the final ten-minute window before the break.
    timerFill = Math.max(0, Math.min(1, remainingAdSeconds / 600));
    mainText = `${labels.adIn} ${formatClock(remainingAdSeconds)}`;
  } else if (durationSeconds !== null) {
    const adEndAt = nextAdAtMs + durationSeconds * 1_000;
    const runningSeconds = Math.ceil((adEndAt - currentTime) / 1_000);
    if (runningSeconds <= 0) return null;
    timerFill = Math.max(0, Math.min(1, runningSeconds / durationSeconds));
    mainText = `${labels.adRunning} · ${formatClock(runningSeconds)}`;
  } else {
    return null;
  }

  const timerStyle = config.timerStyle === "ring" || config.timerStyle === "bar" ? config.timerStyle : "text";
  const barProgressStyle = { "--ads-countdown-fill": String(timerFill) } as CSSProperties;

  const lines: string[] = [];
  if (config.showSnoozeInfo === true) {
    if (typeof state.snoozeCount === "number" && Number.isSafeInteger(state.snoozeCount) && state.snoozeCount > 0) {
      lines.push(labels.snoozesLeft(state.snoozeCount));
    } else if (state.snoozeCount === 0 && typeof state.snoozeRefreshAt === "string") {
      const refreshAt = Date.parse(state.snoozeRefreshAt);
      if (Number.isFinite(refreshAt)) {
        const refreshSeconds = Math.ceil((refreshAt - currentTime) / 1_000);
        lines.push(refreshSeconds > 0
          ? `${labels.nextSnoozeIn} ${formatClock(refreshSeconds)}`
          : labels.snoozeAvailable);
      }
    }
  }

  return <div className={`brobot-module-text ads-countdown ads-countdown--${timerStyle}`} data-fill={String(timerFill)}>
    <div className="ads-countdown__timer">
      {timerStyle === "ring" ? <svg className="ads-countdown__ring" viewBox="0 0 100 100" aria-hidden="true">
        <circle className="ads-countdown__ring-track" cx="50" cy="50" r="44" pathLength="100" />
        <circle className="ads-countdown__ring-progress" cx="50" cy="50" r="44" pathLength="100"
          strokeDasharray="100" strokeDashoffset={String((1 - timerFill) * 100)} />
      </svg> : null}
      <span className="ads-countdown__clock">{mainText}</span>
      {timerStyle === "bar" ? <span className="ads-countdown__bar-track" aria-hidden="true">
        <span className="ads-countdown__bar-progress" style={barProgressStyle} />
      </span> : null}
    </div>
    {lines.map((line) => <span key={line}>{line}</span>)}
    {state.isSample === true ? <small>{labels.sample}</small> : null}
  </div>;
};

export default AdsCountdown;
