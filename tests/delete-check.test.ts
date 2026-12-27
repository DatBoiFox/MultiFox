import { describe, it, expect, afterEach } from "vitest";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempEnv } from "./helpers";
import { deleteReachesOutside, findDeletes } from "../src/core/delete-check";
import { guardAccess } from "../src/providers/access";
import { approvalScope } from "../src/core/approval-scope";

let env: ReturnType<typeof tempEnv> | undefined;

afterEach(() => {
  env?.cleanup();
  env = undefined;
});

/** A project with `src` and `build`, an added sibling `api`, a sibling `other` that was not added. */
function layout() {
  env = tempEnv();

  const root  = join(env.project, "..");
  const api   = join(root, "api");
  const other = join(root, "other");

  for (const d of [
    join(env.project, ".multifox"),
    join(env.project, "src"),
    join(env.project, "build"),
    api,
    other,
    env.home,
  ]) {
    mkdirSync(d, { recursive: true });
  }

  writeFileSync(join(other, "keep.txt"), "x");

  return { project: env.project, api, other, home: env.home };
}

/** A link to a folder: a junction on Windows (no admin rights needed), a symlink elsewhere. */
function linkDir(target: string, path: string): void {
  symlinkSync(target, path, process.platform === "win32" ? "junction" : "dir");
}

const verbsOf   = (c: string) => findDeletes(c).map((d) => d.verb);
const targetsOf = (c: string) => findDeletes(c).flatMap((d) => d.targets);

describe("Finding deletes in a command line", () => {
  it("knows the POSIX, cmd and PowerShell delete commands", () => {
    for (const [cmd, verb] of [
      ["rm -rf build", "rm"],
      ["sudo rm -f a.txt", "rm"],
      ["/bin/rm a", "/bin/rm"],
      ["\\rm a", "\\rm"],
      ["rmdir build", "rmdir"],
      ["unlink a.txt", "unlink"],
      ["shred -u secret.txt", "shred"],
      ["del /s /q build", "del"],
      ["erase a.txt", "erase"],
      ["rd /s /q build", "rd"],
      ["Remove-Item -Recurse -Force build", "Remove-Item"],
      ["ri build -r", "ri"],
      ["timeout 10 rm a", "rm"],
      ["FOO=1 rm a", "rm"],
    ] as const) {
      expect(verbsOf(cmd), cmd).toEqual([verb]);
    }
  });

  it("reads the targets and skips flags, switches and redirections", () => {
    expect(targetsOf("rm -rf build dist 2>/dev/null")).toEqual(["build", "dist"]);
    expect(targetsOf("rm -- -weird-name")).toEqual(["-weird-name"]);
    expect(targetsOf('rm "my file.txt" other.txt')).toEqual(["my file.txt", "other.txt"]);
    expect(targetsOf("del /s /q build\\out")).toEqual(["build\\out"]);
    expect(targetsOf("Remove-Item -Path build -Recurse -ErrorAction SilentlyContinue")).toEqual(["build"]);
    expect(targetsOf("Remove-Item -LiteralPath 'a [1].txt'")).toEqual(["a [1].txt"]);
    expect(targetsOf("Remove-Item a, b -Force")).toEqual(["a", "b"]);
    expect(targetsOf("rm -rf build > log.txt 2>&1")).toEqual(["build"]);
  });

  it("tells recursive deletes apart", () => {
    expect(findDeletes("rm -rf build")[0]!.recursive).toBe(true);
    expect(findDeletes("rm -f a.txt")[0]!.recursive).toBe(false);
    expect(findDeletes("Remove-Item build -Force")[0]!.recursive).toBe(false);
    expect(findDeletes("Remove-Item build -Recurse")[0]!.recursive).toBe(true);
    expect(findDeletes("rd /s build")[0]!.recursive).toBe(true);
  });

  it("finds deletes in every part of a line", () => {
    expect(verbsOf("npm run build && rm -rf dist; echo done")).toEqual(["rm"]);
    expect(verbsOf("make clean || del /q out")).toEqual(["del"]);
    expect(verbsOf("echo ok\nrm a")).toEqual(["rm"]);
  });

  it("knows find, xargs and git", () => {
    expect(findDeletes("find build -name '*.o' -delete")).toEqual([
      { verb: "find", targets: ["build"], recursive: true },
    ]);

    expect(findDeletes("find . -type f -exec rm {} \\;")[0]!.targets).toEqual(["."]);

    expect(findDeletes("find src -name '*.tmp' -print0 | xargs -0 rm -f")).toEqual([
      { verb: "xargs rm", targets: ["src"], recursive: true },
    ]);

    expect(findDeletes("cat list.txt | xargs rm")[0]!.opaque).toBeDefined();
    expect(findDeletes("git clean -fdx")[0]).toMatchObject({ verb: "git clean", targets: ["."] });
    expect(findDeletes("git clean -fd -e keep -- build")[0]!.targets).toEqual(["build"]);
    expect(findDeletes("git -C ../other clean -fdx")[0]).toMatchObject({ cwd: "../other", targets: ["."] });
    expect(findDeletes("git rm -r --cached src/old")[0]!.targets).toEqual(["src/old"]);
    expect(findDeletes("git status")).toEqual([]);
    expect(findDeletes("find . -name '*.ts'")).toEqual([]);
  });

  it("follows PowerShell pipelines to the folders they list", () => {
    expect(findDeletes("Get-ChildItem build -Filter *.log | Remove-Item")[0]!.targets).toEqual(["build"]);

    expect(
      findDeletes("Get-ChildItem -Path build -Recurse | ForEach-Object { Remove-Item $_.FullName -Force }")[0]!.targets,
    ).toEqual(["build"]);

    expect(findDeletes("gci | ? { $_.Length -gt 0 } | ri")[0]!.targets).toEqual(["."]);
    expect(findDeletes("$files | Remove-Item")[0]!.opaque).toBeDefined();
  });

  it("reads inline code and nested shells", () => {
    expect(findDeletes(`python -c "import shutil; shutil.rmtree('build')"`)[0]).toMatchObject({
      targets:   ["build"],
      recursive: true,
    });

    expect(findDeletes(`python3.12 -c "import os; os.remove('a.txt')"`)[0]!.targets).toEqual(["a.txt"]);
    expect(findDeletes(`node -e "require('fs').rmSync('dist', { recursive: true })"`)[0]!.targets).toEqual(["dist"]);
    expect(findDeletes(`node -e "fs.rmSync(process.argv[1])"`)[0]!.opaque).toBeDefined();
    expect(findDeletes(`python -c "print('hi')"`)).toEqual([]);
    expect(findDeletes(`bash -c "rm -rf build"`)[0]!.targets).toEqual(["build"]);
    expect(findDeletes(`powershell -Command "Remove-Item -Recurse build"`)[0]!.targets).toEqual(["build"]);
    expect(findDeletes(`cmd /c "rd /s /q build"`)[0]!.targets).toEqual(["build"]);
    expect(findDeletes("[System.IO.File]::Delete('a.txt')")[0]!.targets).toEqual(["a.txt"]);
    expect(findDeletes("[IO.Directory]::Delete($dir, $true)")[0]!.opaque).toBeDefined();
  });

  it("marks paths only known at run time as opaque", () => {
    for (const c of ["rm -rf $BUILD_DIR", 'rm -rf "$X/out"', "rm -rf `cat dirs`", "rm -rf $(pwd)/x", "del %OUT%"]) {
      expect(findDeletes(c)[0]?.opaque, c).toBeDefined();
    }

    expect(findDeletes("rm -rf 'literal$name'")[0]!.opaque).toBeUndefined();
  });

  it("remembers a cd before the delete", () => {
    expect(findDeletes("cd build && rm -rf *")[0]).toMatchObject({ cwd: "build", targets: ["*"] });
    expect(findDeletes("Set-Location ..\\other; Remove-Item x")[0]).toMatchObject({ cwd: "..\\other" });
  });

  it("finds nothing in ordinary commands", () => {
    for (const c of [
      "npm test",
      "git commit -m 'rm old stuff'",
      "echo rm -rf",
      "grep -r rm src",
      "ls -la",
      "cat rm.txt",
    ]) {
      expect(findDeletes(c), c).toEqual([]);
    }
  });
});

describe("Deletes that reach outside the working folders", () => {
  it("leaves deletes inside the project and inside added folders alone", () => {
    const l = layout();
    const w = { cwd: l.project, extra: [l.api] };

    for (const c of [
      "rm -rf build",
      "rm -rf build/*",
      "Remove-Item -Recurse -Force build",
      "find build -delete",
      "git clean -fdx",
      `rm -rf ${join(l.api, "dist")}`,
      "rm -rf ../api/dist",
      "cd build && rm -rf *",
      "find src -name '*.tmp' | xargs rm",
      "Get-ChildItem build | Remove-Item -Recurse",
    ]) {
      expect(deleteReachesOutside(c, w), c).toBeUndefined();
    }
  });

  it("catches deletes outside, through a cd, or with unknown paths", () => {
    const l = layout();
    const w = { cwd: l.project, extra: [l.api] };

    for (const c of [
      `rm -rf ${l.other}`,
      "rm -rf ../other",
      "cd ../other && rm -rf *",
      "git -C ../other clean -fdx",
      "rm -rf $TARGET",
      "cat list | xargs rm",
      `python -c "import shutil; shutil.rmtree('${l.other.replace(/\\/g, "/")}')"`,
    ]) {
      expect(deleteReachesOutside(c, w), c).toBeDefined();
    }
  });

  it("follows links out of the project", () => {
    const l = layout();
    const w = { cwd: l.project, extra: [l.api] };

    linkDir(l.other, join(l.project, "out-link"));

    // The contents behind the link are outside.
    expect(deleteReachesOutside("rm -rf out-link/", w)).toBeDefined();
    expect(deleteReachesOutside("rm -rf out-link/*", w)).toBeDefined();
    expect(deleteReachesOutside("find out-link/ -delete", w)).toBeDefined();
    expect(deleteReachesOutside("Remove-Item -Recurse out-link", w)).toBeDefined();
    expect(deleteReachesOutside("cd out-link && rm -rf *", w)).toBeDefined();

    // A link into an added folder stays inside.
    linkDir(l.api, join(l.project, "api-link"));
    expect(deleteReachesOutside("rm -rf api-link/*", w)).toBeUndefined();
  });

  it.runIf(process.platform !== "win32")("treats removing the link itself as inside", () => {
    const l = layout();

    linkDir(l.other, join(l.project, "out-link"));
    expect(deleteReachesOutside("rm out-link", { cwd: l.project })).toBeUndefined();
  });

  it("asks in yolo through guardAccess, without an always", () => {
    const l = layout();

    const ctx = {
      cwd:            l.project,
      permissions:    "yolo" as const,
      protectedRoots: { projectRoot: l.project, globalRoot: l.home, cwd: l.project, home: l.home, extra: [l.api] },
    };

    linkDir(l.other, join(l.project, "out-link"));

    for (const [tool, input] of [
      ["Bash", { command: "rm -rf out-link/*" }],
      ["bash", { command: "cd ../other && rm -rf *" }],
      ["shell", { fullCommandText: "rm -rf $DIR" }],
      ["Bash", { command: "git -C ../other clean -fdx" }],
    ] as Array<[string, unknown]>) {
      const g = guardAccess(tool, input, "allow", ctx);

      expect(g.verdict, JSON.stringify(input)).toBe("ask");
      expect(g.outside, JSON.stringify(input)).toBeDefined();
    }

    // Inside stays as the permission mode says.
    expect(guardAccess("Bash", { command: "rm -rf build" }, "allow", ctx).verdict).toBe("allow");
    expect(guardAccess("Bash", { command: "rm -rf ../api/dist" }, "allow", ctx).verdict).toBe("allow");
  });

  it("a folder that is no longer added is outside again", () => {
    const l = layout();

    expect(deleteReachesOutside("rm -rf ../api/dist", { cwd: l.project, extra: [l.api] })).toBeUndefined();
    expect(deleteReachesOutside("rm -rf ../api/dist", { cwd: l.project, extra: [] })).toBeDefined();
  });

  it("an always-scope is never offered for a delete that reaches outside", () => {
    const l = layout();

    // approvalScope itself refuses shell syntax; the manager also drops the scope for `outside`.
    expect(approvalScope("bash", { command: "cd ../other && rm -rf *" }, l.project)).toBeUndefined();
  });
});
