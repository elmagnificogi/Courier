# Contributing to Courier

[Run Courier from source](README.md#从源码启动) · [Configure an IDE](docs/config.md) · [Build the Android app](docs/mobile.md#从源码构建) · [Build the relay](docs/relay.md#部署一台新的中转服务器)

## Getting Started

1. Fork the repository
2. Clone your fork locally
3. Use Node.js 22.13 or newer and run `npm ci --include=dev`.
4. For a bot or a custom IDE configuration, choose a [sample configuration](docs/config.md#配置文件) and copy it to `.env`. Keep credentials out of Git.
5. Run `npm run dev` and check [the local health endpoint](http://127.0.0.1:8787/health). Restart after editing the source.

## Development Workflow

```bash
# Run from source
npm run dev

# Lint
npm run lint

# Type check
npm run typecheck

# Full verify (lint + typecheck + build)
npm run verify
```

### Focused checks

Run `npm run version:next` once when preparing a new release. This updates both package files and Android, including its sequential `versionCode`. Minor and patch roll over after 9, so `0.8.9` becomes `0.9.0` and `0.9.9` becomes `1.0.0`.

| What changed | What to run from the repository root |
| --- | --- |
| Routing, menus or permissions | `npm run test:smoke` |
| Mobile service | `npm run test:mobile` |
| Windows supervisor or updater | `node scripts/test-watch.cjs` or `node scripts/test-upgrade.cjs` |
| Invitations | Build the relay for your local OS first, then run `npm run test:invite -- <path-to-relay-binary>` |
| Relay connection | Use [a separate test route](docs/relay.md#数据流和诊断) with `npm run test:relay -- <test-config-path>` |
| Release | `npm run verify:release` runs `verify`, `test:smoke` and `scan:secrets`. Use `npm run scan:secrets` to check tracked files separately. |

## Before Submitting a PR

1. **Run `npm run verify`** — all three checks (lint, typecheck, build) must pass with zero errors.
2. **Test your changes** — if you modified command routing, verify the affected `/command` works end-to-end with a live IDE.
3. **Run the preflight check** — `npx tsx scripts/cdp-preflight.ts` should still pass if you touched CDP or selector logic.
4. **Keep commits focused** — one logical change per commit.

## Code Style

- TypeScript strict mode
- ESLint enforced (see `eslint.config.mjs`)
- No unused variables or imports
- Prefer explicit error handling over silent catches
- Follow existing patterns in adjacent files

## Architecture Notes

- [src/index.ts](src/index.ts) starts the Windows supervisor or loads [src/service.ts](src/service.ts), which starts the worker.
- The platform adapters in `src/platform/` and `src/telegram/` receive messages. See [CommandRouter](src/platform/CommandRouter.ts) for shared commands and [localIm.ts](src/platform/localIm.ts) for local Codex and Cursor sessions.
- [src/mobile/](src/mobile/) handles pairing, the phone protocol, local clients and stored tasks. [TaskFlow.ts](src/tasks/TaskFlow.ts) defines task states shared across clients.
- **BridgeService** (`src/bridge/`) orchestrates IDE operations — don't put platform-specific logic here
- **CDP clients** (`src/cdp/`, `src/cursor/`, `src/windsurf/`) handle IDE-specific automation
- **Security** (`src/security/`) — inbound prompt filtering and outbound secret redaction

## Adding a New Platform Adapter

1. Create `src/platform/YourService.ts`
2. For an outbound connection, follow Discord or email in [src/service.ts](src/service.ts). For HTTP callbacks, register the route in [HealthServer.ts](src/health/HealthServer.ts).
3. Route commands through the shared `CommandRouter`
4. Add configuration keys to the schema in [src/config.ts](src/config.ts) and the relevant `.env.*.example` files.
5. Document setup and permissions in [docs/im.md](docs/im.md). Add any new callback to [docs/http.md](docs/http.md).

## Adding a New Command

1. Add the handler to `BridgeService` if it requires IDE interaction
2. Add routing in `CommandRouter.handle()`
3. Add Telegram-specific handling in `TelegramBotService` if needed
4. Update the relevant help text, smoke tests and [command guide](docs/commands.md).

## Selector Changes

If an IDE update breaks selectors:

1. Run `npx tsx scripts/cdp-preflight.ts` to discover new candidates
2. Update the built-in selector in the relevant automation client
3. Test with `/diag` to confirm match counts are non-zero
4. Document the IDE version that triggered the change

## Reporting Issues

- Include your IDE name and version (visible in `/diag` output)
- Include the output of `/diag` if it's a selector or CDP issue
- Include relevant bridge log output (set `LOG_LEVEL=debug` for verbose logs). Remove secrets and personal data before posting.

## License

By contributing, you agree that your contributions will be licensed under the MIT License.
