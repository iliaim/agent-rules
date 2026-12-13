# agent-rules (`core-workflow`)

MIT-licensed global engineering instructions and core coding-agent workflow skills (`track-work` and
`ask-smart-questions`), packaged for [Agent Skills](https://agentskills.io), Claude Code, Codex, and
Antigravity with zero hooks and zero runtime dependencies outside Node.js (`>=22`) and `gh`.

| Path | What it is | How agents load it |
|---|---|---|
| [engineering.md](engineering.md) | Global engineering rules | Claude: `@~/agent-rules/engineering.md` import in `~/.claude/CLAUDE.md`. Codex: `$CODEX_HOME/AGENTS.md` symlink |
| `skills/<name>/` | Global skills (`SKILL.md` + supporting files) | Native plugin install, `npx skills`, or symlinked from `~/.agents/skills/<name>` (and into `~/.claude/skills/`) |

## Skills

| Skill | State |
|---|---|
| [ask-smart-questions](skills/ask-smart-questions/SKILL.md) | Active — shared research and necessity check, with Question, Decision needed, and Action required guidance loaded conditionally; referenced from [engineering.md](engineering.md) |
| [track-work](skills/track-work/SKILL.md) | Active — GitHub issue and PR tracking, claims, triage, handoffs, evidence, and closure with operation-specific references; referenced from [engineering.md](engineering.md) |

## Installation

### 1. Universal Skills CLI (`npx skills`)

For any agent supporting the [Agent Skills](https://agentskills.io) standard (Claude Code, Codex, Antigravity, Cursor, and others):

```sh
npx skills add iliaim/agent-rules --all -g
npx skills update
```

### 2. Native plugin & unified marketplace manifests

This repository publishes multi-provider plugin manifests synchronized from root [plugin.json](plugin.json) (zero hooks, zero Python):

- **Claude Code** ([.claude-plugin/marketplace.json](.claude-plugin/marketplace.json), [.claude-plugin/plugin.json](.claude-plugin/plugin.json)):
  This repository's Claude marketplace exposes both `core-workflow` (`track-work`, `ask-smart-questions`) and `skills-ii` (`iliaim/skills_ii`):
  ```sh
  claude plugin marketplace add iliaim/agent-rules
  claude plugin install core-workflow@core-workflow
  claude plugin install skills-ii@core-workflow
  ```
  On Claude Code 2.1.275+, you can also install in one step from the CLI or chat:
  ```sh
  claude plugin install core-workflow --marketplace iliaim/agent-rules
  ```
  ```text
  /plugin install core-workflow --marketplace iliaim/agent-rules
  ```
- **Codex** ([.agents/plugins/marketplace.json](.agents/plugins/marketplace.json), [.codex-plugin/plugin.json](.codex-plugin/plugin.json)):
  This repository's Codex marketplace exposes `core-workflow` (`track-work`, `ask-smart-questions`), whereas the Claude marketplace above exposes both `core-workflow` and `skills-ii`:
  ```sh
  codex plugin marketplace add iliaim/agent-rules
  codex plugin add core-workflow@core-workflow
  codex plugin marketplace upgrade
  ```
- **Antigravity** ([plugin.json](plugin.json)):
  ```sh
  agy plugin validate . --strict
  ```
  Install or symlink the repository into `~/.gemini/config/plugins/core-workflow` (avoid installing duplicate copies into both `~/.gemini/config/plugins/` and `~/.agents/skills/`).

### 3. Local checkout & manual symlinks (including `engineering.md`)

```bash
git clone https://github.com/iliaim/agent-rules.git ~/agent-rules
mkdir -p ~/.agents/skills ~/.claude/skills
ln -s ~/agent-rules/skills/ask-smart-questions ~/.agents/skills/ask-smart-questions
ln -s ../../.agents/skills/ask-smart-questions ~/.claude/skills/ask-smart-questions
ln -s ~/agent-rules/skills/track-work ~/.agents/skills/track-work
ln -s ../../.agents/skills/track-work ~/.claude/skills/track-work
ln -s ~/agent-rules/engineering.md "${CODEX_HOME:-$HOME/.codex}/AGENTS.md"
```

Then add `@~/agent-rules/engineering.md` to `~/.claude/CLAUDE.md`. For automatic Track Work updates on macOS, install the [Mac updater](scripts/macos/README.md). It follows upstream `main` in its own Git store and supplies the same release to both clients.

## Rules

- Edit canonical skills here. The Mac updater's release directories are generated from `skills/track-work/` in this repository.
- Project-specific rules belong in each project's own `AGENTS.md`, not here.
- Never commit secrets, tokens, private project names, or personal host paths.

## Validation & tests

Run from the repository root with Node.js 22+:

```sh
node --test '**/*.test.mjs'
node scripts/sync-manifests.mjs --check
agy plugin validate . --strict
claude plugin validate --strict .
```

For discovery, authority or cross-skill changes, use the small offline [smoke suite](evals/README.md).
Check its packet preparer with `node --test scripts/prepare-evals.test.mjs`; helper tests remain separate.

See the [question, decision and action review](docs/research/2026-10-23-ask-smart-questions.md) for the shared skill's design rationale, research and measured validation limits.

## License

[MIT](LICENSE)
