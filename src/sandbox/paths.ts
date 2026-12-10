import { posix, win32 } from "node:path";

/**
 * Host ↔ guest path mapping for the sandbox. The guest is always Linux.
 *
 * - Windows: `D:\Projects\X` → `/d/Projects/X` (drive letter lower-cased, `\` → `/`, everything else
 *   kept as is). Guest paths are case-sensitive.
 * - macOS and Linux: the host path appears at the same absolute path.
 */

export type HostPlatform = NodeJS.Platform;

/** The guest path of a host path, or undefined when it cannot be mounted (UNC, relative). */
export function toGuest(hostPath: string, platform: HostPlatform = process.platform): string | undefined {
  if (platform === "win32") {
    const p = win32.normalize(hostPath);
    const m = /^([A-Za-z]):(?:\\(.*))?$/.exec(p);

    if (!m) {
      return undefined;
    }

    const rest = (m[2] ?? "").replace(/\\+$/, "").split("\\").filter(Boolean);

    return ["", m[1]!.toLowerCase(), ...rest].join("/") || "/";
  }

  if (!posix.isAbsolute(hostPath)) {
    return undefined;
  }

  const p = posix.normalize(hostPath);

  return p.length > 1 ? p.replace(/\/+$/, "") : p;
}

/** The host path of a guest path, or undefined when it does not map to the host (e.g. `/tmp` on Windows). */
export function toHost(guestPath: string, platform: HostPlatform = process.platform): string | undefined {
  if (!posix.isAbsolute(guestPath)) {
    return undefined;
  }

  const p = posix.normalize(guestPath);

  if (platform === "win32") {
    const m = /^\/([a-z])(?:\/(.*))?$/.exec(p);

    if (!m) {
      return undefined;
    }

    const rest = (m[2] ?? "").replace(/\/+$/, "");

    return `${m[1]!.toUpperCase()}:\\${rest.split("/").filter(Boolean).join("\\")}`;
  }

  return p.length > 1 ? p.replace(/\/+$/, "") : p;
}

/** Whether two host paths name the same folder: no case on Windows and macOS (APFS default). */
export function sameHostPath(a: string, b: string, platform: HostPlatform = process.platform): boolean {
  const lib = platform === "win32" ? win32 : posix;

  const norm = (p: string) => {
    const n = lib.normalize(p).replace(/[\\/]+$/, "");

    return platform === "win32" || platform === "darwin" ? n.toLowerCase() : n;
  };

  return norm(a) === norm(b);
}
