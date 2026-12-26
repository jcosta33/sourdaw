# src/app — Agent Guidelines

Application composition root: dependency registration, DI container initialization, global command handler aggregation, router configuration, and bootstrap lifecycle.

## Domain Ownership

- Owns top-level DAW bootstrap sequence (`bootstrap.ts`, `main.tsx`, `App.tsx`).
- Owns central dependency injection registry (`registerDependencies.ts`, `registerGlobalErrorHandlers.ts`).
- Owns global command handler map aggregation (`getProductionCommandHandlerMaps.ts`, `captureCommandBatchPreflightState.ts`).
- Owns the agent production-readiness evaluation (`getAgentProductionReadiness.ts`): a phase is `blocked` by any unmet earlier phase regardless of its own gate, and a completion claim requires every phase `passed` and an empty command-ledger uncovered-category list.
- Owns TanStack Router instance (`router.ts`) and global React Query client (`queryClient.ts`).
- Does not own domain business logic or direct audio synthesis (delegated to `src/modules/*`).

## Architecture & Boundary Invariants

- **Contract Barrel Imports Only**: `src/app/` is the composition root and may import from `src/modules/*` exclusively via the 4 public contract barrels (`useCases/`, `stores/`, `events/`, `presentations/views/`), handler registrations, and the `ports/` barrels that carry registered-port fills (ADR 0075), which only `src/app/` and test helpers may import. Deep imports into private module internals are strictly forbidden.
- **Universal Handler Registration**: All domain mutation handlers must register into the `Command` kernel during bootstrap, enabling single-entrypoint execution via `executeAppAction`.
- **No Circular Bindings**: Handlers and stores registered in bootstrap must avoid direct circular instantiation loops.

## Project identity inspection

- Active track alternatives retain a stored clip snapshot that can lag live edits. Identity inspection must recognize the active snapshot by its enclosing track's valid active alternative ID, while still detecting duplicates within that snapshot, in inactive alternatives, and across live owners. Exercise duplicated audio tracks through a move and saved-project reload, including raw document and cold projection evidence.

## Verification

Nightly owns the complete unit suite and its coverage; PR CI owns the broader crate suites. Locally run only the exact changed spec or filtered Rust test.

```bash
pnpm guard --profile focused -- pnpm test:run <changed-spec>
```
