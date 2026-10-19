# Extensions

Personal Pi extensions in `~/.pi/agent/extensions/`. Start with `README.md` for install and use.

- Implementing → `CODING_STANDARDS.md` in this directory.
- Reviewing → `CODING_STANDARDS.md` plus `.opencodereview/rule.json`.
  - `MANAGED_BY_THIRD_PARTY` files (`lib/managed.ts`) are excluded from `ocr` review via `.opencodereview/rule.json` `exclude`; `lib/managed-coverage.test.ts` pins that list to `lib/managed.ts`, so a new managed path is added to `lib/managed.ts` and `rule.json` `exclude` in the same change.
- Validating → `package.json` scripts.
- Adding an external binary → `DEPENDENCIES.md`.
- Working in `bg-tasks/` → `bg-tasks/AGENTS.md`.
- Working in `secret-guard/` → `secret-guard/AGENTS.md`.

## Agent skills

### Issue tracker

Issues live in this repo's GitHub Issues via `gh`. See `docs/agents/issue-tracker.md`.

### Domain docs

Single-context. See `docs/agents/domain.md`.
