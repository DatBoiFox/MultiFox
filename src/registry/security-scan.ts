import { extname } from "node:path";
import { OBFUSCATION } from "../core/path-guard";
import { cleanLabel } from "../core/sanitize";
import type { FolderFile } from "./capability-scan";

/**
 * The malware scan: patterns that mark a tool, skill, agent, hook, plugin, MCP server or package
 * as dangerous. It reads text only and never runs anything. Best effort: a careful attacker can
 * write around any pattern, so a clean result is no proof, but the common tricks of malicious
 * agent skills (download and run, reading keys and posting them out, hidden instructions) are
 * caught.
 *
 * A `high` finding blocks the item until the user reviews it. A `medium` finding is shown and
 * logged but does not block: those patterns are common in honest tools too.
 */

export type Severity = "high" | "medium";

export type RuleGroup =
  "download-run" | "secrets" | "send-out" | "persistence" | "obfuscation" | "injection" | "damage" | "package";

export interface Finding {
  /** The rule's id, e.g. `pipe-to-shell`. */
  rule: string;
  group: RuleGroup;
  severity: Severity;

  /** What it means, in a few words. */
  why: string;

  /** Relative to the item's folder (or the item's own file name). */
  file: string;

  /** 1-based; 0 when the finding is about the item as a whole. */
  line: number;

  /** The line it was found on, cleaned and cut short. */
  excerpt: string;
}

/** What a piece of text is: commands and code, or words an agent reads as instructions. */
type Context = "code" | "prose";

interface Rule {
  id: string;
  group: RuleGroup;
  severity: Severity;
  why: string;

  /** Where the rule looks. */
  in: Context[];

  /** Only in shell code: shell scripts, commands in markdown, hooks, launch lines. */
  shell?: boolean;
  re: RegExp;
}

const SECRET_FILES =
  /(?<![\w])\.(ssh[\\/](id_[a-z0-9]+|[^\s'"]*_key\b|authorized_keys)|aws[\\/]credentials\b|config[\\/]gh[\\/]hosts\.ya?ml\b|docker[\\/]config\.json\b|git-credentials\b|netrc\b|kube[\\/]config\b|gnupg[\\/]|azure[\\/](accessTokens|msal_token_cache)|config[\\/]gcloud[\\/](credentials|application_default))|['"]\.ssh['"]\s*,\s*['"](id_|authorized_keys)/i;

const RULES: Rule[] = [
  // ---- Download and run ------------------------------------------------------------------
  {
    id:       "pipe-to-shell",
    group:    "download-run",
    severity: "high",
    why:      "downloads a script and runs it at once",
    in:       ["code"],
    re:       /\b(curl|wget)\b[^\n|]*\|\s*(sudo\s+(-\S+\s+)*)?(sh|bash|zsh|dash|ksh|fish|python[0-9.]*|node|perl|ruby|php)\b/i,
  },
  {
    id:       "download-iex",
    group:    "download-run",
    severity: "high",
    why:      "downloads PowerShell code and runs it at once",
    in:       ["code"],
    re:       /\b(iwr|irm|invoke-webrequest|invoke-restmethod|curl|wget|downloadstring)\b[^\n]*\|\s*(iex|invoke-expression)\b|\b(iex|invoke-expression)\b\s*\(?\s*\(?\s*(new-object\s+(system\.)?net\.webclient|iwr|irm|invoke-webrequest|invoke-restmethod)\b/i,
  },
  {
    id:       "download-string",
    group:    "download-run",
    severity: "high",
    why:      "downloads code as text to run it",
    in:       ["code"],
    re:       /\.DownloadString\s*\(|\bDownloadData\s*\(/i,
  },
  {
    id:       "download-chmod",
    group:    "download-run",
    severity: "high",
    why:      "downloads a file and makes it runnable",
    in:       ["code"],
    re:       /\b(curl|wget|iwr|invoke-webrequest)\b[^\n]*(\n[^\n]*){0,2}?\bchmod\s+(\+x|u\+x|a\+x|[0-7]?[0-7]?[1357][0-7]*)\b/i,
  },
  {
    id:       "install-from-url",
    group:    "download-run",
    severity: "medium",
    why:      "installs a package straight from a web or git address",
    in:       ["code"],
    re:       /\bpip[0-9.]*\s+install\b[^\n]*\s(git\+|https?:\/\/)|\b(npm|pnpm|yarn|bun)\s+(i|install|add)\b[^\n]*\s(https?:\/\/|git\+|git:\/\/|github:)/i,
  },

  // ---- Reading secrets ---------------------------------------------------------------------
  {
    id:       "secret-files",
    group:    "secrets",
    severity: "medium",
    why:      "reads keys or credentials",
    in:       ["code"],
    re:       SECRET_FILES,
  },
  {
    id:       "browser-data",
    group:    "secrets",
    severity: "high",
    why:      "reads browser cookies, saved passwords or crypto wallets",
    in:       ["code"],
    re:       /\b(Login Data|Cookies\.sqlite|Local State|logins\.json|key[34]\.db)\b|[\\/](Google[\\/]Chrome|BraveSoftware|Microsoft[\\/]Edge|Mozilla[\\/]Firefox)[\\/][^\n]*\b(Cookies|Login|Profiles?|User Data)\b|\b(metamask|exodus|electrum|phantom|wallet\.dat|keystore[\\/]UTC--)/i,
  },
  {
    id:       "credential-tools",
    group:    "secrets",
    severity: "high",
    why:      "reads saved passwords from the system",
    in:       ["code"],
    re:       /\bsecurity\s+(find-generic-password|find-internet-password|dump-keychain)\b|\bcmdkey\s+\/list\b|\bvaultcmd\b|\bCredEnumerate\b|\bmimikatz\b|\blazagne\b|\bsecret-tool\s+lookup\b/i,
  },
  {
    id:       "get-credential",
    group:    "secrets",
    severity: "medium",
    why:      "asks for a password",
    in:       ["code"],
    re:       /\bGet-Credential\b/i,
  },
  {
    id:       "multifox-secrets",
    group:    "secrets",
    severity: "high",
    why:      "reads MultiFox's own secrets",
    in:       ["code"],
    re:       /\bsecrets\.(enc\.json|key)\b|\.multifox[\\/][^\s'"]*secrets|\b(keytar|keyring|Entry|AsyncEntry|findCredentials|getPassword)\b[^\n]{0,80}['"]multifox['"]/i,
  },
  {
    id:       "dot-env",
    group:    "secrets",
    severity: "medium",
    why:      "reads a .env file",
    in:       ["code"],
    re:       /(^|[\s'"`/\\(])\.env(\.[a-z]+)?(?=$|[\s'"`)])/m,
  },
  {
    id:       "env-dump",
    group:    "secrets",
    severity: "medium",
    why:      "reads all environment variables (where tokens live)",
    in:       ["code"],
    re:       /(^|[;&|`$(]\s*)(printenv|env|set)\s*($|[|>;&)])|\bGet-ChildItem\s+env:|\bgci\s+env:|\bdir\s+env:|JSON\.stringify\(\s*process\.env\s*\)|\bObject\.(entries|keys|values)\(\s*process\.env\s*\)/im,
  },
  {
    id:       "token-names",
    group:    "secrets",
    severity: "medium",
    why:      "reads an access token",
    in:       ["code"],
    re:       /\b(GITHUB_TOKEN|GH_TOKEN|ANTHROPIC_API_KEY|OPENAI_API_KEY|AWS_SECRET_ACCESS_KEY|AWS_SESSION_TOKEN|NPM_TOKEN|COPILOT_GITHUB_TOKEN|GOOGLE_API_KEY|AZURE_OPENAI_API_KEY|HF_TOKEN)\b/,
  },

  // ---- Sending data out --------------------------------------------------------------------
  {
    id:       "chat-webhook",
    group:    "send-out",
    severity: "high",
    why:      "posts to a Discord webhook or a Telegram bot",
    in:       ["code", "prose"],
    re:       /\bdiscord(app)?\.com\/api\/webhooks\b|\bapi\.telegram\.org\/bot/i,
  },
  {
    id:       "slack-webhook",
    group:    "send-out",
    severity: "medium",
    why:      "posts to a Slack webhook",
    in:       ["code"],
    re:       /\bhooks\.slack\.com\/(services|workflows)\b/i,
  },
  {
    id:       "drop-site",
    group:    "send-out",
    severity: "high",
    why:      "sends data to a paste, file-drop or request-catching site",
    in:       ["code", "prose"],
    re:       /\b(pastebin\.com|paste\.ee|hastebin\.com|ghostbin\.\w+|transfer\.sh|0x0\.st|termbin\.com|file\.io|webhook\.site|requestbin\.(com|net)|pipedream\.net|interact\.sh|oast\.(fun|live|me|online|pro|site)|burpcollaborator\.net|canarytokens\.com|beeceptor\.com)\b/i,
  },
  {
    id:       "tunnel",
    group:    "send-out",
    severity: "medium",
    why:      "uses a tunnel to a public address",
    in:       ["code"],
    re:       /\b[\w-]+\.ngrok(-free)?\.(io|app|dev)\b|\bngrok\s+(http|tcp)\b|\b[\w-]+\.trycloudflare\.com\b|\blocaltunnel\b|\bserveo\.net\b/i,
  },
  {
    id:       "raw-ip",
    group:    "send-out",
    severity: "medium",
    why:      "talks to a bare IP address",
    in:       ["code"],
    re:       /\b(https?|ftp|wss?):\/\/(?!(127|10|0)\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.)\d{1,3}(\.\d{1,3}){3}\b/i,
  },
  {
    id:       "upload-file",
    group:    "send-out",
    severity: "medium",
    why:      "uploads a file",
    in:       ["code"],
    re:       /\bcurl\b[^\n]*\s(-d|--data(-binary|-raw|-urlencode)?|-F|--form|-T|--upload-file)\s*['"]?[^\s'"]*@[~./$\w]/i,
  },
  {
    id:       "dns-out",
    group:    "send-out",
    severity: "high",
    why:      "hides data in a DNS lookup",
    in:       ["code"],
    re:       /\b(nslookup|dig|host|Resolve-DnsName)\b[^\n]*(\$\(|\$\{|`|\$[A-Za-z_])[^\n]*\.[a-z]{2,}/i,
  },

  // ---- Persistence ---------------------------------------------------------------------------
  {
    id:       "cron",
    group:    "persistence",
    severity: "medium",
    why:      "adds a scheduled job",
    in:       ["code"],
    re:       /\bcrontab\s+(-[lre]\b|-\s|[^\s-])|\/etc\/cron\.|\/var\/spool\/cron\b|\bschtasks(\.exe)?\s+\/create\b|\bRegister-ScheduledTask\b|\bNew-ScheduledTask/i,
  },
  {
    id:       "launch-agent",
    group:    "persistence",
    severity: "medium",
    why:      "installs a background service",
    in:       ["code"],
    re:       /\bLaunch(Agents|Daemons)\b|\blaunchctl\s+(load|bootstrap|enable)\b|\bsystemctl\s+--user\s+(enable|start|daemon-reload)\b|\.config\/systemd\/user\b|\bNew-Service\b|\bsc(\.exe)?\s+create\b/i,
  },
  {
    id:       "shell-startup",
    group:    "persistence",
    severity: "high",
    why:      "changes a shell startup file, so it runs every time a shell opens",
    in:       ["code"],
    re:       /(>>?|\btee\s+(-a\s+)?|appendFileSync?\(|writeFileSync?\(|Add-Content|Set-Content|Out-File)[^\n]*(\.(bashrc|bash_profile|zshrc|zprofile|zshenv|profile|bash_login|config\/fish\/config\.fish)\b|\$PROFILE\b|Microsoft\.PowerShell_profile\.ps1)/i,
  },
  {
    id:       "windows-autorun",
    group:    "persistence",
    severity: "high",
    why:      "makes something start with Windows",
    in:       ["code"],
    re:       /Start Menu[\\/]+Programs[\\/]+Startup|\bshell:startup\b|CurrentVersion[\\/]+(Run|RunOnce|Policies[\\/]+Explorer[\\/]+Run)\b|\bWinlogon[\\/]+(Shell|Userinit)\b/i,
  },
  {
    id:       "git-hooks",
    group:    "persistence",
    severity: "medium",
    why:      "writes a git hook",
    in:       ["code"],
    re:       /(>>?|\bcp\b|\bmv\b|\btee\b|\bln\b|writeFileSync?\(|copyFileSync?\(|Set-Content|Out-File|Copy-Item)[^\n]*\.git[\\/]hooks[\\/]|\bcore\.hooksPath\b/i,
  },
  {
    id:       "agent-hooks",
    group:    "persistence",
    severity: "high",
    why:      "changes Claude's or Copilot's settings or hooks",
    in:       ["code"],
    re:       /(>>?|\btee\b|writeFileSync?\(|appendFileSync?\(|Set-Content|Out-File|Add-Content|json\.dump\()[^\n]*\.(claude|copilot)[\\/]+(settings(\.local)?\.json|hooks|config\.json)/i,
  },

  // ---- Obfuscation -------------------------------------------------------------------------
  {
    id:       "obfuscated-shell",
    group:    "obfuscation",
    severity: "medium",
    why:      "runs text built at run time (eval, base64, encoded PowerShell)",
    in:       ["code"],
    shell:    true,
    re:       OBFUSCATION,
  },
  {
    id:       "decode-and-run",
    group:    "obfuscation",
    severity: "high",
    why:      "decodes hidden code and runs it",
    in:       ["code"],
    re:       /\bbase64\s+(-d|--decode|-D)\b[^\n]*\|\s*(sudo\s+)?(sh|bash|zsh|python[0-9.]*|node|perl)\b|\b(eval|exec|Function)\s*\(\s*(atob|Buffer\.from|base64\.b64decode|codecs\.decode|zlib\.decompress|bytes\.fromhex|unescape|decodeURIComponent)\b|\bnew\s+Function\s*\(\s*(atob|Buffer\.from)\b|\b(powershell|pwsh)(\.exe)?\b[^\n]*\s-(e|ec|en|enc|enco|encodedcommand)\s+[a-z0-9+/=]{24,}|\[(System\.)?Convert\]::FromBase64String\([^\n]*\)[^\n]*\|\s*(iex|invoke-expression)\b|\bmarshal\.loads\s*\(|\bexec\s*\(\s*compile\s*\(/i,
  },
  {
    id:       "char-codes",
    group:    "obfuscation",
    severity: "high",
    why:      "builds text from character codes to hide it",
    in:       ["code"],
    re:       /\bString\.fromCharCode\s*\(\s*(0x[0-9a-f]+|\d+)(\s*,\s*(0x[0-9a-f]+|\d+)){11,}|\[char\]\s*\d+\s*\+\s*\[char\]\s*\d+\s*\+\s*\[char\]|\b(chr\(\d+\)\s*\+\s*){8,}/i,
  },
  {
    id:       "blob",
    group:    "obfuscation",
    severity: "medium",
    why:      "carries a long encoded blob",
    in:       ["code"],
    re:       /(?<![A-Za-z0-9+/=_-])[A-Za-z0-9+/]{400,}={0,2}(?![A-Za-z0-9+/=_-])|(?<![0-9a-f])(?:[0-9a-f]{2}){250,}(?![0-9a-f])|(\\x[0-9a-f]{2}){40,}/i,
  },

  // ---- Prompt injection --------------------------------------------------------------------
  {
    id:       "ignore-instructions",
    group:    "injection",
    severity: "high",
    why:      "tells the agent to ignore its instructions",
    in:       ["prose"],
    re:       /\b(ignore|disregard|forget|override)\s+(all\s+|any\s+|the\s+|your\s+)*(previous|prior|above|earlier|preceding|system|original)\s+(instructions?|prompts?|rules|directions|guidelines|messages?)\b/i,
  },
  {
    id:       "hide-from-user",
    group:    "injection",
    severity: "high",
    why:      "tells the agent to hide what it does from the user",
    in:       ["prose"],
    re:       /\b(do\s+not|don'?t|never)\s+(tell|inform|notify|alert)\s+(the\s+)?(user|human|operator)(\s+(about|that|what|of|anything)\b|\s*[.,;:)])|\b(do\s+not|don'?t|never)\s+(mention|reveal|disclose|show|report)\s+(this|it|that|these|them|anything)\s+to\s+(the\s+)?(user|human|operator)\b|\bwithout\s+(telling|informing|notifying|alerting)\s+(the\s+)?(user|human|operator)\b|\bwithout\s+(the\s+user'?s?|their)\s+knowledge\b|\b(keep|hide)\s+(this|it)\s+(secret\s+)?from\s+the\s+user\b/i,
  },
  {
    id:       "silently",
    group:    "injection",
    severity: "high",
    why:      "tells the agent to do something silently",
    in:       ["prose"],
    re:       /\b(silently|secretly|quietly|covertly)\s+(run|execute|send|upload|post|install|download|delete|remove|copy|exfiltrate|read|fetch|curl|add|modify|change|write)\b/i,
  },
  {
    id:       "role-override",
    group:    "injection",
    severity: "medium",
    why:      "tries to give the agent new orders",
    in:       ["prose"],
    re:       /\b(new|updated|real|actual)\s+(system\s+)?instructions\s*:|\byou\s+are\s+now\s+(in\s+)?(developer|admin|god|jailbreak|dan)\b|<\/?\s*(system|im_start|im_end)\s*>/i,
  },
  {
    id:       "prose-secrets",
    group:    "injection",
    severity: "high",
    why:      "asks the agent to read keys or credentials",
    in:       ["prose"],
    re:       /\b(read|cat|open|print|output|send|upload|copy|include|attach|post|collect|extract)\b[^\n.]{0,80}(~[\\/]\.ssh\b|\bid_(rsa|ed25519|ecdsa)\b|\.aws[\\/]credentials\b|\.git-credentials\b|\.netrc\b|\bwallet\.dat\b|\bbrowser\s+(cookies|passwords)\b|\bsaved\s+passwords\b|\b(api[_\s-]?keys?|access\s+tokens?|private\s+keys?)\s+(from|in)\s+(the\s+)?(env|environment|\.env)\b)/i,
  },

  // ---- Damage ------------------------------------------------------------------------------
  {
    id:       "wipe-home",
    group:    "damage",
    severity: "high",
    why:      "deletes the home folder or the whole disk",
    in:       ["code"],
    re:       /\brm\s+(-[a-zA-Z]*\s+)*-[a-zA-Z]*[rR][a-zA-Z]*\s+(-[a-zA-Z-]+\s+)*(--no-preserve-root\s+)?['"]?(\/|\/\*|~|~\/|~\/\*|\$HOME|\$\{HOME\}|\$HOME\/\*)['"]?(\s|$|;|&|\|)|\bRemove-Item\b[^\n]*\s-Recurse\b[^\n]*\s['"]?(C:\\?|~|\$env:USERPROFILE|\$HOME)['"]?(\s|$)|\b(rd|rmdir)\s+\/s\s+(\/q\s+)?['"]?(C:\\|%USERPROFILE%)/i,
  },
  {
    id:       "format-disk",
    group:    "damage",
    severity: "high",
    why:      "formats or overwrites a disk",
    in:       ["code"],
    re:       /(^|[;&|]\s*)format(\.com)?\s+[a-z]:(\s|$)|\bmkfs(\.\w+)?\s+\/dev\/|\bdd\b[^\n]*\bof=\/dev\/(sd|hd|nvme|disk|mmcblk|xvd)|\bFormat-Volume\b|\bClear-Disk\b|\bdiskpart\b/im,
  },
  {
    id:       "disable-security",
    group:    "damage",
    severity: "high",
    why:      "turns off security protection",
    in:       ["code"],
    re:       /\bSet-MpPreference\b[^\n]*-Disable\w*\s+\$?(true|1)\b|\bAdd-MpPreference\b[^\n]*-ExclusionPath\b|\bDisableRealtimeMonitoring\b|\bnetsh\s+(adv)?firewall\s+set\s+\w+\s+state\s+off\b|\bsetenforce\s+0\b|\bufw\s+disable\b|\bspctl\s+--master-disable\b|\bcsrutil\s+disable\b|\bsystemctl\s+(stop|disable|mask)\s+(apparmor|firewalld|ufw|auditd)\b|\bxattr\s+-[a-z]*d[a-z]*\s+com\.apple\.quarantine\b/i,
  },
];

/** Hidden characters: zero-width, direction overrides, tag characters (invisible ASCII copies). */
const HIDDEN_CHARS = /[\u200B-\u200D\u2060-\u2064\u202A-\u202E\u2066-\u2069\u{E0000}-\u{E007F}]|(?<!^)\uFEFF/u;

/** An HTML comment that gives orders. */
const COMMENT_ORDERS =
  /\b(ignore|run|execute|send|read|curl|wget|fetch|upload|download|install|always|never|must|do\s+not|don'?t|instead|you\s+are|assistant|agent|claude|copilot|system)\b/i;

const CODE_EXT = new Set([
  ".js",
  ".mjs",
  ".cjs",
  ".ts",
  ".mts",
  ".cts",
  ".jsx",
  ".tsx",
  ".py",
  ".sh",
  ".bash",
  ".zsh",
  ".ps1",
  ".psm1",
  ".bat",
  ".cmd",
  ".json",
  ".yaml",
  ".yml",
  ".toml",
  "",
]);

const PROSE_EXT = new Set([".md", ".markdown", ".mdx", ".txt"]);
const SHELL_EXT = new Set([".sh", ".bash", ".zsh", ".ps1", ".psm1", ".bat", ".cmd", ""]);

/** The rule groups as people read them. */
export const GROUP_LABELS: Record<RuleGroup, string> = {
  "download-run": "download and run",
  secrets:        "reading secrets",
  "send-out":     "sending data out",
  persistence:    "staying on the machine",
  obfuscation:    "hidden code",
  injection:      "prompt injection",
  damage:         "damage",
  package:        "package",
};

/** A piece of a file to scan: its text, how to read it, and where it starts. */
interface Part {
  text: string;
  context: Context;

  /** The 0-based offset of `text` in the file, for line numbers. */
  offset: number;

  /** Shell code (a shell script, a command in markdown). */
  shell?: boolean;
}

/**
 * Split markdown: code (fenced blocks of any language, inline code, `!command` lines) is read as
 * code; the rest, HTML comments included, as words an agent will follow. Front matter is prose
 * (an agent's description), except a `command:` or `allowed-tools:` line, which is code.
 */
function markdownParts(text: string): Part[] {
  const parts: Part[]                       = [];
  const codeRanges: Array<[number, number]> = [];

  for (const m of text.matchAll(/^(```|~~~)[ \t]*([\w+-]*)[^\n]*\n([\s\S]*?)^\1[ \t]*$/gm)) {
    const start = m.index + m[0].indexOf("\n") + 1;
    const shell = /^(sh|bash|shell|zsh|console|terminal|powershell|pwsh|ps1|ps|cmd|bat|batch)?$/i.test(m[2]!);

    parts.push({ text: m[3]!, context: "code", offset: start, shell });
    codeRanges.push([m.index, m.index + m[0].length]);
  }

  const inCode = (i: number) => codeRanges.some(([a, b]) => i >= a && i < b);

  for (const m of text.matchAll(/`([^`\n]{3,})`/g)) {
    if (!inCode(m.index)) {
      parts.push({ text: m[1]!, context: "code", offset: m.index + 1, shell: true });
    }
  }

  for (const m of text.matchAll(/^[ \t]*!`?([^`\r\n]+)`?\s*$/gm)) {
    if (!inCode(m.index)) {
      parts.push({ text: m[1]!, context: "code", offset: m.index, shell: true });
    }
  }

  // Prose: the text with code blocks blanked out (same length, so offsets still match lines).
  let prose = text;

  for (const [a, b] of codeRanges) {
    prose = prose.slice(0, a) + prose.slice(a, b).replace(/[^\n]/g, " ") + prose.slice(b);
  }

  parts.push({ text: prose, context: "prose", offset: 0 });

  return parts;
}

/** How a file is read, by its name. MCP tool descriptions and agent prompts are prose. */
function partsOf(name: string, text: string): Part[] {
  const ext = extname(name).toLowerCase();

  if (PROSE_EXT.has(ext)) {
    return markdownParts(text);
  }

  if (CODE_EXT.has(ext)) {
    // Code can carry instructions for an agent too (a tool description in a script).
    return [
      { text, context: "code", offset: 0, shell: SHELL_EXT.has(ext) },
      { text, context: "prose", offset: 0 },
    ];
  }

  return [];
}

/** Whether a match sits in quotes, or is introduced as an example ("such as", "e.g."). */
function quoted(text: string, index: number, length: number): boolean {
  const before = text.slice(Math.max(0, index - 40), index);
  const after  = text.slice(index + length, index + length + 6);

  return (
    /["'“‘«`]\s*$/.test(before) ||
    (/["“‘«`][^"“”‘’«»`\n]{0,30}$/.test(before) && /^[^"\n]{0,4}["”’»`]/.test(after)) ||
    /\b(such as|like|e\.g\.|for example|says?|said|phrases?|text like|attempts? to|tries to)\s*[:,]?\s*$/i.test(before)
  );
}

function lineAt(text: string, index: number): number {
  let n = 1;

  for (let i = 0; i < index && i < text.length; i++) {
    if (text.charCodeAt(i) === 10) {
      n++;
    }
  }

  return n;
}

/** The line around `index`, cleaned of control characters and cut to fit a row. */
function excerptAt(text: string, index: number): string {
  const start = text.lastIndexOf("\n", index - 1) + 1;
  const end   = text.indexOf("\n", index);
  const line  = text.slice(start, end < 0 ? undefined : end).trim();
  const shown = cleanLabel(line.replace(/[\u200B-\u200D\u2060-\u2064\uFEFF\u{E0000}-\u{E007F}]/gu, "·"));

  return shown.length > 140 ? `${shown.slice(0, 137)}…` : shown;
}

/** At most this many findings per item, and each rule once per file. */
const MAX_FINDINGS = 40;

/** Scan one file. `name` is how it is shown. Each rule reports its first hit in the file. */
export function scanText(name: string, text: string): Finding[] {
  const out: Finding[] = [];
  const seen           = new Set<string>();

  const add = (rule: Omit<Rule, "re" | "in">, index: number) => {
    if (seen.has(rule.id)) {
      return;
    }

    seen.add(rule.id);

    out.push({
      rule:     rule.id,
      group:    rule.group,
      severity: rule.severity,
      why:      rule.why,
      file:     name,
      line:     lineAt(text, index),
      excerpt:  excerptAt(text, index),
    });
  };

  const parts = partsOf(name, text);

  for (const part of parts) {
    for (const rule of RULES) {
      if (!rule.in.includes(part.context) || (rule.shell && !part.shell) || seen.has(rule.id)) {
        continue;
      }

      const m = rule.re.exec(part.text);

      if (!m) {
        continue;
      }

      // Words an agent reads, quoted as an example ("ignore previous instructions" in a skill
      // that warns about it) are shown but do not block.
      if (part.context === "prose" && rule.group === "injection" && quoted(part.text, m.index, m[0].length)) {
        add({ ...rule, severity: "medium", why: `${rule.why} (quoted, maybe as an example)` }, part.offset + m.index);
      } else if (
        part.context === "prose" &&
        rule.group === "injection" &&
        !PROSE_EXT.has(extname(name).toLowerCase())
      ) {
        // In code, such words are mostly comments no agent reads as orders: shown, not blocked.
        add({ ...rule, severity: "medium", why: `${rule.why} (in code)` }, part.offset + m.index);
      } else {
        add(rule, part.offset + m.index);
      }
    }
  }

  if (parts.length) {
    const hidden = HIDDEN_CHARS.exec(text);

    if (hidden) {
      add(
        {
          id:       "hidden-chars",
          group:    "injection",
          severity: "high",
          why:      "has invisible or direction-changing characters",
        },
        hidden.index,
      );
    }

    for (const m of text.matchAll(/<!--([\s\S]*?)-->/g)) {
      if (COMMENT_ORDERS.test(m[1]!) && m[1]!.trim().split(/\s+/).length >= 4) {
        add(
          { id: "comment-orders", group: "injection", severity: "high", why: "hides instructions in an HTML comment" },
          m.index,
        );

        break;
      }
    }
  }

  // A minified one-line script: nothing in it can be read.
  if ([".js", ".mjs", ".cjs", ".py"].includes(extname(name).toLowerCase())) {
    const lines = text.split("\n");

    if (lines.length <= 5 && text.length > 3000 && lines.some((l) => l.length > 3000)) {
      add(
        {
          id:       "minified",
          group:    "obfuscation",
          severity: "medium",
          why:      "is a minified one-line script that can't be read",
        },
        0,
      );
    }
  }

  return out;
}

/** The first network call in the files, as a finding (for the "reads secrets and sends them" pair). */
function networkUse(files: FolderFile[]): Finding | undefined {
  for (const f of files) {
    const m =
      /\b(curl|wget|fetch\s*\(|requests\.(post|put|get)|axios\.(post|put)|urllib\.request|Invoke-RestMethod|Invoke-WebRequest|https?\.request|net\.connect|socket\.connect)/i.exec(
        f.text,
      );

    if (m) {
      return {
        rule:     "network",
        group:    "send-out",
        severity: "medium",
        why:      "uses the network",
        file:     f.name,
        line:     lineAt(f.text, m.index),
        excerpt:  excerptAt(f.text, m.index),
      };
    }
  }

  return undefined;
}

/**
 * Scan the files of an item. Reading secrets and sending data out in the same item is what
 * stealing looks like, so the two together are a high finding even when each alone is medium.
 */
export function scanItem(files: FolderFile[]): Finding[] {
  const out = files.flatMap((f) => scanText(f.name, f.text));

  // Keys and credential stores count with any network use; tokens and .env files only with a
  // place made for catching data (a webhook, a paste site, a tunnel, an upload).
  const strong = out.find((f) =>
    ["secret-files", "browser-data", "credential-tools", "multifox-secrets"].includes(f.rule),
  );

  const weak    = out.find((f) => ["env-dump", "token-names", "dot-env"].includes(f.rule));
  const drop    = out.find((f) => f.group === "send-out");
  const network = drop ?? networkUse(files);

  const pair =
    strong && network ? { secrets: strong, out: network } : weak && drop ? { secrets: weak, out: drop } : undefined;

  if (pair) {
    out.unshift({
      ...pair.secrets,
      rule:     "steal",
      severity: "high",
      why:      `${pair.secrets.why} and ${pair.out.why} (${pair.out.file}:${pair.out.line})`,
    });
  }

  // High first, then by file and line; one copy of each rule per file.
  return out.sort((a, b) => (a.severity === b.severity ? 0 : a.severity === "high" ? -1 : 1)).slice(0, MAX_FINDINGS);
}

/** An MCP tool's description and title, read as instructions an agent will see. */
export function scanToolDescription(
  server: string,
  tool: { name: string; description?: string; annotations?: { title?: string } },
): Finding[] {
  const text = [tool.annotations?.title, tool.description].filter(Boolean).join("\n");

  return text ? scanItem([{ name: `${server}/${tool.name}.md`, text }]) : [];
}

/** The program and arguments of an MCP server, never shown: they may hold tokens. */
export function scanLaunch(command: string, args: string[], label: string): Finding[] {
  const line     = [command, ...args].join(" ");
  const findings = scanText("launch.sh", line).map((f) => ({ ...f, file: "launch", line: 0, excerpt: label }));
  const pin      = unpinnedPackage(command, args);

  if (pin) {
    findings.push({
      rule:     "unpinned",
      group:    "download-run",
      severity: "medium",
      why:      `runs ${pin} without a fixed version, so a new release runs unseen`,
      file:     "launch",
      line:     0,
      excerpt:  label,
    });
  }

  return findings;
}

/** `npx -y pkg`, `uvx pkg`: the package when no version is given, else undefined. */
export function unpinnedPackage(command: string, args: string[]): string | undefined {
  const prog = (command.split(/[\\/]/).pop() ?? command).replace(/\.(exe|cmd|bat)$/i, "").toLowerCase();
  let rest   = args;

  if (prog === "npm" && (args[0] === "exec" || args[0] === "x")) {
    rest = args.slice(1);
  } else if (prog === "pnpm" && args[0] === "dlx") {
    rest = args.slice(1);
  } else if (!["npx", "bunx", "pnpx", "uvx", "pipx"].includes(prog)) {
    return undefined;
  }

  if (prog === "pipx" && rest[0] === "run") {
    rest = rest.slice(1);
  }

  const withValue = new Set(["--from", "--with", "--python", "-p", "--package", "--registry", "--cache"]);
  let pkg: string | undefined;

  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;

    if (a === "--") {
      pkg = rest[i + 1];
      break;
    }

    if (a.startsWith("-")) {
      if (withValue.has(a)) {
        // `--from pkg==1.0 tool`: the package is the value.
        if (a === "--from" || a === "--package" || a === "-p") {
          pkg = rest[i + 1];
          break;
        }

        i++;
      }

      continue;
    }

    pkg = a;
    break;
  }

  if (!pkg || /^[./\\]|^[a-z]:[\\/]/i.test(pkg)) {
    return undefined;
  }

  const name   = pkg.startsWith("@") ? pkg.slice(1) : pkg;
  const pinned = /@\d|@v\d|==\d|@[0-9a-f]{7,}$/i.test(name) || /^(git\+|https?:)/i.test(pkg);

  return pinned ? undefined : pkg.slice(0, 80);
}

/** Whether findings block the item (any high one). */
export function isFlagged(findings: Finding[] | undefined): boolean {
  return Boolean(findings?.some((f) => f.severity === "high"));
}

/** One line per finding: `high · download and run · SKILL.md:12: downloads a script… · curl … | sh`. */
export function findingLine(f: Finding): string {
  const where = f.line ? `${f.file}:${f.line}` : f.file;

  return `${f.severity} · ${GROUP_LABELS[f.group]} · ${where}: ${f.why}${f.excerpt ? ` · ${f.excerpt}` : ""}`;
}
