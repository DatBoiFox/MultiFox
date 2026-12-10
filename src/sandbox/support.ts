import { accessSync, constants, existsSync, readFileSync } from "node:fs";
import { arch, cpus, release } from "node:os";
import type { SetupStep, SupportResult } from "./backend";

/**
 * Can the sandbox run on this machine? The OS part is checked here without sbx; the rest comes from
 * `sbx diagnose` (see interpretDiagnose). Both are pure, so tests feed them fixed inputs.
 */

/** The oldest sbx MultiFox was checked with. */
export const MIN_SBX_VERSION = "0.56.0";

export interface HostInfo {
  platform: NodeJS.Platform;

  /** CPU architecture of the machine (not of the Node binary, which may be emulated). */
  arch: string;

  /** `os.release()`: the Windows build (`10.0.22631`) or the Darwin/Linux kernel version. */
  release: string;

  /** Linux: whether /dev/kvm exists and this user may use it. */
  kvm?: "ok" | "missing" | "denied";

  /** Linux: /etc/os-release ID and VERSION_ID. */
  distro?: { id: string; version: string };
}

export function hostInfo(): HostInfo {
  const info: HostInfo = { platform: process.platform, arch: machineArch(), release: release() };

  if (process.platform === "linux") {
    info.kvm    = kvmState();
    info.distro = linuxDistro();
  }

  return info;
}

function machineArch(): string {
  // x64 Node on Windows arm64 and on Apple silicon (Rosetta) reports x64; the machine is what counts.
  if (process.platform === "win32") {
    const w = (process.env.PROCESSOR_ARCHITEW6432 ?? process.env.PROCESSOR_ARCHITECTURE ?? "").toLowerCase();

    return w === "arm64" ? "arm64" : w === "amd64" || w === "x86_64" ? "x64" : arch();
  }

  if (process.platform === "darwin" && /apple/i.test(cpus()[0]?.model ?? "")) {
    return "arm64";
  }

  return arch();
}

function kvmState(): HostInfo["kvm"] {
  if (!existsSync("/dev/kvm")) {
    return "missing";
  }

  try {
    accessSync("/dev/kvm", constants.R_OK | constants.W_OK);

    return "ok";
  } catch {
    return "denied";
  }
}

function linuxDistro(): HostInfo["distro"] {
  try {
    const text = readFileSync("/etc/os-release", "utf8");
    const get  = (k: string) => new RegExp(`^${k}="?([^"\\n]*)"?`, "m").exec(text)?.[1] ?? "";

    return { id: get("ID"), version: get("VERSION_ID") };
  } catch {
    return undefined;
  }
}

/** The commands to install or update sbx on this OS. */
export function installCommand(platform: NodeJS.Platform, update = false): SetupStep {
  if (platform === "win32") {
    return {
      label:   update ? "Update sbx" : "Install sbx (Docker Sandboxes)",
      command: update ? "winget upgrade Docker.sbx" : "winget install -h Docker.sbx",
    };
  }

  if (platform === "darwin") {
    return {
      label:   update ? "Update sbx" : "Install sbx (Docker Sandboxes)",
      command: update ? "brew upgrade docker/tap/sbx" : "brew trust docker/tap && brew install docker/tap/sbx",
    };
  }

  return {
    label: update
      ? "Update sbx"
      : "Install sbx (Docker Sandboxes) from Docker's apt repository (see docs.docker.com/ai/sandboxes)",
    command: update ? "sudo apt install --only-upgrade docker-sbx" : "sudo apt install docker-sbx",
    admin:   true,
  };
}

const HYPERVISOR_STEP: SetupStep = {
  label:   "Turn on the Windows Hypervisor Platform feature (PowerShell as administrator, then restart)",
  command: "Enable-WindowsOptionalFeature -Online -FeatureName HypervisorPlatform -All",
  admin:   true,
};

const KVM_GROUP_STEP: SetupStep = {
  label:   "Let your user use KVM (then log out and back in)",
  command: "sudo usermod -aG kvm $USER",
  admin:   true,
};

/** The OS part of the check: a reason when sbx cannot run here at all, plus OS-level setup steps. */
export function platformCheck(h: HostInfo): { reason?: string; steps: SetupStep[]; warnings: string[] } {
  const steps: SetupStep[] = [];
  const warnings: string[] = [];

  if (h.platform === "win32") {
    const build = Number(h.release.split(".")[2] ?? 0);

    if (build && build < 22000) {
      return { reason: "Windows 10 is not supported (sbx needs Windows 11)", steps, warnings };
    }

    if (h.arch !== "x64") {
      return { reason: `Windows on ${h.arch} is not supported (sbx needs x64)`, steps, warnings };
    }

    return { steps, warnings };
  }

  if (h.platform === "darwin") {
    if (h.arch !== "arm64") {
      return { reason: "Intel Macs are not supported (sbx needs Apple silicon)", steps, warnings };
    }

    // Darwin 23 = macOS 14.
    if (Number(h.release.split(".")[0]) < 23) {
      return { reason: "macOS 13 and older are not supported (sbx needs macOS 14 or later)", steps, warnings };
    }

    return { steps, warnings };
  }

  if (h.platform === "linux") {
    if (h.arch !== "x64" && h.arch !== "arm64") {
      return { reason: `Linux on ${h.arch} is not supported (sbx needs x64 or arm64)`, steps, warnings };
    }

    if (h.kvm === "missing") {
      return {
        reason:
          "KVM is not available (/dev/kvm is missing): turn on virtualization in the firmware, or nested virtualization when Linux runs in a VM",
        steps,
        warnings,
      };
    }

    if (h.kvm === "denied") {
      steps.push(KVM_GROUP_STEP);
    }

    const ubuntu = h.distro?.id === "ubuntu" && Number(h.distro.version) >= 24.04;

    if (!ubuntu) {
      warnings.push(
        `sbx is only tested on Ubuntu 24.04 and later${h.distro?.id ? ` (this is ${h.distro.id} ${h.distro.version})` : ""}; it may still work`,
      );
    }

    return { steps, warnings };
  }

  return { reason: `${h.platform} is not supported by sbx`, steps, warnings };
}

/** One check of `sbx diagnose --json`. */
export interface DiagnoseCheck {
  id: string;
  name?: string;
  status: string;
  message?: string;
  detail?: string;
  hint?: string;
}

export interface SbxSettings {
  sshAgentForwarding?: boolean;
  browser?: boolean;
}

/** Compare dotted versions (`v` prefix allowed). */
export function versionAtLeast(version: string, min: string): boolean {
  const parse = (v: string) =>
    v
      .replace(/^v/, "")
      .split(/[.+-]/)
      .slice(0, 3)
      .map((x) => Number(x) || 0);

  const a = parse(version);
  const b = parse(min);

  for (let i = 0; i < 3; i++) {
    if (a[i]! !== b[i]!) {
      return a[i]! > b[i]!;
    }
  }

  return true;
}

/**
 * Turn what sbx reports into a support result. `version` is undefined when sbx is not installed
 * (then `checks` is ignored).
 */
export function interpretDiagnose(
  h: HostInfo,
  version: string | undefined,
  checks: DiagnoseCheck[],
  settings: SbxSettings = {},
): SupportResult {
  const os = platformCheck(h);

  if (os.reason) {
    return { state: "unsupported", backend: "sbx", reason: os.reason, steps: [], warnings: [] };
  }

  const steps    = [...os.steps];
  const warnings = [...os.warnings];

  if (!version) {
    steps.push(installCommand(h.platform));

    if (h.platform === "win32") {
      steps.push(HYPERVISOR_STEP);
    }

    steps.push({ label: "Sign in to Docker", command: "sbx login" });
    steps.push({ label: "Set the default network policy", command: "sbx policy init balanced" });

    return { state: "setup", backend: "sbx", steps, warnings };
  }

  if (!versionAtLeast(version, MIN_SBX_VERSION)) {
    steps.push({
      ...installCommand(h.platform, true),
      label: `Update sbx (${version} is older than ${MIN_SBX_VERSION})`,
    });
  }

  for (const c of checks) {
    if (c.status !== "fail" && c.status !== "error") {
      continue;
    }

    if (c.id === "virtualization") {
      steps.push(
        h.platform === "win32"
          ? HYPERVISOR_STEP
          : h.platform === "linux"
            ? KVM_GROUP_STEP
            : { label: `Virtualization: ${c.message ?? "not available"}` },
      );
    } else if (c.id === "authentication") {
      steps.push({ label: "Sign in to Docker", command: "sbx login" });
    } else if (c.id === "global-network-policy") {
      steps.push({ label: "Set the default network policy", command: "sbx policy init balanced" });
    } else {
      steps.push({
        label: `${c.name ?? c.id}: ${c.message ?? "failed"}${c.hint ? ` (${c.hint})` : ""}`,
      });
    }
  }

  if (settings.sshAgentForwarding) {
    warnings.push(
      "sbx forwards your SSH agent into sandboxes, so agents could sign with your SSH keys. Turn it off: sbx settings set ssh.agentForwardingEnabled false",
    );
  }

  if (settings.browser) {
    warnings.push("sbx lets sandboxes open URLs in your browser. Turn it off: sbx settings set browser.enabled false");
  }

  const summary = `sbx ${version.replace(/^v/, "")}, microVM`;

  return steps.length
    ? { state: "setup", backend: "sbx", summary, steps, warnings }
    : { state: "ready", backend: "sbx", summary, steps, warnings };
}

/** The support status as lines of text (for `multifox sandbox status|doctor` and notices). */
export function formatSupport(s: SupportResult): string[] {
  if (s.state === "unsupported") {
    return [`Sandbox is not supported on this system (${s.reason}). MultiFox runs normally, without a sandbox.`];
  }

  const lines =
    s.state === "ready"
      ? [`Sandbox available (${s.summary ?? s.backend})`]
      : [
          "Sandbox can run here, but needs setup:",
          ...s.steps.map(
            (st, i) =>
              `  ${i + 1}. ${st.label}${st.admin ? " [admin]" : ""}${st.command ? `\n       ${st.command}` : ""}`,
          ),
        ];

  return [...lines, ...s.warnings.map((w) => `  ⚠ ${w}`)];
}

/** One-line reason for notices: why the sandbox is not used. */
export function supportReason(s: SupportResult): string {
  return s.state === "unsupported"
    ? (s.reason ?? "not supported here")
    : `needs setup: ${s.steps.map((st) => st.command ?? st.label).join("; ")}`;
}
