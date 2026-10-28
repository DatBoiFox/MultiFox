/** Go-style durations as sent by OpenAI's x-ratelimit-reset-*: "1s", "6m0s", "20ms", "1h2m3.5s". */
const GO_DURATION = /^(?:(\d+)h)?(?:(\d+)m(?!s))?(?:(\d+(?:\.\d+)?)s)?(?:(\d+)ms)?$/;

export function parseDuration(text: string): number | undefined {
  const m = GO_DURATION.exec(text.trim());

  if (!m || !text.trim()) {
    return undefined;
  }

  const [, h, min, s, ms] = m;

  return (Number(h ?? 0) * 3600 + Number(min ?? 0) * 60 + Number(s ?? 0)) * 1000 + Number(ms ?? 0);
}

/**
 * Normalize a reset value to epoch ms. Providers disagree: RFC 3339 (Anthropic API, Copilot),
 * epoch seconds (Claude unified limits), epoch ms, seconds-until-reset, or Go durations (OpenAI).
 */
export function parseReset(value: unknown, now = Date.now()): number | undefined {
  if (value === null || value === undefined || value === "") {
    return undefined;
  }

  if (typeof value === "number" && Number.isFinite(value)) {
    if (value > 1e12) {
      return value;
    }

    if (value > 1e9) {
      return value * 1000;
    }

    return now + value * 1000;
  }

  if (typeof value !== "string") {
    return undefined;
  }

  const text = value.trim();

  if (/^\d+(\.\d+)?$/.test(text)) {
    return parseReset(Number(text), now);
  }

  const duration = parseDuration(text);

  if (duration !== undefined) {
    return now + duration;
  }

  const date = Date.parse(text);

  return Number.isNaN(date) ? undefined : date;
}

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/** "resets in 2h 14m", or "resets Mon 09:00" when it is more than a day away. */
export function formatReset(at: number | undefined, now = Date.now(), verb = "resets"): string {
  if (at === undefined) {
    return "";
  }

  const ms = at - now;

  if (ms <= 0) {
    return `${verb} now`;
  }

  const s = Math.round(ms / 1000);

  if (s < 60) {
    return `${verb} in ${s}s`;
  }

  const m = Math.floor(s / 60);

  if (m < 60) {
    return `${verb} in ${m}m`;
  }

  const h = Math.floor(m / 60);

  if (h < 24) {
    return `${verb} in ${h}h ${m % 60}m`;
  }

  const d    = new Date(at);
  const time = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;

  return h < 24 * 6 ? `${verb} ${DAYS[d.getDay()]} ${time}` : `${verb} ${d.getMonth() + 1}/${d.getDate()}`;
}

/** "12s ago", "3m ago". */
export function formatAgo(at: number | undefined, now = Date.now()): string {
  if (at === undefined) {
    return "never";
  }

  const s = Math.max(0, Math.round((now - at) / 1000));

  if (s < 60) {
    return `${s}s ago`;
  }

  const m = Math.floor(s / 60);

  return m < 60 ? `${m}m ago` : `${Math.floor(m / 60)}h ago`;
}
