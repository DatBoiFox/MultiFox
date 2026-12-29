import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Box, Text, useApp, useInput, useWindowSize, type Key } from "ink";
import type { AgentManager } from "../core/agent-manager";
import {
  GROUP_MODES,
  type CommandContext,
  type GroupBy,
  type PickerSpec,
  type Suggestion,
  type FormSpec,
  type UiController,
  type DisplaySettings,
  type View,
  type WizardSpec,
} from "../commands/types";
import { runCommand, completeCommand, completeArgs } from "../commands";
import { completeMention } from "../commands/mentions";
import { fuzzyFilter } from "../commands/fuzzy";
import { Banner, bannerHeight } from "./Banner";
import { TabBar } from "./TabBar";
import { BUSY_STATES } from "./shared";
import { AgentRail, RAIL_WIDTH, railRows, moveRailCursor, archivedIds, type AgentRow } from "./AgentRail";
import { SessionView, toLines, transcriptRows, wrap } from "./SessionView";
import { Switcher, switcherMatches, previewWidth } from "./Switcher";
import { Picker } from "./Picker";
import { Form, formRows } from "./Form";
import { StatusBoard, orderAgents } from "./StatusBoard";
import { HomeView, TasksView, HelpView, TextView, helpLines, helpRows } from "./Panels";
import { KeysView, keyLines, keyRows } from "./KeysView";
import { WelcomeView } from "./WelcomeView";
import { markWelcomeSeen } from "./welcome-state";
import type { KeyPlace } from "../commands/keys";
import { ContextView, contextLines, contextRows } from "./ContextView";
import {
  CAP_FILTERS,
  CapabilitiesView,
  capabilityDetailLines,
  capabilityItems,
  capabilityPageRows,
  capabilityRows,
  deleteConfirmLines,
  detailButtonRows,
  detailKeys,
} from "./CapabilitiesView";
import { ManagerView, managerRows } from "./Manager";
import { WorkspacesView } from "./Workspaces";
import { confirmDelete, confirmRemove, notifyResult, workspaceEditor } from "../commands/workspace";
import { mask } from "../config/secrets";
import { DenView, denRows } from "./DenView";
import { PromptLine, editLine, emptyLine, type LineState, type PromptSuggestion } from "./PromptLine";
import { theme, contextChip } from "./theme";
import { cleanLabel, sanitizeTerminal } from "../core/sanitize";
import { topicOffer } from "../commands/handoff";
import type { AgentRuntime } from "../core/agent-runtime";
import { cannotTurnOff, flaggedReport, needsCheck, type CapabilityEntry } from "../registry/capabilities";
import { isFlagged } from "../registry/security-scan";
import type { OffWhere, VerdictLevel } from "../registry/decisions";
import { SECURITY_FLAGS, SECURITY_SETTINGS, valueLabel, weakened, weakens, type SecurityKey } from "../config/security";
import { confirmWizard } from "../commands/wizards";
import type { IconMode } from "./icons";
import { Clickable, useWheel, type Press } from "./Clickable";
import { resolveProviderRef, signsIn } from "../registry/providers";
import { authStatuses } from "../auth";
import { chooseMode, nextMode } from "../commands/modes";
import { loadRailState, saveRailState } from "./rail-state";
import { pausedAgentPrompt, rebuildNowPrompt, sandboxFailurePrompt } from "../commands/sandbox";
import { SandboxBadge, SandboxView } from "./SandboxPanel";
import { copyToClipboard } from "./clipboard";
import { setConfigValue } from "../config/loader";

/** Ctrl+O cycles the thinking display. */
const NEXT_THINKING = { collapsed: "expanded", expanded: "hidden", hidden: "collapsed" } as const;

export interface AppProps {
  manager: AgentManager;
  version: string;
  iconMode: IconMode;
  reload: () => void;

  /** Poll provider logins and show a banner when one is about to expire. */
  watchAuth?: boolean;

  /** Open the welcome page (the first start). */
  welcome?: boolean;
  onExit: () => void;
}

interface Notice {
  text: string;
  level: "info" | "ok" | "warn" | "error";
}

interface WizardState {
  spec: WizardSpec;
  index: number;
  answers: Record<string, string>;
}

// Unset fields read as "not pressed".
const NO_KEY = {} as Key;

/** How long an approval request is on screen before a key or click can answer it. */
const APPROVAL_GUARD_MS = 400;

/** A request shown long enough to be read: keys typed into the prompt as it appears do not answer it. */
function approvalReady(pending: { since?: number }): boolean {
  return Date.now() - (pending.since ?? 0) >= APPROVAL_GUARD_MS;
}

/** Picker entries that match the query, best first. */
const pickerMatches = (items: Suggestion[], query: string): Suggestion[] =>
  fuzzyFilter(items, query, (x) => [
    [x.value, 2],
    [x.label ?? "", 1],
    [x.detail ?? "", 0.3],
    [x.group ?? "", 0.3],
  ]);

/** Where the highlighted entry is once `items` replace the picker's list, so Enter still picks it. */
function keepSelected(p: { spec: PickerSpec; query: LineState; selected: number }, items: Suggestion[]): number {
  // While searching, the first row means "the best match", which may be a new entry.
  if (p.query.value && p.selected === 0) {
    return 0;
  }

  const was = pickerMatches(p.spec.items, p.query.value)[p.selected];
  const now = pickerMatches(items, p.query.value);
  const at  = now.findIndex((x) => x.value === was?.value && x.group === was.group);

  return Math.max(0, at >= 0 ? at : now.findIndex((x) => x.value === was?.value));
}

export function App({ manager, version, iconMode, reload, onExit, watchAuth, welcome }: AppProps) {
  const { exit }                  = useApp();
  const { columns, rows }         = useWindowSize();
  const [, setTick]               = useState(0);
  const [frame, setFrame]         = useState(0);
  const [view, setViewState]      = useState<View>({ kind: welcome ? "welcome" : "home" });
  const [line, setLine]           = useState<LineState>(emptyLine);
  const [notice, setNotice]       = useState<Notice>();
  const activeRef                 = useRef<AgentRuntime | undefined>(undefined);
  const [authAlert, setAuthAlert] = useState<{ provider: string; text: string }>();
  const [scroll, setScroll]       = useState(0);
  const [selected, setSelected]   = useState(0);

  const [display, setDisplayState] = useState<DisplaySettings>(
    () => manager.config.display ?? { thinking: "collapsed", progress: true },
  );

  const [wizard, setWizard] = useState<WizardState>();
  const wizardRef           = useRef<WizardState>(undefined);

  wizardRef.current = wizard;

  // Agent rail: undefined follows the terminal width; Ctrl+B sets it explicitly.
  const [saved]                         = useState(() => loadRailState(manager.paths.project.state));
  const [railPref, setRailPref]         = useState<boolean | undefined>(saved.shown);
  const [railFocus, setRailFocus]       = useState(false);
  const [railCursor, setRailCursor]     = useState<string>();
  const [folds, setFolds]               = useState<Record<string, boolean>>({});
  const [groupBy, setGroupBy]           = useState<GroupBy>(saved.groupBy);
  const [showArchived, setShowArchived] = useState(saved.showArchived);

  // Ctrl+K switcher: its own query, so a half-typed message survives it.
  const [switcher, setSwitcher] = useState<{ query: LineState; selected: number }>();

  // Form over the window (/new): values, the fields the user changed, focus and the text cursor.
  const [form, setForm] = useState<{
    spec: FormSpec;
    values: Record<string, string>;
    touched: Set<string>;
    focus: number;
    cursor: number;
    more: boolean;
    error?: string;
    busy?: boolean;
  }>();

  // Picker opened by a command run without its argument (/model, /open, …).
  const [picker, setPicker] = useState<{ spec: PickerSpec; query: LineState; selected: number; loading?: boolean }>();
  const pickerRef           = useRef(picker);

  pickerRef.current = picker;

  // Highlighted completion; only counts while the line is the one it was chosen for.
  const [sug, setSug] = useState<{ line: string; index: number }>();
  const history       = useRef<string[]>([]);
  const historyIdx    = useRef(-1);
  const lastCtrlC     = useRef(0);
  const prevView      = useRef<View>({ kind: "home" });

  /** The row that was selected in prevView, restored when a detail page closes. */
  const prevSelected = useRef(0);
  const selectedRef  = useRef(0);

  selectedRef.current = selected;

  // The welcome page opens by itself once.
  useEffect(() => {
    if (welcome) {
      markWelcomeSeen(manager.paths.global.root);
    }
  }, [manager, welcome]);

  // Re-render on manager changes (throttled in the manager) and animate while agents work.
  useEffect(() => {
    const onChange = () => setTick((t) => t + 1);
    const onNotify = (m: string) => setNotice({ text: m, level: "info" });

    // Flagged items: the full findings go into the open transcript at once.
    const onFlagged = (entries: CapabilityEntry[]) => {
      activeRef.current?.system(flaggedReport(entries, manager.blocks(entries[0]!)));
      setTick((t) => t + 1);
    };

    manager.on("change", onChange);
    manager.on("notify", onNotify);
    manager.on("flagged", onFlagged);

    const timer = setInterval(() => {
      if (manager.list().some((a) => BUSY_STATES.has(a.state))) {
        setFrame((f) => f + 1);
      }
    }, 250);

    return () => {
      manager.off("change", onChange);
      manager.off("notify", onNotify);
      manager.off("flagged", onFlagged);
      clearInterval(timer);
    };
  }, [manager]);

  // The Den checks providers when it opens and then every few minutes while it stays open.
  useEffect(() => {
    if (view.kind !== "den") {
      return;
    }

    void manager.usage.refresh();

    const tick = setInterval(() => setTick((t) => t + 1), 15_000);

    const poll = manager.config.den.autoRefresh
      ? setInterval(() => void manager.usage.refresh(undefined, true), 5 * 60_000)
      : undefined;

    return () => {
      clearInterval(tick);
      clearInterval(poll);
    };
  }, [view.kind, manager]);

  // Expiring or expired logins get a banner with a Re-login button.
  useEffect(() => {
    if (!watchAuth) {
      return;
    }

    let alive = true;

    const check = async () => {
      const rows = await authStatuses(manager.auth).catch(() => []);

      if (!alive) {
        return;
      }

      const bad = rows.find((r) => r.status.state === "expiring" || r.status.state === "expired");

      setAuthAlert(
        bad
          ? {
              provider: bad.provider.id,
              text:     `${bad.provider.title}: ${bad.status.state === "expired" ? "login expired" : bad.status.detail}`,
            }
          : undefined,
      );
    };

    void check();

    const t = setInterval(() => void check(), 30_000);

    return () => {
      alive = false;
      clearInterval(t);
    };
  }, [manager, watchAuth]);

  // Rail settings survive restarts.
  useEffect(() => {
    saveRailState(manager.paths.project.state, { groupBy, showArchived, shown: railPref });
  }, [manager, groupBy, showArchived, railPref]);

  useEffect(() => {
    if (!notice) {
      return;
    }

    const t = setTimeout(() => setNotice(undefined), 6000);

    return () => clearTimeout(t);
  }, [notice]);

  const agents = manager.list();

  useEffect(() => {
    // Leave the window of an agent that was killed.
    if ((view.kind === "session" || view.kind === "context") && !manager.get(view.agentId)) {
      setViewState({ kind: "home" });
    }

    // Output that arrives while a window is on screen has been seen.
    const shown = view.kind === "session" ? manager.get(view.agentId) : undefined;

    if (shown?.unread) {
      shown.unread = 0;
    }
  });

  const setView = useCallback((v: View) => {
    setViewState((cur) => {
      if (cur.kind !== "text" && cur.kind !== "help" && cur.kind !== "context" && cur.kind !== "keys") {
        prevView.current     = cur;
        prevSelected.current = selectedRef.current;
      }

      return v;
    });

    setScroll(0);
    setSelected(0);
    setSwitcher(undefined);
    setPicker(undefined);
  }, []);

  const notify = useCallback((text: string, level: Notice["level"] = "info") => setNotice({ text, level }), []);

  // Agents that finished and went quiet move into the archived section.
  useEffect(() => {
    const t = setInterval(() => {
      const names = manager.archiveIdle(viewRef.current.kind === "session" ? viewRef.current.agentId : undefined);

      if (names.length) {
        notify(`Archived ${names.join(", ")} (idle)`);
      }
    }, 30_000);

    return () => clearInterval(t);
  }, [manager, notify]);

  const ui: UiController = useMemo(
    () => ({
      openWindow: (id) => {
        const a = manager.get(id);

        if (a) {
          a.unread = 0;
        }

        // Opening an archived agent (or a helper in an archived team) brings it back.
        for (let x = a, hops = 0; x && hops < 50; x = x.parentId ? manager.get(x.parentId) : undefined, hops++) {
          if (x.archived) {
            x.organize({ archived: false });
          }
        }

        setView({ kind: "session", agentId: id });
      },
      closeWindow: (id) => {
        setViewState((v) => (v.kind === "session" && v.agentId === id ? { kind: "home" } : v));
      },
      setView,
      activeAgentId: () =>
        viewRef.current.kind === "session" || viewRef.current.kind === "context" ? viewRef.current.agentId : undefined,
      notify,
      startWizard: (spec) => {
        wizardRef.current?.spec.onCancel?.();
        wizardRef.current = { spec, index: 0, answers: {} };
        setWizard(wizardRef.current);
        setLine(emptyLine);
      },
      form: (spec) => {
        setSwitcher(undefined);
        setPicker(undefined);
        setRailFocus(false);
        setLine(emptyLine);

        // The focus starts on the name, so it can be typed over at once.
        const rows = formRows(spec, false);

        const focus = Math.max(
          0,
          rows.findIndex((r) => r.kind === "field" && r.field.key === "name"),
        );

        const key = rows[focus]?.kind === "field" ? rows[focus].field.key : "";

        setForm({
          spec,
          values:  { ...spec.values },
          touched: new Set(),
          focus,
          cursor: (spec.values[key] ?? "").length,
          more:   false,
        });
      },
      pick: (spec) => {
        setSwitcher(undefined);
        setRailFocus(false);

        const opened = {
          spec,
          query: emptyLine,
          selected: Math.max(
            0,
            spec.items.findIndex((i) => i.value === spec.current),
          ),
          loading: Boolean(spec.reload),
        };

        // The ref too, since a reload can fail before the next render.
        pickerRef.current = opened;
        setPicker(opened);

        // Entries that need the network arrive after the picker is on screen.
        void spec.reload?.().then(
          (items) =>
            setPicker((p) =>
              p?.spec.onSelect === spec.onSelect
                ? { ...p, spec: { ...p.spec, items }, selected: keepSelected(p, items), loading: false }
                : p,
            ),
          (e: Error) => {
            // Closed in the meantime: nobody is waiting for the list any more.
            if (pickerRef.current?.spec.onSelect !== spec.onSelect) {
              return;
            }

            setPicker((p) => (p?.spec.onSelect === spec.onSelect ? { ...p, loading: false } : p));
            notify(e.message, "warn");
          },
        );
      },
      groupBy: (mode) => setGroupBy(mode),
      setDisplay: (patch) => {
        setDisplayState((d) => {
          const next = { ...d, ...patch };

          manager.config.display = next;

          return next;
        });

        for (const [k, v] of Object.entries(patch)) {
          setConfigValue(manager.paths, `display.${k}`, v, "global");
        }
      },
      exit: () => quit(),
    }),

    // Built once per manager on purpose: the callbacks go through refs and state setters.
    [manager],
  );

  const viewRef = useRef(view);

  viewRef.current = view;

  // Sandbox mode: a sandbox that does not start asks what to do (retry, host, stop).
  useEffect(() => {
    manager.sandbox.onStartFailure = (reason, allowHost) =>
      new Promise((answer) => ui.startWizard(sandboxFailurePrompt(reason, allowHost, answer)));

    return () => {
      manager.sandbox.onStartFailure = undefined;
    };
  }, [manager, ui]);

  const ctx: CommandContext = useMemo(() => ({ manager, ui, reload }), [manager, ui, reload]);

  // Sandbox mode: notice a sandbox stopped or removed from outside (sbx stop, a crash) every ~10 s,
  // and offer a rebuild when the workspaces change while it runs.
  const sandboxOn = manager.sandbox.enabled;

  useEffect(() => {
    if (!sandboxOn) {
      return;
    }

    const t = setInterval(() => void manager.pollSandbox().catch(() => undefined), 10_000);

    return () => clearInterval(t);
  }, [manager, sandboxOn]);

  useEffect(() => {
    const onStale = () => ui.startWizard(rebuildNowPrompt(ctx));

    manager.sandbox.on("stale", onStale);

    return () => {
      manager.sandbox.off("stale", onStale);
    };
  }, [manager, ui, ctx]);

  const quit = () => {
    onExit();
    exit();
  };

  const activeAgent = view.kind === "session" || view.kind === "context" ? manager.get(view.agentId) : undefined;

  activeRef.current = activeAgent;

  // Items the security scan blocked stay in a banner until they are reviewed. An untrusted
  // project's items are never loaded: they wait in /capabilities until the project is trusted.
  const flagged     = manager.capabilities.blocking();
  const flagBlocks  = flagged.filter((e) => manager.blocks(e)).length;
  const showFlagged = () => setView({ kind: "capabilities", filter: "flagged" });

  // Protections turned off (global config or a one-run flag): a muted chip in the footer.
  const securityOff = weakened(manager.security);

  const openSecurity = () => {
    setSelected(0);
    setView({ kind: "capabilities", filter: "all", settings: true });
  };

  // ── Wizard helpers ──────────────────────────────────────────────────
  const wizardStep = (w: WizardState) => {
    let i = w.index;

    while (i < w.spec.steps.length && w.spec.steps[i]!.when && !w.spec.steps[i]!.when!(w.answers)) {
      i++;
    }

    return i;
  };

  const currentWizard = wizard ? { ...wizard, index: wizardStep(wizard) } : undefined;
  const wStep         = currentWizard ? currentWizard.spec.steps[currentWizard.index] : undefined;

  const wDefault =
    wStep && currentWizard
      ? typeof wStep.default === "function"
        ? wStep.default(currentWizard.answers)
        : wStep.default
      : undefined;

  const wOptions =
    wStep && currentWizard
      ? typeof wStep.options === "function"
        ? wStep.options(currentWizard.answers)
        : (wStep.options ?? [])
      : [];

  const submitWizard = async (value: string) => {
    if (!currentWizard || !wStep) {
      return;
    }

    const v = value.trim() || wDefault || "";

    if (!v && !wStep.optional) {
      return notify(`${wStep.prompt} is required`, "warn");
    }

    const err = wStep.validate?.(v, currentWizard.answers);

    if (err) {
      return notify(err, "warn");
    }

    const answers = { ...currentWizard.answers, [wStep.key]: v };
    const next    = { spec: currentWizard.spec, index: currentWizard.index + 1, answers };

    if (wizardStep(next) >= next.spec.steps.length) {
      setWizard(undefined);

      try {
        const msg = await next.spec.onDone(answers);

        if (msg) {
          notify(msg, "ok");
        }
      } catch (e) {
        notify((e as Error).message, "error");
      }
    } else {
      setWizard(next);
    }
  };

  // ── Submit ──────────────────────────────────────────────────────────
  const submit = async (raw: string) => {
    const text = raw.trim();

    setLine(emptyLine);

    if (wizard) {
      return submitWizard(raw);
    }

    if (!text) {
      return;
    }

    history.current.unshift(text);
    historyIdx.current = -1;

    try {
      if (text.startsWith("/")) {
        await runCommand(text, ctx);

        return;
      }

      let target = activeAgent;

      if (!target) {
        // Talking from home/other views: reuse the first agent, or start the default one.
        const first = liveOrder()[0];

        target = first ? manager.get(first.id) : undefined;

        if (!target) {
          target = await manager.spawn({});
        }

        ui.openWindow(target.id);
      }

      const sendNow = (a: AgentRuntime) => {
        a.send(text);
        setScroll(0);
      };

      // Waiting for a stopped sandbox: start it again without asking. The message waits in the
      // agent's queue and goes out when it resumes. A failed start asks how to go on (onStartFailure).
      if (target.paused) {
        const t = target;

        if (!manager.sandbox.enabled) {
          return ui.startWizard(pausedAgentPrompt(ctx, t, () => sendNow(t)));
        }

        sendNow(t);
        notify(`Starting the sandbox for ${t.name}…`);
        notify(await manager.startSandbox());

        return;
      }

      const offer = topicOffer(manager, target, text, sendNow);

      if (offer) {
        ui.startWizard(offer);
      } else {
        sendNow(target);
      }
    } catch (e) {
      notify((e as Error).message, "error");
    }
  };

  // ── Keyboard ────────────────────────────────────────────────────────
  const listView =
    view.kind === "status" ||
    view.kind === "manage" ||
    view.kind === "tasks" ||
    view.kind === "den" ||
    view.kind === "help" ||
    view.kind === "welcome" ||
    view.kind === "keys" ||
    view.kind === "workspaces" ||
    view.kind === "sandbox" ||
    view.kind === "context" ||
    view.kind === "capabilities" ||
    view.kind === "text";

  // /capabilities: the list on screen, and the entry whose details are open (gone once deleted).
  const capEntries = view.kind === "capabilities" ? manager.capabilities.entries() : [];
  const capBlocks  = (e: CapabilityEntry) => manager.blocks(e);

  const capItems =
    view.kind === "capabilities" ? capabilityItems(capabilityRows(capEntries, view.filter, capBlocks)) : [];

  const capPanel = view.kind === "capabilities" && Boolean(view.settings);

  const capDetail =
    view.kind === "capabilities" && view.detail ? capEntries.find((e) => e.id === view.detail) : undefined;

  const capConfirm = view.kind === "capabilities" ? view.confirm : undefined;

  /** Pages read from the top, where the arrows scroll instead of selecting a row. */
  const textPage =
    view.kind === "text" ||
    view.kind === "context" ||
    view.kind === "keys" ||
    view.kind === "help" ||
    Boolean(capDetail || capConfirm);

  // The rail is where agents are picked: it opens by itself once there are agents; Ctrl+B gives it the keys or hides it.
  const railFits  = columns - RAIL_WIDTH >= 60;
  const railShown = railFits && (railPref ?? agents.length > 0);
  const railKeys  = railShown && railFocus;
  const activeId  = view.kind === "session" || view.kind === "context" ? view.agentId : undefined;

  // Built even while the rail is hidden: its numbering drives Alt+1..9.
  const rRows     = railRows(manager.snapshots(), { activeId, folds, groupBy, showArchived });
  const agentRows = rRows.filter((r): r is AgentRow => r.kind === "agent");

  const cursorRow =
    agentRows.find((r) => r.key === railCursor) ?? agentRows.find((r) => r.agent.id === activeId) ?? agentRows[0];

  // Opening an agent hands the keys back to the prompt, ready to message it.
  const openFromRail = (r: AgentRow) => {
    setRailCursor(r.key);
    setRailFocus(false);
    ui.openWindow(r.agent.id);
  };

  const foldRail = (r: AgentRow, open = r.fold !== "open") => {
    if (r.fold) {
      setFolds((f) => ({ ...f, [r.agent.id]: open }));
    }
  };

  const cycleGroup = () => {
    const next = GROUP_MODES[(GROUP_MODES.indexOf(groupBy) + 1) % GROUP_MODES.length]!;

    setGroupBy(next);
    notify(`Agents grouped by ${next}`);
  };

  const pinRail = (r: AgentRow) => {
    const a = manager.get(r.agent.id);

    if (!a) {
      return;
    }

    a.organize({ pinned: !a.pinned });
    notify(a.pinned ? `Pinned ${a.name}` : `Unpinned ${a.name}`);
  };

  const archiveRail = (r: AgentRow) => {
    const a = manager.get(r.agent.id);

    if (!a) {
      return;
    }

    a.organize({ archived: !r.archived });

    notify(
      r.archived
        ? `Restored ${a.name}`
        : `Archived ${a.name}${manager.list().some((x) => x.parentId === a.id) ? " and its helpers" : ""}`,
    );
  };

  // Ctrl+G: the next agent under "needs you", after the one on screen.
  const jumpToNeedy = () => {
    const ids = agentRows.filter((r) => r.reason).map((r) => r.agent.id);

    if (!ids.length) {
      return notify("No agent needs you right now");
    }

    ui.openWindow(ids[(ids.indexOf(activeId ?? "") + 1) % ids.length]!);
  };

  const sMatches  = switcher ? switcherMatches(manager.snapshots(), switcher.query.value, activeId) : [];
  const sSelected = Math.min(switcher?.selected ?? 0, Math.max(0, sMatches.length - 1));

  const inputActive =
    Boolean(wizard) || Boolean(switcher) || Boolean(picker) || (!listView && !railKeys) || line.value.length > 0;

  const statusOrder = orderAgents(manager.snapshots());
  const mRows       = view.kind === "manage" ? managerRows(view.what, manager.paths, iconMode) : [];
  const dRows       = view.kind === "den" ? denRows(manager) : [];
  const wsRows      = view.kind === "workspaces" ? manager.workspaces : [];

  /** Rows in the list view on screen. */
  const listCount = () =>
    view.kind === "status"
      ? statusOrder.length
      : view.kind === "den"
        ? dRows.length
        : view.kind === "workspaces"
          ? wsRows.length
          : view.kind === "capabilities"
            ? capPanel
              ? SECURITY_SETTINGS.length
              : capItems.length
            : mRows.length;

  const runCmd = (cmd: string) => void runCommand(cmd, ctx).catch((e) => notify((e as Error).message, "error"));

  // Agents in tree order, without archived ones.
  const liveOrder = () => {
    const snaps    = manager.snapshots();
    const archived = archivedIds(snaps);

    return orderAgents(snaps).filter((a) => !archived.has(a.id));
  };

  /** Shift+Tab / the chip: the next mode for the agent on screen (none → plan → build → … → off). */
  const cycleMode = () => {
    if (activeAgent) {
      chooseMode(ctx, nextMode(manager.paths, activeAgent.mode?.name)).catch((e) =>
        notify((e as Error).message, "error"),
      );
    }
  };

  const cycle = (dir: 1 | -1) => {
    const order: View[] = [
      { kind: "home" },
      ...liveOrder().map((a) => ({ kind: "session" as const, agentId: a.id })),
      { kind: "status" },
      { kind: "tasks" },
      { kind: "den" },
    ];

    const idx = order.findIndex(
      (v) => v.kind === view.kind && (v.kind !== "session" || (view.kind === "session" && v.agentId === view.agentId)),
    );

    const next = order[(idx + dir + order.length) % order.length]!;

    if (next.kind === "session") {
      ui.openWindow(next.agentId);
    } else {
      setView(next);
    }
  };

  const fill = (text: string, cursor = text.length) => setLine({ value: text, cursor });

  // Completion list: command names, then the argument being typed, or an @file mention.
  const suggestions: PromptSuggestion[] = (() => {
    if (wizard || switcher || picker) {
      return [];
    }

    const v = line.value;

    if (!v.includes(" ") && v.startsWith("/")) {
      return completeCommand(v).map((c) => ({ label: c.usage, detail: c.description, fill: `/${c.name} ` }));
    }

    if (v.startsWith("/")) {
      const head = v.slice(0, v.length - /\S*$/.exec(v)![0].length);

      return completeArgs(v, ctx).map((s) => ({
        label:  s.label ?? s.value,
        detail: [s.group, s.detail].filter(Boolean).join(" · "),
        fill:   `${head}${s.value} `,
      }));
    }

    const m = completeMention(v, line.cursor, manager.cwd);

    if (!m) {
      return [];
    }

    const partial = v.slice(m.start, line.cursor);

    const items = fuzzyFilter(m.items, partial.slice(partial.lastIndexOf("/") + 1).replace(/^@/, ""), (x) => [
      [x.label ?? x.value, 1],
    ]).slice(0, 8);

    return items.map((s) => {
      const token = s.value + (s.value.endsWith("/") ? "" : " ");

      return {
        label:  s.label ?? s.value,
        detail: s.detail,
        fill:   v.slice(0, m.start) + token + v.slice(line.cursor),
        cursor: m.start + token.length,
      };
    });
  })();

  const sugChosen = sug?.line === line.value;
  const sugIndex  = sug && sugChosen ? Math.max(0, Math.min(sug.index, suggestions.length - 1)) : 0;
  const topSug    = suggestions[sugIndex];

  const ghost =
    topSug &&
    line.cursor === line.value.length &&
    topSug.fill.length > line.value.length &&
    topSug.fill.toLowerCase().startsWith(line.value.toLowerCase())
      ? topSug.fill.slice(line.value.length)
      : undefined;

  const accept = (s: PromptSuggestion) => fill(s.fill, s.cursor);

  // Picker: filtered list and selection
  const pMatches  = picker ? pickerMatches(picker.spec.items, picker.query.value) : [];
  const pSelected = Math.min(picker?.selected ?? 0, Math.max(0, pMatches.length - 1));

  const choose = (i: number) => {
    const item = pMatches[i];

    if (!picker || !item) {
      return;
    }

    setPicker(undefined);

    // A handler that throws at once is reported like one that rejects, never a crash of the TUI.
    void Promise.resolve()
      .then(() => picker.spec.onSelect(item))
      .catch((e) => notify((e as Error).message, "error"));
  };

  // ── Form (/new) ─────────────────────────────────────────────────────
  const fRows = form ? formRows(form.spec, form.more) : [];

  /** Focus a row; a text field gets its cursor at the end. */
  const focusForm = (i: number) =>
    setForm((f) => {
      if (!f) {
        return f;
      }

      const rows = formRows(f.spec, f.more);
      const at   = Math.max(0, Math.min(rows.length - 1, i));
      const row  = rows[at];

      return {
        ...f,
        focus:  at,
        cursor: row?.kind === "field" ? (f.values[row.field.key] ?? "").length : 0,
      };
    });

  /** Set a field as the user did: it counts as touched, and the form may adjust others (provider → model). */
  const setFormValue = (key: string, value: string, cursor = value.length) =>
    setForm((f) => {
      if (!f) {
        return f;
      }

      const touched = new Set(f.touched).add(key);
      const raw     = { ...f.values, [key]: value };

      return {
        ...f,
        touched,
        cursor,
        error:  undefined,
        values: f.spec.onChange ? f.spec.onChange(key, raw, touched) : raw,
      };
    });

  const pressFormButton = (index: number) => {
    if (!form || form.busy) {
      return;
    }

    const problem = form.spec.validate?.(form.values);

    if (problem) {
      return setForm({ ...form, error: problem });
    }

    setForm({ ...form, busy: true, error: undefined });

    Promise.resolve(form.spec.buttons[index]!.run(form.values)).then(
      (msg) => {
        setForm(undefined);

        if (msg) {
          notify(msg, "ok");
        }
      },
      (e: Error) => setForm((f) => f && { ...f, busy: false, error: e.message }),
    );
  };

  /** Enter (or a click) on a row: open a list, flip a switch, show more, or press the button. */
  const activateForm = (i: number) => {
    const row = fRows[i];

    if (!form || !row) {
      return;
    }

    if (row.kind === "button") {
      return pressFormButton(row.index);
    }

    if (row.kind === "more") {
      return setForm({ ...form, more: true, focus: i });
    }

    const field = row.field;

    setForm({ ...form, focus: i, cursor: (form.values[field.key] ?? "").length });

    if (field.kind === "toggle") {
      return setFormValue(field.key, form.values[field.key] ? "" : "on");
    }

    if (field.kind === "text") {
      return pressFormButton(0);
    }

    ui.pick({
      title:    field.label,
      items:    field.choices?.(form.values) ?? [],
      current:  form.values[field.key],
      reload:   field.reload && (() => field.reload!(form.values)),
      empty:    "Nothing to choose from: type the value in the field instead",
      onSelect: (item) => setFormValue(field.key, item.value),
    });
  };

  const cancelForm = () => {
    setForm(undefined);
    notify("Cancelled", "warn");
  };

  const formKey = (input: string, key: Key) => {
    if (!form) {
      return;
    }

    const row = fRows[form.focus];

    if (key.escape) {
      return cancelForm();
    }

    if (key.upArrow || key.downArrow || key.tab) {
      const back = key.upArrow || (key.tab && key.shift);

      return focusForm((form.focus + (back ? -1 : 1) + fRows.length) % fRows.length);
    }

    if (row?.kind === "button" && (key.leftArrow || key.rightArrow)) {
      const next = form.focus + (key.leftArrow ? -1 : 1);

      return fRows[next]?.kind === "button" ? focusForm(next) : undefined;
    }

    if (key.return || (input === " " && row?.kind !== "field")) {
      return activateForm(form.focus);
    }

    if (row?.kind !== "field") {
      return;
    }

    if (row.field.kind === "toggle") {
      return input === " " ? activateForm(form.focus) : undefined;
    }

    const value = form.values[row.field.key] ?? "";
    const next  = editLine({ value, cursor: Math.min(form.cursor, value.length) }, input, key);

    if (!next) {
      return;
    }

    if (next.value === value) {
      return setForm({ ...form, cursor: next.cursor });
    }

    setFormValue(row.field.key, next.value, next.cursor);
  };

  /** `?`: the keys of the screen in front, or back from that page. */
  const toggleKeys = () => {
    if (view.kind === "keys") {
      const { back } = view;

      setViewState(back.view);
      setSelected(back.selected);
      setScroll(back.scroll);

      return setRailFocus(back.rail);
    }

    const place: KeyPlace = railKeys
      ? "rail"
      : view.kind === "session"
        ? "agent"
        : view.kind === "manage"
          ? view.what
          : view.kind === "help" || view.kind === "welcome"
            ? "home"
            : view.kind;

    setView({ kind: "keys", place, back: { view, selected, scroll, rail: railKeys } });
    setRailFocus(false);
  };

  // ── /capabilities: the list, the details and their review, the delete page ──
  const rescanCapabilities = () => {
    if (!manager.capabilityScans) {
      return notify("The security scan is off in this session", "warn");
    }

    notify("Scanning tools, skills, plugins, MCP servers and packages…");

    void manager.scanCapabilities(true).then(
      () => {
        const n = manager.capabilities.blocking().length;

        notify(
          n ? `Scan done: ${n === 1 ? "1 item" : `${n} items`} blocked` : "Scan done: nothing blocked",
          n ? "warn" : "ok",
        );
      },
      (e: Error) => notify(e.message, "error"),
    );
  };

  /**
   * The Security panel: set one setting (a click on a value, ←/→ or Enter). Turning a protection
   * down asks first and says what is lost; it is saved in the global config.
   */
  const chooseSecurity = (k: SecurityKey, value: string | boolean) => {
    const cur = manager.security[k];

    if (cur === value) {
      return;
    }

    const def  = SECURITY_SETTINGS.find((s) => s.key === k)!;
    const runs = manager.securityFlags.filter((f) => SECURITY_FLAGS[f] === k);

    const save = () => {
      setConfigValue(manager.paths, `security.${k}`, value, "global");

      // At once on screen; the reload reads the file again (and scans again).
      if (!runs.length) {
        manager.config = { ...manager.config, security: { ...manager.security, [k]: value } };
      }

      reload();
      setTick((t) => t + 1);

      return `Saved security.${k}: ${valueLabel(value)} in ~/.multifox/config.yaml${runs.length ? ` (this run keeps ${runs.join(" ")})` : ""}`;
    };

    if (weakens(k, cur, value)) {
      return ui.startWizard(
        confirmWizard("Security", `${def.lose[String(value)]} Set ${def.label} to ${valueLabel(value)}?`, save, "Kept"),
      );
    }

    try {
      notify(save(), "ok");
    } catch (e) {
      notify((e as Error).message, "error");
    }
  };

  /**
   * The user's verdict on this version of an item (`undefined`: back to the scan's). One that lets a
   * flagged item load, or drops the user's own block, asks first; one that raises protection is
   * saved at once. Only the TUI comes here: agents have no way to change a verdict.
   */
  const chooseVerdict = (e: CapabilityEntry, level: VerdictLevel | undefined) => {
    if (e.verdict?.level === level) {
      return;
    }

    const what = cleanLabel(`${e.owner} ${e.kind} ${e.name}`);

    const lower =
      ((level === "safe" || level === "warn") && e.status === "flagged") ||
      (level === undefined && e.verdict?.level === "block" && !isFlagged(e.findings));

    const save = () => {
      if (!manager.capabilities.setVerdict(e.id, level)) {
        return needsCheck(e) ? "Its package needs a check first (r)" : "It changed or is gone: nothing was saved";
      }

      reload();

      return level === "safe"
        ? `Marked this version of ${what} safe`
        : level === "warn"
          ? `This version of ${what} loads with its warnings`
          : level === "block"
            ? `Blocked ${what}`
            : `${what} follows the scan's verdict again`;
    };

    if (lower) {
      const ask =
        level === undefined
          ? `Go back to the scan's verdict for ${what}? The scan found nothing that blocks it, so it loads again`
          : level === "safe"
            ? `Mark this exact version of ${what} safe? It loads although the scan flagged it; any change to it means a new scan`
            : `Let this exact version of ${what} load with its warnings? Any change to it means a new scan`;

      return ui.startWizard(confirmWizard("Verdict", ask, save, "Kept as it was"));
    }

    notify(save(), level === "block" ? "warn" : "ok");
  };

  /**
   * Turn an item on, or off in this project or everywhere. Turning on an item the scan found
   * something serious in, which would then load, asks first. Agents load the change when they
   * start; calls to an item that is off are refused at once.
   */
  const chooseSwitch = (e: CapabilityEntry, where: OffWhere | "on") => {
    const why = cannotTurnOff(e);

    if (why) {
      return notify(why, "warn");
    }

    // A project's own item is only in this project.
    const to = where === "everywhere" && e.scope === "project" ? "project" : where;

    if ((e.off ?? "on") === to) {
      return;
    }

    const what = cleanLabel(`${e.owner} ${e.kind} ${e.name}`);

    const save = () => {
      if (!manager.capabilities.setOff(e.id, to)) {
        return "It is gone: nothing was changed";
      }

      reload();

      return to === "on"
        ? `Turned ${what} on. Agents load it when they start`
        : `Turned ${what} off ${to === "project" ? "in this project" : "everywhere"}. Agents leave it out when they start, and calls to it are refused now`;
    };

    if (to === "on" && isFlagged(e.findings) && !(e.status === "flagged" && capBlocks(e))) {
      return ui.startWizard(
        confirmWizard(
          "Turn on",
          `Turn ${what} on? The scan found something serious in it, and it would load`,
          save,
          "Kept off",
        ),
      );
    }

    notify(save(), to === "on" ? "ok" : "info");
  };

  const capabilitiesKey = (v: Extract<View, { kind: "capabilities" }>, input: string, key: Key) => {
    const reg = manager.capabilities;

    const list = () => {
      setScroll(0);
      setViewState({ kind: "capabilities", filter: v.filter });
    };

    if (v.settings) {
      const def = SECURITY_SETTINGS[Math.min(selected, SECURITY_SETTINGS.length - 1)]!;
      const at  = def.options.indexOf(manager.security[def.key]);

      const to = key.leftArrow
        ? at - 1
        : key.rightArrow
          ? at + 1
          : key.return
            ? (at + 1) % def.options.length
            : undefined;

      if (to !== undefined) {
        return chooseSecurity(def.key, def.options[Math.max(0, Math.min(def.options.length - 1, to))]!);
      }

      if (input === "p") {
        setSelected(0);

        return list();
      }

      return;
    }

    if (capConfirm) {
      if (input === "y") {
        const plan = capConfirm;

        list();

        return void reg.deleteItem(plan.id, plan).then(
          (msg) => {
            reload();
            notify(msg, "ok");
          },
          (e: Error) => notify(e.message, "error"),
        );
      }

      if (input === "n") {
        setScroll(0);
        notify("Kept", "info");

        return setViewState(capDetail ? { ...v, confirm: undefined } : { kind: "capabilities", filter: v.filter });
      }

      return;
    }

    if (capDetail) {
      const e = capDetail;
      const can = detailKeys(e);
      const verdicts: Record<string, VerdictLevel | undefined> = { s: "safe", w: "warn", a: "warn", b: "block" };

      if (can.has(input) && (input in verdicts || input === "c")) {
        return chooseVerdict(e, verdicts[input]);
      }

      // The switch keys: a reason instead when the item can't be turned off on its own.
      const switches: Record<string, OffWhere | "on"> = { e: "on", t: "project", x: "everywhere" };

      if (input in switches) {
        return chooseSwitch(e, switches[input]!);
      }

      if (input === "d" && can.has("d")) {
        const plan = reg.deletePlan(e.id);

        if ("error" in plan) {
          return notify(plan.error, "error");
        }

        setScroll(0);

        return setViewState({ ...v, confirm: plan });
      }

      if (input === "r") {
        return rescanCapabilities();
      }

      return;
    }

    if (input === "p") {
      setSelected(0);

      return setViewState({ kind: "capabilities", filter: v.filter, settings: true });
    }

    const chip = CAP_FILTERS.find((c) => c.key === input);

    if (chip) {
      setSelected(0);

      return setViewState({ kind: "capabilities", filter: chip.filter });
    }

    if (input === "r") {
      return rescanCapabilities();
    }

    const e = capItems[Math.min(selected, capItems.length - 1)];

    if (key.return && e) {
      setScroll(0);

      return setViewState({ ...v, detail: e.id, confirm: undefined });
    }

    // Space: on, or off in this project; x: off everywhere.
    if (input === " " && e) {
      return chooseSwitch(e, e.off ? "on" : "project");
    }

    if (input === "x" && e) {
      return chooseSwitch(e, "everywhere");
    }
  };

  // Keys and mouse share one handler; `clicked` means a button asked for it, so a half-typed line doesn't swallow it.
  // `from`: which part of the screen a click came from. A click in a view never runs a rail action,
  // even while the rail has the keys.
  const handleKey = (input: string, key: Key, clicked = false, from: "rail" | "view" = "view") => {
    const railHere = railKeys && (!clicked || from === "rail");

    // Global shortcuts
    // Ctrl+C stops the agent on screen and keeps what you typed. A second press always quits,
    // also when the agent doesn't react to the first.
    if (key.ctrl && input === "c") {
      if (Date.now() - lastCtrlC.current < 1500) {
        return quit();
      }

      if (view.kind === "session" && activeAgent?.busy) {
        lastCtrlC.current = Date.now();
        void manager.interrupt(activeAgent.id);

        return notify(
          `Interrupted ${activeAgent.name}. Press Ctrl+C again to quit (all agents will be stopped)`,
          "warn",
        );
      }

      if (line.value) {
        return setLine(emptyLine);
      }

      lastCtrlC.current = Date.now();

      return notify("Press Ctrl+C again to quit (all agents will be stopped)", "warn");
    }

    // The form has the keys while it is open (a list it opened comes first).
    if (form && !picker) {
      return formKey(input, key);
    }

    // Tab completes the highlighted /command suggestion; otherwise it cycles home → agents → views.
    if (key.tab && !key.shift && !clicked && topSug) {
      return accept(topSug);
    }

    // Shift+Tab in an agent window cycles its mode; elsewhere it walks the tabs backwards.
    if (key.tab && key.shift && view.kind === "session" && activeAgent && !wizard && !picker && !switcher) {
      return cycleMode();
    }

    if (key.tab) {
      return cycle(key.shift ? -1 : 1);
    }

    if (key.meta && /^[0-9]$/.test(input)) {
      const n = Number(input);

      if (n === 0) {
        return setView({ kind: "home" });
      }

      const row = agentRows.find((r) => r.n === n);

      if (row) {
        ui.openWindow(row.agent.id);
      }

      return;
    }

    if (key.ctrl && input === "s") {
      return setView({ kind: "status" });
    }

    if (key.ctrl && input === "t") {
      return setView({ kind: "tasks" });
    }

    if (key.ctrl && input === "d") {
      return setView({ kind: "den" });
    }

    if (key.ctrl && input === "o") {
      const next = NEXT_THINKING[display.thinking];

      ui.setDisplay({ thinking: next });

      return notify(`Thinking: ${next} (saved; /thinking for more)`);
    }

    if (key.ctrl && input === "k") {
      if (wizard) {
        return;
      }

      setRailFocus(false);
      setPicker(undefined);

      return setSwitcher((s) => (s ? undefined : { query: emptyLine, selected: 0 }));
    }

    if (key.ctrl && input === "g") {
      return jumpToNeedy();
    }

    if (key.ctrl && input === "b") {
      if (railHere) {
        setRailPref(false);

        return setRailFocus(false);
      }

      if (!railFits) {
        return setView({ kind: "status" });
      }

      setRailPref(true);

      return setRailFocus(true);
    }

    // Not inside a wizard, form or picker: there `submit` would take "/new" as the answer.
    if (key.ctrl && input === "n") {
      if (!wizard && !form && !picker) {
        void submit("/new");
      }

      return;
    }

    // Ctrl+P: the next model in the cycle of recent and starred ones, for the agent on screen.
    if (key.ctrl && input === "p" && !wizard && !picker) {
      if (!activeAgent) {
        return notify("Open an agent window first; Ctrl+P switches its model");
      }

      const next = manager.models.next(`${activeAgent.providerName}/${activeAgent.model}`);

      if (!next) {
        return notify("Nothing to cycle yet: switch with /model and star models there with Ctrl+F");
      }

      manager
        .switchModel(activeAgent, next, { remember: false })
        .then(({ ref, note }) => notify(`${activeAgent.name} → ${ref}${note ? `. ${note}` : ""}`, note ? "warn" : "ok"))
        .catch((e) => notify((e as Error).message, "error"));

      return;
    }

    if (key.ctrl && input === "w") {
      if (view.kind === "session" && !line.value && !switcher) {
        return ui.closeWindow(view.agentId);
      }
    }

    if (key.escape) {
      if (wizard) {
        wizard.spec.onCancel?.();
        setWizard(undefined);

        return notify("Cancelled", "warn");
      }

      if (switcher) {
        return setSwitcher(undefined);
      }

      if (picker) {
        return setPicker(undefined);
      }

      if (line.value) {
        return setLine(emptyLine);
      }

      if (railHere) {
        return setRailFocus(false);
      }

      if (view.kind === "session" && activeAgent?.busy) {
        void manager.interrupt(activeAgent.id);

        return notify(`Interrupted ${activeAgent.name}`, "warn");
      }

      if (view.kind === "keys") {
        return toggleKeys();
      }

      // /capabilities: the delete page goes back to the details, the details to the list.
      if (capPanel) {
        setSelected(0);

        return setViewState({ kind: "capabilities", filter: view.filter });
      }

      if (view.kind === "capabilities" && (capConfirm || capDetail)) {
        setScroll(0);

        if (capConfirm) {
          notify("Kept", "info");
        }

        return setViewState(
          capConfirm && capDetail ? { ...view, confirm: undefined } : { kind: "capabilities", filter: view.filter },
        );
      }

      if (textPage) {
        setSelected(prevSelected.current);

        return setViewState(prevView.current);
      }

      if (view.kind !== "home" && view.kind !== "session") {
        return setView({ kind: "home" });
      }

      return;
    }

    // Scrolling stops at the ends. The transcript counts from the bottom, a text view from the top.
    const page     = Math.max(3, rows - 16);
    const fromTop  = textPage;
    const scrollBy = (lines: number) => setScroll((s) => Math.max(0, Math.min(scrollLimit(), s + lines)));

    if (key.pageUp) {
      return scrollBy(fromTop ? -page : page);
    }

    if (key.pageDown) {
      return scrollBy(fromTop ? page : -page);
    }

    // Home / End on an empty prompt: the start or the end of the transcript or text.
    if ((key.home || key.end) && !line.value && !wizard && !picker && !form && !switcher) {
      const top = fromTop ? 0 : scrollLimit();
      const end = fromTop ? scrollLimit() : 0;

      return setScroll(key.home ? top : end);
    }

    // Switcher: arrows pick, Enter opens, everything else edits the query
    if (switcher) {
      if (key.return) {
        const m = sMatches[sSelected];

        return m ? ui.openWindow(m.agent.id) : undefined;
      }

      if (key.upArrow || key.downArrow) {
        const i = Math.max(0, Math.min(sMatches.length - 1, sSelected + (key.upArrow ? -1 : 1)));

        return setSwitcher({ ...switcher, selected: i });
      }

      const next = editLine(switcher.query, input, key);

      if (next) {
        setSwitcher({ query: next, selected: next.value === switcher.query.value ? sSelected : 0 });
      }

      return;
    }

    // Picker: same keys as the switcher
    if (picker) {
      if (key.return) {
        return choose(pSelected);
      }

      if (key.upArrow || key.downArrow) {
        const i = Math.max(0, Math.min(pMatches.length - 1, pSelected + (key.upArrow ? -1 : 1)));

        return setPicker({ ...picker, selected: i });
      }

      const action = key.ctrl ? picker.spec.actions?.find((a) => a.ctrl === input) : undefined;

      if (action) {
        const item  = pMatches[pSelected];
        const items = item ? action.run(item) : undefined;

        if (items) {
          setPicker({ ...picker, spec: { ...picker.spec, items } });
        }

        return;
      }

      const next = editLine(picker.query, input, key);

      if (next) {
        setPicker({ ...picker, query: next, selected: next.value === picker.query.value ? pSelected : 0 });
      }

      return;
    }

    if (input === "?" && !key.ctrl && !key.meta && (clicked || !line.value) && !wizard) {
      return toggleKeys();
    }

    // Approvals: y / n / a on an empty prompt
    const approvalTarget = railHere
      ? manager.get(cursorRow?.agent.id ?? "")
      : view.kind === "session"
        ? activeAgent
        : view.kind === "status"
          ? manager.get(statusOrder[selected]?.id ?? "")
          : undefined;

    // "a" only when the call has a narrow "always" scope (see core/approval-scope.ts).
    const keysForApproval = approvalTarget?.pendingPermission?.always ? ["y", "n", "a"] : ["y", "n"];

    if ((clicked || !line.value) && !wizard && approvalTarget?.pendingPermission && keysForApproval.includes(input)) {
      const pending = approvalTarget.pendingPermission;

      // A key typed (or a double click) as the request appears is not an answer to it.
      if (approvalReady(pending)) {
        manager.resolvePermission(
          approvalTarget.id,
          input === "y" ? "yes" : input === "a" ? "always" : "no",
          pending.id,
        );
      }

      return;
    }

    const startCommand = (input: string) => {
      const v = input === ":" ? "/" : input.replace(/[\r\n]+$/, "");

      setLine({ value: v, cursor: v.length });
    };

    // Agent rail: navigation while it has the keys (until the user starts typing a /command)
    if (railHere && (clicked || !inputActive)) {
      if (input.startsWith("/") || input === ":") {
        return startCommand(input);
      }

      if (key.upArrow || key.downArrow) {
        return setRailCursor(moveRailCursor(rRows, cursorRow?.key, key.upArrow ? -1 : 1));
      }

      if (!cursorRow) {
        return;
      }

      if (key.return) {
        return openFromRail(cursorRow);
      }

      if (key.leftArrow) {
        return foldRail(cursorRow, false);
      }

      if (key.rightArrow) {
        return foldRail(cursorRow, true);
      }

      if (input === " ") {
        return foldRail(cursorRow);
      }

      if (input === "p") {
        return pinRail(cursorRow);
      }

      if (input === "z") {
        return archiveRail(cursorRow);
      }

      if (input === "g") {
        return cycleGroup();
      }

      if (input === "r") {
        setRailFocus(false);

        return fill(`/rename ${cursorRow.agent.name} `);
      }

      return;
    }

    // List views: navigation and single-key actions (until the user starts typing a /command)
    if (listView && (clicked || !inputActive)) {
      if (input.startsWith("/") || input === ":") {
        return startCommand(input);
      }

      if (view.kind === "welcome") {
        if (input === "3") {
          return runCmd("/help modes");
        }

        if (input === "4") {
          return toggleKeys();
        }

        if (input === "1") {
          return setView({ kind: "den" });
        }

        if (input === "2" || key.return) {
          setView({ kind: "home" });

          return input === "2" ? runCmd("/new") : undefined;
        }

        // Someone who just starts typing a message gets the prompt of the home screen.
        const typed = key.ctrl || key.meta ? undefined : editLine(emptyLine, input, key);

        if (typed?.value.trim()) {
          setView({ kind: "home" });
          setLine(typed);
        }

        return;
      }

      const count = listCount();

      if (key.upArrow) {
        return textPage ? setScroll((s) => Math.max(0, s - 1)) : setSelected((s) => Math.max(0, s - 1));
      }

      if (key.downArrow) {
        return textPage
          ? setScroll((s) => Math.min(scrollLimit(), s + 1))
          : setSelected((s) => Math.min(Math.max(0, count - 1), s + 1));
      }

      if (view.kind === "context") {
        if (input === "a") {
          return setView({ ...view, all: !view.all });
        }

        const cmd = {
          r: `/context ${view.report.agent}${view.all ? " all" : ""}`,
          c: `/compact ${view.report.agent}`,
          h: `/handoff ${view.report.agent}`,
          m: "/model",
          s: "/mcp",
        }[input];

        return cmd ? runCmd(cmd) : undefined;
      }

      if (view.kind === "capabilities") {
        return capabilitiesKey(view, input, key);
      }

      if (view.kind === "status") {
        const a = statusOrder[selected];

        if (!a) {
          return;
        }

        if (key.return) {
          return ui.openWindow(a.id);
        }

        if (input === "x") {
          return void manager.interrupt(a.id);
        }

        if (input === "K") {
          return void manager.kill(a.id).then(() => notify(`Killed ${a.name}`, "warn"));
        }
      }

      if (view.kind === "manage") {
        const r = mRows[selected];

        if (input === "n") {
          return runCmd(`/${view.what} new`);
        }

        if (input === "i" && (view.what === "agents" || view.what === "skills")) {
          return runCmd(`/${view.what} import`);
        }

        if (!r) {
          return;
        }

        if (input === "v") {
          return runCmd(`/${view.what} show ${r.name}`);
        }

        if (input === "d") {
          if (r.scope === "builtin") {
            return notify("Built-in entries cannot be deleted (override them with a file of the same name)", "warn");
          }

          return ui.startWizard(
            confirmDelete(`the ${r.scope} ${view.what.replace(/s$/, "")} ${r.name}`, () =>
              runCmd(`/${view.what} rm ${r.name} --scope ${r.scope}`),
            ),
          );
        }

        if (view.what === "agents" && key.return) {
          return runCmd(`/new ${r.name}`);
        }

        if (view.what === "mcp" && input === "e") {
          return runCmd(`/mcp ${r.cols[0] === "disabled" ? "enable" : "disable"} ${r.name}`);
        }

        if (view.what === "providers" && input === "t") {
          return runCmd(`/den test ${r.name}`);
        }
      }

      if (view.kind === "workspaces") {
        const w = wsRows[selected];

        const act = (fn: () => string) => {
          try {
            notifyResult(ctx, fn());
          } catch (e) {
            notify((e as Error).message, "error");
          }
        };

        if (input === "a") {
          return ui.startWizard(workspaceEditor(ctx));
        }

        if (input === "m") {
          return act(() => {
            const msg = manager.migrateConfigDirs();

            reload();

            return msg;
          });
        }

        if (!w) {
          return;
        }

        if (key.return || input === "e") {
          return ui.startWizard(workspaceEditor(ctx, { existing: w }));
        }

        if (input === "d") {
          return w.source === "file" || w.source === "session"
            ? ui.startWizard(confirmRemove(ctx, w))
            : act(() => manager.removeWorkspace(w.name));
        }

        if (input === " ") {
          return act(() =>
            manager.editWorkspace(w.name, { access: w.access === "read-only" ? "read-write" : "read-only" }),
          );
        }

        if (input === "p") {
          return act(() => manager.editWorkspace(w.name, { primary: !w.primary }));
        }

        return;
      }

      if (view.kind === "sandbox") {
        const sub = { s: "start", x: "stop", r: "restart", b: "rebuild", d: "rm", o: "shell", c: "check" }[input];

        if (sub) {
          return runCmd(`/sandbox ${sub}`);
        }

        if (input === "m") {
          return runCmd(`/sandbox ${manager.sandbox.enabled ? "off" : "on"}`);
        }

        return;
      }

      if (view.kind === "den") {
        const r = dRows[selected];

        // c connects the selected provider (sign-in or new URL/key); n, or c on "+ Connect provider", adds one.
        if (input === "c" && r?.kind === "provider") {
          return runCmd(`/den connect ${r.status.name}`);
        }

        if (input === "c" || input === "n" || (key.return && r?.kind === "connect")) {
          return runCmd("/den add");
        }

        if (input === "r") {
          return void manager.usage.refresh(undefined, true);
        }

        if (r?.kind !== "provider") {
          return;
        }

        const s = r.status;

        if (key.return) {
          return runCmd(`/den show ${s.name}`);
        }

        if (input === "t") {
          return runCmd(`/den test ${s.name}`);
        }

        if (input === "u") {
          return runCmd(`/new ${s.name}`);
        }

        if (input === "s") {
          return runCmd(`/den default ${s.name}`);
        }

        if (input === "o") {
          if (!signsIn(s.type) || !s.signIn || s.signIn.state === "out") {
            return notify(
              signsIn(s.type) ? `Not signed in to ${s.name}` : `${s.name} has no sign-in; d removes it`,
              "warn",
            );
          }

          return runCmd(`/den logout ${s.name}`);
        }

        if (input === "l") {
          if (s.live === "unsupported") {
            return notify(`${s.name} has no live quota probe; its limits come from response headers`, "warn");
          }

          return runCmd(`/den live ${s.name} ${s.live === "on" ? "off" : "on"}`);
        }

        if (input === "d") {
          if (s.scope === "builtin") {
            return notify("Built-in providers cannot be removed (override them with /den add)", "warn");
          }

          return ui.startWizard(
            confirmDelete(`the provider ${s.name} (${s.scope}) and its saved key`, () =>
              runCmd(`/den rm ${s.name} --scope ${s.scope}`),
            ),
          );
        }
      }

      return;
    }

    // Prompt editing: with completions open, the arrows pick one and Enter accepts a picked one
    if (key.return) {
      return sugChosen && topSug ? accept(topSug) : void submit(line.value);
    }

    if (key.upArrow || key.downArrow) {
      if (wizard) {
        return;
      }

      if (suggestions.length) {
        return setSug({
          line:  line.value,
          index: Math.max(0, Math.min(suggestions.length - 1, sugIndex + (key.upArrow ? -1 : 1))),
        });
      }

      const h = history.current;

      if (!h.length) {
        return;
      }

      historyIdx.current = key.upArrow
        ? Math.min(h.length - 1, historyIdx.current + 1)
        : Math.max(-1, historyIdx.current - 1);

      const v = historyIdx.current >= 0 ? h[historyIdx.current]! : "";

      return setLine({ value: v, cursor: v.length });
    }

    const next = editLine(line, input, key);

    if (next) {
      setLine(next);
    }
  };

  useInput((input, key) => handleKey(input, key));

  // ── Mouse ───────────────────────────────────────────────────────────
  const press: Press     = (input, key = {}) => handleKey(input, { ...NO_KEY, ...key }, true);
  const railPress: Press = (input, key = {}) => handleKey(input, { ...NO_KEY, ...key }, true, "rail");
  const selectRow        = (count: number) => (i: number) => setSelected(Math.max(0, Math.min(count - 1, i)));

  useWheel((dir, e) => {
    if (railShown && e.x < RAIL_WIDTH) {
      return;
    } // the rail scrolls itself

    if (picker) {
      return setPicker({
        ...picker,
        selected: Math.max(0, Math.min(pMatches.length - 1, pSelected + (dir === "up" ? -1 : 1))),
      });
    }

    if (switcher) {
      return setSwitcher({
        ...switcher,
        selected: Math.max(0, Math.min(sMatches.length - 1, sSelected + (dir === "up" ? -1 : 1))),
      });
    }

    const step = dir === "up" ? 3 : -3;

    if (view.kind === "session") {
      setScroll((s) => Math.max(0, Math.min(scrollLimit(), s + step)));
    } else if (textPage) {
      setScroll((s) => Math.max(0, Math.min(scrollLimit(), s - step)));
    } else if (
      view.kind === "status" ||
      view.kind === "manage" ||
      view.kind === "den" ||
      view.kind === "workspaces" ||
      view.kind === "capabilities"
    ) {
      const count = listCount();

      setSelected((s) => Math.max(0, Math.min(count - 1, s + (dir === "up" ? -1 : 1))));
    }
  });

  // ── Layout ──────────────────────────────────────────────────────────
  const snapshots = manager.snapshots();
  const compact   = rows < 32;

  // Block characters draw on far more terminals than emoji, so only an explicit ascii choice (--ascii / icons: ascii) gets the plain fox.
  const asciiBanner  = manager.config.icons === "ascii";
  const headerHeight = bannerHeight(compact);

  const footerHeight =
    3 + (notice ? 1 : 0) + (authAlert ? 1 : 0) + (flagged.length ? 1 : 0) + suggestions.length + (wizard ? 3 : 0) + 2;

  const bodyHeight   = Math.max(5, rows - headerHeight - 1 - footerHeight - 1);
  const width        = Math.max(40, columns - 1);
  const contentWidth = width - (railShown ? RAIL_WIDTH : 0);

  const defaultModel =
    manager.config.defaultModel ??
    resolveProviderRef(manager.paths, manager.config.defaultProvider)?.def.defaultModel ??
    "default";

  const modelChip = activeAgent
    ? `${activeAgent.providerName}/${activeAgent.model}`
    : `${manager.config.defaultProvider}/${defaultModel} (default)`;

  const ctxChip = activeAgent ? contextChip(activeAgent.contextTokens, activeAgent.contextWindow?.()) : undefined;

  const modelLabel = activeAgent
    ? `${activeAgent.providerName}:${activeAgent.model} (${activeAgent.name})`
    : `${manager.config.defaultProvider}:${defaultModel} (default)`;

  const nameOf = (id: string) => (id === "user" ? "user" : (manager.get(id)?.name ?? id));

  // In a session the banner sits on top of the transcript, so it scrolls off as output grows
  // (and comes back when scrolling up), handing its rows to the transcript.
  const sessionLines =
    view.kind === "session" && activeAgent
      ? toLines(activeAgent.transcript, contentWidth - 2, { ...display, nameOf })
      : undefined;

  // How far the view on screen can scroll (PgUp, PgDn, the wheel and Home stop there).
  const scrollLimit = (): number => {
    if (view.kind === "session" && sessionLines && activeAgent) {
      return Math.max(
        0,
        sessionLines.length -
          transcriptRows(bodyHeight, activeAgent.snapshot().pendingPermission, contentWidth, activeAgent.cwd),
      );
    }

    if (view.kind === "text") {
      return Math.max(
        0,
        wrap(sanitizeTerminal(view.text, { keepSgr: false }), contentWidth - 2).length - Math.max(3, bodyHeight - 2),
      );
    }

    if (view.kind === "help") {
      return Math.max(0, helpLines(contentWidth - 2).length - helpRows(bodyHeight));
    }

    if (view.kind === "keys") {
      return Math.max(0, keyLines(view.place, contentWidth - 2).length - keyRows(bodyHeight));
    }

    if (view.kind === "context") {
      return Math.max(
        0,
        contextLines(view.report, contentWidth - 2, { all: view.all }).length -
          contextRows(bodyHeight, contentWidth - 2),
      );
    }

    if (capConfirm || capDetail) {
      const lines = capConfirm
        ? deleteConfirmLines(capConfirm, contentWidth - 2)
        : capabilityDetailLines(capDetail!, contentWidth - 2, capBlocks(capDetail!));

      return Math.max(
        0,
        lines.length - capabilityPageRows(bodyHeight, contentWidth - 2, capConfirm ? 1 : detailButtonRows(capDetail!)),
      );
    }

    return 0;
  };

  const bannerScrolled =
    sessionLines && activeAgent
      ? Math.min(
          headerHeight,
          Math.max(
            0,
            sessionLines.length -
              scroll -
              transcriptRows(bodyHeight, activeAgent.snapshot().pendingPermission, contentWidth, activeAgent.cwd),
          ),
        )
      : 0;

  const mainHeight = bodyHeight + bannerScrolled;

  let body: React.ReactNode;

  switch (view.kind) {
    case "home":
      body = <HomeView manager={manager} iconMode={iconMode} fill={fill} press={press} />;
      break;
    case "session":
      body =
        activeAgent && sessionLines ? (
          <SessionView
            agent={activeAgent}
            width={contentWidth}
            height={mainHeight}
            scroll={scroll}
            lines={sessionLines}
            iconMode={iconMode}
            frame={frame}
            onApprove={(answer) => {
              const pending = activeAgent.pendingPermission;

              if (pending && approvalReady(pending)) {
                manager.resolvePermission(activeAgent.id, answer, pending.id);
              }
            }}
          />
        ) : null;

      break;
    case "status":
      body = (
        <StatusBoard
          agents={snapshots}
          selected={selected}
          iconMode={iconMode}
          frame={frame}
          width={contentWidth}
          nameOf={nameOf}
          onSelect={selectRow(statusOrder.length)}
          press={press}
        />
      );

      break;
    case "tasks":
      body = <TasksView manager={manager} width={contentWidth} />;
      break;
    case "den":
      body = (
        <DenView
          rows={dRows}
          selected={selected}
          snapshots={snapshots}
          defaultProvider={manager.config.defaultProvider}
          width={contentWidth}
          ascii={iconMode === "ascii"}
          onSelect={selectRow(dRows.length)}
          onConnect={(preset) => runCmd(`/den add${preset ? ` ${preset}` : ""}`)}
          press={press}
        />
      );

      break;
    case "manage":
      body = (
        <ManagerView
          what={view.what}
          rows={mRows}
          selected={selected}
          paths={manager.paths}
          onSelect={selectRow(mRows.length)}
          press={press}
        />
      );

      break;
    case "workspaces":
      body = (
        <WorkspacesView
          rows={wsRows}
          selected={Math.min(selected, Math.max(0, wsRows.length - 1))}
          problems={manager.workspaceProblems}
          canMigrate={manager.hasConfigDirs}
          file={manager.paths.project.workspaces}
          onSelect={selectRow(wsRows.length)}
          press={press}
        />
      );

      break;
    case "sandbox":
      body = (
        <SandboxView
          manager={manager}
          press={press}
          onCopy={(command) => notify(copyToClipboard(command) ? `Copied: ${command}` : `Run: ${command}`, "info")}
        />
      );

      break;
    case "welcome":
      body = <WelcomeView iconMode={iconMode} press={press} />;
      break;
    case "keys":
      body = (
        <KeysView
          place={view.place}
          width={contentWidth - 2}
          height={bodyHeight}
          scroll={scroll}
          press={press}
          onHelp={() => runCmd("/help")}
        />
      );

      break;
    case "help":
      body = <HelpView width={contentWidth - 2} height={bodyHeight} scroll={scroll} fill={fill} press={press} />;
      break;
    case "capabilities":
      body = (
        <CapabilitiesView
          entries={capEntries}
          filter={view.filter}
          selected={Math.min(selected, Math.max(0, (capPanel ? SECURITY_SETTINGS.length : capItems.length) - 1))}
          detail={capDetail}
          confirm={capConfirm}
          scroll={scroll}
          scanning={manager.scanningCapabilities}
          blocks={capBlocks}
          settingsOpen={capPanel}
          security={manager.security}
          securityFlags={manager.securityFlags}
          onChoose={chooseSecurity}
          width={contentWidth - 2}
          height={bodyHeight}
          onSelect={selectRow(capPanel ? SECURITY_SETTINGS.length : capItems.length)}
          press={press}
        />
      );

      break;
    case "context":
      body = (
        <ContextView
          report={view.report}
          all={view.all}
          width={contentWidth - 2}
          height={bodyHeight}
          scroll={scroll}
          ascii={iconMode === "ascii"}
          press={press}
        />
      );

      break;
    case "text":
      body = (
        <TextView
          title={view.title}
          text={view.text}
          width={contentWidth}
          height={bodyHeight}
          scroll={scroll}
          onClose={() => press("", { escape: true })}
        />
      );

      break;
  }

  if (switcher) {
    const sel = sMatches[sSelected];
    const pw  = previewWidth(contentWidth - 2);

    body = (
      <Switcher
        matches={sMatches}
        selected={sSelected}
        query={switcher.query.value}
        preview={
          sel && pw
            ? toLines(manager.get(sel.agent.id)?.transcript ?? [], pw, {
                thinking: "collapsed",
                progress: display.progress,
                nameOf,
              })
            : []
        }
        width={contentWidth - 2}
        height={mainHeight}
        iconMode={iconMode}
        frame={frame}
        onSelect={(i) => setSwitcher({ ...switcher, selected: i })}
        press={press}
      />
    );
  }

  if (form) {
    body = (
      <Form
        spec={form.spec}
        values={form.values}
        more={form.more}
        focus={form.focus}
        cursor={form.cursor}
        error={form.error}
        busy={form.busy}
        width={contentWidth - 2}
        height={mainHeight}
        onFocus={focusForm}
        onActivate={activateForm}
        onCancel={cancelForm}
      />
    );
  }

  if (picker) {
    body = (
      <Picker
        title={picker.spec.title}
        items={pMatches}
        selected={pSelected}
        query={picker.query.value}
        current={picker.spec.current}
        empty={picker.spec.empty}
        loading={picker.loading}
        actions={picker.spec.actions}
        width={contentWidth - 2}
        height={mainHeight}
        onSelect={(i) => setPicker({ ...picker, selected: i })}
        press={press}
      />
    );
  }

  const placeholder = form
    ? "fill in the form above · Esc to cancel"
    : wizard
      ? wStep?.secret && wDefault
        ? mask(wDefault)
        : (wDefault ?? "")
      : picker
        ? "type to search"
        : switcher
          ? "find an agent by name, provider, task or state"
          : railKeys && !inputActive
            ? "agents: ↑/↓ select · Enter open · p pin · z archive · g group · Esc to type"
            : listView && !inputActive
              ? "press / to type a command"
              : activeAgent
                ? activeAgent.pendingPermission
                  ? "y / n / a to answer the approval, or type a message"
                  : `message ${activeAgent.name}… (/ for commands)`
                : "message the default agent, or /new, /status, /help";

  return (
    <Box flexDirection="column" width={columns}>
      <Banner
        version={version}
        cwd={manager.cwd}
        model={modelLabel}
        agents={agents.length}
        working={agents.filter((a) => BUSY_STATES.has(a.state)).length}
        pendingApprovals={manager.pendingPermissions().length}
        compact={compact}
        ascii={asciiBanner}
        scrolled={bannerScrolled}
      />
      <TabBar view={view} onSelect={(tab) => setView({ kind: tab })} />
      <Box height={mainHeight} overflow="hidden">
        {railShown ? (
          <AgentRail
            rows={rRows}
            activeId={activeId}
            focused={railKeys}
            cursor={cursorRow?.key}
            height={mainHeight}
            iconMode={iconMode}
            frame={frame}
            groupBy={groupBy}
            showArchived={showArchived}
            onOpen={openFromRail}
            onSelect={(r) => setRailCursor(r.key)}
            onFold={(r) => foldRail(r)}
            onCycleGroup={cycleGroup}
            onToggleArchived={() => setShowArchived((s) => !s)}
            press={railPress}
          />
        ) : null}
        <Box flexDirection="column" flexGrow={1} overflow="hidden" paddingX={1}>
          {body}
        </Box>
      </Box>
      {flagged.length ? (
        <Clickable onClick={showFlagged}>
          <Text color={theme.err} wrap="truncate">
            {flagBlocks ? "✖ Security scan blocked" : "⚠ Security scan flagged"}{" "}
            {(flagBlocks || flagged.length) === 1 ? "1 item" : `${flagBlocks || flagged.length} items`}
            {flagBlocks ? "" : " (they load: security set to warn)"} · [Details] ·{" "}
            {cleanLabel(`${flagged[0]!.owner} ${flagged[0]!.kind} ${flagged[0]!.name}`)}
            {flagged[0]!.findings[0] ? ` (${flagged[0]!.findings[0].why})` : ""}
          </Text>
        </Clickable>
      ) : null}
      {authAlert ? (
        <Clickable onClick={() => runCmd(`/login ${authAlert.provider}`)}>
          <Text color={theme.warn} wrap="truncate">
            ! {authAlert.text} · [Re-login]
          </Text>
        </Clickable>
      ) : null}
      {notice ? (
        <Clickable onClick={() => setNotice(undefined)}>
          <Text
            color={{ info: theme.info, ok: theme.ok, warn: theme.warn, error: theme.err }[notice.level]}
            wrap="truncate"
          >
            {notice.level === "error" ? "✖ " : notice.level === "ok" ? "✔ " : "• "}
            {cleanLabel(notice.text)}
          </Text>
        </Clickable>
      ) : null}
      <PromptLine
        line={picker ? picker.query : switcher ? switcher.query : line}
        active={inputActive}
        placeholder={placeholder}
        label={wizard ? "?" : switcher || picker ? "find" : activeAgent ? "›" : iconMode === "emoji" ? "🦊" : ">"}
        suggestions={suggestions}
        suggestionIndex={sugIndex}
        ghost={ghost}
        wizard={
          currentWizard && wStep
            ? {
                title:   currentWizard.spec.title,
                step:    wStep,
                index:   currentWizard.index,
                total:   currentWizard.spec.steps.length,
                options: wOptions,
                def:     wDefault,
              }
            : undefined
        }
        width={width}
        onPickSuggestion={accept}
        onPickOption={(o) => void submit(o)}
        onClickInput={(column) =>
          picker
            ? setPicker({ ...picker, query: { ...picker.query, cursor: Math.min(picker.query.value.length, column) } })
            : switcher
              ? setSwitcher({
                  ...switcher,
                  query: { ...switcher.query, cursor: Math.min(switcher.query.value.length, column) },
                })
              : railKeys && !inputActive
                ? setRailFocus(false)
                : listView && !inputActive
                  ? fill("/")
                  : setLine((l) => ({ ...l, cursor: Math.min(l.value.length, column) }))
        }
      />
      <Box paddingX={1}>
        <Clickable onClick={() => runCmd("/model")}>
          <Text color={theme.accent}>{modelChip}</Text>
        </Clickable>
        {activeAgent ? (
          <>
            <Text color={theme.muted}> · </Text>
            <Clickable onClick={() => runCmd("/mode")}>
              <Text color={activeAgent.mode ? theme.accent : theme.muted}>
                {activeAgent.mode
                  ? `${activeAgent.mode.icon ? activeAgent.mode.icon + " " : ""}${activeAgent.mode.name}`
                  : "no mode"}
              </Text>
            </Clickable>
            <Text color={theme.muted}> </Text>
            <Clickable onClick={() => cycleMode()}>
              <Text color={theme.muted}>⇧Tab</Text>
            </Clickable>
          </>
        ) : null}
        {ctxChip ? (
          <>
            <Text color={theme.muted}> · </Text>
            <Clickable onClick={() => runCmd("/compact")}>
              <Text color={ctxChip.color}>{ctxChip.text}</Text>
            </Clickable>
          </>
        ) : null}
        <Text color={theme.muted}> · </Text>
        <Clickable onClick={() => press("p", { ctrl: true })}>
          <Text color={theme.muted}>^P next model</Text>
        </Clickable>
        <Text color={theme.muted}> · </Text>
        <Clickable onClick={wizard || form || picker || switcher ? undefined : () => press("?")}>
          <Text color={theme.muted}>? help</Text>
        </Clickable>
        {securityOff.length ? (
          <>
            <Text color={theme.muted}> · </Text>
            <Clickable onClick={openSecurity}>
              <Text color={theme.muted}>
                security: {securityOff[0]}
                {securityOff.length > 1 ? ` +${securityOff.length - 1}` : ""}
              </Text>
            </Clickable>
          </>
        ) : null}
        {manager.sandbox.enabled || manager.sandbox.state !== "off" ? (
          <>
            <Text color={theme.muted}> · </Text>
            <SandboxBadge
              state={manager.sandbox.displayState}
              kind={manager.sandbox.backend.kind}
              onPress={() => setView({ kind: "sandbox" })}
            />
          </>
        ) : null}
      </Box>
    </Box>
  );
}
