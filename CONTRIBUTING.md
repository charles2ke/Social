# Contributing

Keep pull requests focused and include tests for behavioral changes. Follow the
README setup instructions, then run:

```sh
corepack pnpm install --frozen-lockfile
corepack pnpm db:generate
corepack pnpm lint
corepack pnpm typecheck
corepack pnpm test
corepack pnpm build
corepack pnpm e2e
corepack pnpm audit --audit-level high
```

Database tests require PostgreSQL; see the README's Development section for
connection settings. Playwright requires Chromium and its system dependencies.
Never commit credentials; report security issues privately as described in
[`SECURITY.md`](SECURITY.md).
