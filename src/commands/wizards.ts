import type { WizardSpec } from "./types";
import type { MultiFoxPaths } from "../config/paths";
import { saveAgent } from "../registry/agents";
import { listSkills, saveSkill } from "../registry/skills";
import { listMcp, saveMcp } from "../registry/mcp";
import { listProviders, saveProvider } from "../registry/providers";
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

export function agentWizard(paths: MultiFoxPaths, done: () => void): WizardSpec {
  return {
    title: "New agent",
    steps: [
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
        prompt:   "MCP servers (comma separated, * = all)",
        optional: true,
        options:  () => listMcp(paths).map((m) => m.name),
      },
      { key: "workspace", prompt: "Workspace", options: ["shared", "worktree"], default: "shared" },
      { key: "permissions", prompt: "Permissions", options: ["ask", "auto-edits", "yolo"], default: "ask" },
      scopeStep,
    ],
    onDone(a) {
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

export function skillWizard(paths: MultiFoxPaths, done: () => void): WizardSpec {
  return {
    title: "New skill",
    steps: [
      { key: "name", prompt: "Skill name", validate: validName },
      { key: "description", prompt: "When should agents use it? (one line)" },
      { key: "body", prompt: "Instructions (you can expand SKILL.md later)" },
      scopeStep,
    ],
    onDone(a) {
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

      return `Saved MCP server ${a.name} → ${file}. Attach with mcp: [${a.name}] in an agent.`;
    },
  };
}

export function providerWizard(paths: MultiFoxPaths, done: () => void): WizardSpec {
  return {
    title: "Add provider (BYOM)",
    steps: [
      { key: "name", prompt: "Provider name (e.g. lmstudio, openrouter, azure)", validate: validName },
      { key: "type", prompt: "Adapter", options: ["openai-compat", "claude", "copilot"], default: "openai-compat" },
      {
        key:    "baseURL",
        prompt: "Base URL (e.g. http://localhost:1234/v1)",
        when:   (a) => a.type === "openai-compat",
      },
      {
        key:      "apiKey",
        prompt:   "API key — prefer a reference like ${env:MY_KEY}",
        optional: true,
        default: (a) =>
          a.type === "openai-compat" ? `\${env:${a.name!.toUpperCase().replace(/-/g, "_")}_API_KEY}` : undefined,
      },
      { key: "defaultModel", prompt: "Default model", optional: true },
      { key: "scope", prompt: "Save to", options: ["global", "project"], default: "global" },
    ],
    onDone(a) {
      const file = saveProvider(
        paths,
        a.name!,
        {
          type:         a.type as "openai-compat",
          baseURL:      a.baseURL || undefined,
          apiKey:       a.apiKey || undefined,
          defaultModel: a.defaultModel || undefined,
        },
        a.scope as "global",
      );

      done();

      return `Saved provider ${a.name} → ${file}. Test with /providers test ${a.name}, start with /new ${a.name}`;
    },
  };
}
