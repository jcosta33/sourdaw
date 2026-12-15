---
name: architecture-violations
description: >-
    Fix architecture violations by establishing the real boundary, not by gaming
    the validator. ALWAYS apply when a dependency-boundary check flags a violation,
    when restructuring a module or moving logic across layers, introducing a public
    surface, or auditing real-vs-cosmetic boundary compliance — even if the validator
    already passes. Skip net-new feature work inside an already-correct boundary,
    dependency upgrades, and non-architectural bug fixes.
---

## Purpose

This skill guards against validator gaming: code that passes the rules without preserving their meaning. A boundary that exists only to satisfy `pnpm deps:validate` is worse than no boundary — it hides the coupling it was supposed to expose.

## Core rules

### 1. Fix the violation properly — never hack around the rules

Establish the architecture so the code flows through the right boundary. Never: edit validation rules to silence findings; refresh an exact baseline without an intentional debt decision (new and stale baseline rows both fail); create non-contract barrels; move code into a fake use case, action, or projection to make an import legal; rename past the validator; dump forbidden logic into `src/helpers/` or `utils/` (`helpers-no-module-imports`, `utils-no-module-imports`); micro-split or mega-file without better ownership; keep unauthorized mutation behind an allowed import path.

**Why:** the architecture encodes non-negotiable DAW constraints. A green check that re-introduces the hazard — now invisible — is a regression.

For cycles and upward tier edges, follow [architecture rule 4](../architecture/SKILL.md#core-rules) for gate scope, tier ownership, and reasoned manifest allowances. Check the presentation-inclusive module graph when the dependency can close through a view or other presentation code. That cycle can escape both the file-level `no-circular` check and the `moduleTiers` gate. Trace the invoking code, imported export and operation it reaches to establish responsibility and runtime coupling: views and hooks may read foreign stores and call owner operations, while shell composition can read core contracts. Core code must not gain a reverse shell dependency. Route shared Arrangement operations through narrow Arrangement-owned paths without a runtime dependency back to their shell callers.

Runtime-computed imports of bundled or public assets require an output boundary, not just a source import check.
The decoder Vite build verifies the copied glue and its WASM sibling; desktop
release proof compares the packaged renderer to that same build output.

### 2. A boundary is only real if responsibility changes across it

Real compliance improves or preserves ownership, write discipline, runtime isolation, testability, truth-vs-projection separation, framework independence of business logic, and real-time safety. Pass-through laundering and renamed entry points with the same coupling are fake compliance.

**Why:** a layer that satisfies the validator while the logic still lives in the wrong place changed nothing architectural.

### 3. Stop after three failed attempts; reread the contracts

Three failed fix or compile attempts → discard the approach, reread the module contracts, choose a different strategy.

**Why:** repeated local patches on a wrong abstraction become shadow architecture faster than they converge.

### 4. Trace the blast radius before and after every move

Trace upstream callers and downstream dependencies. CI's TypeScript typechecks provide the exhaustive compiler check; inspect their result on the pull request.

**Why:** moving a symbol across a boundary breaks consumers you did not look at.

### 5. Restore the contract barrel — never route around it

Restore the owning module’s contract surface using [architecture rules 1–2](../architecture/SKILL.md#core-rules). Treat any new barrel or import route that leaves the private dependency intact as a failed repair.

### 6. A use case is a typed function, not a re-export — types stay local

```typescript
// ❌ laundering
export { getNextClipId } from '../repositories/clipIdCounter';

// ✅ real boundary (thin body OK)
export function getNextClipId(): string {
    return allocateClipIdFromCounter();
}
```

Apply the [use-case type and export rules](../architecture/SKILL.md#6-use-case-types-stay-private-one-function-per-file) when repairing the public surface.

**Why:** a re-export couples the consumer to the private symbol under a new path. The static ledger and scoped Oxlint rule catch supported forms, but a green check is not proof of ownership; see [enforcement limits](../../../docs/architecture/05-boundary-enforcement-limits.md).

### 7. One function per use-case file

Replace multi-export wrappers over a repository with individual, typed operations under [architecture rule 6](../architecture/SKILL.md#6-use-case-types-stay-private-one-function-per-file). A file split alone leaves the private dependency in place if the new files still re-export it.

### 8. Protect pure layers and RT paths when remediating

Never “fix” `business-no-presentations`, `repositories-no-business`, model/event/service/validator/transformer purity, or worklet isolation by path tricks — make the real move. Worklet depcruise rules apply only to code under `src/modules/<M>/worklets/**`. RT-adjacent code must not gain alloc, lock, UI, or shell leakage.

**Why:** pure-layer and RT rules exist because the wrong dependency is a product hazard, not a style preference.

### 9. One owner per authoritative write; a re-export is not a boundary

Multiple features casually mutating shared state destroy undo semantics. Each authoritative write has one owning module. A pure re-export that hands another module that write is laundering until a real typed boundary replaces it (rule 6); renaming or relocating the re-export changes nothing.

**Why:** shared state without ownership becomes corruption, and a re-export that passes the validator hides the second writer instead of removing it.

## References

- [docs/architecture/05-boundary-enforcement-limits.md](../../../docs/architecture/05-boundary-enforcement-limits.md) — laundering patterns and their closures.
- [docs/architecture/03-typescript-module.md](../../../docs/architecture/03-typescript-module.md) — contract-folder barrels and public surface.
- `.dependency-cruiser.cjs` + `scripts/check-dependency-boundaries.mjs` — main rules and exact main/reachability/type/test debt ratchet.
- `scripts/boundaries/dependency-cruiser.module-tiers.cjs` — module tier manifest for the baseline-free `moduleTiers` gate ([docs/architecture/03-typescript-module.md §7.5](../../../docs/architecture/03-typescript-module.md#75-module-tiers)).
