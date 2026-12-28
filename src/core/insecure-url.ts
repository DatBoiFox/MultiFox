import { commandStart, shellSegments, SHELLS, verbKey, type Word } from "./delete-check";
import { installOf } from "./install-check";

/**
 * Addresses an agent would reach without https, read from tool input. Best effort, like the other
 * text checks. A shell command is only read where it goes to the network: download tools, git and
 * other version control, installs, and inline code that makes web requests; so a commit message or
 * a `sed` that mentions `http://` is not asked. Local addresses (`localhost`, `127.x.x.x`, `::1`,
 * `*.localhost`) never count.
 */
export interface InsecureHit {
  /** The address as written, or the option that turns certificate checks off. */
  address: string;

  /**
   * `plain`: a scheme without encryption (`http://`, `ftp://`, `git://`); `no-scheme`: a host given
   * to a tool that then uses http; `cert-off`: an option that turns off https certificate checks.
   */
  why: "plain" | "no-scheme" | "cert-off";
}

/** Schemes that send everything unencrypted. */
const PLAIN = /\b(?:http|ftp|git|ws|telnet|tftp|gopher|rsync|svn|ldap):\/\/[^\s'"`<>()\\]+/gi;

/** Options and settings that turn off https certificate checks. */
const CERT_OFF =
  /\bGIT_SSL_NO_VERIFY=\S*|\bNODE_TLS_REJECT_UNAUTHORIZED\s*=\s*['"]?0\b|\bhttp\.sslVerify[= ]+false\b|--strict-ssl[= ]+false\b|\bstrict-ssl\s+false\b|--trusted-host\b|--no-check-certificate\b|-SkipCertificateCheck\b|ServerCertificateValidationCallback\b|\bverify\s*=\s*False\b|\brejectUnauthorized\s*:\s*false\b/i;

/** Programs that fetch or send something over the network. */
const NETWORK = new Set([
  "curl",
  "wget",
  "iwr",
  "invoke-webrequest",
  "irm",
  "invoke-restmethod",
  "start-bitstransfer",
  "aria2c",
  "axel",
  "certutil",
  "bitsadmin",
  "git",
  "svn",
  "hg",
  "ftp",
  "tftp",
  "lftp",
  "ncftp",
  "telnet",
  "rsync",
  "http",
  "xh",
  "lynx",
  "links",
  "w3m",
]);

/** Sub-commands of version control that reach a remote; others (`git commit -m "…"`) are not read. */
const VCS_REMOTE: Record<string, Set<string>> = {
  git: new Set(["clone", "fetch", "pull", "push", "ls-remote", "remote", "submodule", "archive", "lfs"]),
  svn: new Set(["checkout", "co", "export", "import", "switch", "sw", "relocate", "ls", "list", "cat", "info"]),
  hg:  new Set(["clone", "pull", "push", "incoming", "outgoing", "in", "out"]),
};

/** The sub-command of `git -C x -c y=z fetch …`: its first word that is neither an option nor an option's value. */
function subCommand(args: Word[]): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const t = args[i]!.text;

    if (/^(-C|-c|--git-dir|--work-tree|--namespace|-R|--repository|--cwd|--config)$/.test(t)) {
      i++;
    } else if (!t.startsWith("-")) {
      return t.toLowerCase();
    }
  }

  return undefined;
}

/** Programs that treat an address without a scheme as http. */
const HTTP_DEFAULT = new Set(["curl", "wget", "iwr", "invoke-webrequest", "irm", "invoke-restmethod", "http", "xh"]);

/** curl and wget options that take a value which is not the address. */
const VALUE_OPTIONS = new Set([
  "-o",
  "-H",
  "-d",
  "-u",
  "-A",
  "-e",
  "-X",
  "-w",
  "-x",
  "-m",
  "-T",
  "-F",
  "-b",
  "-c",
  "-K",
  "-r",
  "-C",
  "-E",
  "-D",
  "-U",
  "-P",
  "-t",
  "--output",
  "--output-dir",
  "--output-document",
  "--header",
  "--data",
  "--data-raw",
  "--data-binary",
  "--data-urlencode",
  "--json",
  "--user",
  "--user-agent",
  "--referer",
  "--request",
  "--write-out",
  "--proxy",
  "--max-time",
  "--upload-file",
  "--form",
  "--cookie",
  "--cookie-jar",
  "--config",
  "--range",
  "--continue-at",
  "--cert",
  "--cacert",
  "--key",
  "--dump-header",
  "--connect-timeout",
  "--retry",
  "--resolve",
  "--directory-prefix",
  "--input-file",
  "--tries",
  "--timeout",
  "--password",
]);

/** Short curl and wget options that take a value, also last in a group (`-sSLo file`). */
const SHORT_VALUE = /^-[a-zA-Z]*[oHdueXwxmTFbcKrCEDUPt]$/;

/** wget's own: `-O file`, `-i list`, `-a log` (for curl, `-O`, `-i` and `-a` take no value). */
const WGET_VALUE = /^-[a-zA-Z]*[Oia]$/;

/** Web cmdlet parameters that take a value (Windows PowerShell's `curl` and `wget` are such cmdlets). */
const PS_VALUE =
  /^-(outf\w*|uri|method|headers|body|contenttype|useragent|timeoutsec|proxy\w*|credential|infile|form|sessionvariable|websession|maximumredirection|maximumretrycount|retryintervalsec|transferencoding|certificate\w*|token|authentication|custommethod)$/i;

/** PowerShell switches of the web cmdlets: the only parameters that take no value. */
const PS_SWITCHES =
  /^-(usebasicparsing|skipcertificatecheck|passthru|usedefaultcredentials|allowunencryptedauthentication|disablekeepalive|skipheadervalidation|skiphttperrorcheck|resume|nop)/i;

/** Calls in inline code (`python -c`, `node -e`) and PowerShell that make web requests. */
const CODE_FETCH =
  /\b(urlopen|urlretrieve|requests\.(get|post|put|head)|httpx\.|fetch\s*\(|https?\.(get|request)\s*\(|axios|WebClient|DownloadFile|DownloadString|HttpClient|Invoke-WebRequest|Invoke-RestMethod)\b/i;

/** Interpreters whose inline code is read. */
const INLINE_CODE = /^(python[0-9.]*|py|node|deno|bun|perl|ruby)$/;

/** Whether a host is this machine. */
export function isLocalHost(host: string): boolean {
  const h = host.toLowerCase().replace(/^\[|\]$/g, "");

  return h === "localhost" || h.endsWith(".localhost") || /^127\.\d+\.\d+\.\d+$/.test(h) || h === "::1";
}

/** The host of an address with or without a scheme (`http://a.b:80/x`, `a.b/x`, `user@a.b`). */
function hostOf(address: string): string {
  const rest = address.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "");
  const auth = rest.split(/[/?#]/)[0] ?? "";
  const host = auth.slice(auth.lastIndexOf("@") + 1);

  return host.startsWith("[") ? host.slice(0, host.indexOf("]") + 1) : host.replace(/:\d*$/, "");
}

/** Every address without encryption in a piece of text, local ones left out. */
function plainIn(text: string): InsecureHit[] {
  const out: InsecureHit[] = [];

  for (const m of text.matchAll(PLAIN)) {
    const address = m[0].replace(/[.,;:]+$/, "");

    if (!isLocalHost(hostOf(address))) {
      out.push({ address, why: "plain" });
    }
  }

  return out;
}

/**
 * A value that is itself an address without encryption (a web tool's `url`, an MCP argument).
 * Free text that only mentions one is not.
 */
export function insecureUrl(value: string): InsecureHit | undefined {
  const t = value.trim();

  if (!t || /\s/.test(t) || t.length > 4096) {
    return undefined;
  }

  const m = /^([a-z][a-z0-9+.-]*):\/\//i.exec(t);

  if (!m) {
    return undefined;
  }

  return plainIn(t).find((h) => t.startsWith(h.address));
}

/** Whether a word looks like an address without a scheme: `example.com`, `10.0.0.5:8080/x`. */
function bareAddress(w: Word): boolean {
  return (
    !w.dynamic &&
    !/^[a-z][a-z0-9+.-]*:\/\//i.test(w.text) &&
    /^(?:[\w-]+\.)+[a-z][\w-]*(?::\d+)?(?:[/?#]\S*)?$|^\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?(?:[/?#]\S*)?$/i.test(w.text)
  );
}

/** The addresses an http tool was given without a scheme. */
function noScheme(key: string, args: Word[]): InsecureHit[] {
  const out: InsecureHit[] = [];
  const ps                 = key.includes("-") || key === "iwr" || key === "irm";

  for (let i = 0; i < args.length; i++) {
    const w = args[i]!;
    const t = w.text;

    if (ps && /^-uri$/i.test(t)) {
      const next = args[i + 1];

      if (next && bareAddress(next) && !isLocalHost(hostOf(next.text))) {
        out.push({ address: next.text, why: "no-scheme" });
      }

      i++;

      continue;
    }

    if (t.startsWith("-")) {
      // `--url x` names the address; other options with a value skip it.
      if (t === "--url" && args[i + 1] && bareAddress(args[i + 1]!) && !isLocalHost(hostOf(args[i + 1]!.text))) {
        out.push({ address: args[i + 1]!.text, why: "no-scheme" });
      }

      if (
        VALUE_OPTIONS.has(t) ||
        t === "--url" ||
        SHORT_VALUE.test(t) ||
        (key === "wget" && WGET_VALUE.test(t)) ||
        PS_VALUE.test(t) ||
        (ps && !PS_SWITCHES.test(t))
      ) {
        i++;
      }

      continue;
    }

    if (bareAddress(w) && !isLocalHost(hostOf(t))) {
      out.push({ address: t, why: "no-scheme" });
    }
  }

  return out;
}

/** curl's `-k` / `--insecure`, alone or among other short options (`-fsSLk`). */
function curlInsecure(args: Word[]): string | undefined {
  return args.find((a) => a.text === "--insecure" || /^-[a-zA-Z]*k[a-zA-Z]*$/.test(a.text))?.text;
}

/** Every address without https in a shell command line, and options that turn certificate checks off. */
export function insecureInCommand(command: string, depth = 0): InsecureHit[] {
  const out: InsecureHit[] = [];

  if (depth > 3 || command.length > 100_000) {
    return out;
  }

  for (const seg of shellSegments(command)) {
    const words = seg.words.slice(commandStart(seg.words));

    if (!words.length) {
      continue;
    }

    const key  = verbKey(words[0]!.text);
    const args = words.slice(1);
    const text = args.map((a) => a.text).join(" ");

    if (SHELLS[key]) {
      const flag = SHELLS[key]!;
      const i    = args.findIndex((a) => flag.test(a.text));

      if (i >= 0) {
        out.push(
          ...insecureInCommand(
            args
              .slice(i + 1)
              .map((a) => a.text)
              .join(" "),
            depth + 1,
          ),
        );
      }

      continue;
    }

    // `python -c "…"`, `node -e "…"`; `python -m pip install …` is read as an install below.
    if (INLINE_CODE.test(key) && args.some((a) => /^(-c|-e|--eval|-p|--print|eval)$/.test(a.text))) {
      if (CODE_FETCH.test(text)) {
        out.push(...plainIn(text));
      }

      continue;
    }

    const vcs = VCS_REMOTE[key];

    const network =
      (vcs ? vcs.has(subCommand(args) ?? "") : NETWORK.has(key)) || installOf(words, seg, {}, depth).length > 0;

    if (!network) {
      continue;
    }

    out.push(...plainIn(text));

    if (HTTP_DEFAULT.has(key)) {
      out.push(...noScheme(key, args));
    }

    const k = key === "curl" ? curlInsecure(args) : undefined;

    if (k) {
      out.push({ address: `curl ${k}`, why: "cert-off" });
    }
  }

  if (depth === 0) {
    const off = CERT_OFF.exec(command);

    if (off) {
      out.push({ address: off[0], why: "cert-off" });
    }

    // PowerShell's .NET web calls can sit anywhere in an expression.
    if (/WebClient|DownloadFile|DownloadString|HttpClient/i.test(command)) {
      out.push(...plainIn(command));
    }
  }

  const seen = new Set<string>();

  return out.filter((h) => !seen.has(h.address) && Boolean(seen.add(h.address)));
}

/** One finding as the approval box and headless runs show it. */
export function insecureLabel(h: InsecureHit): string {
  const address = h.address.length > 100 ? `${h.address.slice(0, 99)}…` : h.address;

  return h.why === "plain"
    ? `${address} (no https)`
    : h.why === "no-scheme"
      ? `${address} (no https: without a scheme it uses http)`
      : `${address} (turns off certificate checks)`;
}

/** The findings of one call in one line: the first two, and how many more. */
export function insecureSummary(hits: InsecureHit[]): string {
  const labels = hits.map(insecureLabel);
  const more   = labels.length > 2 ? ` (+${labels.length - 2} more)` : "";

  return labels.slice(0, 2).join("; ") + more;
}
