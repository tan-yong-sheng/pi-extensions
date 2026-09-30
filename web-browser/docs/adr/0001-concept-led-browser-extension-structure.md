---
status: accepted
---
# Concept-led browser extension module structure

The browser extension is organized by execution seam: `tools/` owns the public tool interface, `core/` owns backend-neutral command and result rules, `backends/` owns concrete adapters, `runtime/` owns process and path policy, and `lifecycle/` owns browser state and ownership policy. This structure was chosen to improve reviewer locality and preserve leverage through the existing `BrowserBackend` interface, which has two real adapters.

## Considered options

- Keep the flat file layout: rejected because backend, tool, runtime, and lifecycle knowledge remain difficult to locate.
- Split every large module into smaller files: rejected because moving code without a coherent concern would create shallow modules.

## Consequences

Folder moves should preserve behavior and imports should point toward the concept that owns the rule. Backend-specific cleanup and translation remain in their adapters; shared policy belongs in `core/`, `runtime/`, or `lifecycle/` only when both adapters genuinely use it.
