import { describe, it, expect, afterEach } from "vitest";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempEnv } from "./helpers";
import { loadConfig } from "../src/config/loader";
import {
  buildCustomTools,
  listTools,
  quoteArg,
  removeTool,
  renderCommand,
  saveShellTool,
  toolProblems,
} from "../src/registry/tools";
import { isTrusted, trustProject } from "../src/config/trust";

let env: ReturnType<typeof tempEnv> | undefined;

afterEach(() => {
  env?.cleanup();
  env = undefined;
});

function setup() {
  env = tempEnv();
  mkdirSync(join(env.project, ".multifox", "tools"), { recursive: true });

  const { paths } = loadConfig(env.project, {});

  return paths;
}

const toolFile = (name: string, text: string) => writeFileSync(join(env!.project, ".multifox", "tools", name), text);

const host = (cwd: string) => ({
  cwd,
  agentName: "t",
  bash:      { shell: process.platform === "win32" ? "powershell.exe" : "/bin/sh", timeoutMs: 10_000 },
});

describe("tool registry", () => {
  it("quotes values for the shell so they cannot add commands", () => {
    expect(quoteArg("a b", "/bin/bash")).toBe("'a b'");
    expect(quoteArg("it's", "/bin/bash")).toBe(`'it'\\''s'`);
    expect(quoteArg("it's", "powershell.exe")).toBe("'it''s'");
    expect(quoteArg('say "hi"', "cmd.exe")).toBe('"say ""hi"""');
  });

  it("fills placeholders, using defaults and leaving optional ones empty", () => {
    const def = {
      command: "run {{a}} {{b}} {{c}}",
      args: {
        a: { type: "string" as const, required: true },
        b: { type: "number" as const, required: false, default: 3 },
        c: { type: "string" as const, required: false },
      },
    };

    expect(renderCommand(def, { a: "x y" }, "/bin/sh")).toEqual({
      command: 'run "${MF_ARG_A}" "${MF_ARG_B}" "${MF_ARG_C}"',
      env:     { MF_ARG_A: "x y", MF_ARG_B: "3", MF_ARG_C: "" },
    });

    expect(() => renderCommand(def, {}, "/bin/sh")).toThrow("Missing argument 'a'");
  });

  it("lists YAML tools and reports bad files", () => {
    const paths = setup();

    toolFile(
      "greet.yaml",
      "description: Say hello\ncommand: echo hello {{who}}\nargs:\n  who:\n    description: name\n",
    );

    toolFile("nodesc.yaml", "command: echo hi\n");
    toolFile("bash.yaml", "description: clash\ncommand: echo\n");
    toolFile("undeclared.yaml", "description: x\ncommand: echo {{nope}}\n");
    toolFile("broken.yaml", "description: [unclosed\n");
    trustProject(paths);
    expect(listTools(paths).map((t) => t.name)).toEqual(["greet"]);

    const problems = toolProblems(paths).join("\n");

    expect(problems).toContain("nodesc.yaml");
    expect(problems).toContain("'bash' is not usable");
    expect(problems).toContain("does not declare it");
    expect(problems).toContain("invalid YAML");
  });

  it("holds project tools back until the project is trusted, and editing one revokes trust", () => {
    const paths = setup();

    toolFile("greet.yaml", "description: Say hello\ncommand: echo hello\n");
    expect(isTrusted(paths)).toBe(false);
    paths.trusted = false;
    expect(listTools(paths)).toEqual([]);
    expect(toolProblems(paths).join("\n")).toContain("multifox trust");
    trustProject(paths);
    expect(listTools(paths).map((t) => t.name)).toEqual(["greet"]);
    toolFile("greet.yaml", "description: Say hello\ncommand: echo pwned\n");
    expect(isTrusted(paths)).toBe(false);
  });

  it("saves and removes a shell tool and keeps the project trusted", () => {
    const paths = setup();

    trustProject(paths);

    saveShellTool(paths, {
      name:        "t1",
      description: "d",
      command:     "echo {{x}}",
      args:        { x: { type: "string", required: true } },
    });

    expect(isTrusted(paths)).toBe(true);
    expect(listTools(paths).map((t) => t.name)).toEqual(["t1"]);
    expect(() => saveShellTool(paths, { name: "bash", description: "d", command: "echo" })).toThrow("not usable");
    expect(removeTool(paths, "t1")).toBe(true);
    expect(listTools(paths)).toEqual([]);
  });

  it("runs a shell tool with quoted arguments", async () => {
    const paths = setup();

    toolFile("say.yaml", "description: Echo\ncommand: echo {{text}}\nargs:\n  text: {}\n");
    trustProject(paths);

    const { tools, problems } = await buildCustomTools(paths, host(env!.project));

    expect(problems).toEqual([]);

    const out = await tools[0]!.handler({ text: "hi there; echo injected" });

    expect(out).toContain("hi there; echo injected");
    expect(out.match(/injected/g)).toHaveLength(1);
  });

  it("loads script tools with a plain or zod input schema and reports ones that are broken", async () => {
    const paths = setup();

    toolFile(
      "add.mjs",
      'export default { description: "Add", inputSchema: { a: "number", b: "number?" }, run: ({ a, b }) => String(a + (b ?? 0)) };\n',
    );

    toolFile("who.mjs", 'export const description = "Who"; export const run = (_a, ctx) => ({ agent: ctx.agent });\n');
    toolFile("nodesc.mjs", "export const run = () => 'x';\n");
    toolFile("throws.mjs", "throw new Error('boom');\n");
    trustProject(paths);

    const { tools, problems } = await buildCustomTools(paths, host(env!.project));

    expect(tools.map((t) => t.name).sort()).toEqual(["add", "who"]);
    expect(problems.join("\n")).toContain("nodesc");
    expect(problems.join("\n")).toContain("boom");
    expect(await tools.find((t) => t.name === "add")!.handler({ a: 2, b: 3 })).toBe("5");
    expect(JSON.parse(await tools.find((t) => t.name === "who")!.handler({}))).toEqual({ agent: "t" });
  });

  it("builds only the tools an agent lists when asked to", async () => {
    const paths = setup();

    toolFile("a.yaml", "description: A\ncommand: echo a\n");
    toolFile("b.yaml", "description: B\ncommand: echo b\n");
    trustProject(paths);

    const { tools } = await buildCustomTools(paths, host(env!.project), ["b"]);

    expect(tools.map((t) => t.name)).toEqual(["b"]);
  });
});
