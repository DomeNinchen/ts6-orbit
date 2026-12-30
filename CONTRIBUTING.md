# Contributing to TS6 Orbit

Thanks for taking the time to contribute! This covers code changes — for bug reports and feature requests, use the [issue templates](.github/ISSUE_TEMPLATE); for questions or discussing an idea first, use [Discussions](https://github.com/DomeNinchen/ts6-orbit/discussions). Found a security vulnerability? See [SECURITY.md](SECURITY.md) instead of opening a public issue.

Want to help translate the WebGui instead of writing code? That happens on [Crowdin](https://crowdin.com/project/ts6forkmanager), not here — no repo setup needed.

## Project layout

This is a pnpm workspace with four packages under `packages/*`:

- **`backend`** — Node/Express API + WebSocket server, Prisma over SQLite. TypeScript, ESM.
- **`frontend`** — React + Vite + Tailwind SPA.
- **`sidecar`** — a standalone Go service (WebRTC video streaming), not part of the pnpm workspace.
- **`common`** — shared TypeScript types/constants used by both backend and frontend.

## Setting up a dev environment
You need Node.js 22.22 or newer (CI and the Docker images use Node 24) and pnpm. The sidecar needs Go (the version in `packages/sidecar/go.mod`); some of its tests also need `ffmpeg` on the PATH.

```bash
pnpm install
cp .env.example .env   # then set JWT_SECRET at minimum
pnpm db:generate
pnpm db:deploy         # apply the committed migrations to your dev database
pnpm db:seed
pnpm dev                # runs backend + frontend together
```

`common` needs to be built (or run via `pnpm dev`, which watches it) before backend/frontend pick up changes to it — they import its compiled output, not its source.

### Changing the database schema

The schema (`packages/backend/prisma/schema.prisma`) is applied through versioned Prisma migrations in `packages/backend/prisma/migrations/`. After editing the schema, create a migration with `pnpm db:migrate` (Prisma asks for a name, applies it to your dev database and generates the client) and commit the new `prisma/migrations/` folder with your change. Never run `prisma db push` against a database you care about. CI (and `pnpm test`) fails if `schema.prisma` has changes no migration captures.

For the sidecar, work in `packages/sidecar` directly with the normal Go toolchain (`go build`, `go test ./...`) — it isn't wired into the pnpm scripts.

## Before opening a PR

- `pnpm typecheck` (from the repo root) is the main automated check for backend/frontend/common. `pnpm test` runs the backend's unit tests (`*.test.ts` next to the code, Node's built-in `node:test` via `tsx`) and the frontend's (`packages/frontend/test/`); common has none yet. The Go sidecar has its own tests: `cd packages/sidecar && go test ./...`. Tests against a real TeamSpeak 6 server are named `*.itest.ts`: `scripts/ts6-test-server.sh` starts a throwaway server in Docker (Linux or WSL; it accepts the TeamSpeak licence for you), `pnpm --filter @ts6/backend test:ts6` runs them. Among them are the load and restart tests of the bot flows, which start a backend of their own on port 3102 and kill it on purpose. Start the server afresh before every run. After a change to how music bots play or connect, also run `pnpm --filter @ts6/backend test:two-bots` against such a server: one bot is kicked, stopped and started while a listener checks that the other one plays on without a gap. It needs `ffmpeg` and an otherwise idle computer, so CI does not run it. The tests of the web interface in a browser are in `packages/frontend/e2e/` (Playwright): build the common package and the frontend, start two servers with `scripts/ts6-test-server.sh 1` and `scripts/ts6-test-server.sh 2`, get the browser once with `pnpm --filter @ts6/frontend exec playwright install chromium`, then run `pnpm --filter @ts6/frontend test:e2e`. They start a backend of their own on port 3001 with a new, empty database, so stop your dev server first. Before every run, start both servers afresh, and build again after a change to the frontend or the common package. CI (`.github/workflows/ci.yml`) runs `pnpm typecheck`, `pnpm lint`, `pnpm test`, the tests against TeamSpeak, the browser tests, the sidecar's Go tests and the frontend production build (`pnpm --filter @ts6/frontend build`) on every PR.
- If you can, actually run the feature you changed against a real TeamSpeak server rather than relying on typecheck alone — a surprising number of bugs here only show up against the real protocol.
- Keep PRs focused on one change. A bug fix doesn't need to bring along an unrelated refactor.
- Update [CHANGELOG.md](CHANGELOG.md) with a short entry in the current month's section, at the top of the fitting subsection (New Features, Improvements, Security or Bug Fixes; anything an admin has to do when updating goes under Upgrade Notes). Follow the existing entries: **bold title** — what changed for the people using it — *the component versions* — link to the PR. Details belong in the PR description. If you're not sure how to phrase it, a rough description is still helpful — it can be tightened up in review.
- If your change is user-visible, mention in the PR description whether backend, frontend, and/or sidecar need a version bump (each is versioned independently) — again, doesn't have to be exact, just flag it.

## Code style

- TypeScript throughout backend/frontend/common; relative imports in the backend need explicit `.js` extensions (ESM requirement).
- `pnpm lint` ([oxlint](https://oxc.rs/docs/guide/usage/linter), rules in `.oxlintrc.json`) has to end without a finding; CI checks it on every PR. It needs the same preparation as `pnpm typecheck` (common package built, Prisma client generated). It checks for mistakes, not for style: match the style of the surrounding code. If a rule is wrong at one place, write `// oxlint-disable-next-line <rule> -- <reason>` above the line.
- Frontend UI is built from the existing Radix-based primitives in `packages/frontend/src/components/ui` rather than raw HTML elements or a new component library.
- No hard-coded UI text: new strings go through i18next with a key in `packages/frontend/src/locales/en/translation.json` (English is the source language), and in `de/translation.json` too if you can — otherwise it gets added in review. Don't edit the other languages; they come from [Crowdin](https://crowdin.com/project/ts6forkmanager).

## Questions about a specific area

The [Development wiki page](https://github.com/DomeNinchen/ts6-orbit/wiki/Development) goes deeper into the architecture (how the app talks to TeamSpeak, the bot flow engine, the music/voice bot internals) than this file does.
