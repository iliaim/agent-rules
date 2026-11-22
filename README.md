# agent-rules

The single, version-controlled home for rules and skills shared by every coding agent on this machine
(Claude Code and Codex), across all repos.

| Path | What it is | How agents load it |
|---|---|---|
| `engineering.md` | Global engineering rules | Claude: `@~/agent-rules/engineering.md` import in `~/.claude/CLAUDE.md`. Codex: `$CODEX_HOME/AGENTS.md` symlink |
| `skills/<name>/` | Global skills (`SKILL.md` + supporting files) | Symlinked from `~/.agents/skills/<name>` (and from there into `~/.claude/skills/`) |

Skills:

| Skill | State |
|---|---|
| `ask-smart-questions` | Active — shared research and necessity check, with Question, Decision needed, and Action required guidance loaded conditionally; linked into `~/.agents/skills/` and referenced from `engineering.md` |
| `track-work` | Active — issue and PR tracking with operation-specific references; linked into `~/.agents/skills/` and referenced from `engineering.md` (switched on 2026-09-26). Run its tests with `node --test skills/track-work/scripts/*.test.mjs` |

Setting up another Mac (the repo is private, so sign in with `gh auth login` first):

```bash
gh repo clone iliaim/agent-rules ~/agent-rules
mkdir -p ~/.agents/skills ~/.claude/skills
ln -s ~/agent-rules/skills/ask-smart-questions ~/.agents/skills/ask-smart-questions
ln -s ../../.agents/skills/ask-smart-questions ~/.claude/skills/ask-smart-questions
ln -s ~/agent-rules/skills/track-work ~/.agents/skills/track-work
ln -s ../../.agents/skills/track-work ~/.claude/skills/track-work
ln -s ~/agent-rules/engineering.md "${CODEX_HOME:-$HOME/.codex}/AGENTS.md"
```

Then add the line `@~/agent-rules/engineering.md` to `~/.claude/CLAUDE.md`. A skill added later is linked
the same two ways. For automatic Track Work updates, install the [Mac updater](scripts/macos/README.md).
It follows upstream `main` in its own Git store and supplies the same release to both clients.

Rules:

- Edit canonical skills here. The Mac updater's release directories are generated from this repository.
- Project-specific rules belong in each project's own `AGENTS.md`, not here.
- Never commit secrets, tokens or personal data.

For discovery, authority or cross-skill changes, use the small offline [smoke suite](evals/README.md).
Check its packet preparer with `node --test scripts/prepare-evals.test.mjs`; helper tests remain separate.

See the [question, decision and action review](docs/research/2026-10-23-ask-smart-questions.md) for the shared skill's design rationale, research and measured validation limits.
