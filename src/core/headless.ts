import { deleteSummary, type DeleteList } from "./delete-list";
import { cleanLabel } from "./sanitize";

/** A tool call that needed approval in a headless run (`multifox run`), where nobody can give it. */
export interface HeadlessRequest {
  toolName: string;
  outside?: string;
  deletes?: DeleteList;
  install?: string;
  insecure?: string;
}

/**
 * How a headless run reports a tool call it denied: the JSON event (`--json`) and the line for
 * stderr. A delete outside the working folders says how much it would have removed; an install
 * says what it would have installed; an address without https says which.
 */
export function headlessDenial(
  req: HeadlessRequest,
  agent: string | undefined,
): { event: Record<string, unknown>; text: string } {
  const tool = cleanLabel(req.toolName);

  return {
    event: {
      type: "permission_denied",
      agent,
      tool: req.toolName,
      ...(req.outside === undefined ? {} : { outside: req.outside }),
      ...(req.deletes
        ? { reason: "delete outside the working folders", deletes: req.deletes.total, atLeast: req.deletes.atLeast }
        : req.install !== undefined
          ? { reason: "install or download", install: req.install }
          : req.insecure !== undefined
            ? { reason: "address without https", insecure: req.insecure }
            : {}),
    },
    text: req.deletes
      ? `✋ denied ${tool}: a delete outside the working folders (${deleteSummary(req.deletes)}) needs approval in the TUI`
      : req.install !== undefined
        ? `✋ denied ${tool}: installs and downloads (${cleanLabel(req.install)}) need approval in the TUI`
        : req.insecure !== undefined
          ? `✋ denied ${tool}: not a secure site (${cleanLabel(req.insecure)}); this needs approval in the TUI`
          : req.outside === undefined
            ? `✋ denied ${tool} (use --yolo or --auto-edits)`
            : `✋ denied ${tool}: ${cleanLabel(req.outside)} is outside the working folders (add it with --add-dir or multifox workspace add)`,
  };
}
