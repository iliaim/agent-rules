# agent-rules

The single, version-controlled home for rules and skills shared by every coding agent on this machine
(Claude Code and Codex), across all repos.

| Path | What it is | How agents load it |
|---|---|---|
| `engineering.md` | Global engineering rules | Claude: `@~/agent-rules/engineering.md` import in `~/.claude/CLAUDE.md`. Codex: `$CODEX_HOME/AGENTS.md` symlink |
| `skills/<name>/` | Global skills (`SKILL.md` + supporting files) | Symlinked from `~/.agents/skills/<name>` (and from there into `~/.claude/skills/`) |

Rules:

- Edit files here. The symlinks point here; never keep a second copy elsewhere. One rule lives in exactly one file.
- Project-specific rules belong in each project's own `AGENTS.md`, not here.
- Never commit secrets, tokens or personal data.
