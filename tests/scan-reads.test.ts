import { describe, it, expect, afterEach, beforeAll, vi } from "vitest";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempEnv } from "./helpers";

/** Every file read through node:fs, so a test can tell what a scan read. */
const reads: string[] = [];

let mod: {
  loadConfig: typeof import("../src/config/loader").loadConfig;
  trustProject: typeof import("../src/config/trust").trustProject;
  CapabilityRegistry: typeof import("../src/registry/capabilities").CapabilityRegistry;
};

// The setup file has loaded the source modules already: load them again, with node:fs counted.
beforeAll(async () => {
  vi.resetModules();

  vi.doMock("node:fs", async (importOriginal) => {
    const fs = await importOriginal<typeof import("node:fs")>();

    const readFileSync = ((file: unknown, ...rest: unknown[]) => {
      reads.push(String(file).replace(/\\/g, "/"));

      return (fs.readFileSync as (...a: unknown[]) => unknown)(file, ...rest);
    }) as typeof fs.readFileSync;

    return { ...fs, default: { ...fs, readFileSync }, readFileSync };
  });

  const secrets = new Map<string, string>();

  (await import("../src/config/secrets")).setSecretBackend({
    get:    (ref) => secrets.get(ref),
    set:    (ref, value) => void secrets.set(ref, value),
    delete: (ref) => void secrets.delete(ref),
  });

  mod = {
    loadConfig:         (await import("../src/config/loader")).loadConfig,
    trustProject:       (await import("../src/config/trust")).trustProject,
    CapabilityRegistry: (await import("../src/registry/capabilities")).CapabilityRegistry,
  };
});

let env: ReturnType<typeof tempEnv> | undefined;

afterEach(() => {
  env?.cleanup();
  env = undefined;
});

const write = (file: string, text: string) => {
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, text);
};

function setup() {
  env = tempEnv();

  const userHome = join(env.home, "..", "user");

  mkdirSync(join(env.project, ".multifox"), { recursive: true });
  mkdirSync(userHome, { recursive: true });

  const { loadConfig, trustProject, CapabilityRegistry } = mod;
  const { paths } = loadConfig(env.project);

  trustProject(paths);

  // Offline: the package check fails, and a plain scan waits a while before trying again.
  const fetch = async () => {
    throw new Error("npm error network: offline");
  };

  const reg = new CapabilityRegistry(() => loadConfig(env!.project).paths, {
    home:     userHome,
    packages: { fetch, created: async () => undefined },
  });

  write(
    join(paths.global.skills, "notes", "SKILL.md"),
    "---\nname: notes\ndescription: takes notes\n---\nWrite notes.\n",
  );

  write(join(userHome, ".claude", "agents", "helper.md"), "---\nname: helper\n---\nHelp.\n");
  write(paths.global.mcp, JSON.stringify({ mcpServers: { srv: { command: "npx", args: ["-y", "srv@1.0.0"] } } }));

  return { paths, reg };
}

const itemReads = () => reads.filter((f) => f.endsWith("/SKILL.md") || f.endsWith("/helper.md"));

describe("What a scan reads", () => {
  it("reads only the MCP config files to list servers and check packages", async () => {
    const { reg } = setup();

    await reg.refresh();
    await reg.scanPackages();

    // The first scan reads them all.
    expect(itemReads().length).toBeGreaterThanOrEqual(2);
    reads.length = 0;

    // Nothing new to check: the skill and the agent are not read again.
    await reg.scanPackages();
    reg.unlistedServers();

    expect(itemReads()).toEqual([]);
    expect(reads.some((f) => f.endsWith("/mcp.json"))).toBe(true);
  });
});
