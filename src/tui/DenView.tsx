import { Box, Text } from "ink";
import type { AgentManager } from "../core/agent-manager";
import type { AgentSnapshot } from "../core/types";
import type { Meter, ProbeState, ProviderStatus } from "../usage/types";
import { formatAgo, formatReset } from "../usage/resets";
import { PROVIDER_PRESETS } from "../commands/wizards";
import { theme, formatTokens, progressBar } from "./theme";
import { cleanLabel } from "../core/sanitize";
import { Clickable, Hints, type Press } from "./Clickable";
import { fit } from "./shared";

export type DenRow = { kind: "provider"; status: ProviderStatus } | { kind: "connect" };

/** Rows of the Den list, used by both the view and the App's key handling. */
export function denRows(manager: AgentManager): DenRow[] {
  return [...manager.usage.list().map((status) => ({ kind: "provider" as const, status })), { kind: "connect" }];
}

export interface DenViewProps {
  rows: DenRow[];
  selected: number;
  snapshots: AgentSnapshot[];

  /** Provider new agents start on. */
  defaultProvider?: string;
  width: number;
  ascii: boolean;

  /** Click selects a row, double click runs Enter. */
  onSelect?: (index: number) => void;

  /** Start the connect wizard, optionally with a preset already picked. */
  onConnect?: (preset?: string) => void;
  press?: Press;
}

const STATE_COLOR: Record<ProbeState, string> = {
  ok:       theme.ok,
  warn:     theme.warn,
  error:    theme.err,
  unknown:  theme.muted,
  checking: theme.info,
};

function dot(state: ProbeState, ascii: boolean): string {
  if (ascii) {
    return { ok: "*", warn: "!", error: "x", unknown: "?", checking: "~" }[state];
  }

  return { ok: "●", warn: "◐", error: "●", unknown: "○", checking: "◌" }[state];
}

/** Green below 70 %, yellow below 90 %, red above. */
const meterColor = (pct: number) => (pct >= 90 ? theme.err : pct >= 70 ? theme.warn : theme.ok);

/** Share of input served from the prompt cache across agents that report it, weighted by their input. */
export function cacheShare(snaps: AgentSnapshot[]): number | undefined {
  const known = snaps.filter((s) => s.cacheHitPct !== undefined && s.inputTokens > 0);
  const total = known.reduce((n, s) => n + s.inputTokens, 0);

  if (!total) {
    return undefined;
  }

  return Math.round((known.reduce((n, s) => n + s.inputTokens * (s.cacheHitPct! / 100), 0) / total) * 100);
}

/** Tokens, cost and agents this MultiFox session spent on one provider. */
function sessionUsage(snapshots: AgentSnapshot[], provider: string) {
  const mine = snapshots.filter((s) => s.provider === provider);

  return {
    agents: mine.length,
    live:   mine.filter((s) => s.state !== "stopped").length,
    input:  mine.reduce((n, s) => n + s.inputTokens, 0),
    output: mine.reduce((n, s) => n + s.outputTokens, 0),
    cost:   mine.reduce((n, s) => n + s.costUsd, 0),
    cache:  cacheShare(mine),
  };
}

/** The Den: every provider with its health, limits and resets, plus a way to connect more. */
export function DenView({
  rows,
  selected,
  snapshots,
  defaultProvider,
  width,
  ascii,
  onSelect,
  onConnect,
  press,
}: DenViewProps) {
  const providers   = rows.flatMap((r) => (r.kind === "provider" ? [r.status] : []));
  const ok          = providers.filter((p) => p.state === "ok").length;
  const attention   = providers.filter((p) => p.state === "warn" || p.state === "error").length;
  const checking    = providers.some((p) => p.state === "checking");
  const lastFetch   = Math.max(0, ...providers.map((p) => p.fetchedAt ?? 0)) || undefined;
  const inner       = width - 2;
  const wide        = inner >= 96;
  const listWidth   = wide ? 34 : inner;
  const detailWidth = wide ? inner - listWidth - 1 : inner;
  const row         = rows[selected];
  const status      = row?.kind === "provider" ? row.status : undefined;
  const signedIn    = !!status && signsIn(status.type) && !!status.signIn && status.signIn.state !== "out";

  return (
    <Box flexDirection="column">
      <Text wrap="truncate">
        <Text bold color={theme.fox}>
          Den · Providers
        </Text>
        <Text color={theme.muted}>
          {"   "}
          {ok} connected{attention ? " · " : ""}
        </Text>
        {attention ? <Text color={theme.warn}>{attention} need attention</Text> : null}
        <Text color={theme.muted}> · {checking ? "checking…" : `refreshed ${formatAgo(lastFetch)}`}</Text>
        {defaultProvider ? <Text color={theme.muted}> · default {defaultProvider}</Text> : null}
      </Text>
      <Box flexDirection={wide ? "row" : "column"}>
        <Box
          flexDirection="column"
          borderStyle="round"
          borderColor={theme.foxDark}
          width={listWidth}
          paddingX={1}
          marginRight={wide ? 1 : 0}
        >
          {rows.map((r, i) => (
            <Clickable
              key={r.kind === "provider" ? r.status.name : "+connect"}
              onClick={() => onSelect?.(i)}
              onDoubleClick={() => press?.("", { return: true })}
            >
              {r.kind === "provider" ? (
                <Text inverse={i === selected} wrap="truncate">
                  <Text color={STATE_COLOR[r.status.state]}>{dot(r.status.state, ascii)}</Text>{" "}
                  <Text bold>{fit(r.status.name + (r.status.name === defaultProvider ? " ★" : ""), 13)}</Text>{" "}
                  <Text color={theme.muted}>
                    {fit(
                      r.status.state === "checking" && !r.status.headline ? "checking…" : (r.status.headline ?? ""),
                      listWidth - 21,
                    )}
                  </Text>
                </Text>
              ) : (
                <Text inverse={i === selected} color={theme.accent} wrap="truncate">
                  + Connect provider
                </Text>
              )}
            </Clickable>
          ))}
        </Box>
        <Box flexDirection="column" borderStyle="round" borderColor={theme.foxDark} width={detailWidth} paddingX={1}>
          {row?.kind === "provider" ? (
            <ProviderDetail
              status={row.status}
              usage={sessionUsage(snapshots, row.status.name)}
              isDefault={row.status.name === defaultProvider}
              width={detailWidth - 4}
              ascii={ascii}
              press={press}
            />
          ) : (
            <ConnectDetail onConnect={onConnect} />
          )}
        </Box>
      </Box>
      <Hints
        items={[
          { keys: "↑/↓", label: "select" },
          {
            keys:    "Enter",
            label:   row?.kind === "connect" ? "connect" : "details",
            onPress: press && (() => press("", { return: true })),
          },
          { keys: "r", label: "refresh", onPress: press && (() => press("r")) },
          { keys: "l", label: "live quota", onPress: press && (() => press("l")) },
          { keys: "t", label: "test", onPress: press && (() => press("t")) },
          {
            keys:    "c",
            label:   !status ? "connect" : !signsIn(status.type) ? "reconnect" : signedIn ? "change sign-in" : "sign in",
            onPress: press && (() => press("c")),
          },
          ...(signedIn ? [{ keys: "o", label: "log out", onPress: press && (() => press("o")) }] : []),
          ...(status
            ? [
                { keys: "u", label: "new agent", onPress: press && (() => press("u")) },
                { keys: "s", label: "make default", onPress: press && (() => press("s")) },
              ]
            : []),
          { keys: "n", label: "add provider", onPress: press && (() => press("n")) },
          { keys: "d", label: "remove", onPress: press && (() => press("d")) },
          { keys: "Esc", label: "back", onPress: press && (() => press("", { escape: true })) },
        ]}
      />
    </Box>
  );
}

/** Claude and Copilot connect by signing in; the rest by URL and key. */
export function signsIn(type: string): boolean {
  return type === "claude" || type === "copilot";
}

const LABEL = 18;

function MeterLine({ m, width, ascii }: { m: Meter; width: number; ascii: boolean }) {
  const barWidth = width >= 72 ? 20 : 12;
  const reset    = formatReset(m.resetsAt, Date.now(), m.resetVerb);

  if (m.usedPercent === undefined) {
    return (
      <Text wrap="truncate">
        {fit(m.label, LABEL)}
        {m.detail ? <Text>{cleanLabel(m.detail)} </Text> : null}
        <Text color={theme.muted}>
          {m.note ?? ""}
          {m.note && reset ? " · " : ""}
          {reset}
        </Text>
      </Text>
    );
  }

  const pct = Math.round(m.usedPercent);

  return (
    <Text wrap="truncate">
      {fit(m.label, LABEL)}
      <Text color={meterColor(m.usedPercent)}>{progressBar(m.usedPercent, barWidth, ascii)}</Text>
      <Text bold> {String(pct).padStart(3)}%</Text>
      {m.detail ? <Text> {cleanLabel(m.detail)}</Text> : null}
      {reset ? <Text color={theme.muted}> {reset}</Text> : null}
      {m.note ? <Text color={theme.muted}> {m.note}</Text> : null}
    </Text>
  );
}

function Fact({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <Text wrap="truncate">
      <Text color={theme.muted}>{fit(label, LABEL)}</Text>
      {children}
    </Text>
  );
}

const SIGN_IN_COLOR = { ok: theme.ok, expiring: theme.warn, expired: theme.err, out: theme.warn } as const;

function ProviderDetail({
  status: s,
  usage,
  isDefault,
  width,
  ascii,
  press,
}: {
  status: ProviderStatus;
  usage: ReturnType<typeof sessionUsage>;
  isDefault: boolean;
  width: number;
  ascii: boolean;
  press?: Press;
}) {
  const rule = (ascii ? "-" : "─").repeat(Math.max(0, width));

  return (
    <Box flexDirection="column">
      <Text wrap="truncate">
        <Text color={STATE_COLOR[s.state]}>{dot(s.state, ascii)} </Text>
        <Text bold color={theme.fox}>
          {s.name}
        </Text>
        <Text color={theme.muted}>
          {" "}
          · {s.type}
          {s.plan ? ` · ${s.plan}` : ""} · {s.scope}
        </Text>
      </Text>
      {s.signIn ? (
        <Clickable onClick={press && (() => press("c"))}>
          <Text wrap="truncate">
            <Text color={theme.muted}>{fit("Sign-in", LABEL)}</Text>
            <Text color={SIGN_IN_COLOR[s.signIn.state]}>
              {dot(s.signIn.state === "ok" ? "ok" : s.signIn.state === "expired" ? "error" : "warn", ascii)}{" "}
              {s.signIn.state === "out" ? "not signed in" : s.signIn.state === "expired" ? "expired" : "signed in"}
            </Text>
            <Text color={theme.muted}>
              {s.signIn.state === "out" ? "" : ` · ${cleanLabel(s.signIn.detail ?? "")}`} ·{" "}
              <Text color={theme.accent}>[c]</Text> {s.signIn.state === "out" ? "sign in" : "change"}
            </Text>
          </Text>
        </Clickable>
      ) : null}
      {s.error ? (
        <Text color={theme.err} wrap="truncate">
          {s.error}
        </Text>
      ) : null}
      {s.meters.length ? (
        s.meters.map((m) => <MeterLine key={m.label} m={m} width={width} ascii={ascii} />)
      ) : s.state === "checking" ? (
        <Text color={theme.muted}>Checking…</Text>
      ) : (
        <Text color={theme.muted}>
          {s.live === "off" ? "Usage limits need the live quota probe (press l)." : "No usage limits reported."}
        </Text>
      )}
      <Text color={theme.foxDark}>{rule}</Text>
      <Fact label="This session">
        {usage.agents ? (
          <Text>
            {formatTokens(usage.input)} in · {formatTokens(usage.output)} out
            {usage.cache !== undefined ? ` · ${usage.cache}% cached` : ""}
            {usage.cost ? ` · $${usage.cost.toFixed(2)}` : ""} · {usage.agents} agent{usage.agents === 1 ? "" : "s"}
            {usage.live !== usage.agents ? ` (${usage.live} running)` : ""}
          </Text>
        ) : (
          <Text color={theme.muted}>no agents yet</Text>
        )}
      </Fact>
      <Box overflow="hidden" height={1}>
        <Box flexShrink={0}>
          <Text color={theme.muted}>{fit("Use", LABEL)}</Text>
        </Box>
        <Clickable flexShrink={0} onClick={press && (() => press("u"))}>
          <Text>
            <Text color={theme.accent}>[u]</Text> new agent
          </Text>
        </Clickable>
        <Box flexShrink={0}>
          <Text color={theme.muted}> · </Text>
        </Box>
        {isDefault ? (
          <Box flexShrink={0}>
            <Text color={theme.ok}>★ default for new agents</Text>
          </Box>
        ) : (
          <Clickable flexShrink={0} onClick={press && (() => press("s"))}>
            <Text>
              <Text color={theme.accent}>[s]</Text> make default
            </Text>
          </Clickable>
        )}
        <Text color={theme.muted} wrap="truncate">
          {" "}
          · /model switches an agent
        </Text>
      </Box>
      {s.facts
        .filter(([k]) => !s.signIn || (k !== "Auth" && k !== "Fix"))
        .map(([k, v]) => (
          <Fact key={k} label={k}>
            <Text>{v}</Text>
          </Fact>
        ))}
      {s.models?.length ? (
        <Fact label={`Models (${s.models.length})`}>
          <Text>
            {s.models.slice(0, 6).join(" · ")}
            {s.models.length > 6 ? " …" : ""}
          </Text>
        </Fact>
      ) : null}
      {s.live !== "unsupported" ? (
        <Clickable onClick={press && (() => press("l"))}>
          <Text wrap="truncate">
            <Text color={theme.muted}>{fit("Live quota", LABEL)}</Text>
            {s.live === "on" ? <Text color={theme.ok}>on</Text> : <Text color={theme.muted}>off</Text>}
            <Text color={theme.muted}>
              {"  "}
              {s.live === "on" ? s.liveSource : "press l to show plan limits"} · <Text color={theme.accent}>[l]</Text>
            </Text>
          </Text>
        </Clickable>
      ) : null}
    </Box>
  );
}

function ConnectDetail({ onConnect }: { onConnect?: (preset?: string) => void }) {
  return (
    <Box flexDirection="column">
      <Text bold color={theme.fox}>
        Connect a provider
      </Text>
      <Text color={theme.muted} wrap="wrap">
        Add a subscription, an API key or a local model server. Keys are best kept as ${"{env:NAME}"} references.
      </Text>
      <Text> </Text>
      <Box flexWrap="wrap">
        {Object.keys(PROVIDER_PRESETS).map((p) => (
          <Clickable key={p} marginRight={1} onClick={onConnect && (() => onConnect(p))}>
            <Text color={theme.accent}>[{p}]</Text>
          </Clickable>
        ))}
      </Box>
      <Text> </Text>
      <Text color={theme.muted}>Press Enter or c to start, or click a preset.</Text>
    </Box>
  );
}
