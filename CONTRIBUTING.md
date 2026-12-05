# Contributing

Thanks for helping improve this extension collection. This is a small,
documentation-heavy repository: the bar for a change is "it works, and the
reason is written down".

## Setup

```sh
git clone https://github.com/tan-yong-sheng/pi-extensions
cd pi-extensions/extensions
bun install
```

The Pi host packages are peer dependencies and are intentionally not installed
by `bun install`; run `bun run sync-sdk` if your host SDK version drifts.

## Before you push

```sh
cd extensions
bun run typecheck
bun test
```

`bun run validate` runs the full chain, but it includes `watch-sdk`, which
needs a running Pi SDK. CI runs typecheck and tests only.

`lefthook install` from the repository root adds a pre-commit and pre-push
secret scan and the pre-push validation chain.

## Conventions

- Code style and extension conventions: `extensions/CODING_STANDARDS.md`.
- Repository layout and the allowlist `.gitignore`: the root `README.md`.
- Extension architecture: `extensions/AGENTS.md`.

## Commits and pull requests

- One logical change per pull request.
- Explain the problem in the description before the solution.
- Run the checks above and paste the result.
- A pull request that changes an extension's tool-pipeline hooks should also
  be driven inside a real Pi session; see
  `extensions/.agents/skills/verify-extensions/SKILL.md`.

## Reporting security issues

Please use the private reporting channel described in `SECURITY.md` rather
than opening a public issue.

## License

By contributing you agree that your contribution is licensed under the MIT
license of this repository. See `LICENSE`.
