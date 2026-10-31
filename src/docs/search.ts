import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

/** One heading-delimited part of a doc, the unit the search returns. */
export interface DocSection {
  /** Path under docs/, e.g. `guides/modes.md`. */
  file: string;

  /** Heading chain, e.g. `Modes > Custom modes`. */
  title: string;
  text: string;
}

/** docs/ next to the package root: src/docs/ when run from source, dist/ when built. */
export function docsRoot(): string | undefined {
  const here = dirname(fileURLToPath(import.meta.url));

  for (const rel of ["../../docs", "../docs"]) {
    const dir = join(here, rel);

    if (existsSync(join(dir, "guides"))) {
      return dir;
    }
  }

  return undefined;
}

function mdFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true })
    .flatMap((e) => (e.isDirectory() ? mdFiles(join(dir, e.name)) : e.name.endsWith(".md") ? [join(dir, e.name)] : []))
    .sort();
}

/** Split markdown into sections at `#`/`##`/`###` headings (not inside code fences). */
export function splitSections(file: string, md: string): DocSection[] {
  const out: DocSection[] = [];
  const chain: string[]   = [];
  let lines: string[]     = [];
  let fence               = false;

  const flush = () => {
    const text = lines.join("\n").trim();

    if (text) {
      out.push({ file, title: chain.filter(Boolean).join(" > ") || file, text });
    }

    lines = [];
  };

  for (const line of md.replace(/\r/g, "").split("\n")) {
    if (/^```/.test(line)) {
      fence = !fence;
    }

    const h = !fence && /^(#{1,3})\s+(.+?)\s*$/.exec(line);

    if (h) {
      flush();
      chain.length            = h[1]!.length - 1;
      chain[h[1]!.length - 1] = h[2]!;
    }

    lines.push(line);
  }

  flush();

  return out;
}

let cache: { root: string; sections: DocSection[] } | undefined;

/** Every section of every bundled doc (cached). */
export function loadDocs(root = docsRoot()): DocSection[] {
  if (!root) {
    return [];
  }

  if (cache?.root === root) {
    return cache.sections;
  }

  const sections = mdFiles(root).flatMap((f) =>
    splitSections(relative(root, f).replace(/\\/g, "/"), readFileSync(f, "utf8")),
  );

  cache = { root, sections };

  return sections;
}

const STOP = new Set([
  "a",
  "an",
  "the",
  "to",
  "do",
  "i",
  "how",
  "is",
  "of",
  "in",
  "and",
  "or",
  "for",
  "my",
  "it",
  "can",
  "that",
  "with",
  "after",
  "make",
  "what",
]);

function tokens(s: string): string[] {
  return (s.toLowerCase().match(/[a-z0-9_]+/g) ?? [])
    .filter((t) => !STOP.has(t))
    .map((t) => (t.length > 3 ? t.replace(/(ing|es|s|ed)$/, "") : t));
}

/** BM25 over sections; title words count three times. */
export function searchDocs(query: string, limit = 4, sections = loadDocs()): DocSection[] {
  const q = [...new Set(tokens(query))];

  if (!q.length || !sections.length) {
    return [];
  }

  const docs = sections.map((s) => {
    const words = [...tokens(s.title), ...tokens(s.title), ...tokens(s.title), ...tokens(s.text)];
    const tf    = new Map<string, number>();

    for (const w of words) {
      tf.set(w, (tf.get(w) ?? 0) + 1);
    }

    return { s, tf, len: words.length };
  });

  const avg = docs.reduce((n, d) => n + d.len, 0) / docs.length || 1;
  const df  = new Map(q.map((t) => [t, docs.filter((d) => d.tf.has(t)).length]));
  const k1  = 1.4;
  const b   = 0.75;

  return docs
    .map((d) => {
      let score = 0;

      for (const t of q) {
        const f = d.tf.get(t) ?? 0;

        if (!f) {
          continue;
        }

        const n   = df.get(t)!;
        const idf = Math.log(1 + (docs.length - n + 0.5) / (n + 0.5));

        score += (idf * f * (k1 + 1)) / (f + k1 * (1 - b + (b * d.len) / avg));
      }

      return { s: d.s, score };
    })
    .filter((r) => r.score > 0)
    .sort((a, c) => c.score - a.score)
    .slice(0, limit)
    .map((r) => r.s);
}

/** What the multifox_docs tool returns: the best sections with the file each came from. */
export function answerDocs(query: string, limit = 4): string {
  const hits = searchDocs(query, limit);

  if (!hits.length) {
    return `No documentation matched "${query}". Try other words, or read docs/guides/getting-started.md.`;
  }

  return hits
    .map((h) => `## ${h.title}  (docs/${h.file})\n${h.text.length > 2500 ? `${h.text.slice(0, 2500)}\n…` : h.text}`)
    .join("\n\n---\n\n");
}

/** Topic names for `/help <topic>`: guide files, reference files and command names. */
export function docTopics(root = docsRoot()): { topic: string; file: string }[] {
  if (!root) {
    return [];
  }

  return mdFiles(root).map((f) => {
    const file = relative(root, f).replace(/\\/g, "/");

    return { topic: file.replace(/^(guides|reference)\//, "").replace(/\.md$/, ""), file };
  });
}
