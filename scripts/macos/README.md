# Track Work on macOS

The user LaunchAgent checks upstream `main` on the public `iliaim/agent-rules` repository at login and
every five minutes using a private Git store (using `gh` credentials automatically if `gh` is installed
in `/opt/homebrew/bin`, `/usr/local/bin`, or `/usr/bin`, and anonymous HTTPS otherwise). A complete
release replaces the shared skill symlink atomically.

> **Do not overlap with native plugin or `npx skills` installs:** Use this LaunchAgent only for the manual
> symlink layout (`~/.agents/skills/track-work`). If you install `core-workflow` via Claude Code / Codex /
> Antigravity plugins or `npx skills`, do not also run this updater, or clients may load duplicate skill
> definitions or overwrite managed symlinks.

Start from a checkout of the reviewed Agent Rules revision. Complete the initial skill links
in the [repository README](../../README.md), then install these files from the repository root.

```sh
track_work_dir="$HOME/Library/Application Support/Track Work"
track_work_plist="$HOME/Library/LaunchAgents/com.example.track-work-update.plist"
track_work_label="gui/$(id -u)/com.example.track-work-update"
mkdir -p "$HOME/Library/LaunchAgents"
mkdir -p -m 700 "$track_work_dir"
install -m 600 scripts/macos/track-work-update.sh "$track_work_dir/update.sh"
install -m 600 scripts/macos/com.example.track-work-update.plist "$track_work_plist"
plutil -replace ProgramArguments.1 -string "$track_work_dir/update.sh" "$track_work_plist"
plutil -replace ProgramArguments.2 -string "$HOME/.agents/skills/track-work" "$track_work_plist"
plutil -replace StandardOutPath -string "$track_work_dir/update.log" "$track_work_plist"
plutil -replace StandardErrorPath -string "$track_work_dir/update.log" "$track_work_plist"
plutil -replace WorkingDirectory -string "$track_work_dir" "$track_work_plist"
plutil -lint "$track_work_plist"
launchctl bootstrap "gui/$(id -u)" "$track_work_plist"
```

When migrating from an earlier LaunchAgent label, unload and remove the old job first (`launchctl bootout "gui/$(id -u)/<old-label>"` and remove its old `.plist` under `~/Library/LaunchAgents/`) before bootstrapping `com.example.track-work-update`.
When updating a loaded job's plist, run `launchctl bootout "$track_work_label"` before reinstalling it.
When only the updater script changes, install the reviewed script and let the existing job read it on its next run.
Use `launchctl print "$track_work_label"`, `tail "$track_work_dir/update.log"` and
`readlink "$HOME/.agents/skills/track-work"` to check the latest run, published Git revision and active tree.
Open fresh Codex and Claude sessions to confirm discovery.

If the updater rejects a damaged cached release, the log names the failing file. Pause the job with
`launchctl bootout "$track_work_label"`. If the current symlink is damaged, select the previous complete
release named by the earlier update log. The cache directory name is the output of
`git -C "$track_work_dir/upstream.git" rev-parse "<commit>:skills/track-work"`. Confirm that the selected tree
matches the tracked Git tree. Extract that tree with `git archive <tree>` into a private scratch directory
and compare it with the cached directory using `diff -rq`. Replace the shared symlink with a sibling temporary symlink and
`mv -fh`; Claude follows that same link. Confirm discovery in both clients.

To retry the current release, move the damaged cache directory aside after the shared symlink points to a
usable release. Bootstrap the job again with the command above. It will stage the missing tree before
switching the link. Keep the job paused for an intentional rollback until upstream is ready to install again.
