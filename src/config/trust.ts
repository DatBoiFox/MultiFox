import { createHash } from "node:crypto";
import { readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import type { MultiFoxPaths } from "./paths";
import { readJson, readText, writeJson, existsSync } from "../registry/fs-utils";

/**
 * Project trust. A cloned repository's .multifox/ can declare things that run code or send
 * secrets (MCP commands, provider endpoints with ${env:KEY}, a custom shell, yolo permissions).
 * Those project-scope settings are ignored until the user trusts the project. Trust is pinned to
 * a hash of the files, so any change to them requires trusting again.
 */

function sensitiveFiles(paths: MultiFoxPaths): string[] {
  const files = [paths.project.config, paths.project.providers, paths.project.mcp];

  if (existsSync(paths.project.agents)) {
    for (const f of readdirSync(paths.project.agents).sort()) {
      if (/\.(md|ya?ml)$/.test(f)) {
        files.push(join(paths.project.agents, f));
      }
    }
  }

  if (existsSync(paths.project.tools)) {
    for (const f of readdirSync(paths.project.tools).sort()) {
      if (/\.(ya?ml|mjs|cjs|js|mts|ts)$/.test(f)) {
        files.push(join(paths.project.tools, f));
      }
    }
  }

  if (existsSync(paths.project.modes)) {
    for (const f of readdirSync(paths.project.modes).sort()) {
      if (/\.md$/.test(f)) {
        files.push(join(paths.project.modes, f));
      }
    }
  }

  if (existsSync(paths.project.workflows)) {
    for (const f of readdirSync(paths.project.workflows).sort()) {
      if (/.ya?ml$/.test(f)) {
        files.push(join(paths.project.workflows, f));
      }
    }
  }

  return files;
}

export function projectConfigHash(paths: MultiFoxPaths): string {
  const h = createHash("sha256");

  for (const f of sensitiveFiles(paths)) {
    h.update(f.slice(paths.project.root.length));
    h.update("\0");
    h.update(readText(f) ?? "");
    h.update("\0");
  }

  return h.digest("hex");
}

function trustFile(paths: MultiFoxPaths): string {
  return join(paths.global.root, "trusted.json");
}

function key(paths: MultiFoxPaths): string {
  const k = resolve(paths.projectRoot);

  return process.platform === "win32" ? k.toLowerCase() : k;
}

/** True when there is nothing to trust (no project dir) or the current files were trusted. */
export function isTrusted(paths: MultiFoxPaths): boolean {
  if (!existsSync(paths.project.root)) {
    return true;
  }

  if (sensitiveFiles(paths).every((f) => !existsSync(f))) {
    return true;
  }

  const trusted = readJson<Record<string, string>>(trustFile(paths)) ?? {};

  return trusted[key(paths)] === projectConfigHash(paths);
}

export function trustProject(paths: MultiFoxPaths): void {
  const file    = trustFile(paths);
  const trusted = readJson<Record<string, string>>(file) ?? {};

  trusted[key(paths)] = projectConfigHash(paths);
  writeJson(file, trusted);
  paths.trusted = true;
}

export function untrustProject(paths: MultiFoxPaths): void {
  const file    = trustFile(paths);
  const trusted = readJson<Record<string, string>>(file) ?? {};

  delete trusted[key(paths)];
  writeJson(file, trusted);
  paths.trusted = false;
}

/**
 * Run a write the user asked MultiFox to make (e.g. /mcp add). If the project was trusted
 * before, keep it trusted afterwards; edits made outside MultiFox still revoke trust.
 */
export function preservingTrust<T>(paths: MultiFoxPaths, write: () => T): T {
  const wasTrusted = isTrusted(paths);
  const out        = write();

  if (wasTrusted) {
    trustProject(paths);
  }

  return out;
}

/** Cached on the paths object by loadConfig; computed on demand otherwise. */
export function projectTrusted(paths: MultiFoxPaths): boolean {
  return paths.trusted ?? isTrusted(paths);
}
