import { docTopics, docsRoot, loadDocs, answerDocs } from "../docs/search";
import { commands, findCommand } from "./index";
import type { Suggestion, View } from "./types";

/** Completions for `/help <topic>`: commands first, then guides and reference pages. */
export function helpTopics(): Suggestion[] {
  const cmds = commands.map((c) => ({ value: c.name, detail: c.description, group: "Commands" }));

  const docs = docTopics().map((d) => ({
    value:  d.topic,
    detail: d.file,
    group:  d.file.startsWith("guides/") ? "Guides" : "Reference",
  }));

  return [...docs.filter((d) => d.group === "Guides"), ...cmds, ...docs.filter((d) => d.group === "Reference")];
}

/** The page /help <topic> shows: a command, a doc file, or the best search hits for free text. */
export function helpTopicView(topic: string): View {
  const name = topic.replace(/^\//, "").toLowerCase();
  const cmd  = findCommand(name);

  if (cmd) {
    const more = loadDocs()
      .filter((s) => s.file === "guides/commands.md" || s.file.startsWith("guides/"))

      // `\\b` in the template: a plain `\b` there is a backspace character and never matches.
      .filter((s) => new RegExp(`/${cmd.name.replace(/[^\w-]/g, "")}\\b`).test(s.text))
      .slice(0, 3);

    const lines = [
      cmd.usage,
      "",
      cmd.description,
      ...(cmd.aliases?.length ? ["", `Aliases: ${cmd.aliases.map((a) => `/${a}`).join(", ")}`] : []),
    ];

    if (more.length) {
      lines.push("", "More:", ...more.map((s) => `  docs/${s.file}: ${s.title}`));
    }

    return { kind: "text", title: `/${cmd.name}`, text: lines.join("\n") };
  }

  const root = docsRoot();
  const doc  = docTopics().find((d) => d.topic === name);

  if (root && doc) {
    const text = loadDocs()
      .filter((s) => s.file === doc.file)
      .map((s) => s.text)
      .join("\n\n");

    return { kind: "text", title: `Help: ${doc.topic}`, text };
  }

  return { kind: "text", title: `Help: ${topic}`, text: answerDocs(topic) };
}
