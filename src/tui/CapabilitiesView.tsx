import { Box, Text } from "ink";
import type { ReactNode } from "react";
import type { CapFilter } from "../commands/types";
import {
  SECURITY_DEFAULTS,
  SECURITY_FLAGS,
  SECURITY_SETTINGS,
  valueLabel,
  weakens,
  type SecurityKey,
  type SecuritySettings,
} from "../config/security";
import { cleanLabel } from "../core/sanitize";
import {
  cannotTurnOff,
  needsCheck,
  type CapabilityEntry,
  type ItemKind,
  type ItemOwner,
} from "../registry/capabilities";
import type { Capability } from "../registry/capability-scan";
import type { DeletePlan } from "../registry/item-delete";
import { GROUP_LABELS } from "../registry/security-scan";
import { Clickable, Hints, type Press } from "./Clickable";
import type { ContextLine } from "./ContextView";
import { fit } from "./shared";
import { shortPath, theme } from "./theme";

/**
 * /capabilities: every tool, MCP server and tool, skill, agent, command, hook and plugin MultiFox,
 * Claude Code and Copilot may use, what each can do, and what the security scan found. Flagged
 * items come first; a details page explains one and holds the user's choices: the verdict on this
 * version (safe, warning only, block, the scan's), the switch (on, off here, off everywhere), delete.
 */

export type { CapFilter };

/** Filter chips with their keys, in order. */
export const CAP_FILTERS: Array<{ filter: CapFilter; key: string; label: string }> = [
  { filter: "all", key: "a", label: "all" },
  { filter: "flagged", key: "f", label: "flagged" },
  { filter: "delete", key: "d", label: "delete" },
  { filter: "write", key: "w", label: "write" },
  { filter: "shell", key: "s", label: "shell" },
  { filter: "off", key: "o", label: "off" },
];

const OWNERS: ItemOwner[] = ["multifox", "claude", "copilot"];
const OWNER_NAME          = { multifox: "MultiFox", claude: "Claude Code", copilot: "Copilot" } as const;

const KINDS: ItemKind[] = [
  "builtin",
  "tool",
  "script",
  "mcp",
  "mcp-tool",
  "skill",
  "agent",
  "command",
  "hook",
  "plugin",
];

const KIND_NAME: Record<ItemKind, string> = {
  builtin:    "built-in tools",
  tool:       "shell tools",
  script:     "script tools",
  mcp:        "MCP servers",
  "mcp-tool": "MCP tools",
  skill:      "skills",
  agent:      "agents",
  command:    "commands",
  hook:       "hooks",
  plugin:     "plugins",
};

const TAGS: Array<{ cap: Capability; label: string; color: string }> = [
  { cap: "read", label: "read", color: theme.info },
  { cap: "write", label: "write", color: theme.accent },
  { cap: "delete", label: "delete", color: theme.err },
  { cap: "shell", label: "shell", color: theme.tool },
  { cap: "network", label: "net", color: theme.user },
];

/** Whether the filter keeps an entry. "flagged" keeps everything the scan found something in. */
export function capMatches(e: CapabilityEntry, filter: CapFilter): boolean {
  if (filter === "all") {
    return true;
  }

  if (filter === "flagged") {
    return e.status === "flagged" || e.status === "allowed" || e.findings.length > 0;
  }

  if (filter === "off") {
    return Boolean(e.off);
  }

  return e.caps.includes(filter);
}

export type CapRow = { kind: "heading"; text: string; danger?: boolean } | { kind: "item"; entry: CapabilityEntry };

/**
 * The list: blocked items first, then one group per owner and kind. Only `item` rows can be
 * selected; the selection counts those. A flagged item the user turned off is not loaded, so it
 * stays in its group.
 */
export function capabilityRows(
  entries: CapabilityEntry[],
  filter: CapFilter,
  blocks: (e: CapabilityEntry) => boolean = () => true,
): CapRow[] {
  const shown          = entries.filter((e) => capMatches(e, filter));
  const isBlocked      = (e: CapabilityEntry) => e.status === "flagged" && !e.off;
  const blocked        = shown.filter(isBlocked);
  const rows: CapRow[] = [];
  const byName         = (a: CapabilityEntry, b: CapabilityEntry) => a.name.localeCompare(b.name);

  if (blocked.length) {
    const loads = blocked.filter((e) => !blocks(e)).length;

    rows.push({
      kind: "heading",
      text: loads
        ? `Flagged · ${loads === blocked.length ? "loaded anyway" : `${loads} loaded anyway`}: security is set to warn (${blocked.length})`
        : `Flagged · blocked until you review ${blocked.length === 1 ? "it" : "them"} (${blocked.length})`,
      danger: true,
    });

    // What would be used first; an untrusted project's items after them.
    rows.push(
      ...[...blocked]
        .sort((a, b) => Number(b.trusted) - Number(a.trusted) || byName(a, b))
        .map((entry) => ({ kind: "item" as const, entry })),
    );
  }

  for (const owner of OWNERS) {
    for (const kind of KINDS) {
      const group = shown.filter((e) => e.owner === owner && e.kind === kind && !isBlocked(e)).sort(byName);

      if (group.length) {
        rows.push({ kind: "heading", text: `${OWNER_NAME[owner]} · ${KIND_NAME[kind]} (${group.length})` });
        rows.push(...group.map((entry) => ({ kind: "item" as const, entry })));
      }
    }
  }

  return rows;
}

/** The selectable entries, in the order the list shows them. */
export const capabilityItems = (rows: CapRow[]): CapabilityEntry[] =>
  rows.flatMap((r) => (r.kind === "item" ? [r.entry] : []));

/** The status as a word, and its colour. `blocks: false` = flagged items load (security set to warn). */
export function statusOf(e: CapabilityEntry, blocks = true): { text: string; color: string } {
  const warnings = e.findings.length;

  if (e.off) {
    return { text: e.off === "project" ? "off here" : "off", color: theme.muted };
  }

  if (e.status === "flagged") {
    const you = e.verdict?.level === "block";

    return {
      text:  !blocks ? "flagged · loads" : you ? "blocked (you)" : needsCheck(e) ? "check needed" : "blocked",
      color: theme.err,
    };
  }

  if (e.status === "allowed") {
    return { text: "allowed", color: theme.warn };
  }

  if (e.status === "reviewed") {
    return { text: "reviewed", color: theme.ok };
  }

  if (e.status === "not-scanned") {
    return { text: "not scanned", color: theme.muted };
  }

  return warnings
    ? { text: `${warnings} warning${warnings === 1 ? "" : "s"}`, color: theme.warn }
    : { text: "clean", color: theme.ok };
}

/** The list's key hints, as the footer shows them (their actions are added when drawn). */
const LIST_HINTS: Array<{ keys: string; label: string }> = [
  { keys: "↑/↓", label: "select" },
  { keys: "Enter", label: "details" },
  { keys: "Space", label: "on/off here" },
  { keys: "x", label: "off everywhere" },
  { keys: "r", label: "scan again" },
  { keys: "p", label: "security settings" },
  { keys: "Esc", label: "back" },
];

/** How many lines key hints take at this width (Hints wraps whole hints, joined by " · "). */
export function hintLines(items: Array<{ keys: string; label: string }>, width: number): number {
  let lines = 1;
  let used  = 0;

  for (const [i, h] of items.entries()) {
    const w = h.keys.length + 1 + h.label.length + (i > 0 ? 3 : 0);

    if (used > 0 && used + w > width) {
      lines++;
      used = w - 3;
    } else {
      used += w;
    }
  }

  return lines;
}

/** Rows the list has for its lines: the title, the chips and the hints take the rest. */
export const capabilityListRows = (height: number, width: number): number =>
  Math.max(3, height - 2 - hintLines(LIST_HINTS, width));

/**
 * Rows the details and the delete pages have for their lines: the title, the button rows and the
 * hints take the rest.
 */
export const capabilityPageRows = (height: number, width: number, buttonRows = 1): number =>
  Math.max(3, height - (width < 80 ? 3 : 2) - buttonRows);

function itemLine(e: CapabilityEntry, width: number, selected: boolean, blocks = true): ContextLine {
  const grey   = !e.trusted || e.status === "not-scanned";
  const status = statusOf(e, blocks);
  const nameW  = Math.max(16, Math.min(34, width - 60));

  const tags = TAGS.map((t) => ({
    text:  `${(e.caps.includes(t.cap) ? t.label : "").padEnd(t.label.length)} `,
    color: grey ? theme.muted : t.color,
  }));

  const source = width >= 96 ? shortPath(e.source, Math.max(10, width - nameW - 58)) : "";

  return [
    { text: selected ? "> " : "  ", color: theme.fox },
    { text: `${fit(cleanLabel(e.name), nameW)} `, color: grey ? theme.muted : undefined, bold: selected },
    { text: `${fit(e.scope, 7)} `, color: theme.muted },
    ...tags,
    {
      text:  fit(`${status.text}${e.trusted ? "" : " · not trusted"}`, 26),
      color: grey && e.status !== "flagged" ? theme.muted : status.color,
    },
    { text: source ? ` ${cleanLabel(source)}` : "", color: theme.muted },
  ];
}

const heading = (text: string, color: string = theme.fox): ContextLine => [{ text, color, bold: true }];
const plain   = (text: string, color: string = theme.muted): ContextLine => [{ text, color }];

/** Long text cut into lines of `width`, each starting with `indent`. */
function wrapped(text: string, width: number, indent: string, color?: string): ContextLine[] {
  const room = Math.max(10, width - indent.length);

  // A word longer than a line (a path) is cut into pieces that fit.
  const words = cleanLabel(text)
    .split(/\s+/)
    .flatMap((w) => w.match(new RegExp(`.{1,${room}}`, "g")) ?? []);

  const out: ContextLine[] = [];
  let cur                  = "";

  for (const w of words) {
    if (cur && cur.length + 1 + w.length > room) {
      out.push([{ text: indent + cur, color }]);
      cur = w;
    } else {
      cur = cur ? `${cur} ${w}` : w;
    }
  }

  if (cur) {
    out.push([{ text: indent + cur, color }]);
  }

  return out;
}

/** The details page of one entry: where it comes from, what it can do and why, what the scan found. */
export function capabilityDetailLines(e: CapabilityEntry, width: number, blocks = true): ContextLine[] {
  const status = statusOf(e, blocks);

  const lines: ContextLine[] = [
    [
      { text: `${OWNER_NAME[e.owner]} ${e.kind} `, color: theme.muted },
      { text: cleanLabel(e.name), bold: true },
      { text: "  " },
      { text: status.text, color: status.color, bold: true },
    ],
    plain(
      `${e.scope}${e.trusted ? "" : " · the project is not trusted, so it is never loaded (/trust)"} · ${cleanLabel(shortPath(e.source, Math.max(20, width - 30)))}`,
    ),
  ];

  if (e.note) {
    lines.push(...wrapped(e.note, width, "", theme.muted));
  }

  if (e.off) {
    lines.push(
      plain(
        `Turned off ${e.off === "project" ? "in this project" : "everywhere"}: agents don't load it, and calls to it are refused.`,
        theme.warn,
      ),
    );

    if (e.owner === "claude" && e.kind === "agent") {
      lines.push(plain("Claude Code still lists it to the model; every call to it is refused."));
    }
  }

  if (e.status === "allowed") {
    lines.push(
      plain(
        "You let this exact version load with its warnings. Any change to it means a new scan, and the scan's verdict applies again.",
        theme.warn,
      ),
    );
  }

  if (e.status === "reviewed") {
    lines.push(
      plain(
        "You marked this exact version safe. The findings stay listed; any change to it means a new scan.",
        theme.ok,
      ),
    );
  }

  if (e.verdict?.level === "block") {
    lines.push(plain("You blocked it. c goes back to the scan's verdict.", theme.err));
  }

  if (e.status === "flagged" && !blocks && !e.off) {
    lines.push(
      plain(
        "Security is set to warn, so it loads although it is flagged (p in the list: security settings).",
        theme.warn,
      ),
    );
  }

  lines.push([], heading("What it can do"));

  if (e.reasons.length) {
    for (const r of e.reasons) {
      const tag = TAGS.find((t) => t.cap === r.cap)!;

      lines.push([
        { text: `  ${tag.label.padEnd(7)}`, color: tag.color },
        { text: cleanLabel(r.why) },
        { text: r.where ? ` (${cleanLabel(r.where)})` : "", color: theme.muted },
      ]);
    }
  } else {
    lines.push(plain("  Nothing found"));
  }

  lines.push([], heading("Security scan"));

  if (!e.findings.length) {
    lines.push(plain(e.status === "not-scanned" ? "  Not scanned yet" : "  Nothing found"));
  }

  for (const f of e.findings) {
    const high = f.severity === "high";

    lines.push([
      { text: high ? "  ✖ " : "  ⚠ ", color: high ? theme.err : theme.warn },
      { text: `${f.severity} · ${GROUP_LABELS[f.group]} · `, color: high ? theme.err : theme.warn },
      { text: cleanLabel(f.line ? `${f.file}:${f.line}` : f.file), color: theme.info },
      { text: `: ${cleanLabel(f.why)}` },
    ]);

    if (f.excerpt) {
      lines.push(plain(`      ${cleanLabel(f.excerpt).slice(0, Math.max(10, width - 8))}`));
    }
  }

  if (e.review) {
    lines.push([], heading("A model's view (it can't clear the flag)"), ...wrapped(e.review.text, width, "  "));
  } else if (e.status === "flagged" && !needsCheck(e)) {
    lines.push([], plain("A model's view is added here when one is available (it can't clear the flag)."));
  }

  return lines;
}

/** The delete page: everything that goes, before the user says yes. */
export function deleteConfirmLines(plan: DeletePlan, width: number): ContextLine[] {
  const lines: ContextLine[] = [[{ text: `Delete ${cleanLabel(plan.what)}?`, color: theme.err, bold: true }]];

  if (plan.remove.length) {
    const n = `${plan.truncated ? "at least " : ""}${plan.total} file${plan.total === 1 ? "" : "s"}`;

    const root = plan.remove[0]!;

    // Files inside the folder that goes are shown from there: its path can be long (Claude's synced folders).
    const rel = (f: string) =>
      f.length > root.length && f.startsWith(root) && /[\\/]/.test(f[root.length]!)
        ? f.slice(root.length + 1)
        : undefined;

    lines.push([], heading(`Removed from disk: ${n}, in this folder`));
    lines.push(...wrapped(shortPath(root, 4000), width, "  ", theme.info));

    lines.push(
      ...plan.files.map((f) => plain(`    ${cleanLabel(rel(f) ?? shortPath(f, Math.max(20, width - 6)))}`, theme.warn)),
    );

    if (plan.total > plan.files.length) {
      lines.push(plain(`    … and ${plan.truncated ? "at least " : ""}${plan.total - plan.files.length} more`));
    }
  }

  if (plan.edits.length) {
    lines.push([], heading("Taken out of settings files"));

    for (const ed of plan.edits) {
      lines.push(plain(`  ${cleanLabel(shortPath(ed.file, 60))}`, theme.info));
      lines.push(...wrapped(ed.what, width, "    ", theme.warn));
    }
  }

  if (plan.notes.length) {
    lines.push([]);

    for (const n of plan.notes) {
      lines.push(...wrapped(n, width, "", theme.muted));
    }
  }

  return lines;
}

/** A button on the details page: its key, its label, and whether it is the choice in effect. */
export interface CapAction {
  key: string;
  label: string;
  current?: boolean;
}

/**
 * The buttons of the details page. `verdict`: the user's verdict on this version, or the scan's;
 * `switch`: on, off here, off everywhere, or the reason the item can't be turned off on its own;
 * `other`: check again, delete.
 */
export interface DetailRows {
  verdict: CapAction[];
  switch: CapAction[] | string;
  other: CapAction[];
}

export function detailRows(e: CapabilityEntry): DetailRows {
  const level = e.verdict?.level;

  // A package that could not be checked can't be marked safe or warning-only.
  const verdict: CapAction[] = [
    ...(needsCheck(e)
      ? []
      : [
          { key: "s", label: "safe", current: level === "safe" },
          { key: "w", label: "warning only", current: level === "warn" },
        ]),
    { key: "b", label: "block", current: level === "block" },
    { key: "c", label: "scan's verdict", current: !level },
  ];

  const why = cannotTurnOff(e);

  // A project's own item lives in this project only: off is off here.
  const sw: CapAction[] | string =
    why ??
    (e.scope === "project"
      ? [
          { key: "e", label: "on", current: !e.off },
          { key: "t", label: "off", current: Boolean(e.off) },
        ]
      : [
          { key: "e", label: "on", current: !e.off },
          { key: "t", label: "off in this project", current: e.off === "project" },
          { key: "x", label: "off everywhere", current: e.off === "everywhere" },
        ]);

  const other: CapAction[] = [];

  if (needsCheck(e)) {
    other.push({ key: "r", label: "check again" });
  }

  if (e.kind !== "builtin" && e.scope !== "builtin") {
    other.push({ key: "d", label: e.kind === "mcp-tool" ? "delete its server" : "delete" });
  }

  return { verdict, switch: sw, other };
}

/** Every key the details page answers to (`a`, the old allow, is warning only). */
export function detailKeys(e: CapabilityEntry): Set<string> {
  const rows = detailRows(e);

  const keys = [...rows.verdict, ...(typeof rows.switch === "string" ? [] : rows.switch), ...rows.other].map(
    (a) => a.key,
  );

  return new Set([...keys, ...(keys.includes("w") ? ["a"] : [])]);
}

/** How many button rows the details page has. */
export const detailButtonRows = (e: CapabilityEntry): number => (detailRows(e).other.length ? 3 : 2);

function Lines({ lines }: { lines: ContextLine[] }) {
  return (
    <>
      {lines.map((line, i) => (
        <Text key={i} wrap="truncate">
          {line.length
            ? line.map((s, j) => (
                <Text key={j} color={s.color} bold={s.bold}>
                  {s.text}
                </Text>
              ))
            : " "}
        </Text>
      ))}
    </>
  );
}

export interface CapabilitiesViewProps {
  entries: CapabilityEntry[];
  filter: CapFilter;
  selected: number;

  /** The entry whose details are open. */
  detail?: CapabilityEntry;

  /** The delete waiting for a yes. */
  confirm?: DeletePlan;

  /** Scroll of the details or the delete page. */
  scroll: number;

  /** A scan is running. */
  scanning?: boolean;

  /** Whether a flagged entry is kept from loading (false: security set to warn). */
  blocks?: (e: CapabilityEntry) => boolean;

  /** The Security panel is open (`p`): `selected` is then the setting. */
  settingsOpen?: boolean;

  /** The security settings in effect, and the one-run CLI flags that changed some. */
  security?: SecuritySettings;
  securityFlags?: string[];

  /** Pick a value for a setting (the same as ←/→ on it). */
  onChoose?: (key: SecurityKey, value: string | boolean) => void;
  width: number;
  height: number;
  onSelect?: (index: number) => void;
  press?: Press;
}

/** Width of a setting's name in the Security panel. */
const LABEL_W = 22;

/** The Security panel: every setting, its values as buttons, and what the selected one does. */
function SecurityPanel(p: CapabilitiesViewProps) {
  const { width, height, press } = p;
  const values                   = p.security ?? SECURITY_DEFAULTS;
  const selected                 = Math.min(p.selected, SECURITY_SETTINGS.length - 1);
  const def                      = SECURITY_SETTINGS[selected]!;
  const flagged                  = (k: SecurityKey) => (p.securityFlags ?? []).filter((f) => SECURITY_FLAGS[f] === k);

  const lose = weakens(def.key, SECURITY_DEFAULTS[def.key], values[def.key])
    ? def.lose[String(values[def.key])]
    : undefined;

  const esc = press && (() => press("", { escape: true }));

  // The title, the rows and the hints always show; the rest by priority, as far as the height goes.
  let room = Math.max(0, height - 2 - SECURITY_SETTINGS.length);

  const take = (lines: ContextLine[]): ContextLine[] => {
    const out = lines.slice(0, room);

    room -= out.length;

    return out;
  };

  const loseLines = lose ? take(wrapped(`Off now: ${lose}`, width, "  ", theme.warn)) : [];
  const whatLines = take(wrapped(def.what, width, "  ", theme.info));

  const saved = take([
    plain("Saved in ~/.multifox/config.yaml. A project, agent or mode can't change them; --yolo doesn't either."),
  ]);

  const footnote = take([
    plain(
      "  * = the default. Turning a protection down asks first and says what you lose. Outside deletes are always asked.",
    ),
  ]);

  const gapTop    = take([[]]);
  const gapBottom = take([[]]);

  return (
    <Box flexDirection="column" height={height}>
      <Box>
        <Text bold color={theme.fox}>
          Capabilities · security settings
        </Text>
      </Box>
      <Lines lines={[...saved, ...gapTop]} />
      {SECURITY_SETTINGS.map((s, i) => {
        const cur  = values[s.key];
        const weak = weakens(s.key, SECURITY_DEFAULTS[s.key], cur);
        const runs = flagged(s.key);

        return (
          <Box key={s.key}>
            <Clickable onClick={() => p.onSelect?.(i)} onDoubleClick={() => press?.("", { return: true })}>
              <Text color={i === selected ? theme.fox : undefined} bold={i === selected}>
                {(i === selected ? "> " : "  ") + fit(s.label, LABEL_W)}
              </Text>
            </Clickable>
            {s.options.map((o) => (
              <Clickable key={String(o)} onClick={p.onChoose ? () => p.onChoose!(s.key, o) : undefined}>
                <Text inverse={o === cur} color={o === cur && weak ? theme.warn : undefined}>
                  {` ${valueLabel(o)}${o === SECURITY_DEFAULTS[s.key] ? "*" : ""} `}
                </Text>
                <Text> </Text>
              </Clickable>
            ))}
            {runs.length ? <Text color={theme.warn}> this run: {runs.join(" ")}</Text> : null}
          </Box>
        );
      })}
      <Lines lines={[...gapBottom, ...whatLines, ...loseLines, ...footnote]} />
      <Box flexGrow={1} />
      <Hints
        items={[
          { keys: "↑/↓", label: "select" },
          { keys: "←/→ or Enter", label: "change", onPress: press && (() => press("", { return: true })) },
          { keys: "Esc", label: "back to the list", onPress: esc },
        ]}
      />
    </Box>
  );
}

export function CapabilitiesView(p: CapabilitiesViewProps) {
  const { entries, filter, width, height, press } = p;
  const key = (input: string) => press && (() => press(input));
  const esc = press && (() => press("", { escape: true }));
  const blocks = p.blocks ?? (() => true);

  if (p.settingsOpen) {
    return <SecurityPanel {...p} />;
  }

  if (p.confirm || p.detail) {
    const lines = p.confirm
      ? deleteConfirmLines(p.confirm, width)
      : capabilityDetailLines(p.detail!, width, blocks(p.detail!));

    const rows  = capabilityPageRows(height, width, p.confirm ? 1 : detailButtonRows(p.detail!));
    const start = Math.min(p.scroll, Math.max(0, lines.length - rows));

    const color = (k: string) =>
      k === "d" || k === "y" ? theme.err : k === "s" || k === "w" ? theme.warn : theme.accent;

    const buttons = (actions: CapAction[]) =>
      actions.map((a) => (
        <Clickable key={a.key} onClick={key(a.key)}>
          <Text color={color(a.key)} inverse={a.current}>
            [{a.key}] {a.label}
          </Text>
          <Text>{"  "}</Text>
        </Clickable>
      ));

    const row = (label: string, body: ReactNode) => (
      <Box>
        <Box width={10} flexShrink={0}>
          <Text color={theme.muted}>{label}</Text>
        </Box>
        {body}
      </Box>
    );

    const d = p.confirm ? undefined : detailRows(p.detail!);

    return (
      <Box flexDirection="column" height={height}>
        <Box>
          <Text bold color={theme.fox}>
            {p.confirm ? "Capabilities · delete" : "Capabilities · details"}
          </Text>
          {lines.length > rows ? <Text color={theme.muted}> · ↑/↓ or wheel scrolls</Text> : null}
          {p.scanning ? <Text color={theme.muted}> · scanning…</Text> : null}
        </Box>
        <Lines lines={lines.slice(start, start + rows)} />
        <Box flexGrow={1} />
        {d ? (
          <>
            {row("Verdict", buttons(d.verdict))}
            {row(
              "On/off",
              typeof d.switch === "string" ? (
                <Text color={theme.muted} wrap="truncate">
                  {cleanLabel(d.switch)}
                </Text>
              ) : (
                buttons(d.switch)
              ),
            )}
            {d.other.length ? row("", buttons(d.other)) : null}
          </>
        ) : (
          <Box>
            {buttons([
              { key: "y", label: "Delete" },
              { key: "n", label: "Keep" },
            ])}
          </Box>
        )}
        <Hints
          items={[
            { keys: "↑/↓", label: "scroll" },
            { keys: "Esc", label: p.confirm ? "keep it" : "back to the list", onPress: esc },
          ]}
        />
      </Box>
    );
  }

  const all      = capabilityRows(entries, filter, blocks);
  const items    = capabilityItems(all);
  const selected = Math.min(p.selected, Math.max(0, items.length - 1));
  const selLine  = all.findIndex((r) => r.kind === "item" && r.entry === items[selected]);
  const rows     = capabilityListRows(height, width);
  const start    = Math.max(0, Math.min(selLine - Math.floor(rows / 2), all.length - rows));
  const flaggedE = entries.filter((e) => e.status === "flagged" && !e.off);
  const flagged  = flaggedE.length;
  const blocked  = flaggedE.filter(blocks).length;
  const count    = (f: CapFilter) => entries.filter((e) => capMatches(e, f)).length;

  return (
    <Box flexDirection="column" height={height}>
      <Box>
        <Text bold color={theme.fox}>
          Capabilities{" "}
        </Text>
        <Text color={flagged ? theme.err : theme.muted}>
          {entries.length} items ·{" "}
          {flagged
            ? blocked === flagged
              ? `${flagged} blocked`
              : `${flagged} flagged, ${blocked} blocked`
            : "nothing blocked"}
        </Text>
        {p.scanning ? <Text color={theme.muted}> · scanning…</Text> : null}
      </Box>
      <Box>
        {CAP_FILTERS.map((c) => (
          <Clickable key={c.filter} onClick={key(c.key)}>
            <Text inverse={c.filter === filter} color={c.filter === "flagged" && flagged ? theme.err : undefined}>
              {` ${c.key} ${c.label} ${count(c.filter)} `}
            </Text>
            <Text> </Text>
          </Clickable>
        ))}
      </Box>
      {items.length ? (
        all.slice(Math.max(0, start), Math.max(0, start) + rows).map((r, i) =>
          r.kind === "heading" ? (
            <Text key={`h${i}`} bold color={r.danger ? theme.err : theme.fox} wrap="truncate">
              {r.text}
            </Text>
          ) : (
            <Clickable
              key={r.entry.id}
              onClick={() => p.onSelect?.(items.indexOf(r.entry))}
              onDoubleClick={() => press?.("", { return: true })}
            >
              <Text wrap="truncate">
                {itemLine(r.entry, width, r.entry === items[selected], blocks(r.entry)).map((s, j) => (
                  <Text key={j} color={s.color} bold={s.bold} inverse={r.entry === items[selected] && j === 1}>
                    {s.text}
                  </Text>
                ))}
              </Text>
            </Clickable>
          ),
        )
      ) : (
        <Text color={theme.muted}>
          {entries.length ? "  Nothing matches this filter (a shows all)" : "  Nothing scanned yet: r scans now"}
        </Text>
      )}
      <Box flexGrow={1} />
      <Hints
        items={LIST_HINTS.map((h) => ({
          ...h,
          onPress:
            h.keys === "↑/↓"
              ? undefined
              : h.keys === "Enter"
                ? press && (() => press("", { return: true }))
                : h.keys === "Esc"
                  ? esc
                  : key(h.keys === "Space" ? " " : h.keys),
        }))}
      />
    </Box>
  );
}
