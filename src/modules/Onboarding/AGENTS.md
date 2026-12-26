# Onboarding module — Agent Guidelines

First-time user tour progression, step navigation, spotlight UI target highlighting, and onboarding completion state persistence (project creation belongs to Project; help guides belong to Workspace).

## Public Contract Surface

Public surface: `useCases/index.ts`, `stores/index.ts`, `presentations/views/index.ts`.

## Key Subsystems

- **Tour State Store**: Manages current active step index, total steps, spotlight targets, and tour visibility (`stores/onboardingStore.ts`).
- **Step Transitions**: `useCases/` starts, advances, regresses and dismisses the tour and answers whether it was completed.
- **Tour Presentation**: Modal/popover overlay displaying guided workflow tooltips anchored to workspace elements (`presentations/views/OnboardingTour.tsx`).

## Invariants & Traps

- **Completion Persistence**: Tour completion is stored in the owner repository as raw `localStorage` key `wd:onboarding-completed` (`1` means completed) to avoid re-triggering on subsequent visits unless explicitly restarted. Read denial is treated as completed; refused writes must not interrupt tour events.
- **Non-Blocking Interaction**: Tour dismissal and navigation must never interrupt audio playback, track editing, or project loading.
- **Target Selector Stability**: Spotlight targets rely on DOM data-attributes or element selectors; verify selectors remain synchronized with UI component updates.

## Verification

Nightly owns the complete unit suite and its coverage; PR CI owns the broader crate suites. Locally run only the exact changed spec or filtered Rust test.

```bash
pnpm guard --profile focused -- pnpm test:run <changed-spec>
```
