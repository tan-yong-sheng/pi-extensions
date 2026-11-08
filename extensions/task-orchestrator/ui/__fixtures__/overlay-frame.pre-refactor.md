# Pre-refactor frame baseline

`overlay-frame.pre-refactor.snap` is copied byte-for-byte from commit
`d3044a8` (`test(task-orchestrator): pin the rendered frame before the render
refactor`), before commit `1c3c625` extracted the frame composer.

The SHA-256 of the copied fixture is:

```text
a0c5cbdeae98b99893d90a340803bc23e1319eb561628dc714f366d35ce73b91
```

The pin test reads this fixed fixture directly. It is not regenerated from the
current renderer, so a current-renderer regression cannot silently update the
baseline.
