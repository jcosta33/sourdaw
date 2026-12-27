---
name: llm-action-bridge
description: >-
    Route AI-generated intent through a typed, validated action registry before it
    touches DAW state. ALWAYS apply when building or reviewing copilot/AI features,
    prompt handling, voice-command flows, structured-output parsing, or tool/action
    registries — even if the change looks like a small prompt tweak or one new
    action. Skip non-AI feature work, model/inference tuning with no action
    execution, and UI styling.
---

## Purpose

The AI layer interprets intent and emits structured actions. It never mutates app state directly. Free-form tool calls into stores, engine, or DOM are how model mistakes become irreversible project damage.

## Rules

### 1. The model outputs actions, not mutations

Model output is structured actions, or a plan of actions — never ad-hoc store writes, engine calls, or React setState. Execution goes through the normal command/action boundary after validation.

**Why:** unconstrained model writes bypass undo, ownership, and every domain invariant.

**Enforced by:** `src/modules/Command/useCases/__tests__/agentControlBoundary.spec.ts` (voice route only; does not cover other AI callers).

### 2. The action registry is explicit

Every executable AI action is a named, typed entry with a known payload shape and an owning execution path. Never execute model output as code or shell. Grow the registry one validated action at a time — never start from "the chatbot can do anything". Start with actions that map to existing commands.

**Why:** an open-ended tool surface is an open-ended corruption surface.

**Enforced by:** `src/modules/Command/useCases/__tests__/executableAppActionRegistry.spec.ts` and `src/modules/Command/useCases/__tests__/commandRegistryCompleteness.spec.ts`.

### 3. Separate planning from execution

Planning (prompt → proposed actions) is separate from execution (validate → run through the app boundary). Never execute as a side effect of parsing.

**Why:** conflating plan and execute makes partial failures and user confirmation impossible.

### 4. Validate all model output before execution

Check structure, bounds, ID existence, and capability before any write. A rejected action must not partially apply.

**Why:** models emit confident nonsense; validation is the last line before truth mutates.

**Enforced by:** `src/modules/Command/useCases/__tests__/commandBatchPreflight.spec.ts` (rejection before the first handler effect).

### 5. Inference placement is free; execution placement is fixed

Where the model runs — cloud, local, browser — can vary. Where actions execute cannot: always the same validated path as non-AI code.

**Why:** a privileged AI write path that skips Command/use cases is a second architecture.

### 6. Actions are specific, undoable, and cheap to validate

Each registry entry names one bounded effect: declared typed arguments, the target capabilities each argument must satisfy, and a risk level (`ExecutableAppActionRisk` in `executableAppActionRegistry.ts`). Prefer several small actions over one broad action, and give each a replay (undo) path through the command boundary.

**Why:** vague mega-actions cannot be validated, undone, or explained.

**Enforced by:** `src/modules/Command/useCases/__tests__/executableAppActionRegistry.spec.ts` (valid risk level and unique action type; does not verify specificity or undoability).

### 7. Gate risky operations behind confirmation

Require explicit user confirmation before destructive actions, multi-target or bulk changes, ambiguous target selection, surprising side effects, and expensive or irreversible workflows.

The shape is: AI proposes → validation → confirm if required → execute → observe.

**Why:** bulk delete from a bad parse is worse than a refused action.

**Enforced by:** `src/modules/Command/useCases/__tests__/commandRegistryCompleteness.spec.ts` (confirmation required whenever risk is not `bounded-reversible` for every registered command; does not verify confirmation reason text; `src/modules/Command/useCases/__tests__/appActionExecutionPolicy.spec.ts` and `src/modules/Command/useCases/__tests__/commandApprovalBoundary.spec.ts` cover execution policy and approval binding, not the registration map).

### 8. Make AI execution observable

For any prompt, answer: what the model proposed, what validation accepted, what actually executed, and what failed and why.

**Why:** without those four answers, partial model wrongness is undiagnosable.

### 9. Validate structured execution contracts, not English prose

Admit tool calls and batches through typed `Command` schema, bounds, ID existence, capability, and `$binding` validation (plus creation budgets and selective MIDI guards). Do not add hand-rolled English prose parsers or regex grounding gates to re-check model intent against request wording. See [ADR 0076](../../decisions/0076-retire-prose-parsing-and-unlock-hosted-vibe-mixing.md).

**Why:** brittle regexes over phrasing misread valid musical requests without strengthening the real execution boundary, which is typed validation before any write.

### 10. Enforce locks from explicit ID-typed records

Enforce edit protections from explicit ID-typed `ProductionBrief.locks` and persisted `protectionFacts` on confirmation snapshots. Never infer lock or exclusion authority by parsing English prose with regexes. See [ADR 0076](../../decisions/0076-retire-prose-parsing-and-unlock-hosted-vibe-mixing.md).

**Why:** explicit ID-typed locks remain exact, inspectable, and enforceable across confirmation and approval without fragile wording heuristics.

### 11. Surface structured constraints, diffs, and audition before atomic undo

Carry optional structured proposal `constraints` and `protectedTargetIds` through acoustic verification (`MetricGoal` and invariant checks), and surface changes transparently on confirmation cards with diffs, preview proof bindings, and A/B audio audition, backed by atomic CRDT undo and `revertVibeRun`. See [ADR 0076](../../decisions/0076-retire-prose-parsing-and-unlock-hosted-vibe-mixing.md).

**Why:** letting the musician inspect the concrete diff and hear the preview — with guaranteed atomic reversal — protects the project more reliably than brittle text gates.
