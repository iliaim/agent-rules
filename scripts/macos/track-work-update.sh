#!/bin/bash
set -euo pipefail
umask 077

state=${0%/*}
link=$1
repository="$state/upstream.git"
releases="$state/releases"
upstream=https://github.com/iliaim/agent-rules.git
export GIT_TERMINAL_PROMPT=0 GH_PROMPT_DISABLED=1

if [[ ! -L "$link" ]]; then
    printf 'Track Work update requires the installed symlink at %s\n' "$link" >&2
    exit 1
fi

if [[ ! -d "$repository" ]]; then
    /usr/bin/git init --bare --quiet --initial-branch=main "$repository"
fi
mkdir -p "$releases"

gh_bin=
for candidate in /opt/homebrew/bin/gh /usr/local/bin/gh /usr/bin/gh; do
    if [[ -x "$candidate" ]]; then
        gh_bin=$candidate
        break
    fi
done

# Fetch into a private branch so Git rejects a non-fast-forward upstream change.
fetch_args=(-C "$repository")
if [[ -n "$gh_bin" ]]; then
    fetch_args+=(
        -c credential.helper=
        -c "credential.https://github.com.helper=!$gh_bin auth git-credential"
    )
fi
/usr/bin/git "${fetch_args[@]}" \
    fetch --quiet --no-tags --no-recurse-submodules --no-write-fetch-head \
    "$upstream" refs/heads/main:refs/heads/main
revision=$(/usr/bin/git -C "$repository" rev-parse refs/heads/main)
tree=$(/usr/bin/git -C "$repository" rev-parse "$revision:skills/track-work")
release="$releases/$tree"

validate_release() {
    local directory=$1
    local file differences
    for file in SKILL.md scripts/issue.mjs; do
        if [[ ! -f "$directory/$file" || -L "$directory/$file" || ! -s "$directory/$file" ]]; then
            printf 'Track Work rejected %s: %s is missing, empty or not a regular file. See the agent-rules Mac recovery instructions.\n' "$directory" "$file" >&2
            return 1
        fi
    done
    # Reuse the Git tree as the manifest. The temporary index never touches a checkout.
    GIT_INDEX_FILE="$staging/index" /usr/bin/git -C "$repository" read-tree "$tree" || return 1
    differences=$(GIT_INDEX_FILE="$staging/index" /usr/bin/git -C "$repository" --work-tree="$directory" \
        diff --name-status --no-renames --no-ext-diff --no-textconv "$tree" --) || return 1
    if [[ -n "$differences" ]]; then
        printf 'Track Work rejected %s: files differ from release tree %s.\n%s\n' "$directory" "$tree" "$differences" >&2
        return 1
    fi
}

staging=
link_staging=
cleanup() {
    if [[ -n "$staging" ]]; then
        /usr/bin/find "$staging" -depth -delete
    fi
    if [[ -n "$link_staging" ]]; then
        /bin/rm -f "$link_staging/track-work"
        /bin/rmdir "$link_staging"
    fi
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM
staging=$(/usr/bin/mktemp -d "$state/staging.XXXXXXXX")

if [[ ! -d "$release" ]]; then
    mkdir "$staging/skill"
    /usr/bin/git -C "$repository" archive "$tree" | /usr/bin/tar -xf - -C "$staging/skill"
    validate_release "$staging/skill"
    /bin/mv "$staging/skill" "$release"
else
    validate_release "$release"
fi
if [[ $(/usr/bin/readlink "$link") == "$release" ]]; then
    exit 0
fi

# Rename in the link's own directory so readers see one complete release at a time.
link_dir=$(/usr/bin/dirname "$link")
link_staging=$(/usr/bin/mktemp -d "$link_dir/.track-work-update.XXXXXXXX")
/bin/ln -s "$release" "$link_staging/track-work"
/bin/mv -fh "$link_staging/track-work" "$link"
printf '%s Track Work updated to %s\n' "$(/bin/date -u '+%Y-%m-%dT%H:%M:%SZ')" "$revision"
