# Antigravity CLI provider for Archon

![Archon × Antigravity logo](logo.png)

An [Archon](https://github.com/coleam00/Archon) provider plugin that runs agent turns through Google's official Antigravity CLI, `agy`. A workflow names it with `provider: agy`.

For each turn the plugin starts the `agy` you have installed, hands it the prompt, and translates what it prints into Archon's events. `agy` signs in with its own login, runs its own tools and applies its own permission rules. The plugin stores no Google credentials and never reads `agy`'s.

> **Read [Permissions](#permissions) before the first run.** By default every tool call `agy` makes is approved without asking, as Archon's own Claude and Codex providers do.

## Requirements

- **Archon 0.20.0 or later.** The plugin speaks provider-plugin protocol 8, the protocol of Archon 0.20. Archon refuses a plugin on any other protocol, so on Archon 0.15.0 to 0.18.0 (protocol 4) install release `v0.1.0` of this plugin instead. No release of this plugin serves Archon 0.19 (protocol 6).
- **The Antigravity CLI, installed and signed in.** Run `agy` once in a terminal and complete the sign-in. Version 1.5.22 or later is recommended: older versions have no `agy usage` command, so the sign-in cannot be checked before a run and a used-up quota cannot be told apart from other failures.
- Linux, macOS or Windows, on x64 or arm64.

## Install

```sh
archon plugin add seanrobertwright/archon-antigravity
archon doctor          # lists the provider and its checks
```

Restart a running Archon server after installing, updating or removing the plugin. A new CLI process sees it at once.

After upgrading Archon, run `archon plugin update seanrobertwright/archon-antigravity` if Archon reports a protocol mismatch for `agy`. If the update refuses because the installed executable speaks an older protocol, move `archon-provider-agy` (`archon-provider-agy.exe` on Windows) out of `~/.archon/plugins/` and run the update again.

## Use

Name the provider and a model on a workflow or a node:

```yaml
nodes:
  - id: review
    provider: agy
    model: gemini-4-neon
    effort: high
    prompt: Review the changes on this branch.
```

Or set defaults in `~/.archon/config.yaml` or a repository's `.archon/config.yaml`:

```yaml
assistants:
  agy:
    model: gemini-4-neon
    effort: medium
```

### Models and effort

`agy models` prints the ids your account can use, and Archon's model list for this provider is read from it, with the effort levels each model family offers. Most ids end in an effort, such as `gemini-4-neon-high`. Give either form:

- `model: gemini-4-neon` with `effort: high`, or
- `model: gemini-4-neon-high` with no effort.

An effort the model does not offer is moved to the nearest one it does, weaker first, with a warning in the run. A model with no effort levels, such as `gemini-pro-orchestrator`, ignores `effort`. With no model set, `agy` uses the model from its own settings and `effort` is ignored.

### Model tiers

Archon's `tiers:` map `large`, `medium` and `small` to a provider and model. This mapping follows Google's own positioning of its models, as of December 6, 2026:

| Tier | Model | `model:` | Suggested `effort:` |
| --- | --- | --- | --- |
| High (`large`) | Gemini 4 Carbon | `gemini-4-carbon` | `high` |
| Medium (`medium`) | Gemini 4 Neon | `gemini-4-neon` | `medium` |
| Low (`small`) | Gemini 4 Hydrogen | `gemini-4-hydrogen` | `low` |

```yaml
tiers:
  large:  { provider: agy, model: gemini-4-carbon,   effort: high }
  medium: { provider: agy, model: gemini-4-neon,     effort: medium }
  small:  { provider: agy, model: gemini-4-hydrogen, effort: low }
```

The element names do not show rank: Carbon is the strongest, Hydrogen the fast everyday model, and Neon sits between them. The tiers follow vendor positioning, not benchmarks.

`agy` also lists orchestrator models, which plan with one model and execute with another. Antigravity offers Gemini 4 Neon (the default), Gemini 4 Carbon or Claude Opus 5.5 as the planner, and Gemini 4 Hydrogen (the default), Gemini 4 Neon or Claude Sonnet 5.5 as the executor. Which pairing an orchestrator id uses is set in Antigravity, not by this plugin.

## Permissions

A turn run by Archon has nobody to answer `agy`'s permission prompts, so `assistants.agy.permissionMode` decides what `agy` may do:

| `permissionMode` | What `agy` is started with | Effect |
| --- | --- | --- |
| `bypass` (the default) | `--dangerously-skip-permissions` | **Every tool call is approved**: shell commands, file edits, network access. |
| `auto` | `--mode auto` | `agy`'s auto mode. Anything it would have asked about is denied. |
| `accept-edits` | `--mode accept-edits` | File edits are approved. Anything else it would have asked about is denied. |
| `plan` | `--mode plan` | `agy` plans and changes nothing. |
| `default` | no flag | `agy` follows its own settings. Anything it would have asked about is denied. |

**With `bypass`, `agy` can run any command and change any file your user account can, without asking.** That is the default because an unattended workflow otherwise stops at the first shell command, and it matches how Archon runs Claude and Codex. Use it where that is acceptable, such as inside Archon's worktree isolation on a machine you are willing to let an agent work on. Otherwise choose a stricter mode:

```yaml
assistants:
  agy:
    permissionMode: accept-edits
    settings:
      permissions:
        allow: ['command(git status)', 'command(bun test)']
```

When `agy` denies an action in a stricter mode, the turn still succeeds and the run shows an `agy.actions_denied` warning naming what was denied. Allow specific actions under `permissions.allow`, in `assistants.agy.settings` or in `agy`'s own `settings.json`.

Title generation always runs with `default` and with slash commands off, whatever the setting.

## Configuration

All keys are optional and go under `assistants.agy`.

| Key | Type | What it does |
| --- | --- | --- |
| `model` | string | Default model: an id from `agy models`, with or without its effort suffix. |
| `effort` | `low`, `medium`, `high`, `xhigh`, `max` | Default effort. |
| `permissionMode` | `bypass`, `auto`, `accept-edits`, `plan`, `default` | See [Permissions](#permissions). Default `bypass`. |
| `agyBinaryPath` | string | Path to the `agy` executable. The `AGY_BIN_PATH` environment variable wins over it. |
| `additionalDirectories` | list of strings | Extra workspace directories, one `--add-dir` each. |
| `sandbox` | boolean | Start `agy` with `--sandbox`, its own terminal restrictions. |
| `agent` | string | An `agy` agent name, passed as `--agent`. |
| `settings` | map | `agy` `settings.json` keys applied to each turn through `--settings`. Nothing is written to `agy`'s own files. |
| `disableSlashCommands` | boolean | Pass `--disable-slash-commands`, so a prompt that starts with `/` is plain text. |

`model`, `effort` and `permissionMode` are kept in a run's snapshot, so a resumed run behaves as its first attempt did. The other keys belong to one machine and are read fresh each time.

Without `AGY_BIN_PATH` or `agyBinaryPath`, the plugin looks for `agy` on `PATH`, then where the Antigravity installer puts it.

## What works with this provider

| Archon feature | Support |
| --- | --- |
| Session resume | Yes, through `agy --conversation`. |
| Structured output (`output_format`) | Best effort. The schema is passed to `agy --json-schema`; Archon validates the reply and asks the same session to correct it when it does not fit. |
| Effort | Yes, limited to the levels the model offers. |
| Token usage | Yes. `agy` reports no price, so no cost. |
| Tool calls in the run view | Yes, with each call's input and output. |
| Per-node environment variables | Yes. |
| Cancellation | Yes. `agy` is stopped: on Windows with its whole process tree, elsewhere with a termination signal, then a kill if it has not exited after three seconds. |
| MCP servers, hooks, skills, plugins, agents and tool restrictions set on a node | No. `agy` reads these only from its own configuration. |
| Cost limits, fallback model, session fork | No. |
| Container execution | No. `agy` runs on the Archon host. A node set to run in a container fails rather than run on the host. |
| Background work | Not reported. `agy` waits for its own background tasks before it finishes a turn, but says nothing about them while they run. |

`agy` has no system-prompt option, so a system prompt is placed ahead of the prompt in the same message.

## When a turn fails

Archon decides whether to retry, wait or stop from the class of a failure. This plugin takes the class only from facts it can check, never from the wording of an error message:

| Class | When |
| --- | --- |
| `misconfigured` | `agy` was not found or could not be started; `agy` refused its arguments; the model is not one `agy models` lists; the node asked for container execution. |
| `quota_exhausted` | The turn failed and `agy usage` shows the model's quota used up. The reset time is included when `agy` gives one, so Archon can resume the run then. |
| `transient` | `agy` ended without reporting a result, for example because it crashed. |
| `unknown` | `agy` reported an error that none of the above explains. Its message is kept as the evidence. |

A sign-in that has expired is reported as `unknown` with `agy`'s own message, because `agy` gives no separate signal for it. `archon doctor` shows the sign-in state directly.

`agy`'s error text is kept as evidence on the failure, with the value of any environment variable whose name looks like a secret blanked out. Prompt text, replies and `agy`'s output are never written to logs.

## Checks

`archon doctor` shows four checks for this provider:

- **Antigravity CLI**: where `agy` was found and its version.
- **Antigravity sign-in**: whether `agy usage` answers for a signed-in account, and how much quota is left.
- **Antigravity models**: how many models `agy` lists, and whether the model Archon resolved for the provider, or else `assistants.agy.model`, is one of them.
- **Antigravity permissions**: the permission mode in effect.

None of them calls a model.

## Terms of service

This section comes from an AI-assisted review of Google's terms that the author carried out, not from Google and not from a lawyer. It is not legal advice; read Google's terms yourself before relying on it.

### Why the plugin exists

The usual way to reach Gemini models from Archon is the Pi provider. Pi can sign in with a Google AI Pro or Ultra subscription (`pi /login`). It then keeps the OAuth token from a sign-in meant for Antigravity or the Gemini CLI and calls Google's backend from its own agent loop. The review found that this breaks Google's terms:

- Clause 6(a) of the December 2026 Antigravity Additional Terms bans using Antigravity credentials, such as OAuth tokens, in third-party software outside the official Antigravity runtime. The Gemini CLI terms say much the same.
- Accounts used this way have reportedly been locked with `403` errors citing a terms violation.

The same terms allow an outside orchestrator to start the unmodified official `agy` as a subprocess and give it tasks as an agent, with `agy` holding its own sign-in. This plugin is built to do only that.

### How it uses Antigravity

1. **It runs the official, unmodified `agy` binary as a separate process.** It does not reimplement Antigravity's API or patch the binary.
2. **It never reads or reuses `agy`'s login.** It does not open `agy`'s credential files and holds no OAuth token. The plugin declares no credentials to Archon, so Archon stores none for it.
3. **It treats `agy` as an agent, not a model endpoint.** `agy` keeps its own tool loop, permissions and settings. The plugin sends a prompt and reports what happened. Clause 6(b) of the same terms bans using the Antigravity runtime as a raw model proxy for another agent loop.

### What stays your responsibility

| Use | Status, according to the review |
| --- | --- |
| This plugin, running `agy` with its own sign-in | Allowed |
| Pi or another tool with a Gemini API key (`GEMINI_API_KEY`) or Vertex AI credentials | Allowed |
| Pi signed in with a Google subscription (`pi /login`) | Not allowed |
| `agy` behind an OpenAI-compatible endpoint, or registered as a model in Pi's `models.json`, so another agent loop gets its raw completions | Not allowed |

- **Leave `agy` unmodified.** Point `agyBinaryPath` or `AGY_BIN_PATH` only at Google's own `agy`, not at a wrapper that changes what it does.
- **Expect tighter limits on headless use.** Google reportedly limits headless `agy` runs more tightly than interactive sessions, so a workflow that fans out many `agy` nodes may be throttled. The plugin reports a used-up quota as `quota_exhausted` (see [When a turn fails](#when-a-turn-fails)).
- **Watch for changes.** Google has announced an official third-party sign-in for Google AI Ultra plans. Until it ships, subscription OAuth inside Pi or Archon stays outside the terms. Terms change; check them again before relying on this section.

## Limitations

- Reply text arrives a block at a time, not word by word, and `agy` prints no reasoning text.
- A resumed turn reports the tokens of its own steps. `agy`'s total for a resumed conversation counts every earlier turn too.
- The model `agy` actually used is not confirmed: `agy` reports back the id it was asked for.
- A failing custom model defined in `agy`'s own settings may be reported as `misconfigured` if `agy models` does not list it.
- Not yet observed with a real account, and so handled from `agy`'s documented formats only: a used-up quota, and an expired sign-in.
- Run against a real `agy` (1.5.25, and 1.6.1 for this release) on Windows x64 only. On Linux and macOS the CI workflow runs the tests with a stand-in for `agy`.

## Development

Needs [Bun](https://bun.sh) 1.4 or later. No `agy` and no Google account are needed for the tests, which run a stand-in for `agy` (`test/fixtures/fake-agy.ts`).

```sh
bun install
bun run check              # typecheck and every test
bun run build --host       # dist/archon-provider-agy-<os>-<arch> for this machine
bun run build              # all six release targets and dist/checksums.txt
bun run smoke              # against the real agy: three very small turns on gemini-4-hydrogen
bun run smoke --no-turns   # the same checks without calling a model
```

The tests cover the provider in process, the plugin over in-memory streams, and the compiled executable over its stdin and stdout. Each layer runs Archon's `runProviderConformance` suite, and the handshake tests check that a host on any protocol other than 8 is refused.

Layout:

- `src/`: the provider. `provider.ts` runs a turn, `stream.ts` maps `agy`'s events.
- `vendor/provider-contract/`: Archon's `@archon/provider-contract` from Archon 0.20.2, copied unedited (see `VENDORED.md`).
- `archon-plugin.json`: the manifest Archon reads.

### Release

Pushing a tag builds and publishes a release (`.github/workflows/release.yml`): the macOS executables on a macOS runner and the others on Linux, then `checksums.txt` over all six.

```sh
# set the same version in package.json first
git tag v0.2.0
git push origin v0.2.0
```

### Listing on archon.diy

The plugin index reads public GitHub repositories that carry the `archon-plugin` topic and have `archon-plugin.json` on the default branch. Add the topic under the repository's About settings. No pull request to Archon is needed, and `archon plugin add` works without the listing.

## License

MIT. See `LICENSE`. The vendored contract is Archon's, also MIT (`vendor/provider-contract/LICENSE`).

This project is not affiliated with or endorsed by Google or by the Archon maintainers. Antigravity and Gemini are trademarks of Google LLC.
