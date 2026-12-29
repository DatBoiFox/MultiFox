import { describe, it, expect } from "vitest";
import type { CapabilityEntry } from "../src/registry/capabilities";
import { claudePluginId, claudeSwitches, copilotSwitches, offEntryFor } from "../src/registry/switches";
import { copilotSwitchOptions } from "../src/providers/copilot";
import { gate } from "../src/providers/access";

type Entry = Pick<CapabilityEntry, "kind" | "owner" | "name" | "source" | "off">;

const item = (owner: Entry["owner"], kind: Entry["kind"], name: string, extra: Partial<Entry> = {}): Entry => ({
  owner,
  kind,
  name,
  source: extra.source ?? "somewhere",
  off:    "everywhere",
  ...extra,
});

describe("Switches as provider options", () => {
  it("tells Claude Code which skills, plugins, MCP servers and tools to leave out", () => {
    const s = claudeSwitches([
      item("claude", "skill", "skill-creator"),
      item("claude", "command", "git/commit"),
      item("claude", "plugin", "engineering", { source: "C:\\Users\\u\\.claude\\plugins\\synced\\b1\\engineering" }),
      item("claude", "mcp", "github"),
      item("claude", "mcp-tool", "slack/post message"),
      item("multifox", "mcp-tool", "files/tidy"),
      item("claude", "builtin", "WebSearch"),

      // On, or another provider's: not passed.
      item("claude", "skill", "notes", { off: undefined }),
      item("copilot", "skill", "copilot-only"),
      item("multifox", "skill", "own"),
    ]);

    expect(s.settings).toEqual({
      skillOverrides:   { "skill-creator": "off", "git:commit": "off" },
      enabledPlugins:   { "engineering@synced": false },
      deniedMcpServers: [{ serverName: "github" }],
    });

    expect(s.disallowed.sort()).toEqual(["WebSearch", "mcp__files__tidy", "mcp__github", "mcp__slack__post_message"]);
    expect(claudeSwitches([]).settings).toEqual({});
  });

  it("names a Claude plugin by its marketplace", () => {
    expect(claudePluginId({ name: "tools@market", source: "x" })).toBe("tools@market");
    expect(claudePluginId({ name: "eng", source: "/h/.claude/plugins/synced/bucket/eng" })).toBe("eng@synced");

    expect(claudePluginId({ name: "1.0.0", source: "/h/.claude/plugins/cache/market/tools/1.0.0" })).toBe(
      "tools@market",
    );
  });

  it("tells Copilot which skills, MCP servers and tools to leave out", () => {
    const s = copilotSwitches([
      item("copilot", "skill", "review"),
      item("copilot", "mcp", "jira"),
      item("copilot", "mcp-tool", "jira/delete_issue"),
      item("multifox", "mcp-tool", "files/tidy"),
      item("copilot", "builtin", "url"),
      item("claude", "skill", "claude-only"),
    ]);

    expect(s.disabledSkills).toEqual(["review"]);
    expect(s.disabledMcpServers).toEqual(["jira"]);
    expect(s.excludedTools.sort()).toEqual(["files-tidy", "jira-delete_issue", "web_fetch"]);
    expect(copilotSwitchOptions(s)).toMatchObject({ disabledSkills: ["review"], disabledMcpServers: ["jira"] });

    // Nothing off: no options at all.
    expect(copilotSwitchOptions(copilotSwitches([]))).toEqual({});
    expect(copilotSwitchOptions(undefined)).toEqual({});
  });
});

describe("Calls to items that are off", () => {
  const entries = [
    item("claude", "skill", "skill-creator"),
    item("claude", "plugin", "engineering@synced"),
    item("claude", "agent", "reviewer"),
    item("claude", "builtin", "WebFetch"),
    item("copilot", "builtin", "shell"),
    item("multifox", "mcp", "github"),
    item("multifox", "mcp-tool", "files/tidy"),
    item("multifox", "tool", "deploy"),
    item("claude", "skill", "notes", { off: undefined }),
  ];

  const hit = (provider: Entry["owner"], tool: string, input: unknown = {}) =>
    offEntryFor(entries, provider, tool, input)?.name;

  it("finds the item a call would use", () => {
    expect(hit("claude", "Skill", { skill: "skill-creator" })).toBe("skill-creator");
    expect(hit("claude", "Skill", { skill: "/skill-creator" })).toBe("skill-creator");

    // A plugin's skills and agents are off with it (Claude has no switch for a plugin skill).
    expect(hit("claude", "Skill", { skill: "engineering:standup" })).toBe("engineering@synced");
    expect(hit("claude", "Agent", { subagent_type: "reviewer" })).toBe("reviewer");
    expect(hit("claude", "Task", { subagent_type: "engineering:helper" })).toBe("engineering@synced");
    expect(hit("claude", "WebFetch")).toBe("WebFetch");

    // Copilot asks for its shell tools as `bash`.
    expect(hit("copilot", "bash")).toBe("shell");
    expect(hit("claude", "mcp__github__create_issue")).toBe("github");
    expect(hit("copilot", "mcp__files__tidy")).toBe("files/tidy");
    expect(hit("multifox", "deploy")).toBe("deploy");
    expect(hit("claude", "mcp__multifox__deploy")).toBe("deploy");
  });

  it("lets everything else through", () => {
    expect(hit("claude", "Skill", { skill: "notes" })).toBeUndefined();
    expect(hit("claude", "Agent", { subagent_type: "general-purpose" })).toBeUndefined();
    expect(hit("claude", "Bash")).toBeUndefined();

    // Another provider's built-in of the same name.
    expect(hit("multifox", "WebFetch")).toBeUndefined();
    expect(hit("claude", "mcp__files__read_note")).toBeUndefined();
    expect(hit("claude", "mcp__githubber__x")).toBeUndefined();
  });

  it("is refused in every mode, yolo included", () => {
    const ctx = {
      cwd:         process.cwd(),
      permissions: "yolo" as const,
      toolPolicy:  {},
      isOff: (tool: string) =>
        tool === "WebFetch" ? "built-in tool WebFetch is turned off in /capabilities" : undefined,
    };

    expect(gate(ctx, "WebFetch", { url: "https://example.com" })).toMatchObject({
      verdict: "deny",
      message: expect.stringMatching(/turned off in \/capabilities\. Only the user can turn it on again/),
    });

    expect(gate(ctx, "Read", { file_path: "a.txt" }).verdict).toBe("allow");
  });
});
