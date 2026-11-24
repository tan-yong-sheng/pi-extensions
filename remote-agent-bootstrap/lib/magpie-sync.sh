# magpie-sync component helpers — control plane only.
#
# scripts/magpie-sync.sh runs ON THE TARGET and is self-contained; this file
# holds the deploy.sh side of the component: reading [services.magpie.sync]
# out of the config, staging its two secrets, and invoking the target script
# with the parsed values. deploy.sh sources it; nothing here is sent to a
# machine.
#
# The sync boundary itself is docs/ADR-016-fleet-sync-carries-the-library-only.md:
# a fleet machine takes the library only, read-only, and never receives a
# provider key or a sign-in.

# load_magpie_sync — print `export NAME=value` lines for the
# [services.magpie.sync] values scripts/magpie-sync.sh consumes.
#
# Same contract as load_control: a value already in the environment wins,
# so the operator's shell overrides the file. When the table is absent or
# disabled the variables are exported empty and scripts/magpie-sync.sh skips
# the step with a notice.
#
# The two secrets (secret_access_key, passphrase) are NOT exported here:
# they are target-plane values, and ADR-009 decision 6 keeps those out of
# the environment. stage_magpie_sync_secrets reads them from the parsed
# config at deploy time, exactly like the gateway key.
#
# jq emits one value per line, in this order:
#   enabled, transport, sub.url, sub.endpoint, sub.region, sub.path_style,
#   sub.access_key_id, sections-csv, keys, follow, auto_minutes
# All are space-free (URLs, key ids, csv lists, yes/no/on/off, numbers),
# so the line-per-value split is safe. read -r in a loop, not mapfile:
# the kit also runs on macOS's bash 3.2, which has no mapfile.
#
# `enabled` comes first so the target script can tell "not configured"
# (skip) apart from "configured but incomplete" (fail): a missing url or
# an unsupported transport must not pass as a successful deploy.
# `sections` defaults to library when the key is absent, and stays empty
# for an explicit empty list or a non-list, which the target script
# rejects - sections is a positive allowlist, never a default.
load_magpie_sync() {
  local vals
  vals="$(rb_config_parsed "$CONFIG_FILE" 2>/dev/null | jq -r '
    .services.magpie.sync // {} |
    if .enabled == true then
      (.transport // "s3") as $t |
      (.[$t] // {}) as $sub |
      [
        "yes",
        $t,
        ($sub.url // ""),
        ($sub.endpoint // ""),
        ($sub.region // "auto"),
        (if ($sub.path_style // false) then "yes" else "no" end),
        ($sub.access_key_id // ""),
        (if (.sections | type) == "array" then (.sections | join(","))
         elif .sections == null then "library"
         else "" end),
        (if (.keys // false) then "yes" else "no" end),
        (if (.follow == null or .follow) then "on" else "off" end),
        ((.auto_minutes // 0) | tostring)
      ]
    else ["no"] end | .[]
  ' 2>/dev/null)" || vals=""
  local -a fields=()
  if [ -n "$vals" ]; then
    while IFS= read -r line; do
      fields+=("$line")
    done <<< "$vals"
  fi
  while [ "${#fields[@]}" -lt 11 ]; do fields+=(""); done
  local -a names=(
    MAGPIE_SYNC_ENABLED MAGPIE_SYNC_TRANSPORT MAGPIE_SYNC_URL
    MAGPIE_SYNC_ENDPOINT MAGPIE_SYNC_REGION MAGPIE_SYNC_PATH_STYLE
    MAGPIE_SYNC_ACCESS_KEY_ID MAGPIE_SYNC_SECTIONS MAGPIE_SYNC_KEYS
    MAGPIE_SYNC_FOLLOW MAGPIE_SYNC_AUTO_MINUTES
  )
  local i n
  for i in "${!names[@]}"; do
    n="${names[$i]}"
    [ -n "${!n:-}" ] && continue
    printf 'export %s=%q\n' "$n" "${fields[$i]:-}"
  done
}

# stage_magpie_sync_secrets — stage the two sync secrets on the target and
# print the staged paths (leading-space separated, one line) so deploy_host
# can add them to its cleanup list. Prints nothing when sync is not
# configured or a dry run is in progress. Always returns 0: a missing
# secret is reported loudly by scripts/magpie-sync.sh on the target, not
# here.
stage_magpie_sync_secrets() {
  [ "$DRY_RUN" != true ] || return 0
  [ -n "${MAGPIE_SYNC_URL:-}" ] || return 0
  local transport="${MAGPIE_SYNC_TRANSPORT:-s3}"
  # Only s3 is implemented. Staging secrets for a transport the target
  # script will not use leaves them in /tmp for no reason.
  [ "$transport" = "s3" ] || return 0
  local secret pass out=""
  secret="$(rb_config_get "services.magpie.sync.$transport" secret_access_key "$CONFIG_FILE")"
  pass="$(rb_config_get "services.magpie.sync.$transport" passphrase "$CONFIG_FILE")"
  if [ -n "$secret" ] && stage_secret /tmp/.mg_sync_secret "$secret"; then
    out="$out /tmp/.mg_sync_secret"
  fi
  if [ -n "$pass" ] && stage_secret /tmp/.mg_sync_pass "$pass"; then
    out="$out /tmp/.mg_sync_pass"
  fi
  [ -n "$out" ] && printf '%s' "$out"
  return 0
}

# deploy_magpie_sync_component — run scripts/magpie-sync.sh on the target
# with the values load_magpie_sync exported. The variables may be unset
# when sync is not configured; scripts/magpie-sync.sh then skips.
deploy_magpie_sync_component() {
  remote_run_script "$SCRIPTS_DIR/magpie-sync.sh" \
    "${MAGPIE_SYNC_TRANSPORT:-}" "${MAGPIE_SYNC_URL:-}" \
    "${MAGPIE_SYNC_ENDPOINT:-}" "${MAGPIE_SYNC_REGION:-}" \
    "${MAGPIE_SYNC_PATH_STYLE:-}" "${MAGPIE_SYNC_ACCESS_KEY_ID:-}" \
    "${MAGPIE_SYNC_SECTIONS:-}" "${MAGPIE_SYNC_KEYS:-}" \
    "${MAGPIE_SYNC_FOLLOW:-}" "${MAGPIE_SYNC_AUTO_MINUTES:-}" \
    "${MAGPIE_SYNC_ENABLED:-}"
}
