# dotfiles — a mirror of `$HOME`

`~/.pi/agent/dotfiles/` is a **HOME mirror**: every path under it corresponds to the same relative path under `$HOME`.

```
~/.pi/agent/dotfiles/<rel>   $\mapsto$   $HOME/<rel>
```

Concrete example from this tree:

```
~/.pi/agent/dotfiles/.config/dcg/config.toml   $\mapsto$   $HOME/.config/dcg/config.toml
~/.pi/agent/dotfiles/.config/nono/profiles/pi.json   $\mapsto$   $HOME/.config/nono/profiles/pi.json
```

The leading dot and the folder structure are preserved exactly, so the tree can be deployed by copying or symlinking each file into `$HOME`.

## What is tracked here

Only configuration worth preserving across machines:

- `.config/dcg/config.toml` — dcg guard policy (enabled packs and per-rule decisions)
- `.config/dcg/packs/*.yaml` — external dcg guard packs (git hooks, PR merges, worktree removal, Bitwarden)
- `.config/dcg/.gitignore` / `.config/dcg/.kopiaignore` — this tree's own ignore rules
- `.config/nono/profiles/base.json`, `pi.json` — nono sandbox profiles

## What is deliberately NOT tracked

- `dotfiles/.config/dcg/pending_exceptions.jsonl` — per-machine dcg exception log (real cwd, timestamps, single-use state). Ignored by `dotfiles/.config/dcg/.gitignore`.
- `dotfiles/.config/dcg/selfheal-*.lock` — empty dcg lock file, local runtime state. Ignored by `dotfiles/.config/dcg/.gitignore`.

These are regenerated locally and carry no value in a shared tree.

## Deploying to `$HOME`

There is no single install script in this repo. Apply what you need, per-file:

```sh
# Symlink approach (one edit in the tree updates $HOME)
mkdir -p ~/.config/dcg ~/.config/nono/profiles
ln -sf ~/.pi/agent/dotfiles/.config/dcg/config.toml ~/.config/dcg/config.toml
ln -sf ~/.pi/agent/dotfiles/.config/nono/profiles/pi.json ~/.config/nono/profiles/pi.json

# Or copy the whole dcg tree
mkdir -p ~/.config/dcg
cp -r ~/.pi/agent/dotfiles/.config/dcg/. ~/.config/dcg/
```

Or deploy selectively with a loop from `~/.pi/agent/dotfiles`:

```sh
cd ~/.pi/agent/dotfiles
find . -type f ! -path './.config/dcg/pending_exceptions.jsonl' \
       ! -name 'selfheal-*.lock' | while read -r rel; do
  mkdir -p "$HOME/$(dirname "$rel")"
  ln -sfn "$PWD/$rel" "$HOME/$rel"
done
```

Review each file before linking — `.config/dcg/packs/` and `.config/nono/profiles/` encode real safety policy for this machine.
