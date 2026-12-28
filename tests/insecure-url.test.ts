import { describe, it, expect, afterEach } from "vitest";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { tempEnv, fakeOpenAI, fakeProvider } from "./helpers";
import { loadConfig } from "../src/config/loader";
import { AgentManager, type PendingPermission } from "../src/core/agent-manager";
import { insecureInCommand, insecureUrl, isLocalHost, insecureSummary } from "../src/core/insecure-url";
import { guardAccess, insecureIn } from "../src/providers/access";
import { headlessDenial } from "../src/core/headless";
import { warningLines } from "../src/tui/SessionView";

let env: ReturnType<typeof tempEnv> | undefined;
let manager: AgentManager | undefined;
let server: Awaited<ReturnType<typeof fakeOpenAI>> | undefined;

afterEach(async () => {
  await manager?.shutdown();
  await server?.close();
  env?.cleanup();
  manager = undefined;
  server  = undefined;
  env     = undefined;
});

/** What a command reaches without https, as `why: address`. */
const found = (cmd: string) => insecureInCommand(cmd).map((h) => `${h.why}: ${h.address}`);

describe("Finding addresses without https", () => {
  it("knows plain schemes in download tools", () => {
    expect(found("curl http://example.com/a.sh -o a.sh")).toEqual(["plain: http://example.com/a.sh"]);
    expect(found("wget ftp://files.example.com/x.tgz")).toEqual(["plain: ftp://files.example.com/x.tgz"]);
    expect(found("Invoke-WebRequest -Uri http://example.com -OutFile x")).toEqual(["plain: http://example.com"]);
    expect(found("irm http://example.com/api")).toEqual(["plain: http://example.com/api"]);
  });

  it("knows git, installs and package registries", () => {
    expect(found("git clone git://example.com/repo.git")).toEqual(["plain: git://example.com/repo.git"]);
    expect(found("git -C x fetch http://example.com/repo.git main")).toEqual(["plain: http://example.com/repo.git"]);

    expect(found("pip install --index-url http://pypi.example.com/simple x")).toEqual([
      "plain: http://pypi.example.com/simple",
    ]);

    expect(found("python -m pip install http://example.com/pkg.tar.gz")).toEqual([
      "plain: http://example.com/pkg.tar.gz",
    ]);

    expect(found("npm install --registry=http://registry.example.com left-pad")).toEqual([
      "plain: http://registry.example.com",
    ]);
  });

  it("knows a host given to an http tool without a scheme", () => {
    expect(found("curl example.com")).toEqual(["no-scheme: example.com"]);
    expect(found("curl -fsSL -o page.html example.com/x")).toEqual(["no-scheme: example.com/x"]);
    expect(found("wget -qO- 10.0.0.5:8080/status")).toEqual(["no-scheme: 10.0.0.5:8080/status"]);
    expect(found("iwr example.com -OutFile x.zip")).toEqual(["no-scheme: example.com"]);
    expect(found("curl example.com -OutFile x.zip")).toEqual(["no-scheme: example.com"]);
    expect(found("curl --url example.com")).toEqual(["no-scheme: example.com"]);
  });

  it("knows options that turn certificate checks off", () => {
    expect(found("curl -k https://example.com")).toEqual(["cert-off: curl -k"]);
    expect(found("curl -fsSLk https://example.com")).toEqual(["cert-off: curl -fsSLk"]);
    expect(found("curl --insecure https://example.com")).toEqual(["cert-off: curl --insecure"]);
    expect(found("wget --no-check-certificate https://example.com")).toHaveLength(1);
    expect(found("iwr https://example.com -SkipCertificateCheck")).toHaveLength(1);
    expect(found("GIT_SSL_NO_VERIFY=1 git clone https://example.com/r.git")).toHaveLength(1);
    expect(found("git -c http.sslVerify=false clone https://example.com/r.git")).toHaveLength(1);
    expect(found("pip install --trusted-host pypi.example.com x")).toHaveLength(1);
    expect(found("npm config set strict-ssl false")).toHaveLength(1);
  });

  it("reads inside shells and inline code that makes requests", () => {
    expect(found(`bash -c "curl http://example.com | head"`)).toEqual(["plain: http://example.com"]);

    expect(found(`python -c "import urllib.request as u; u.urlopen('http://example.com')"`)).toEqual([
      "plain: http://example.com",
    ]);

    expect(found(`powershell -Command "(New-Object Net.WebClient).DownloadFile('http://x.example/a', 'a')"`)).toEqual([
      "plain: http://x.example/a",
    ]);
  });

  it("leaves local addresses, https and other commands alone", () => {
    for (const cmd of [
      "curl http://localhost:3000/health",
      "curl http://127.0.0.1:8080",
      "curl http://[::1]:5173",
      "curl http://app.localhost/x",
      "curl localhost:3000",
      "curl https://example.com",
      "curl -o out.txt https://example.com",
      "curl -i https://example.com",
      "git clone git@github.com:a/b.git",
      "git commit -m 'use https instead of http://example.com'",
      "sed -i 's#http://old.example#https://new.example#' README.md",
      "echo http://example.com",
      "grep -r http:// src",
      `node -e "console.log('http://example.com')"`,
      "npm test",
    ]) {
      expect(found(cmd), cmd).toEqual([]);
    }
  });

  it("knows which hosts are local", () => {
    expect(isLocalHost("localhost")).toBe(true);
    expect(isLocalHost("LOCALHOST")).toBe(true);
    expect(isLocalHost("dev.localhost")).toBe(true);
    expect(isLocalHost("127.1.2.3")).toBe(true);
    expect(isLocalHost("[::1]")).toBe(true);
    expect(isLocalHost("localhost.example.com")).toBe(false);
    expect(isLocalHost("10.0.0.1")).toBe(false);
  });

  it("takes a whole value as an address, never free text", () => {
    expect(insecureUrl("http://example.com/x")).toEqual({ address: "http://example.com/x", why: "plain" });
    expect(insecureUrl("ws://example.com/socket")?.why).toBe("plain");
    expect(insecureUrl("https://example.com")).toBeUndefined();
    expect(insecureUrl("http://localhost:3000")).toBeUndefined();
    expect(insecureUrl("see http://example.com for more")).toBeUndefined();

    // An address with a user in it still names its host.
    expect(insecureUrl("http://user@localhost/x")).toBeUndefined();
    expect(insecureUrl("http://localhost@evil.example/x")?.why).toBe("plain");
  });

  it("sums the findings up in one line", () => {
    const hits = insecureInCommand("curl -k http://a.example http://b.example http://c.example");

    expect(insecureSummary(hits)).toBe("http://a.example (no https); http://b.example (no https) (+2 more)");
  });
});

describe("Asking before addresses without https", () => {
  const ctx = { cwd: "/p", permissions: "yolo" as const };

  it("asks for a web tool's address in every mode, even when its host is allowed", () => {
    const g = guardAccess("WebFetch", { url: "http://example.com/docs", prompt: "read it" }, "allow", ctx);

    expect(g).toEqual({ verdict: "ask", insecure: "http://example.com/docs (no https)" });

    // Copilot's url requests.
    expect(guardAccess("webfetch", { kind: "url", url: "http://example.com" }, "allow", ctx).verdict).toBe("ask");
    expect(guardAccess("WebFetch", { url: "https://example.com" }, "allow", ctx)).toEqual({ verdict: "allow" });
    expect(guardAccess("WebFetch", { url: "http://localhost:3000" }, "allow", ctx)).toEqual({ verdict: "allow" });

    // A search is text, not an address.
    expect(guardAccess("WebSearch", { query: "http://example.com status" }, "allow", ctx)).toEqual({
      verdict: "allow",
    });
  });

  it("asks for shell commands, MCP arguments and Copilot's listed addresses", () => {
    expect(guardAccess("Bash", { command: "curl http://example.com" }, "allow", ctx).insecure).toBe(
      "http://example.com (no https)",
    );

    expect(guardAccess("mcp__web__fetch", { target: "http://example.com/x" }, "allow", ctx).verdict).toBe("ask");

    expect(
      insecureIn("shell", { fullCommandText: "node fetch.js", possibleUrls: [{ url: "http://api.example.com" }] }, {}),
    ).toEqual([{ address: "http://api.example.com", why: "plain" }]);
  });

  it("never loosens a deny, and leaves file tools alone", () => {
    expect(guardAccess("WebFetch", { url: "http://example.com" }, "deny", ctx).verdict).toBe("deny");
    expect(insecureIn("Write", { file_path: "/p/a.md", content: "http://example.com" }, {})).toEqual([]);
    expect(insecureIn("Read", { file_path: "http://example.com" }, {})).toEqual([]);
  });

  it("warns in the approval box", () => {
    const lines = warningLines({
      id:       "p",
      toolName: "WebFetch",
      input:    { url: "http://example.com" },
      insecure: "http://example.com (no https)",
    }).map((l) => l.text);

    expect(lines).toEqual([
      "⚠ not a secure site: http://example.com (no https). The agent is trying to visit or download from it",
    ]);
  });

  it("a headless run refuses it and says why", () => {
    const said = headlessDenial({ toolName: "WebFetch", insecure: "http://example.com (no https)" }, "a");

    expect(said.text).toBe(
      "✋ denied WebFetch: not a secure site (http://example.com (no https)); this needs approval in the TUI",
    );

    expect(said.event).toMatchObject({ reason: "address without https", insecure: "http://example.com (no https)" });
  });
});

describe("Approving an address without https", () => {
  /** An own-model agent in yolo whose first `times` turns run `command` in bash. */
  async function agentRunning(command: string, more: { role?: "helper"; times?: number } = {}) {
    let turn = 0;

    env = tempEnv();
    mkdirSync(join(env.project, ".multifox"), { recursive: true });
    mkdirSync(env.home, { recursive: true });

    server = await fakeOpenAI(() =>
      ++turn <= (more.times ?? 1) ? { toolCalls: [{ name: "bash", args: { command } }] } : { text: "done" },
    );

    const { config, paths } = loadConfig(env.project, { permissions: "yolo" });

    manager = new AgentManager(config, paths, env.project, { persist: false });
    fakeProvider(manager.paths, server.url, { defaultModel: "m" });

    const parent = more.role ? await manager.spawn({ provider: "fake", name: "lead" }) : undefined;

    return manager.spawn({
      provider: "fake",
      name:     "a",
      ...(parent ? { role: "helper", parentId: parent.id } : {}),
    });
  }

  /**
   * Counts as a fetch from a plain address, but nothing goes out: the shell exits before it, and the
   * program is missing anyway. The early exit matters: Windows PowerShell can take many seconds to
   * report a missing program.
   */
  const fetch = "exit 0 ; ./missing/curl http://example.com";

  it("asks in yolo with no always, every time", async () => {
    const a = await agentRunning(fetch, { times: 2 });
    const asked: PendingPermission[] = [];

    manager!.on("permission", (p: PendingPermission) => {
      asked.push(p);
      manager!.resolvePermission(p.agentId, "always");
    });

    a.send("fetch it twice");
    await a.waitForIdle();
    expect(asked).toHaveLength(2);
    expect(asked[0]!.scope).toBeUndefined();
    expect(asked[0]!.insecure).toBe("http://example.com (no https)");
  });

  it("asks a helper's call too, so it reaches NEEDS YOU", async () => {
    const h = await agentRunning(fetch, { role: "helper" });
    const asked: PendingPermission[] = [];

    manager!.on("permission", (p: PendingPermission) => {
      asked.push(p);
      manager!.resolvePermission(p.agentId, "no");
    });

    h.send("fetch it");
    await h.waitForIdle();
    expect(asked.map((p) => p.agentId)).toEqual([h.id]);
    expect(manager!.snapshots().find((s) => s.id === h.id)?.pendingPermission).toBeUndefined();
  });

  it("runs https and local addresses without asking in yolo", async () => {
    const a = await agentRunning("exit 0 ; ./missing/curl https://example.com ; ./missing/curl http://localhost:3000");
    const asked: PendingPermission[] = [];

    manager!.on("permission", (p: PendingPermission) => asked.push(p));
    a.send("check");
    await a.waitForIdle();
    expect(asked).toEqual([]);
  });
});
