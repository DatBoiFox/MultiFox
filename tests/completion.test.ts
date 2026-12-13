import { describe, it, expect, afterEach } from "vitest";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempEnv } from "./helpers";
import { loadConfig } from "../src/config/loader";
import { AgentManager } from "../src/core/agent-manager";
import { completeArgs, runCommand } from "../src/commands";
import { completeMention } from "../src/commands/mentions";
import { fuzzyFilter } from "../src/commands/fuzzy";
import type { CommandContext, FormSpec, PickerSpec } from "../src/commands/types";

let env: ReturnType<typeof tempEnv> | undefined;
let manager: AgentManager | undefined;

afterEach(async () => {
  await manager?.shutdown();
  env?.cleanup();
  env     = undefined;
  manager = undefined;
});

async function setup() {
  env = tempEnv();
  mkdirSync(join(env.project, ".multifox"), { recursive: true });

  const { config, paths } = loadConfig(env.project, { icons: "ascii" });

  manager = new AgentManager(config, paths, env.project);
  await manager.spawn({ agent: "mock", name: "alpha" });
  await manager.spawn({ agent: "mock", name: "beta" });

  const picked: PickerSpec[] = [];
  const opened: string[]     = [];
  const forms: FormSpec[]    = [];

  const ctx: CommandContext = {
    manager,
    reload: () => undefined,
    ui: {
      openWindow:    (id) => void opened.push(manager!.get(id)!.name),
      closeWindow:   () => undefined,
      setView:       () => undefined,
      activeAgentId: () => manager!.list()[0]!.id,
      notify:        () => undefined,
      startWizard:   () => undefined,
      form:          (spec) => void forms.push(spec),
      pick:          (spec) => void picked.push(spec),
      groupBy:       () => undefined,
      setDisplay:    () => undefined,
      exit:          () => undefined,
    },
  };

  return { ctx, picked, opened, forms };
}

describe("fuzzyFilter", () => {
  it("keeps everything without a query and ranks matches with one", () => {
    const words = ["alpha", "beta", "gamma"];
    const by    = (w: string) => [[w, 1]] as Array<[string, number]>;

    expect(fuzzyFilter(words, "", by)).toEqual(words);
    expect(fuzzyFilter(words, "ga", by)).toEqual(["gamma"]);
    expect(fuzzyFilter(words, "zzz", by)).toEqual([]);
  });
});

describe("completeArgs", () => {
  it("suggests agents for /open and filters by what is typed", async () => {
    const { ctx } = await setup();

    expect(
      completeArgs("/open ", ctx)
        .map((s) => s.value)
        .sort(),
    ).toEqual(["alpha", "beta"]);

    expect(completeArgs("/open be", ctx).map((s) => s.value)).toEqual(["beta"]);
    expect(completeArgs("/open nothing", ctx)).toEqual([]);
  });

  it("completes provider/model ids, subcommands and aliases for /model", async () => {
    const { ctx } = await setup();

    ctx.manager.config.aliases = { fast: "claude/claude-haiku-5-5" };

    const found = completeArgs("/model ", ctx).map((s) => s.value);

    expect(found).toContain("refresh");
    expect(found).toContain("fast");
    expect(completeArgs("/model mock-f", ctx).map((s) => s.value)).toContain("mock/mock-fox-1");
    expect(completeArgs("/model fa", ctx).map((s) => s.value)).toContain("fast");
  });

  it("completes by argument position and skips flags", async () => {
    const { ctx } = await setup();

    expect(completeArgs("/den ", ctx).map((s) => s.value)).toContain("test");
    expect(completeArgs("/den test ", ctx).map((s) => s.value)).toContain("mock");
    expect(completeArgs("/den live mock ", ctx).map((s) => s.value)).toEqual(["on", "off"]);
    expect(completeArgs("/den add ", ctx)).toEqual([]);
    expect(completeArgs("/new --worktree ol", ctx).map((s) => s.value)).toContain("ollama");
    expect(completeArgs("/den --", ctx)).toEqual([]); // a command without flags offers none
    expect(completeArgs("/groupby st", ctx).map((s) => s.value)).toEqual(["state"]);
  });

  it("offers /new's flags and their values: name, model of the chosen provider, provider", async () => {
    const { ctx } = await setup();
    const values  = (line: string) => completeArgs(line, ctx).map((s) => s.value);

    // Only once a dash is typed (the form is the usual way), in the order: name, provider, model, purpose.
    expect(values("/new lead ")).toEqual([]);
    expect(values("/new lead --").slice(0, 4)).toEqual(["--name", "--provider", "--model", "--purpose"]);
    expect(values("/new lead --").slice(4)).toEqual(["--group", "--mode", "--worktree"]);

    // A provider as the first word has its provider, and with provider:model its model too.
    expect(values("/new Mock --").slice(0, 3)).toEqual(["--name", "--model", "--purpose"]);
    expect(values("/new mock:mock-fox-1 --").slice(0, 2)).toEqual(["--name", "--purpose"]);
    expect(values("/new lead --na")[0]).toBe("--name");

    // Used flags are not offered again, and a flag's value does not count as an argument.
    expect(values("/new lead --name boss ")).not.toContain("--name");
    expect(values("/new lead --name boss --")).toContain("--model");

    // A free name based on the agent; "mock" is taken by nothing, "alpha" style names are.
    expect(values("/new mock --name ")).toEqual(["mock"]);

    // Models of the provider the agent will run on: the ref, or --provider when given.
    expect(values("/new mock --model ")).toContain("mock-fox-1");
    expect(values("/new lead --provider mock --model ")).toContain("mock-fox-1");
    expect(values("/new lead --provider ")).toContain("mock");

    // A prompt being typed gets no flag list.
    expect(values("/new lead fix the ")).toEqual([]);
  });

  it("starts agents and providers whatever the case they are typed in", async () => {
    const { ctx, opened, forms } = await setup();

    // Alone, /new and /new <agent|provider> open the form (filled in); unknown names are refused.
    await runCommand("/new", ctx);
    await runCommand("/new LEAD", ctx);
    await runCommand("/new mock", ctx);
    expect(forms.map((f) => f.title)).toEqual(["New agent", "New agent · from lead", "New agent · mock"]);
    expect(forms[1]!.values).toMatchObject({ name: "lead", purpose: expect.stringContaining("Orchestrator") });
    expect(forms[2]!.values).toMatchObject({ provider: "mock", model: "mock-fox-1" });
    await expect(runCommand("/new nobody", ctx)).rejects.toThrow(/No agent or provider named 'nobody'/);
    expect(opened).toEqual([]);

    await runCommand("/new Mock --name Boss --model mock-fox-1", ctx);
    await runCommand("/new SCOUT --provider MOCK --name looker", ctx);
    expect(opened).toEqual(["Boss", "looker"]);
    expect(manager!.find("Boss")!.providerName).toBe("mock");
    expect(manager!.find("looker")!.providerName).toBe("mock");
    expect(manager!.find("looker")!.spec.tools.deny).toContain("edit"); // the scout template
  });

  it("offers provider:model once there is a colon", async () => {
    const { ctx } = await setup();

    expect(completeArgs("/new mock:", ctx).map((s) => s.value)).toEqual(["mock:mock-fox-1"]);
  });

  it("offers nothing for commands without completion", async () => {
    const { ctx } = await setup();

    expect(completeArgs("/quit ", ctx)).toEqual([]);
    expect(completeArgs("/nope ", ctx)).toEqual([]);
  });
});

describe("pickers", () => {
  it("open for commands run without their argument and act on the choice", async () => {
    const { ctx, picked, opened } = await setup();

    await runCommand("/open", ctx);
    expect(picked[0]!.title).toBe("Open agent");
    expect(picked[0]!.items.map((i) => i.value).sort()).toEqual(["alpha", "beta"]);
    await picked[0]!.onSelect({ value: "beta" });
    expect(opened).toEqual(["beta"]);
    await runCommand("/model", ctx);
    expect(picked[1]!.title).toBe("Switch model · alpha");
    expect(picked[1]!.current).toBe("mock/mock-fox-1");
    await runCommand("/groupby", ctx);
    expect(picked[2]!.items.map((i) => i.value)).toContain("provider");
    await runCommand("/unarchive", ctx);
    expect(picked[3]!.items).toEqual([]);
  });

  it("/model shows a provider without models as loading, and picking it only explains", async () => {
    const { ctx, picked } = await setup();

    await runCommand("/model", ctx);

    const copilot = picked[0]!.items.find((i) => i.value === "copilot/")!;

    expect(copilot).toMatchObject({ label: "copilot/…", detail: "loading models…", group: "copilot" });
    await picked[0]!.onSelect(copilot);
    expect(ctx.manager.list()[0]!.providerName).toBe("mock");
  });

  it("are skipped when an argument is given", async () => {
    const { ctx, picked, opened } = await setup();

    await runCommand("/open alpha", ctx);
    expect(picked).toEqual([]);
    expect(opened).toEqual(["alpha"]);
  });
});

describe("completeMention", () => {
  it("lists files and directories for @ and narrows into folders", () => {
    env = tempEnv();
    mkdirSync(join(env.project, "src", "tui"), { recursive: true });
    mkdirSync(join(env.project, "node_modules"), { recursive: true });
    writeFileSync(join(env.project, "README.md"), "x");
    writeFileSync(join(env.project, "src", "cli.ts"), "x");
    writeFileSync(join(env.project, ".env"), "x");

    const top = completeMention("look at @", 9, env.project)!;

    expect(top.start).toBe(8);
    expect(top.items.map((i) => i.value)).toEqual(["@src/", "@README.md"]); // dirs first, no dotfiles or node_modules

    const inner = completeMention("@src/", 5, env.project)!;

    expect(inner.items.map((i) => i.value)).toEqual(["@src/tui/", "@src/cli.ts"]);
    expect(completeMention("@.", 2, env.project)!.items.map((i) => i.value)).toContain("@.env");
    expect(completeMention("mail me@x", 9, env.project)).toBeUndefined();
    expect(completeMention("@missing/", 9, env.project)).toBeUndefined();
  });
});
