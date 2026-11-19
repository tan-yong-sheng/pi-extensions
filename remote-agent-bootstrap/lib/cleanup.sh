#!/usr/bin/env bash
# lib/cleanup.sh — remove temporary state without taking the caller's own
# cleanup with it.
#
# Why this file exists: a library that creates a temporary directory has to
# remove it when the command ends. The obvious way is `trap 'rm -rf "$dir"'
# EXIT`. That is wrong in a library: `trap ... EXIT` REPLACES the trap, so a
# script that had already set its own cleanup loses it. The evidence is
# concrete: a test script that trapped `rm -rf "$work"` and then sourced
# lib/api.sh kept its temporary directory forever, and hundreds of them
# were left behind in TMPDIR.
#
# rb_trap_add adds a command to the EXIT trap instead of replacing it. The
# previous trap is read back and kept, so both run when the command ends.
#
# Only the EXIT trap is used. A shell that is killed by a signal still runs
# its EXIT trap before it dies, so an interrupted command cleans up after
# itself.

# rb_trap_add COMMAND
#
# Add COMMAND to the shell's EXIT trap, keeping any command already there.
#
# Adding the same command twice is a no-op: the caller's trap is left alone
# rather than growing a duplicate on every call.
#
# COMMAND is added as written. A command that names a variable is expanded
# when the trap RUNS, not now: the caller may set the variable later.
#
# The trap is only extended in the shell that OWNS the cleanup. A subshell
# inherits the parent's EXIT trap, and a subshell that adds to it would
# delete the parent's temporary directory when the subshell exits. A
# subshell therefore replaces the inherited trap with its own command
# instead of chaining: the parent's cleanup still belongs to the parent.
#
# A subshell may register MORE THAN ONE cleanup of its own, and every one
# of them has to run. That is the case a script that sources two
# cleanup-aware libraries hits: the first library registers its scratch
# directory, the second registers its own, and the second must not throw
# the first one away. So a subshell drops the INHERITED trap exactly once
# — on its first registration — and chains every registration after that
# to its own.
#
# The shell depth is what tells the two apart. RB_TRAP_SHELL_DEPTH holds
# the depth that the registrations in the current shell belong to. A
# subshell that inherits a depth other than its own is looking at an
# ancestor's registrations and drops them; a shell that sees its own depth
# is looking at its own registrations and chains them.
#
# BASH_SUBSHELL is the test for "am I in a subshell". It is 0 at the top
# level and greater than 0 in a subshell or a command substitution. It
# exists in Bash 3.2, which macOS still ships, so this works on the
# oldest shell the kit supports.
#
# BASHPID would also work, but it arrived in Bash 4.0. Its fallback,
# $$, does not change inside a subshell on Bash 3.2, so the test would
# silently never fire there.
# The shell depth that the registrations in this shell belong to. Empty
# until the first registration. A subshell inherits the parent's value,
# which is how a subshell recognizes an ancestor's registrations.
# Set only when unset: a second source of this file must not reset the
# bookkeeping a first source (or an earlier registration) already made.
if [ -z "${RB_TRAP_SHELL_DEPTH+set}" ]; then
  RB_TRAP_SHELL_DEPTH=""
fi

# The commands this shell registered through rb_trap_add, one per line.
# Duplicate detection is an exact line match against this list, not a
# substring match against the whole trap body: a substring test skipped
# a registration whenever its text appeared inside a longer command.
# Reset whenever the trap body is not this shell's own (a foreign
# subshell), because the inherited registrations do not apply there.
if [ -z "${RB_TRAP_COMMANDS+set}" ]; then
  RB_TRAP_COMMANDS=""
fi

# rb_trap_body — print the body of the current EXIT trap, unquoted.
#
# The body is read as text, never executed while it is being read.
# `trap -p EXIT` prints it in shell-quoted form, for example:
#   trap -- 'rm -rf "$work"' EXIT
# The body is quoted for the shell, so it can be read back safely.
#
# Prints nothing when no EXIT trap is set.
rb_trap_body() {
  local previous quoted
  previous="$(trap -p EXIT)"
  [ -n "$previous" ] || return 0
  quoted="${previous#trap -- }"
  quoted="${quoted% EXIT}"
  # Unquote the body WITHOUT running it. `eval "printf '%s' $quoted"`
  # evaluates a printf, not the body, so the body is never executed here
  # — evaluating the body directly would run the caller's cleanup at the
  # wrong moment, deleting what the caller was still using.
  eval "printf '%s' $quoted"
}

rb_trap_add() {
  local command="${1:-}" body depth

  if [ -z "$command" ]; then
    echo "rb_trap_add: empty command" >&2
    return 1
  fi

  depth="${BASH_SUBSHELL:-0}"

  # The top-level shell owns the trap it inherited: the caller set it, and
  # the caller still expects it to run. A subshell does not own the trap it
  # inherited: running it would delete state the parent is still using. So
  # a subshell keeps the inherited trap only when it is its own — that is,
  # when a registration in this shell already replaced it.
  if [ "$depth" -eq 0 ] || [ "${RB_TRAP_SHELL_DEPTH:-}" = "$depth" ]; then
    body="$(rb_trap_body)"
  else
    body=""
    # A foreign subshell does not own the inherited trap, so the commands
    # registered here start a fresh list.
    RB_TRAP_COMMANDS=""
  fi
  RB_TRAP_SHELL_DEPTH="$depth"

  # Already registered by this shell: nothing to add. The comparison is
  # line-exact against RB_TRAP_COMMANDS; the whole-body equality check
  # covers a caller that set the identical trap itself.
  if [ "$body" = "$command" ]; then
    return 0
  fi
  case "
${RB_TRAP_COMMANDS-}
" in
    *"
$command
"*) return 0 ;;
  esac

  local added="$command"
  if [ -n "$body" ]; then
    # Join with a newline, not "; ": a caller trap that ends in "&" or a
    # trailing comment would otherwise swallow or break the addition.
    command="$body
$command"
  fi

  if [ -n "${RB_TRAP_COMMANDS-}" ]; then
    RB_TRAP_COMMANDS="$RB_TRAP_COMMANDS
$added"
  else
    RB_TRAP_COMMANDS="$added"
  fi

  # shellcheck disable=SC2064
  trap "$command" EXIT
}
