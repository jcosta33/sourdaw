---
type: adr
id: 0076
title: Retire hand-rolled prose parsing and unlock hosted vibe-mixing
status: accepted
date: 2026-12-26
owner: The Sourdaw team
sources:
    - .agents/decisions/0041-llm-batch-local-track-and-clip-bindings.md
    - .agents/decisions/0042-high-level-intent-compiles-through-the-bounded-catalog.md
    - .agents/decisions/0043-midi-transforms-compile-to-add-notes-through-the-command-registry.md
    - .agents/skills/llm-action-bridge/SKILL.md
    - src/modules/AiRuntime/useCases/applicationOwnedToolLoop.ts
    - src/modules/AiRuntime/useCases/promptPlanning/fastPromptPlanning.ts
    - src/modules/AiRuntime/useCases/promptPlanning/resolvePromptPlanning.ts
    - src/modules/AiRuntime/useCases/promptPlanning/runProviderPlanning.ts
    - src/modules/AiRuntime/useCases/projectPlanningProviderToolSchemas.ts
    - src/modules/AiRuntime/useCases/prepareCreativeInterpretationCatalog.ts
    - src/modules/AiRuntime/useCases/admitCreativeInterpretation.ts
    - src/modules/AiRuntime/useCases/validateCommandBatchProposal.ts
    - src/modules/AiRuntime/useCases/agentReference/bridgeGroundedLlmToolCalls.ts
    - src/modules/AiRuntime/useCases/agentReference/BatchLocalActionIdentity.ts
    - src/modules/AiRuntime/useCases/agentReference/batchLocalBindingProducers.ts
    - src/modules/AiRuntime/useCases/agentReference/materializeBatchLocalActionIdentities.ts
    - src/modules/AiRuntime/useCases/agentReference/projectBatchLocalCreation.ts
    - src/modules/AiRuntime/useCases/agentReference/isAgentReferenceCapabilityCandidate.ts
    - src/modules/AiRuntime/useCases/agentReference/proposalCommandShape.ts
    - src/modules/AiRuntime/useCases/agentReference/proposalProtection.ts
    - src/modules/AiRuntime/useCases/agentReference/findTargetOwnerTrackIds.ts
    - src/modules/AiRuntime/useCases/agentReference/withBatchBriefRoles.ts
    - src/modules/AiRuntime/useCases/agentReference/resolveWorkflowTrackIds.ts
    - src/modules/AiRuntime/useCases/agentReference/freezeWorkflowNativeLiteralUses.ts
    - src/modules/AiRuntime/useCases/agentReference/groundingStrategies/escapeRegExp.ts
    - src/modules/AiRuntime/useCases/perceptualConstraints/findExcludedDimensionEdit.ts
    - src/modules/AiRuntime/useCases/perceptualConstraints/perceptualConstraintInvariants.ts
    - src/modules/AiRuntime/useCases/perceptualConstraints/withPerceptualConstraintAuthority.ts
    - src/modules/AiRuntime/useCases/perceptualConstraints/describePerceptualConstraintFailure.ts
    - src/modules/AiRuntime/useCases/perceptualConstraints/readPerceptualConstraintGoals.ts
    - src/modules/AiRuntime/models/PerceptualConstraint.ts
    - src/modules/AiRuntime/validators/readPerceptualConstraintReading.ts
    - src/modules/AiRuntime/transformers/unionPerceptualConstraintReadings.ts
    - src/modules/AiRuntime/useCases/metricGoalStateCodec.ts
    - src/modules/AiRuntime/transformers/promptParser/parsing.ts
    - src/modules/AiRuntime/transformers/promptParser/selectedClipReference.ts
    - src/modules/AiRuntime/transformers/promptParser/findDeniedPromptIntent.ts
    - src/modules/AiRuntime/useCases/agentRequestOrchestration/readApprovedProtectionFailure.ts
    - src/modules/AiRuntime/stores/pendingActionConfirmationStore.ts
    - src/modules/AiRuntime/useCases/bindMeasuredPreviewToBatch.ts
    - src/modules/AiRuntime/useCases/agentRunWorkLease.ts
    - src/modules/AiRuntime/useCases/revertVibeRun.ts
    - src/modules/AiRuntime/presentations/views/MeasuredPreviewAudition.tsx
    - src/modules/AiRuntime/models/CreativeInterpretation.ts
    - src/modules/AiRuntime/models/WorkflowCapability.ts
    - src/modules/AiRuntime/useCases/planWholeProjectVibeRun.ts
    - src/modules/AiRuntime/useCases/executeBriefCompile.ts
    - src/modules/AiRuntime/useCases/vibeRun/chooseVibeBatchValues.ts
    - src/modules/AiRuntime/models/AnswerRespond.ts
    - src/modules/AiRuntime/useCases/composeMeasuredAnswer.ts
    - src/modules/AiRuntime/models/AgentDataPolicy.ts
    - src/modules/AiRuntime/useCases/deferredAgentCapabilities.ts
    - src/modules/AiRuntime/repositories/cloudLlm/cloudInference/generateAnthropicToolCalls.ts
    - src/modules/AiRuntime/repositories/cloudLlm/cloudInference/generateOpenAiResponsesToolCalls.ts
    - src/modules/AiRuntime/repositories/cloudLlm/cloudInference/generateOpenAiCompatibleToolCalls.ts
    - src/modules/AiRuntime/__tests__/agentSystemAcceptance.spec.ts
    - src/modules/AiRuntime/AGENTS.md
    - src/modules/AudioAnalysis/services/agentObjectiveAnalysis/measureRenderSpectrum.ts
    - src/modules/AudioAnalysis/useCases/measureAgentScopeRender.ts
    - src/modules/AudioAnalysis/useCases/referenceMixComparison/analyzeMix/measureProgramAudio.ts
    - src/modules/Command/useCases/executableAppActionRegistry.ts
    - src/modules/Project/models/ProductionBrief.ts
    - src/app/getAgentProductionReadiness.ts
    - scripts/prUnitCoverageSequencer.ts
    - scripts/agent-campaign/evidenceGateContract.ts
    - scripts/lintSizeCeilings.json
    - scripts/prUnitTestDurations.ts
---

# 0076 - Retire hand-rolled prose parsing and unlock hosted vibe-mixing

## Context

Sourdaw's AI runtime grew a large layer of hand-rolled English prose parsers (`useCases/agentReference/`,
`useCases/perceptualConstraints/`, and `transformers/promptParser/`) plus a multi-phase tool-loop
supervision harness (`applicationOwnedToolLoop.ts`) intended to verify LLM proposals against raw
request wording before they reach confirmation.

In practice, that machinery hurts reliability and blocks iterative vibe-mixing:

- Regexes over English phrasing misread valid musical requests, reject harmless paraphrases, and
  demand ongoing vocabulary patches whenever wording shifts.
- Mandatory intake turns, schema blanking, schema-disclosure round-trips, closed-statement answer
  composition, and the single-preview `heldTerminal` exit prevent hosted models from inspecting
  measurements and refining a mix iteratively.
- Excluding `routing` and `automation` from `CREATIVE_EDIT_DIMENSIONS` and stamping fixed mix
  recipes inside narrow parameter boxes keeps vibe-mixing from touching faders, pans, buses, sends,
  sidechains, or automation.

Meanwhile, Sourdaw's actual safety and audio-verification boundary already exists in typed,
deterministic code: the versioned `Command` registry, atomic CRDT undo, explicit
`ProductionBrief.locks`, isolated offline preview rendering with content-hash proof binding,
confirmation diffs, A/B preview audition, and `revertVibeRun`.

This ADR adopts **Option 1**: retire the hand-rolled English prose parsers and multi-phase
supervision ceremony, keep the deterministic execution-side safety boundary intact, and unlock
hosted-only iterative vibe-mixing.

## Supersession and preservation

- **Partially supersedes [ADR 0042](0042-high-level-intent-compiles-through-the-bounded-catalog.md)**:
  retires its per-action prompt-vocabulary grounding clauses and its `Plan-created object evidence`
  route (which only existed to waive prompt-vocabulary grounding for newly created objects).
- **Preserves from ADR 0042**: bounded-catalog compilation into one ordinary
  `command.batch.propose`, `command.batch.decline` classification (`clarify` requires at least one
  question; `unsupported` remains a transparent refusal, with the search-before-decline gate retired
  in PR 5), `PlanningOutcome`, and creation budgets.
- **Preserves [ADR 0041](0041-llm-batch-local-track-and-clip-bindings.md)** (`$binding` creation
  mechanics and capability-aligned grants).
- **Preserves [ADR 0043](0043-midi-transforms-compile-to-add-notes-through-the-command-registry.md)**
  (deterministic MIDI transforms expanded to ordinary `addNotes` commands before approval).
- **Removes the blanket exclusion of `agent.media.listen`** in favor of explicit user opt-in
  consent (see Hosted-only vibe-mixing direction below).

## Decision

### 1. Retire hand-rolled English prose parsing

Retire the following English prose parsing layers rather than extending them:

- `src/modules/AiRuntime/useCases/perceptualConstraints/` regex and word-grammar parsers.
- `src/modules/AiRuntime/useCases/agentReference/` prose grounding, explicit-protection grammar,
  refinement-clause grammar, `groundingStrategies/`, and prose-coupled workflow scope matchers
  (plus the prose-parsing sections of `bridgeGroundedLlmToolCalls.ts`).
- `src/modules/AiRuntime/transformers/promptParser/` NLP regex helpers and the prose fast-paths in
  `src/modules/AiRuntime/useCases/promptPlanning/fastPromptPlanning.ts`.

### 2. Collapse multi-phase tool-loop supervision ceremony

Remove the ceremony layered around `src/modules/AiRuntime/useCases/applicationOwnedToolLoop.ts`:

- Mandatory whole-request intake turn and schema blanking (`runProviderPlanning.ts`,
  `projectPlanningProviderToolSchemas.ts`, `prepareCreativeInterpretationCatalog.ts`,
  `admitCreativeInterpretation.ts`).
- Schema-disclosure round-trip (`disclosedCommandSchemas` in `validateCommandBatchProposal.ts`)
  before calling advertised `Command` tools.
- Search-before-decline prerequisite (`classifyProviderDecline` in `resolvePromptPlanning.ts`,
  backed by `agent.command-index.search` receipts in `applicationOwnedToolLoop.ts`).
- Closed-statement-only `answer.respond` (`models/AnswerRespond.ts`,
  `useCases/composeMeasuredAnswer.ts`), allowing normal LLM prose with receipt citations.
- Forced single-preview `heldTerminal` exit (`applicationOwnedToolLoop.ts`), so measurement and
  refinement can run inside one bounded loop.

### 3. Durable execution-side safety boundary

No external prose verifier replaces the retired regexes. Safety and correctness rest on
deterministic, typed boundaries at execution and review time:

- **Typed command validation**: `Command` schema, bounds, ID existence, capability, and `$binding`
  validation, plus creation budgets and selective MIDI note-window guards.
- **Explicit ID-typed locks**: `ProductionBrief.locks` (`src/modules/Project/models/ProductionBrief.ts`).
  Confirmation snapshots in `pendingActionConfirmationStore.ts` preserve `protectionFacts` when
  retiring `groundingBasis` prose replay so `readApprovedProtectionFailure.ts` continues enforcing
  locks on approval cards.
- **Structured proposal constraints and targets**: optional LLM-emitted `protectedTargetIds` and
  `constraints` (validated by `validators/readPerceptualConstraintReading.ts`), merged with
  explicit `ProductionBrief.locks` and fed into the existing `MetricGoal` acoustic verification,
  `perceptualConstraintInvariants.ts`, and `findExcludedDimensionEdit.ts`.
- **Run budgets and freshness**: turn, call, byte, render, and token budgets; `AbortSignal` and
  `agentRunWorkLease.ts` cancellation; and `approvedProjectRevision` staleness checks.
- **Isolated preview and proof binding**: offline preview rendering with
  `bindMeasuredPreviewToBatch.ts` content-hash proof binding.
- **Transparent review and reversal**: confirmation diffs, A/B preview audition
  (`MeasuredPreviewAudition.tsx`), atomic CRDT undo, and `revertVibeRun.ts`.

### 4. Preserved non-NLP modules

The following modules must be preserved and, where currently nested inside `agentReference/`,
extracted to clearly named non-NLP locations before prose deletion:

- **`$binding` batch-local creation and identity**: `BatchLocalActionIdentity.ts`,
  `batchLocalBindingProducers.ts` (with its inline `CREATED_OBJECT_NOUNS` regex stripped),
  `materializeBatchLocalActionIdentities.ts`, `projectBatchLocalCreation.ts`, and
  `isAgentReferenceCapabilityCandidate.ts`.
- **Stem-import confirmation leases and recovery** inside `useCases/agentReference/`.
- **Shape, target, and workflow helpers**: `proposalCommandShape.ts`, `proposalProtection.ts`,
  `findTargetOwnerTrackIds.ts`, `withBatchBriefRoles.ts`, `resolveWorkflowTrackIds.ts`,
  `freezeWorkflowNativeLiteralUses.ts`, and `groundingStrategies/escapeRegExp.ts`.
- **Typed tool-call translation**: `src/modules/AiRuntime/transformers/llmActionStrategies/`.
- **Non-NLP prompt helpers**: `selectedClipReference.ts`, `tryPresetMatch` and `buildPresetContext`
  in `transformers/promptParser/parsing.ts`, and exact `findDeniedPromptIntent.ts`.
- **Core acoustic verification and persisted codecs**: the five non-NLP files in
  `useCases/perceptualConstraints/` (`findExcludedDimensionEdit.ts`,
  `perceptualConstraintInvariants.ts`, `withPerceptualConstraintAuthority.ts`,
  `describePerceptualConstraintFailure.ts`, `readPerceptualConstraintGoals.ts`), plus
  `models/PerceptualConstraint.ts`, `validators/readPerceptualConstraintReading.ts`,
  `transformers/unionPerceptualConstraintReadings.ts`, and `useCases/metricGoalStateCodec.ts`.

> **Naming trap:** `stores/agentReferenceStore.ts`, `useCases/agentReferenceMeasurement/`, and
> `WorkspaceShell/presentations/hooks/useAgentReferenceController.ts` belong to the unrelated
> audio-reference measurement subsystem and must remain untouched.

### 5. Hosted-only vibe-mixing direction

Once the retired harness is removed, hosted vibe-mixing expands in three steps:

- **Full mixing API**: unlock `routing` and `automation` in `CREATIVE_EDIT_DIMENSIONS`
  (`models/CreativeInterpretation.ts`) and `models/WorkflowCapability.ts` alongside existing
  `Command` primitives (`setTrackGain`, `setTrackPan`, `createBus`, `setTrackOutput`, `addSend`,
  `setSend`, `addSidechainRoute`, `addDevice`) and a new plural `setDeviceParameters` command.
- **Demote recipes and iterate**: demote fixed mix recipes (`planWholeProjectVibeRun.ts`,
  `useCases/vibeRun/`, `executeBriefCompile.ts`, `vibeRun/chooseVibeBatchValues.ts`) from
  mandatory deterministic rails to optional `recipe.discover` inspiration. Raise the turn cap and
  remove the `heldTerminal` single-preview exit to support an iterative
  **Plan -> Preview Render -> Inspect -> Refine** loop. WebLLM stays out of vibe-mixing.
- **Better ears and consent-gated listening**: upgrade
  `src/modules/AudioAnalysis/services/agentObjectiveAnalysis/measureRenderSpectrum.ts` (higher-resolution
  windowed FFT, 1/3-octave spectral profiles, per-section dynamics, whole-mix level/pan/send map,
  and cross-track masking matrix) and stop discarding already-computed `measureProgramAudio` and
  `onsetTimesSec` outputs in `src/modules/AudioAnalysis/useCases/measureAgentScopeRender.ts`. Permit
  `agent.media.listen` only for hosted multimodal providers behind explicit opt-in consent: keep
  raw audio blocked by default in `AgentDataPolicy.ts`'s `REMOTE_BLOCKED_CATEGORIES`, remove the
  blanket exclusion from `MEDIA_AUTONOMY_EXCLUDED_CAPABILITIES` in
  `src/app/getAgentProductionReadiness.ts` and `DEFERRED_AGENT_CAPABILITIES` in
  `useCases/deferredAgentCapabilities.ts`, and add
  bounded clip/spectrogram content blocks to cloud adapters (`generateAnthropicToolCalls.ts`,
  `generateOpenAiResponsesToolCalls.ts`, `generateOpenAiCompatibleToolCalls.ts`).

### 6. Immediate freeze and sequential plan

Effective immediately, no new regex-parser or multi-phase supervision-ceremony PRs may land in
`src/modules/AiRuntime/`. Work proceeds sequentially across eight PRs:

1. **PR 1** — Adopt ADR 0076, update `.agents/decisions/README.md`, mark ADR 0042 status as
   partially superseded, update `.agents/skills/llm-action-bridge/SKILL.md` rules 9–11, and add a
   freeze notice to `src/modules/AiRuntime/AGENTS.md`.
2. **PR 2** — Extract non-NLP `$binding`, stem-import leases, and proposal-shape helpers out of
   `useCases/agentReference/` (zero behavior change).
3. **PR 3** — Replace regex parsers in `useCases/perceptualConstraints/` with validated structured
   proposal `constraints`; retain the five core acoustic-verification files and persisted codecs.
4. **PR 4** — Retire `useCases/agentReference/` and `transformers/promptParser/` prose parsing in
   favor of schema/ID/bounds/capability/`$binding` validation, `ProductionBrief.locks`, and
   structured `protectedTargetIds` (preserving `protectionFacts` on confirmation snapshots).
5. **PR 5** — Simplify `applicationOwnedToolLoop.ts`: remove mandatory intake, schema blanking,
   `disclosedCommandSchemas`, search-before-decline, closed-statement-only `answer.respond`, and
   `heldTerminal` forced exit while preserving budgets, leases, proof binding, confirmations, and
   `revertVibeRun`.
6. **PR 6** — Unlock `routing`, `automation`, plural `setDeviceParameters`, optional
   `recipe.discover` inspiration, and the iterative **Plan -> Preview Render -> Inspect -> Refine**
   loop for hosted vibe-mixing (keeping WebLLM out of vibe-mixing).
7. **PR 7** — Upgrade `AudioAnalysis` spectral resolution, stop discarding computed metrics in
   `measureAgentScopeRender.ts`, and expose relational/masking diagnostics.
8. **PR 8** — Add consent-gated multimodal `agent.media.listen` across `AgentDataPolicy.ts`,
   readiness/capability lists, and cloud provider adapters.

Deleting retired files must update the CI governance scripts in lockstep:
`scripts/prUnitCoverageSequencer.ts` (keep `src/modules/AiRuntime/__tests__/agentSystemAcceptance.spec.ts`
passing on the new contract), `scripts/agent-campaign/evidenceGateContract.ts`,
`scripts/lintSizeCeilings.json`, `scripts/prUnitTestDurations.ts`, and
`src/modules/AiRuntime/AGENTS.md`.

## Consequences

- **Reliability and maintainability**: removes a large brittle prose-parsing surface that duplicated
  model reasoning, making proposals predictable and freeing vibe-mixing to evolve around real
  audio measurements and `Command` contracts.
- **Residual risk and mitigation**: without regex cross-checks against request wording, a hosted
  model can propose an edit the user did not intend. That risk is contained by typed `Command`
  validation, explicit ID-typed `ProductionBrief.locks`, structured `constraints` and
  `protectedTargetIds`, isolated offline previews with content-hash proof binding, transparent
  confirmation diffs, A/B audition, and atomic CRDT undo / `revertVibeRun`.
- **Backward compatibility**: persisted briefs, runs, and metric-goal codecs remain readable
  because `PerceptualConstraint.ts`, `readPerceptualConstraintReading.ts`,
  `unionPerceptualConstraintReadings.ts`, `metricGoalStateCodec.ts`, and `protectionFacts` are
  preserved.
- **Local vs. hosted split**: WebLLM remains excluded from vibe-mixing and multimodal listening;
  hosted providers remain subject to `AgentDataPolicy.ts` default blocks and explicit opt-in
  consent for audio clips.
