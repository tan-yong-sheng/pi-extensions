# task-orchestrator

Durable background tasks for Pi: pueue daemon adapter + one tool + one inspector.
Modules are grouped by seam: `backend/` (pueue + groups), `model/` (state,
labels, chains), `dispatch/`, `subagents/`, `delivery/`, and `ui/`.

- Implementing → `CODING_STANDARDS.md` in this directory.
- Changing delivery / dispatch / overlay seams → `docs/adr/ADR-0001-no-broad-pi-sdk-abstraction.md`.
- Changing the subagent status channel → `docs/adr/ADR-0015-subagent-status-over-osc-7501.md`.
- Tunables (`BG_TASKS_*`) → `../README.md` env knobs.
- Static-analysis gates → `.fallowrc.json` in this directory.
