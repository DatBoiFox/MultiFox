import type { Config } from "./schema";

/**
 * The security settings (`security:` in ~/.multifox/config.yaml). Every one defaults to the safe
 * value; they are read only from the user's own global config or a one-run CLI flag, never from a
 * project, an agent, a mode or a workflow. Outside deletes are always asked: no setting changes that.
 */

export const SCAN_LEVELS = ["block", "warn", "off"] as const;
export const REVIEW_LEVELS = ["flagged", "all", "off"] as const;
export type ScanLevel = (typeof SCAN_LEVELS)[number];
export type ReviewLevel = (typeof REVIEW_LEVELS)[number];

export interface SecuritySettings {
  /** The malware scan of tools, skills, plugins and MCP servers: block flagged items, only warn, or skip it. */
  scan: ScanLevel;

  /** A model's explanation of flagged items, of every item with a finding (warnings too), or none. */
  modelReview: ReviewLevel;

  /** Ask before every install, download and clone, in every permission mode. */
  askInstalls: boolean;

  /** Ask before every address without https and every option that turns certificate checks off. */
  askInsecureUrls: boolean;

  /** Download and check the npm package of an npx MCP server before it first starts. */
  npmPackageScan: boolean;

  /** What a flagged item Claude Code or Copilot loads by itself does: stop the agent, warn, or not scanned. */
  providerItems: ScanLevel;

  /** List the files an outside delete would remove in the approval box (the delete is asked either way). */
  listDeletes: boolean;
}

export const SECURITY_DEFAULTS: SecuritySettings = {
  scan:            "block",
  modelReview:     "flagged",
  askInstalls:     true,
  askInsecureUrls: true,
  npmPackageScan:  true,
  providerItems:   "block",
  listDeletes:     true,
};

export type SecurityKey = keyof SecuritySettings;

/** One setting as the Security panel shows it. `options` go from the safest to the weakest. */
export interface SecuritySetting {
  key: SecurityKey;
  label: string;
  what: string;
  options: Array<string | boolean>;

  /** What turning it down to that value takes away (the confirm step says it). */
  lose: Record<string, string>;
}

export const SECURITY_SETTINGS: SecuritySetting[] = [
  {
    key:     "scan",
    label:   "Malware scan",
    what:    "tools, skills, plugins and MCP servers are scanned; a flagged item is blocked until you review it",
    options: ["block", "warn", "off"],
    lose: {
      warn: "Flagged tools, skills, plugins and MCP servers load anyway, with a warning.",
      off:  "Nothing is scanned for malware: a malicious skill, tool, plugin or MCP server loads without a warning. What each item can do is still recorded.",
    },
  },
  {
    key:     "providerItems",
    label:   "Claude/Copilot items",
    what:    "a flagged skill, plugin, hook or MCP server that Claude Code or Copilot loads by itself stops that agent",
    options: ["block", "warn", "off"],
    lose: {
      warn: "Claude Code and Copilot agents start even when one of their own items is flagged, with a warning.",
      off:  "The items Claude Code and Copilot load by themselves are not scanned: a malicious one runs without a warning.",
    },
  },
  {
    key:     "npmPackageScan",
    label:   "npm package check",
    what:    "the package of an npx MCP server is downloaded and checked before it first starts",
    options: [true, false],
    lose: {
      false:
        "npx MCP servers start without their package being checked: a lookalike or freshly hijacked package runs unseen.",
    },
  },
  {
    key:     "modelReview",
    label:   "Model review",
    what:    "a model explains flagged items (all: every item with a finding); it never clears a flag",
    options: ["all", "flagged", "off"],
    lose: {
      flagged: "Items with only warnings get no model explanation.",
      off:     "No model explains flagged items. The flags and the blocking stay.",
    },
  },
  {
    key:     "askInstalls",
    label:   "Install approval",
    what:    "every install, download and clone by an agent is asked, in every mode",
    options: [true, false],
    lose: {
      false:
        "Agents install packages, download files and clone repositories without asking whenever their permission mode lets them run commands (yolo included), and what they install is not scanned afterwards.",
    },
  },
  {
    key:     "askInsecureUrls",
    label:   "Non-https approval",
    what:    "every address without https, and every option that turns certificate checks off, is asked",
    options: [true, false],
    lose: {
      false:
        "Plain http, ftp and git:// addresses, and commands like curl -k, are no longer asked: what travels there can be read or changed on the way.",
    },
  },
  {
    key:     "listDeletes",
    label:   "Delete file list",
    what:    "the approval box lists the files an outside delete would remove",
    options: [true, false],
    lose: {
      false: "The approval box no longer lists what an outside delete would remove. The delete itself is still asked.",
    },
  },
];

/** The one-run CLI flags and the setting each one turns off. */
export const SECURITY_FLAGS: Record<string, SecurityKey> = {
  "--no-security-scan":    "scan",
  "--no-install-approval": "askInstalls",
};

/** The one-run CLI flags given (commander sets `securityScan: false` for --no-security-scan), as typed. */
export function securityFlagsIn(opts: Record<string, unknown>): string[] {
  return [
    ...(opts.securityScan === false ? ["--no-security-scan"] : []),
    ...(opts.installApproval === false ? ["--no-install-approval"] : []),
  ];
}

/** What the one-run CLI flags change, as a config override (deep-merged, so the other settings stay). */
export function securityOverrides(opts: Record<string, unknown>): Partial<SecuritySettings> | undefined {
  const out: Partial<SecuritySettings> = {};

  for (const flag of securityFlagsIn(opts)) {
    const key = SECURITY_FLAGS[flag]!;

    Object.assign(out, { [key]: key === "scan" ? "off" : false });
  }

  return Object.keys(out).length ? out : undefined;
}

/** The settings in effect: the defaults under what the config says (tests may build a config without the block). */
export function securityOf(config: Pick<Config, "security"> | undefined): SecuritySettings {
  return { ...SECURITY_DEFAULTS, ...(config?.security ?? {}) };
}

const rank = (o: ScanLevel): number => SCAN_LEVELS.indexOf(o);

/**
 * How the scan treats items Claude Code or Copilot load by themselves: the weaker of `scan` and
 * `providerItems` (the scan turned off covers their items too).
 */
export function providerLevel(s: SecuritySettings): ScanLevel {
  return rank(s.providerItems) > rank(s.scan) ? s.providerItems : s.scan;
}

/** How the scan treats an item of this owner. */
export function scanLevel(s: SecuritySettings, owner: string): ScanLevel {
  return owner === "claude" || owner === "copilot" ? providerLevel(s) : s.scan;
}

/** Whether the npm package check runs (not when the scan is off). */
export function packageScanOn(s: SecuritySettings): boolean {
  return s.npmPackageScan && s.scan !== "off";
}

/** A value as the panel and the chips write it. */
export const valueLabel = (v: string | boolean): string => (v === true ? "on" : v === false ? "off" : v);

/** Whether going from `from` to `to` takes protection away (that needs a confirm). */
export function weakens(key: SecurityKey, from: unknown, to: unknown): boolean {
  const opts = SECURITY_SETTINGS.find((s) => s.key === key)!.options;

  return opts.indexOf(to as string | boolean) > opts.indexOf(from as string | boolean);
}

/** Each setting below its default, as a short phrase ("scan off", "install approval off"). Empty when all are on. */
export function weakened(s: SecuritySettings): string[] {
  const out: string[] = [];

  for (const def of SECURITY_SETTINGS) {
    const v = s[def.key];

    if (weakens(def.key, SECURITY_DEFAULTS[def.key], v)) {
      out.push(`${SHORT[def.key]} ${valueLabel(v)}`);
    }
  }

  return out;
}

const SHORT: Record<SecurityKey, string> = {
  scan:            "scan",
  providerItems:   "Claude/Copilot items",
  npmPackageScan:  "package check",
  modelReview:     "model review",
  askInstalls:     "install approval",
  askInsecureUrls: "non-https approval",
  listDeletes:     "delete list",
};

/** One line for /context, `multifox status` and the start of a headless run, or nothing when all are on. */
export function securityNote(s: SecuritySettings): string | undefined {
  const off = weakened(s);

  return off.length ? `security: ${off.join(", ")}` : undefined;
}
