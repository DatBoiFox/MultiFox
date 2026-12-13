import type { CommandContext, PickerSpec } from "./types";

const KEEP = "keep";

/**
 * Sign in to a provider (claude, copilot): a list of the ways that work on this machine, and for
 * a pasted token a masked prompt. `after` runs once a sign-in succeeded.
 */
export async function startLogin(ctx: CommandContext, id: string, after?: () => void): Promise<void> {
  const p = ctx.manager.auth.get(id);

  if (!p) {
    throw new Error(`Unknown provider: ${id}`);
  }

  if (!p.methods || !p.loginWith) {
    await runLogin(ctx, id, undefined, undefined, after);

    return;
  }

  ctx.ui.pick(await loginPicker(ctx, id, after));
}

export async function loginPicker(ctx: CommandContext, id: string, after?: () => void): Promise<PickerSpec> {
  const p                 = ctx.manager.auth.get(id)!;
  const [methods, status] = await Promise.all([p.methods!(), p.status()]);
  const signedIn          = status.state !== "out";

  const items: PickerSpec["items"] = [
    ...(signedIn
      ? [{ value: KEEP, label: "Keep the current sign-in", detail: status.detail, group: "Signed in" }]
      : []),
    ...methods.map((m) => ({ value: m.id, label: m.label, detail: m.detail, group: "Sign in" })),
  ];

  return {
    title: `Sign in to ${p.title}${signedIn ? "" : ` · ${status.detail}`}`,
    items,
    current: signedIn ? KEEP : undefined,
    onSelect(item) {
      if (item.value === KEEP) {
        ctx.ui.notify(`${p.title}: ${status.detail}`, "ok");
        after?.();

        return;
      }

      const m = methods.find((x) => x.id === item.value);

      if (!m) {
        return;
      }

      if (!m.secret) {
        void runLogin(ctx, id, m.id, undefined, after);

        return;
      }

      ctx.ui.startWizard({
        title: `Sign in to ${p.title}`,
        steps: [
          {
            key:      "secret",
            prompt:   `${m.secret}. It is kept in your keychain, not in a config file`,
            secret:   true,
            validate: (v) => p.checkSecret?.(m.id, v),
          },
        ],
        onDone: async (a) => {
          await runLogin(ctx, id, m.id, a.secret, after);
        },
      });
    },
  };
}

/** Run one sign-in and say how it went; failures are shown, not thrown. */
async function runLogin(
  ctx: CommandContext,
  id: string,
  method: string | undefined,
  secret: string | undefined,
  after?: () => void,
): Promise<void> {
  const p = ctx.manager.auth.get(id)!;

  try {
    const hooks  = { say: (m: string) => ctx.ui.notify(m) };
    const result = method && p.loginWith ? await p.loginWith(method, hooks, secret) : await p.login(hooks);

    ctx.ui.notify(result, "ok");
    void ctx.manager.usage.refresh(undefined, true);

    // The provider can list its models now (Copilot only can once signed in).
    for (const p of ctx.manager.usage.providers().filter((x) => x.def.type === id)) {
      void ctx.manager.models.refresh(p.name);
    }

    after?.();
  } catch (e) {
    ctx.ui.notify((e as Error).message, "error");
  }
}
