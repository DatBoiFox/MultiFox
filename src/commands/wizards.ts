import type { WizardSpec, WizardStep } from "./types";
import { describeDraft, draftAgent, draftSkill, draftTool, type Drafter } from "./draft";
import type { ProviderDef } from "../config/schema";
import type { MultiFoxPaths } from "../config/paths";
import { saveAgent } from "../registry/agents";
import { listSkills, saveSkill } from "../registry/skills";
import { listMcp, mcpProblems, saveMcp } from "../registry/mcp";
import { placeholders, saveShellTool } from "../registry/tools";
import { insecureBaseURL, listProviders, saveProvider, signsIn } from "../registry/providers";
import { iconNames } from "../tui/icons";
import { tokenize } from "./parse";

const NAME_RE   = /^[a-zA-Z0-9_-]+$/;
const validName = (v: string) => (NAME_RE.test(v) ? undefined : "Use letters, digits, - and _");

const list = (v: string | undefined) =>
  (v ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

const scopeStep = { key: "scope", prompt: "Save to", options: ["project", "global"], default: "project" };

/**
 * With a drafter, a wizard asks for the name, then "describe it": a description makes the model
 * write the entry (the manual questions are skipped), blank keeps the questions. Scope is always asked.
 */
function withDraft(steps: WizardStep[], what: string, drafter?: Drafter): WizardStep[] {
  if (!drafter) {
    return steps;
  }

  const manual          = (a: Record<string, string>) => !a.describe;
  const [name, ...rest] = steps;

  return [
    name!,
    {
      key:      "describe",
      prompt:   `Describe the ${what} and the model drafts it (blank = answer the questions yourself)`,
      optional: true,
    },
    ...rest.map((s) =>
      s.key === "scope" ? s : { ...s, when: s.when ? (a: Record<string, string>) => manual(a) && s.when!(a) : manual },
    ),
  ];
}

/**
 * A yes/no question that runs `onYes` on yes and answers `onNo` otherwise. "no" comes first and is the
 * default, so a stray Enter keeps things as they are.
 */
export function confirmWizard(
  title: string,
  prompt: string,
  onYes: () => Promise<string | void> | string | void,
  onNo = "Cancelled",
): WizardSpec {
  return {
    title,
    steps: [
      {
        key: "ok",
        prompt,
        options:  ["no", "yes"],
        default:  "no",
        validate: (v) => (v === "yes" || v === "no" ? undefined : "Pick yes or no"),
      },
    ],
    onDone: (a) => (a.ok === "yes" ? onYes() : onNo),
  };
}

export function agentWizard(paths: MultiFoxPaths, done: () => void, drafter?: Drafter): WizardSpec {
  return {
    title: "New agent",
    steps: withDraft(
      [
        { key: "name", prompt: "Agent name", validate: validName },
        { key: "description", prompt: "Description", optional: true },
        {
          key:     "provider",
          prompt:  "Provider",
          options: () => listProviders(paths).map((p) => p.name),
          default: "claude",
        },
        {
          key:      "model",
          prompt:   "Model (blank = provider default)",
          optional: true,
          default:  (a) => listProviders(paths).find((p) => p.name === a.provider)?.def.defaultModel,
        },
        { key: "role", prompt: "Role", options: ["solo", "lead", "helper"], default: "solo" },
        {
          key:     "icon",
          prompt:  "Fox icon",
          options: () => iconNames(),
          default: (a) => (a.role === "lead" ? "lead" : "fox"),
        },
        { key: "systemPrompt", prompt: "Instructions / system prompt", optional: true },
        {
          key:      "skills",
          prompt:   "Skills (comma separated)",
          optional: true,
          options:  () => listSkills(paths).map((s) => s.name),
        },
        {
          key:      "mcp",
          prompt:   "MCP servers (comma separated; blank or * = all, none = no MCP)",
          optional: true,
          options:  () => listMcp(paths).map((m) => m.name),
        },
        { key: "workspace", prompt: "Workspace", options: ["shared", "worktree"], default: "shared" },
        { key: "permissions", prompt: "Permissions", options: ["ask", "auto-edits", "yolo"], default: "ask" },
        scopeStep,
      ],
      "agent",
      drafter,
    ),
    async onDone(a) {
      if (a.describe && drafter) {
        drafter.notify(`Drafting agent ${a.name} with your default model…`);

        const d = await draftAgent(drafter.ask, paths, a.name!, a.describe, a.scope as "project");

        done();

        return describeDraft("agent", a.name!, d);
      }

      const file = saveAgent(
        paths,
        {
          name:         a.name!,
          description:  a.description || undefined,
          provider:     a.provider || undefined,
          model:        a.model || undefined,
          role:         a.role as "solo",
          icon:         a.icon || undefined,
          systemPrompt: a.systemPrompt || undefined,
          skills:       list(a.skills),
          mcp:          list(a.mcp),
          tools:        {},
          workspace:    { mode: a.workspace as "shared" },
          permissions:  a.permissions as "ask",
        },
        a.scope as "project",
      );

      done();

      return `Saved agent ${a.name} → ${file}. Start it with /new ${a.name}`;
    },
  };
}

export function skillWizard(paths: MultiFoxPaths, done: () => void, drafter?: Drafter): WizardSpec {
  return {
    title: "New skill",
    steps: withDraft(
      [
        { key: "name", prompt: "Skill name", validate: validName },
        { key: "description", prompt: "When should agents use it? (one line)" },
        { key: "body", prompt: "Instructions (you can expand SKILL.md later)" },
        scopeStep,
      ],
      "skill",
      drafter,
    ),
    async onDone(a) {
      if (a.describe && drafter) {
        drafter.notify(`Drafting skill ${a.name} with your default model…`);

        const d = await draftSkill(drafter.ask, paths, a.name!, a.describe, a.scope as "project");

        done();

        return describeDraft("skill", a.name!, d);
      }

      const file = saveSkill(
        paths,
        { name: a.name!, description: a.description ?? "", body: a.body ?? "" },
        a.scope as "project",
      );

      done();

      return `Saved skill → ${file}. Attach it with skills: [${a.name}] in an agent.`;
    },
  };
}

/** A shell tool: every {{name}} in the command becomes a required string argument. */
export function toolWizard(paths: MultiFoxPaths, done: () => void, drafter?: Drafter): WizardSpec {
  return {
    title: "New shell tool",
    steps: withDraft(
      [
        {
          key:    "name",
          prompt: "Tool name (letters, digits, _)",
          validate: (v) =>
            /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(v) ? undefined : "Use letters, digits and _, starting with a letter",
        },
        { key: "description", prompt: "When should agents call it? (one line)" },
        { key: "command", prompt: "Command, with {{arg}} placeholders (e.g. npm test -- {{filter}})" },
        scopeStep,
      ],
      "tool",
      drafter,
    ),
    async onDone(a) {
      if (a.describe && drafter) {
        drafter.notify(`Drafting tool ${a.name} with your default model…`);

        const d = await draftTool(drafter.ask, paths, a.name!, a.describe, a.scope as "project");

        done();

        return describeDraft("tool", a.name!, d);
      }

      const names = placeholders(a.command ?? "");
      const args  = Object.fromEntries(names.map((n) => [n, { type: "string", required: true }]));

      const file = saveShellTool(
        paths,
        { name: a.name!, description: a.description ?? "", command: a.command ?? "", args },
        a.scope as "project",
      );

      done();

      return `Saved tool → ${file}. Agents ask before running it unless permissions allow it.`;
    },
  };
}

export function mcpWizard(paths: MultiFoxPaths, done: () => void): WizardSpec {
  return {
    title: "Add MCP server",
    steps: [
      { key: "name", prompt: "Server name", validate: validName },
      { key: "type", prompt: "Transport", options: ["stdio", "http", "sse"], default: "stdio" },
      {
        key:    "command",
        prompt: "Command line (e.g. npx -y @modelcontextprotocol/server-github)",
        when:   (a) => a.type === "stdio",
      },
      { key: "url", prompt: "URL", when: (a) => a.type !== "stdio" },
      {
        key:      "env",
        prompt:   "Env vars / headers KEY=VALUE, comma separated (use ${env:NAME} for secrets)",
        optional: true,
      },
      scopeStep,
    ],
    onDone(a) {
      const kv = Object.fromEntries(
        list(a.env)
          .map((p) => p.split("="))
          .filter((p) => p.length >= 2)
          .map(([k, ...v]) => [k!.trim(), v.join("=").trim()]),
      );

      let file: string;

      if (a.type === "stdio") {
        const [command, ...args] = tokenize(a.command ?? "");

        if (!command) {
          throw new Error("Command is required");
        }

        file = saveMcp(
          paths,
          a.name!,
          { command, args, env: Object.keys(kv).length ? kv : undefined },
          a.scope as "project",
        );
      } else {
        file = saveMcp(
          paths,
          a.name!,
          { type: a.type as "http", url: a.url!, headers: Object.keys(kv).length ? kv : undefined },
          a.scope as "project",
        );
      }

      done();

      const problems = mcpProblems(paths);

      return `Saved MCP server ${a.name} → ${file}. Agents without an mcp list get it automatically; new agents pick it up when they start.${problems.length ? `\n⚠ ${problems.join("\n⚠ ")}` : ""}`;
    },
  };
}

interface Preset {
  /** Suggested provider name. */
  name: string;
  type: ProviderDef["type"];
  baseURL?: string;

  /** Env var the key is read from, or a literal placeholder key for local servers. */
  keyEnv?: string;
  literalKey?: string;
  model?: string;
}

/** Ready-made settings for the connect wizard; "custom" asks for everything. */
export const PROVIDER_PRESETS: Record<string, Preset> = {
  claude:  { name: "claude", type: "claude", model: "claude-sonnet-5-5" },
  copilot: { name: "copilot", type: "copilot" },
  openai: {
    name:    "openai",
    type:    "openai-compat",
    baseURL: "https://api.openai.com/v1",
    keyEnv:  "OPENAI_API_KEY",
    model:   "gpt-5",
  },
  openrouter: {
    name:    "openrouter",
    type:    "openai-compat",
    baseURL: "https://openrouter.ai/api/v1",
    keyEnv:  "OPENROUTER_API_KEY",
    model:   "openrouter/auto",
  },
  ollama: {
    name:       "ollama",
    type:       "openai-compat",
    baseURL:    "http://localhost:11434/v1",
    literalKey: "ollama",
    model:      "qwen3-coder",
  },
  lmstudio: { name: "lmstudio", type: "openai-compat", baseURL: "http://localhost:1234/v1", literalKey: "lm-studio" },
  azure: {
    name:    "azure",
    type:    "openai-compat",
    baseURL: "https://<resource>.openai.azure.com/openai/v1",
    keyEnv:  "AZURE_OPENAI_API_KEY",
  },
  custom: { name: "", type: "openai-compat" },
};

/** A provider that is already set up, to connect again with its settings as defaults. */
export interface ExistingProvider {
  name: string;
  def: ProviderDef;
  scope: string;
}

/**
 * Connect a provider from a preset: Claude, Copilot, OpenAI, OpenRouter, local servers or any
 * OpenAI-compatible endpoint. With `existing`, the same provider is set up again (new URL or key).
 * Claude and Copilot sign in afterwards (the caller starts that from `done`).
 */
export function connectWizard(
  paths: MultiFoxPaths,
  done: (name: string, type: ProviderDef["type"]) => void,
  picked?: string,
  existing?: ExistingProvider,
): WizardSpec {
  const preset = (a: Record<string, string>): Preset =>
    existing
      ? {
          name:    existing.name,
          type:    existing.def.type,
          baseURL: existing.def.baseURL,
          model:   existing.def.defaultModel,
          keyEnv:  PROVIDER_PRESETS[existing.name]?.keyEnv,
        }
      : (PROVIDER_PRESETS[a.preset ?? picked ?? "custom"] ?? PROVIDER_PRESETS.custom!);

  const isCompat = (a: Record<string, string>) => preset(a).type === "openai-compat";

  return {
    title: existing ? `Reconnect · ${existing.name}` : picked ? `Connect provider · ${picked}` : "Connect provider",
    steps: [
      {
        key:     "preset",
        prompt:  "What do you want to connect?",
        options: Object.keys(PROVIDER_PRESETS),
        default: "openai",
        when:    () => !picked && !existing,
        validate: (v) =>
          v in PROVIDER_PRESETS ? undefined : `Pick one of: ${Object.keys(PROVIDER_PRESETS).join(", ")}`,
      },
      {
        key:      "name",
        prompt:   "Name it (used in /new <name>)",
        default:  (a) => preset(a).name || undefined,
        validate: validName,
        when:     () => !existing,
      },
      {
        key:      "baseURL",
        prompt:   "Base URL (OpenAI-compatible, usually ends in /v1)",
        when:     isCompat,
        default:  (a) => preset(a).baseURL,
        validate: (v) => (/^https?:\/\/[^<>\s]+$/.test(v) ? undefined : "Enter a full http(s) URL"),
      },
      {
        key: "plainHttp",
        prompt:
          "⚠ This URL uses plain http to another machine: the API key, prompts and code travel unencrypted. Use it anyway?",
        options:  ["no", "yes"],
        default:  "no",
        when:     (a) => isCompat(a) && insecureBaseURL(a.baseURL),
        validate: (v) => (v === "yes" ? undefined : "Answer yes, or cancel and start again with an https:// URL"),
      },
      {
        key:      "apiKey",
        prompt:   "API key: keep the ${env:…} reference (recommended), or paste it (saved in the keychain, not the file)",
        secret:   true,
        optional: true,
        when:     (a) => isCompat(a) && !preset(a).literalKey,
        default: (a) =>
          existing?.def.apiKey ??
          `\${env:${preset(a).keyEnv ?? `${(a.name ?? existing?.name)!.toUpperCase().replace(/-/g, "_")}_API_KEY`}}`,
      },
      { key: "defaultModel", prompt: "Default model", optional: true, default: (a) => preset(a).model },
      {
        key:     "scope",
        prompt:  "Save to",
        options: ["global", "project"],
        default: existing?.scope === "project" ? "project" : "global",
      },
    ],
    onDone(a) {
      const p    = preset(a);
      const name = existing?.name ?? a.name!;

      const file = saveProvider(
        paths,
        name,
        {
          ...existing?.def,
          type:         p.type,
          baseURL:      p.type === "openai-compat" ? a.baseURL : undefined,
          apiKey:       (isCompat(a) ? a.apiKey : existing?.def.apiKey) || p.literalKey || undefined,
          defaultModel: a.defaultModel || undefined,
          ...(p.type === "openai-compat" && insecureBaseURL(a.baseURL) ? { allowHttp: true } : {}),
        },
        a.scope as "global",
      );

      done(name, p.type);

      return signsIn(p.type)
        ? `Saved ${name} → ${file}. Now choose how to sign in`
        : `${existing ? "Updated" : "Connected"} ${name} → ${file}. Start it with /new ${name}`;
    },
  };
}
