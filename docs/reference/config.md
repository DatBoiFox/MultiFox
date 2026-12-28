<!-- Generated from the code by `npm run docs`. -->
# Configuration

Settings merge in this order, later wins: built-in defaults, `~/.multifox/config.yaml`, `<project>/.multifox/config.yaml`, command line flags. `/config <key> <value> [--global]` edits them; files are watched, so no restart is needed.

## config.yaml

| Key | Type | Default |
|---|---|---|
| `defaultProvider` | string | `"claude"` |
| `defaultModel` | string |  |
| `defaultAgent` | string |  |
| `permissions` | "ask" \| "auto-edits" \| "yolo" | `"ask"` |
| `icons` | "auto" \| "emoji" \| "ascii" | `"auto"` |
| `mouse` | boolean | `true` |
| `theme` | string | `"fox"` |
| `display.thinking` | "collapsed" \| "expanded" \| "hidden" | `"collapsed"` |
| `display.progress` | boolean | `true` |
| `aliases` | map of string | `{}` |
| `modelInfo` | map of object | `{}` |
| `nudges.topicShift` | boolean | `true` |
| `nudges.phaseHandoff` | boolean | `true` |
| `limits.maxConcurrentAgents` | integer | `8` |
| `limits.maxDelegationDepth` | integer | `2` |
| `limits.lockTtlSeconds` | integer | `600` |
| `limits.maxTurns` | integer | `50` |
| `limits.compactAt` | number | `0.75` |
| `limits.pruneAt` | number | `0.5` |
| `limits.helperContextShare` | number | `0.5` |
| `cleanup.keepDays` | number | `30` |
| `bash.shell` | string |  |
| `bash.timeoutMs` | number | `120000` |
| `bash.passSecrets` | boolean | `false` |
| `bash.env.allow` | string[] | `[]` |
| `additionalDirectories` | string[] | `[]` |
| `web.allowDomains` | string[] | `[]` |
| `den.liveQuota` | string[] | `[]` |
| `den.autoRefresh` | boolean | `true` |
| `rail.autoArchiveMinutes` | number | `30` |
| `sandbox.enabled` | boolean | `false` |
| `sandbox.required` | boolean | `false` |
| `sandbox.backend` | "sbx" \| "docker" | `"sbx"` |
| `sandbox.template` | string \| null | `null` |
| `sandbox.network.allow` | string[] | `[]` |
| `sandbox.network.deny` | string[] | `[]` |
| `sandbox.docker.network` | "allowlist" \| "open" | `"allowlist"` |
| `sandbox.env` | string[] | `[]` |
| `sandbox.onExit` | "stop" \| "remove" \| "keep" | `"stop"` |
| `security.scan` | "block" \| "warn" \| "off" | `"block"` |
| `security.modelReview` | "flagged" \| "all" \| "off" | `"flagged"` |
| `security.askInstalls` | boolean | `true` |
| `security.askInsecureUrls` | boolean | `true` |
| `security.npmPackageScan` | boolean | `true` |
| `security.providerItems` | "block" \| "warn" \| "off" | `"block"` |
| `security.listDeletes` | boolean | `true` |

## Agent definition

A file `agents/<name>.md` (frontmatter, the body is the system prompt) or `agents/<name>.yaml`.

| Key | Type | Default |
|---|---|---|
| `name` | string | required |
| `description` | string |  |
| `provider` | string |  |
| `model` | string |  |
| `icon` | string |  |
| `systemPrompt` | string |  |
| `role` | "lead" \| "helper" \| "solo" | `"solo"` |
| `skills` | string[] |  |
| `mcp` | string[] |  |
| `tools.allow` | string[] |  |
| `tools.deny` | string[] |  |
| `workspace` | "shared" \| "worktree" \| string \| object |  |
| `permissions` | "ask" \| "auto-edits" \| "yolo" |  |
| `mode` | string |  |
| `maxTurns` | integer |  |
| `context` | "shared" \| "isolated" |  |

## Mode definition

A file `modes/<name>.md`: frontmatter, the body is the prompt added while the mode is on.

| Key | Type | Default |
|---|---|---|
| `name` | string | required |
| `icon` | string |  |
| `description` | string | `""` |
| `tools.allow` | string[] |  |
| `tools.deny` | string[] |  |
| `editFiles` | string |  |
| `permissions` | "ask" \| "auto-edits" \| "yolo" |  |
| `model` | string |  |
| `effort` | "low" \| "medium" \| "high" \| "xhigh" \| "max" |  |
| `exitTo` | string |  |
| `prompt` | string | `""` |

## Provider definition

An entry under `providers:` in `providers.yaml`.

| Key | Type | Default |
|---|---|---|
| `type` | "claude" \| "copilot" \| "openai-compat" \| "mock" | required |
| `baseURL` | string |  |
| `apiKey` | string |  |
| `defaultModel` | string |  |
| `models` | string[] |  |
| `headers` | map of string |  |
| `allowHttp` | boolean |  |
| `options` | map of any |  |
