import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';

import {
    type ArrowFunction,
    type CallExpression,
    type Expression,
    type FunctionDeclaration,
    type FunctionExpression,
    type Node,
    type PostfixUnaryExpression,
    type PrefixUnaryExpression,
    LanguageVariant,
    NodeFlags,
    ScriptKind,
    ScriptTarget,
    SyntaxKind,
    createScanner,
    createPrinter,
    createSourceFile,
    forEachChild,
    isArrayLiteralExpression,
    isArrowFunction,
    isAsExpression,
    isBinaryExpression,
    isBlock,
    isCallExpression,
    isComputedPropertyName,
    isConditionalExpression,
    isElementAccessExpression,
    isForInStatement,
    isForOfStatement,
    isFunctionDeclaration,
    isFunctionExpression,
    isIdentifier,
    isImportDeclaration,
    isNamedImports,
    isNoSubstitutionTemplateLiteral,
    isNonNullExpression,
    isObjectLiteralExpression,
    isParenthesizedExpression,
    isPropertyAccessExpression,
    isPostfixUnaryExpression,
    isPrefixUnaryExpression,
    isPropertyAssignment,
    isReturnStatement,
    isSatisfiesExpression,
    isShorthandPropertyAssignment,
    isSpreadAssignment,
    isSpreadElement,
    isStringLiteral,
    isVariableDeclaration,
    isVariableDeclarationList,
} from 'typescript';
import { beforeAll, describe, expect, it } from 'vitest';

type CountByPath = Readonly<Record<string, number>>;
type SourceText = { path: string; source: string };
// The census counts writes in code, not prose: `code` carries the file text
// with comments removed, and every registered count is measured against it.
type ProductionSource = { path: string; source: string; code: string };
type SinkFamily = 'persistence-runtime' | 'strip-add' | 'direct-built-in' | 'load-compile-hydration';

type SinkDefinition = {
    pattern: RegExp;
    includes: (path: string) => boolean;
};

function includeAllPaths(): boolean {
    return true;
}
const BUILT_IN_USE_CASE_ROOTS = [
    'src/modules/Bacteria/useCases/',
    'src/modules/Crumbs/useCases/',
    'src/modules/Crust/useCases/',
    'src/modules/Fermenter/useCases/',
    'src/modules/Gluten/useCases/',
    'src/modules/GrandBoule/useCases/',
    'src/modules/Grinder/useCases/',
    'src/modules/Levain/useCases/',
    'src/modules/Proof/useCases/',
    'src/modules/Toaster/useCases/',
] as const;

const SINK_DEFINITIONS: Record<SinkFamily, SinkDefinition> = {
    'persistence-runtime': {
        // Bare identifiers intentionally catch imports, property aliases, and calls.
        pattern:
            /\b(?:persistDeviceParam|persistDevicePatch|updateDeviceParam|updateDeviceParameters|updateDevicePatch)\b/g,
        includes: includeAllPaths,
    },
    'strip-add': {
        pattern: /\baddDeviceToStrip\b/g,
        includes: includeAllPaths,
    },
    'direct-built-in': {
        // Bare identifiers catch `const { setParam: write } = controls` as well as direct calls.
        pattern: /\b(?:setParam|setPadParam)\b/g,
        includes: (path) => BUILT_IN_USE_CASE_ROOTS.some((root) => path.startsWith(root)),
    },
    'load-compile-hydration': {
        pattern:
            /\b(?:compile[A-Z][A-Za-z]*|load[A-Z][A-Za-z]*PatchWithAudio|loadToasterKitPreset|loadSamplesForInstrument|loadInstrument|set[A-Z][A-Za-z]*Immediate|audioDevice\.loaded)\b/g,
        includes: includeAllPaths,
    },
};

const EXPECTED_SINK_COUNTS: Record<SinkFamily, CountByPath> = {
    'persistence-runtime': {
        'src/app/bootstrap.ts': 7,
        // Runtime-only grouped writer import and registration; neither persists or calls it.
        'src/app/registerCompoundModulationRestore.ts': 2,
        // Count provenance: new file entry, measured 2 — the import and one
        // direct engine restoration used only by Command abort cleanup. The
        // Automerge transaction restores project truth separately; this sink
        // returns the already-applied runtime parameter to its pre-batch value.
        'src/modules/Arrangement/handlers/device/handleSetDeviceParameter.ts': 2,
        // Count provenance: 0 in code, was 1 lexical — the single mention was a
        // doc-comment note in `quantiseDeviceParameterValue` explaining why
        // quantisation is applied at delivery instead of inside
        // `clampDeviceParameterValue`. Pure model, reaches no sink; row removed
        // rather than zeroed, since this census only records files that match.
        // 'src/modules/Arrangement/models/DeviceParameterLaw.ts': removed (0),
        // Count provenance: 0 in code, was 1 lexical — the single mention was a
        // doc-comment note on the Grinder gate rows explaining that `addDevice`
        // writes every `param.value` through `updateDeviceParam` while
        // `syncGrinderPatchToAudio` runs only on preset load and recall. Pure
        // descriptor table, reaches no sink.
        // 'src/modules/Arrangement/models/PluginDescriptors/GrinderDescriptor.ts': removed (0),
        // Count provenance: 0 in code, was 1 lexical — the single mention was a
        // doc-comment note on the Dutch Oven `damping` row (#1546) recording
        // that the descriptor is the leg that had to move because `addDevice`
        // pushes `param.value` through `updateDeviceParam` at add time. Pure
        // descriptor table, reaches no sink.
        // 'src/modules/Arrangement/models/PluginDescriptors/NativeDspDescriptors.ts': removed (0),
        'src/modules/Arrangement/stores/index.ts': 2,
        // Count provenance: 0 in code, was 3 lexical — all three were
        // doc-comment mentions (`clampDeviceParamWrite`'s header naming
        // `updateDeviceParam` and `persistDeviceParam`, the device-type index
        // citing `persistDeviceParam` as the replace-don't-mutate writer). The
        // file holds no write at all.
        // 'src/modules/Arrangement/stores/clampDeviceParamWrite.ts': removed (0),
        'src/modules/Arrangement/stores/persistDeviceParam.ts': 1,
        // The owner operation names the writer in the import, module path and call.
        'src/modules/Arrangement/useCases/device/setDeviceParameter/persistBridgedDeviceParameter.ts': 3,
        // Count provenance: measured 2 — import + one afterCommit loop pushing
        // committed parameterValues through AudioEngine `updateDeviceParam`.
        // Project truth is written first via `writeDeviceToProject`; this is the
        // engine half of add-device, not a foreign store write.
        'src/modules/Arrangement/handlers/device/handleAddDevice.ts': 2,
        // Count provenance: measured 2 — import + one afterCommit loop. Topology
        // is applied through the device-chain runtime delta; parameter controls
        // run only after that delta is accepted.
        'src/modules/Arrangement/handlers/preset/handleLoadPreset.ts': 2,
        'src/modules/Arrangement/useCases/device/setDeviceParameter/persistDevicePatch.ts': 1,
        'src/modules/Arrangement/useCases/device/setDeviceParameter/setDeviceParameter.ts': 2,
        'src/modules/Arrangement/useCases/index.ts': 2,
        'src/modules/Arrangement/useCases/projectTrackToLiveStrip.ts': 2,
        'src/modules/Arrangement/useCases/setTrackGainPan/helpers.ts': 4,
        // Count provenance: measured 0 with `grep -o` over the four sink
        // identifiers — row removed rather than zeroed, since this census only
        // records files that match. #2458 removed the Toaster pad gain mirror
        // (the pad output feeds the child strip, so the mirror applied every
        // fader move twice); the fader now drives only the strip gain and this
        // file names no sink.
        // 'src/modules/Arrangement/useCases/setTrackGainPan/setTrackGain.ts': removed (0),
        'src/modules/Arrangement/useCases/setTrackGainPan/setTrackPan.ts': 2,
        'src/modules/AudioEngine/models/AudioEngineState.ts': 2,
        // Count provenance: measured 4 — the composer hands the engine's
        // `updateDeviceParam` and `updateDevicePatch` members to the strip
        // device unit (`updateDeviceParam: devices.updateDeviceParam`, two
        // names per member). The writes themselves live in that unit.
        'src/modules/AudioEngine/repositories/createWebAudioEngine.ts': 4,
        // Count provenance: new file, measured 4 — the operation type's
        // `updateDeviceParam`/`updateDevicePatch` signatures and their two
        // implementations, each writing only the live strip's device node
        // (`TrackNode.updateParam`/`updatePatch`). Engine-only, reaches no
        // document.
        'src/modules/AudioEngine/repositories/webAudioEngine/createStripDeviceOperations.ts': 4,
        // Count provenance: 0 in code, was 2 lexical — both were doc-comment
        // mentions of `updateDeviceParam` explaining why the offline scheduler
        // passes the quantiser as `quantiseEmit` rather than folding it into
        // `clampStep`, naming the live `applyAutomation` delivery this offline
        // path mirrors. The repository does now carry a device write: the
        // curve-write branch schedules the limiter ceiling's gain and clip
        // curve through `applyLimiterCeilingWrite` on the render's frame
        // scheduler — detail on the row that pins this file's count below.
        // That write matches none of the identifiers this family's pattern
        // names, so the row stays removed.
        // 'src/modules/AudioEngine/repositories/offlineScheduler/automationScheduling.ts': removed (0),
        // Count provenance: 0 in code, was 1 lexical — a doc-comment mention of
        // `updateDeviceParam` on the `quantiseEmit` option, naming the live call
        // the option replicates. The file compiles automation points into timed
        // events and writes nothing.
        // 'src/modules/AudioEngine/repositories/offlineScheduler/compileAutomationEvents.ts': removed (0),
        // Count provenance: new file, measured 1 — the single
        // `audioEngine.updateDeviceParam` call. Web Audio half of the door for a
        // built-in the native session carries, reached only from the guard-listed
        // automation tick path. Engine-only, reaches no document (#3893).
        'src/modules/AudioEngine/useCases/deviceControls/holdWebFallbackDeviceParam.ts': 1,
        // The single-parameter and ordered batch doors each declare their
        // runtime entry point. Both share the clamped Web Audio writer below.
        'src/modules/AudioEngine/useCases/deviceControls/updateDeviceParam.ts': 1,
        'src/modules/AudioEngine/useCases/deviceControls/updateDeviceParameters.ts': 1,
        'src/modules/AudioEngine/useCases/deviceControls/updateDevicePatch.ts': 2,
        // The scalar Web Audio call moved from updateDeviceParam into this helper.
        'src/modules/AudioEngine/useCases/deviceControls/writeWebDeviceParam.ts': 1,
        // The batch adds one named export and one matching module specifier.
        'src/modules/AudioEngine/useCases/index.ts': 6,
        // Count provenance: pre-#597 this file scored 2 — a doc-comment mention
        // plus the single canonical updateDeviceParam call site. #597
        // (canonicalize device targets) rewrote the doc comment, and #609
        // (preserve later-lane precedence) kept the same single call site
        // (its specs pin exactly one write per change), so the live write path
        // is unchanged and singular — only the lexical count dropped.
        'src/modules/Automation/useCases/modulation/applyModulationToEngine.ts': 1,
        'src/modules/Automation/useCases/modulation/modulationDependencies.ts': 1,
        'src/modules/Automation/useCases/modulation/revertMappingsToBase.ts': 1,
        'src/modules/Bacteria/useCases/bacteriaParamBridge/bacteriaParamBridgeDependencies.ts': 5,
        // Count provenance: measured 2 — the `updateDeviceParam` and
        // `persistDeviceParam` bridges the morph flush shares with the other
        // panel param paths. Each interpolated scalar is one ordinary
        // device-param write through the shared rAF batcher; the morph never
        // touches a store directly.
        'src/modules/Bacteria/useCases/bacteriaParamBridge/applyBacteriaMorph.ts': 2,
        'src/modules/Bacteria/useCases/bacteriaParamBridge/helpers.ts': 4,
        // The committed factory reconcile sends one patch batch to the runtime.
        'src/modules/Bacteria/useCases/bacteriaParamBridge/reconcileBacteriaFactoryPatch.ts': 2,
        'src/modules/Bacteria/useCases/bacteriaParamBridge/setBacteriaBandParamWithAudio.ts': 2,
        'src/modules/Bacteria/useCases/bacteriaParamBridge/setBacteriaParamWithAudio.ts': 2,
        // Count provenance: 0 in code, was 1 — #4756 extracted the engine half
        // (resolveEligibleDeviceWriteTarget, mapBacteriaModAssignments,
        // updateDevicePatch) into pushBacteriaModAssignmentsToEngine.ts, so this
        // file now only writes the store and calls that use case by name; it
        // names no `updateDevicePatch` itself.
        // 'src/modules/Bacteria/useCases/bacteriaParamBridge/setBacteriaModAssignmentsWithAudio.ts': removed (0),
        // Count provenance: new file, measured 1 — the destructured
        // `updateDevicePatch` alias. Extracted from setBacteriaModAssignmentsWithAudio
        // (#4756) so hydrateBacteriaPatchFromProject can push a projected routing
        // table to the live engine without re-writing the store it read the
        // table from.
        'src/modules/Bacteria/useCases/bacteriaParamBridge/pushBacteriaModAssignmentsToEngine.ts': 1,
        // Count provenance: measured 2 in code, both `updateDeviceParam` — the
        // import and a single call on the transient branch. The **commit**
        // branch reaches no sink here at all; it dispatches
        // `setDeviceParameter` through `executeAppAction`, so project truth and
        // the engine are both written behind the action. Crumbs knob values were
        // previously persisted nowhere and its only engine write went to the
        // *native* instance, which is not the one that renders.
        'src/modules/Crumbs/useCases/setCrumbsParamWithAudio.ts': 2,
        // Count provenance: 0 in code, was 1 lexical — a doc-comment mention of
        // `updateDeviceParam` naming the route the three voice-stack ids take.
        // The file delegates every field to `setCrumbsParamWithAudio`, which is
        // where the sink is counted; it used to call
        // `setCrumbsParamThrottled` only, which is the native instance and not
        // a sink in this family at all — the reason a census that counts sinks
        // could not see the defect.
        // 'src/modules/Crumbs/useCases/voiceStacking.ts': removed (0),
        // The frame flush persists the algorithm derived from style. Presets
        // replay through the separate sink after the owning command commits.
        'src/modules/Crust/useCases/crustParamBridge/createFlushHandlers.ts': 3,
        'src/modules/Crust/useCases/crustParamBridge/helpers.ts': 6,
        // The batch import and its single call replay the committed preset.
        'src/modules/Crust/useCases/crustParamBridge/syncCrustPresetRuntime.ts': 2,
        // Count provenance: new file entry, measured 2 — the `updateDeviceParam`
        // import and its single call site. The panel's true-peak reset has to
        // reach the engine as well as the store: Crust's engine holds the
        // session true-peak maximum, so a store-only reset is undone by the
        // next meter poll.
        'src/modules/Crust/useCases/resetCrustTruePeakIndicator.ts': 2,
        // Count provenance: measured 3 in code — the three declared DI
        // signatures, one per identifier. This file is a type declaration plus
        // the holder — it performs no write. The `clampDeviceParameterValue`
        // port's doc comment explains why the range has to be resolved before
        // Fermenter's camelCase key is mapped to its snake_case DSP key:
        // `updateDeviceParam`'s own clamp looks the parameter up on the
        // descriptor and the DSP key matches no entry there.
        'src/modules/Fermenter/useCases/fermenterDependencies.ts': 3,
        // Runtime automation maps and clamps Fermenter's descriptor key before
        // one engine-only write. The two matches are the destructured
        // updateDeviceParam dependency and its single guarded call; this path
        // intentionally contains no persistence identifier.
        'src/modules/Fermenter/useCases/applyFermenterRuntimeParam.ts': 2,
        // Count provenance: removed handler 1 and continuous wrappers 6/4/6.
        // All now delegate to prepareFermenterPatchWrite -> Command -> the
        // guarded Arrangement atomic patch owner; none contains a direct sink.
        // Count provenance: new file, measured 1 — the after-commit effect
        // restores only the audible engine from the committed whole patch.
        'src/modules/Fermenter/useCases/reconcileFermenterPatchFromProject.ts': 1,
        // Count provenance: measured 5, was 4. #1437 added `previewParam`, the
        // transient half of a knob gesture — it drives the engine and writes
        // nothing to project truth, so it contributes one `updateDeviceParam`
        // and no persistence identifier. The committing paths are unchanged:
        // `flushParam` and `pushParamImmediately` each still pair one
        // `updateDeviceParam` with one `persistDeviceParam`. Measured with
        // `grep -o` over the four sink identifiers: updateDeviceParam 3,
        // persistDeviceParam 2, persistDevicePatch 0, updateDevicePatch 0.
        'src/modules/Gluten/useCases/glutenParamBridge/createFlushHandlers.ts': 5,
        'src/modules/Gluten/useCases/glutenParamBridge/helpers.ts': 6,
        // The factory preset handler calls this runtime sink after the guarded project commit.
        'src/modules/Gluten/useCases/glutenParamBridge/syncGlutenPresetRuntime.ts': 1,
        // Count provenance: 0 in code, was 2 lexical — both matches were
        // doc-comment prose in the header explaining why a drag is one edit
        // rather than ninety: it names `persistDeviceParam` as what the
        // transient half no longer calls and `updateDeviceParam` as what
        // `setDeviceParameter` calls on its behalf. The commit goes through
        // `executeAppAction`, so this file performs no write.
        // 'src/modules/Gluten/useCases/glutenParamBridge/setGlutenParamWithAudio.ts': removed (0),
        // Count provenance: 0 in code, was 1 lexical — a doc-comment mention
        // recording why the commit branch does *not* also push at the Grand
        // Boule engine handle: `setDeviceParameter` already reaches the same
        // worklet controls through `updateDeviceParam`. The transient branch
        // writes the engine through `GrandBouleEngineHandle.setParam`, which is
        // the `direct-built-in` family, not this one.
        // 'src/modules/GrandBoule/useCases/grandBouleParamBridge/helpers.ts': removed (0),
        // One injected runtime binding and the preview and restore calls.
        // Committed coordinates go through setDeviceParameter in a single batch.
        'src/modules/Grinder/useCases/grinderParamBridge/beginMicDrag.ts': 3,
        'src/modules/Grinder/useCases/grinderParamBridge/grinderParamBridgeDependencies.ts': 5,
        'src/modules/Grinder/useCases/grinderParamBridge/helpers.ts': 2,
        'src/modules/Grinder/useCases/grinderParamBridge/loadGrinderPatchWithAudio.ts': 3,
        'src/modules/Grinder/useCases/grinderParamBridge/recallGrinderSnapshotWithAudio.ts': 3,
        'src/modules/Grinder/useCases/grinderParamBridge/setGrinderMicParamWithAudio.ts': 2,
        'src/modules/Grinder/useCases/grinderParamBridge/setGrinderParamWithAudio.ts': 2,
        'src/modules/Grinder/useCases/grinderParamBridge/setGrinderPedalParamWithAudio.ts': 2,
        // Count provenance: measured 2 — `updateDevicePatch` import and its single
        // runtime hydration call pushing a persisted imported `.nam` model (or
        // atomically reverting to built-in + slot on dual or web-only channels)
        // onto a live Grinder.
        'src/modules/Grinder/useCases/hydrateGrinderNeuralModelFromProject.ts': 2,
        // Count provenance: 0 in code, was 1 lexical — a doc-comment mention of
        // `persistDevicePatch` as the reason this codec for Levain's
        // `Device.deviceState` chunk exists: it keeps only finite numbers, so
        // the instrument id and articulation it drops are the two fields this
        // codec carries instead. The write itself is `commitLevainDeviceState`,
        // which goes through `executeAppAction`.
        // 'src/modules/Levain/models/LevainDeviceState.ts': removed (0),
        // The remaining two references are the DI field and the flush call;
        // its callable type now comes from Levain's local port.
        'src/modules/Levain/useCases/levainParamBridge/levainBridgeRegistration.ts': 1,
        'src/modules/Levain/useCases/levainParamBridge/levainParamWrites.ts': 1,
        'src/modules/Levain/useCases/levainParamBridge/levainBridgeDependencies.ts': 1,
        // Count provenance: measured 2 in code — the `updateDeviceParam` import
        // and its single call in `sendProofParam`, the door every live Proof
        // parameter write now reaches the DSP through instead of the worklet
        // bridge directly, so a natively carried Proof hears the same write.
        'src/modules/Proof/useCases/proofParamBridge/helpers.ts': 2,
        // Count provenance: new file entry, measured 2 — the `updateDevicePatch`
        // import and its single call sending the five `chain_order_{n}` keys as
        // one patch, so a natively carried Proof's module order matches a panel
        // drag instead of hearing only the worklet-bridge reorder message.
        'src/modules/Proof/useCases/proofParamBridge/sendProofChainOrder.ts': 2,
        'src/modules/Proof/useCases/proofParamBridge/setProofParamWithPatch.ts': 3,
        // Count provenance: measured 2 in code — the `updateDeviceParam`
        // import plus the single canonical call on the tick path (#746/#760
        // slew snap + a-rate gain/pan scheduling restructured around it); the
        // reviewed live write path stays singular.
        'src/modules/Transport/useCases/scheduling/applyAutomation/applyDeviceParameterLane.ts': 2,
        // Count provenance: #807 added the lane-stop base restore, split out of
        // the drive path above. The scalar writer is counted here; grouped writers
        // now live in the owner-local operations listed below.
        //
        // Read the family name carefully: 'persistence-runtime' is a *combined*
        // family. Its pattern counts both the CRDT persistence identifiers
        // (`persistDeviceParam`, `persistDevicePatch`) and the runtime engine ones
        // (`updateDeviceParam`, `updateDeviceParameters`, `updateDevicePatch`). A hit in this family
        // therefore does NOT by itself mean a write reached the document — check
        // which identifier matched before reading it as one.
        //
        // These writers are engine-only: device updates reach the worklet, not
        // the CRDT document. Restoring a lane's manual value on the tick it stops driving
        // mutates no project truth — the base is *read* from the device's own
        // `parameterValues`, which already holds it, so routing this through
        // `executeAppAction` would manufacture an undo/history entry and peer-sync
        // churn for a value that did not change. Same class and same
        // `resolveEligibleDeviceWriteTarget` ownership guard as the sibling drive
        // path above and as the modulation twin `revertMappingsToBase`, both of
        // which are censused here and guard-listed below.
        'src/modules/Transport/useCases/scheduling/applyAutomation/restoreAutomationBaseValue.ts': 2,
        // Both grouped runtime sinks are reached only from the eligible owner
        // resolved by restoreAutomationBaseValue, with no project-state write.
        'src/modules/Transport/useCases/scheduling/applyAutomation/restoreCompoundAutomation.ts': 2,
        'src/modules/Transport/useCases/scheduling/applyAutomation/reassertSurvivingCompoundAutomation.ts': 2,
        // Count provenance: measured 2 in code — the `updateDeviceParam`
        // import and its single call site, both on the transient preview
        // branch.
        //
        // Engine-only, and deliberately so. The tuner's concert-A reference knob
        // used to write `tunerStore` and stop, so the panel readout moved and
        // `TuningSystem::a4_hz` did not. It is now split the way `setTrackPan`
        // is: a pointer-move previews through this engine-only sink and persists
        // nothing, and release dispatches one `setDeviceParameter` action. Read
        // the family name carefully — this row is the *runtime* half of the
        // combined family, not a CRDT write. Committing every move instead would
        // put an Automerge transaction and an undo entry on each of the ~90
        // steps the 400..490 Hz sweep crosses.
        //
        // Guard-listed below: the transient branch addresses the engine directly
        // and carries the same `resolveEligibleDeviceWriteTarget` ownership gate
        // as every other device bridge.
        'src/modules/Tuner/useCases/setA4Reference.ts': 2,
        // Poly-mode selection drives the scoring engine's instrument/poly
        // params through the same eligible-target write (#2383): two writes
        // entering Poly, one leaving it.
        'src/modules/Tuner/useCases/setDisplayMode.ts': 3,
    },
    'strip-add': {
        // Count provenance: measured 3 — the engine interface's member and the
        // composer's adapter that hands it to the strip device unit
        // (`addDeviceToStrip: ... devices.addDeviceToStrip({ ... })`).
        // Production add/reorder/preset paths compile a runtime graph delta and
        // no longer name `addDeviceToStrip`.
        'src/modules/AudioEngine/repositories/createWebAudioEngine.ts': 3,
        // Count provenance: new file, measured 4 — the operation type's member,
        // the internal primitive's declaration, and the returned member that
        // calls it. Engine-internal; reached only through the engine.
        'src/modules/AudioEngine/repositories/webAudioEngine/createStripDeviceOperations.ts': 4,
    },
    'direct-built-in': {
        // Count provenance: new file entry, measured 2 with `grep -o` — both
        // executable, no comment mentions. The Grand Boule "Sus Thresh" and
        // "CC Smooth" knobs were store-only writes; their values are the lower
        // edge of the DSP half-pedal damper curve and the time constant
        // smoothing CC64 into it, so both now reach the engine. Every writer of
        // the two (the knobs, the reset chip, and the panel's engine-ready
        // effect) funnels through this one file, so `setSustainThreshold.ts`,
        // `setCcSmoothingMs.ts` and `resetMidiCalibration.ts` score 0 and stay
        // out of this table. No persistence sink here — MIDI calibration is not
        // written to `Device.parameterValues`. That used to be true of *all* of
        // Grand Boule's state; the three Mix knobs now persist through
        // `grandBouleParamBridge/helpers.ts`, and calibration remains the
        // exception rather than the rule.
        // Morph projection delegates its batch to the resolver's Web sink.
        // 'src/modules/GrandBoule/useCases/applyGrandBouleMorphState.ts': removed (0),
        // Count provenance: 0 in code, was 1 lexical — a doc-comment mention of
        // `CrumbsNode.setParam` naming the worklet the commit now reaches
        // through `setDeviceParameter`. The Crumbs bridge calls
        // `setCrumbsParam`, which does not match this family's pattern.
        // 'src/modules/Crumbs/useCases/setCrumbsParamWithAudio.ts': removed (0),
        // Count provenance: 0 in code, was 2 — the sustain-threshold and
        // CC-smoothing writes now go through the engine handle's single
        // `setCalibration` call instead of two direct `engine.setParam` calls,
        // so both carriers stay in lockstep from one call site (#4302).
        // 'src/modules/GrandBoule/useCases/calibrateGrandBouleMidi/syncMidiCalibrationToEngine.ts': removed (0),
        // Count provenance: measured 2 in code — the transient preview and
        // rejected-commit reconciliation each call `engine.setParam`. This is
        // the write the three Mix setters used to each hold one of:
        // `setGrandBouleMasterGain.ts`, `setGrandBouleSoundboardSend.ts` and
        // `setGrandBouleSympatheticSend.ts` each scored 1 and now score 0, so
        // they leave this table. They clamp to their declared range and
        // delegate; nothing else changed about them.
        'src/modules/GrandBoule/useCases/grandBouleParamBridge/helpers.ts': 2,
        'src/modules/GrandBoule/useCases/loadGrandBoulePreset.ts': 4,
        // Count provenance: measured 4 in code, was 2 — the `setParam` handle
        // on the returned engine and the `controls.setParam` call it forwards
        // to, plus the two `controls.setParam` calls `setCalibration` now
        // makes directly (sustain threshold, CC smoothing) before mirroring
        // the same pair to the native session (#4302). The node selector
        // scopes on `candidateNode.deviceId === input.deviceId`; the
        // handle-member prose that used to add a third match sits in a doc
        // comment and no longer counts.
        // Morph, preset and session voicing each add one Web scalar sink.
        'src/modules/GrandBoule/useCases/resolveGrandBouleEngine.ts': 7,
        // Session voicing setters delegate to the dual-carrier writer.
        // 'src/modules/GrandBoule/useCases/setGrandBouleAttackBite.ts': removed (0),
        // Count provenance: 0 in code, was 1 lexical — the file delegates to
        // the command/runtime split, and its remaining match was the
        // explanatory `setParam` doc comment.
        // 'src/modules/GrandBoule/useCases/setGrandBouleMorphPosition.ts': removed (0),
        'src/modules/GrandBoule/useCases/setGrandBoulePerNoteParam/resetGrandBoulePerNoteParams.ts': 1,
        'src/modules/GrandBoule/useCases/setGrandBoulePerNoteParam/setGrandBoulePerNoteParam.ts': 1,
        // 'src/modules/GrandBoule/useCases/setGrandBouleStretchAmount.ts': removed (0),
        'src/modules/GrandBoule/useCases/setGrandBouleVelocityCurve.ts': 1,
        // Saved preset replay now delegates to the resolver's two-carrier batch: 0 matches.
        // Count provenance: measured 2 in code, was 8 — the `LevainDevice`
        // handle's own `setParam` field and the one call through it. The six
        // retired matches were the macro fan-out's direct `device.setParam`
        // calls; every engine-spelled write in the bridge now funnels through
        // `setRuntimeParam`, which writes the worklet *and* the native session,
        // so a natively carried Levain hears a macro move.
        'src/modules/Levain/useCases/levainParamBridge/levainBridgeRegistration.ts': 1,
        'src/modules/Levain/useCases/levainParamBridge/levainParamWrites.ts': 1,
        // Count provenance: 0 in code, was 1 lexical — a doc-comment mention of
        // `setParam`. The file reads the persisted chain order off the project
        // and posts one `reorder` message to the offline worklet port; the
        // comment names `setParam` because it has to explain why the offline
        // param replay does *not* deliver order (the worklet's `set_param`
        // matches no `chain_order_` prefix and drops all five values).
        // 'src/modules/Proof/useCases/prepareOfflineProof.ts': removed (0),
        // Count provenance: measured 0 across all eight rows below, was 1/1/2/9/
        // 6/4/13/3 — live Proof writes now route through the device door:
        // `sendProofParam`/`sendProofChainOrder` in `helpers.ts`/
        // `sendProofChainOrder.ts` call `updateDeviceParam`/`updateDevicePatch`
        // (censused in 'persistence-runtime' above) instead of the worklet
        // bridge's `setParam`, so a natively carried Proof hears the same
        // write. None of these files still names `setParam` or `setPadParam`;
        // all eight rows retire in one motion.
        // 'src/modules/Proof/useCases/proofParamBridge/helpers.ts': removed (0),
        // 'src/modules/Proof/useCases/proofParamBridge/setProofParam.ts': removed (0),
        // 'src/modules/Proof/useCases/proofParamBridge/setProofParamWithPatch.ts': removed (0),
        // 'src/modules/Proof/useCases/proofParamBridge/syncDynBands.ts': removed (0),
        // 'src/modules/Proof/useCases/proofParamBridge/syncEqBands.ts': removed (0),
        // 'src/modules/Proof/useCases/proofParamBridge/syncExciter.ts': removed (0),
        // 'src/modules/Proof/useCases/proofParamBridge/syncFullPatch.ts': removed (0),
        // 'src/modules/Proof/useCases/proofParamBridge/syncImager.ts': removed (0),
        // Count provenance: measured 0 with `grep -o`, was 2 — row removed
        // rather than zeroed, since this census only records files that match.
        // Both hits were the `setPadParam`/`setParam` fields of a hand-written
        // `GetToasterControlsOutput`, never calls. The file now returns
        // `ReturnType<typeof findReadyToasterControlsOnStrip>` and delegates
        // the strip-level selection to that helper, so the structural
        // re-declaration — and with it the drift between three call sites
        // holding two return shapes — is gone. The owner lookup in front of it
        // (`findDeviceRef`, no eligibility gate) is still deliberately its own.
        // No device write left this file before or after.
        // 'src/modules/Toaster/useCases/getToasterControls.ts': removed (0),
        // Count provenance: the kit projection was three hand-maintained copies —
        // 23 sinks in the preset loader and 22 in the live subscriber, each
        // enumerating the same pad fields. They now delegate to one shared
        // projection. The preset loader has exactly two executable sinks: one
        // setParam call and one setPadParam call. Its former third sink was a
        // separate engineParams loop; engine-specific values now travel through
        // the shared ordered projection so live reload and offline render cannot
        // omit them. A row moving *down* here is a copy retiring; measured with
        // the census pattern, not estimated.
        'src/modules/Toaster/useCases/loadToasterKit.ts': 2,
        // Count provenance: 0 in code, was 3 lexical — all three matches were
        // doc-comment mentions (`setPadParam` 2, `setParam` 1). The file holds
        // no write; it is the readiness gate for the three pad-param paths, and
        // its comment names both identifiers to record why readiness is *not*
        // shared with the kit path: a loading device's placeholder
        // `setPadParam` is an empty function that drops the write, while its
        // `setParam` buffers into `pendingParams` and is replayed on load.
        // 'src/modules/Toaster/useCases/toasterParamBridge/findReadyToasterControlsOnStrip.ts': removed (0),
        // findToasterNodeOnStrip.ts is absent on purpose: measured 0. It is the
        // id-scoping half, shared by every caller, and names neither sink.
        // The kit bridge owns one runtime scalar sink for queued kit edits,
        // acquired Master previews, and committed Master reconciliation. The
        // queued path still admits loading placeholders; captured previews keep
        // their original worklet and native carrier.
        'src/modules/Toaster/useCases/toasterParamBridge/writeToasterKitScalar.ts': 1,
        'src/modules/Toaster/useCases/toasterParamBridge/setToasterPadParam.ts': 1,
        'src/modules/Toaster/useCases/toasterSubscriber.ts': 2,
    },
    'load-compile-hydration': {
        // The broad compile matcher also counts this pure project patch builder:
        // its declaration and the handler's import and call construct a sparse
        // chunk preserving siblings. They do not load or write an audio runtime;
        // the handler commits through the existing device patch action boundary.
        'src/modules/Toaster/models/ToasterMasterGainPatch.ts': 1,
        'src/modules/Toaster/handlers/handleSetToasterMasterGain.ts': 2,
        // Count provenance: moved from bootstrap.ts with the runtime sink fill,
        // measured 1 — the sink forwards the engine's `audioDevice.loaded`
        // announcement to the event bus and writes no device state.
        'src/app/configureDeviceRuntimeSink.ts': 1,
        // Count provenance: the AC-011 preflight calls the pure topology
        // compiler for the live and isolated project projections. These three
        // references are one import and two calls; the file holds no device or
        // AudioEngine write.
        'src/app/captureCommandBatchPreflightState.ts': 3,
        'src/app/registerDependencies.ts': 1,
        // Count provenance: 0 in code, was 1 lexical — a doc-comment
        // cross-reference to `compileAutomationEvents`, naming the second of the
        // two callers that feed `clampDeviceParameterValue`'s result back in as
        // the state of a one-pole IIR slew. That is why
        // `quantiseDeviceParameterValue` is a separate function: rounding inside
        // the clamp would dead-zone both recurrences. The model holds no write.
        // 'src/modules/Arrangement/models/DeviceParameterLaw.ts': removed (0),
        // Count provenance: the versioned-command preview compiler and its two
        // chat-planning call sites create immutable Command envelopes only; they
        // neither hydrate a device nor write engine state.
        'src/modules/AiRuntime/useCases/compilePendingActionCommandEnvelopes.ts': 1,
        // Count provenance: the batch compiler, public barrel, and Workspace
        // caller compile immutable Command metadata only. The seven compiler-file
        // hits include preview/compiler references, batch-envelope references,
        // and the exported function declaration; none hydrates or
        // writes a device.
        'src/modules/AiRuntime/useCases/compilePlannedActionCommandBatch.ts': 7,
        // Count provenance: AC-013 compiles immutable approval and execution
        // metadata. Four additional matches are the private auto-commit batch
        // helper's declaration, two ReturnType projections, and call. The
        // versioned Command envelope compiler moved into that helper; none of
        // these references loads, hydrates, or writes a device or AudioEngine node.
        'src/modules/AiRuntime/useCases/compileAgentActionExecution.ts': 14,
        'src/modules/AiRuntime/useCases/compileAgentRiskApproval.ts': 1,
        // Count provenance: 0 in code, was 3 — confirmation admission moved to
        // agentRequestOrchestration/resolveConfirmationAdmission (#3048), taking
        // every `compileAgentRiskApproval` reference with it; censused below.
        // 'src/modules/AiRuntime/useCases/confirmPendingChatActions.ts': removed (0),
        'src/modules/AiRuntime/useCases/describeAgentRiskApproval.ts': 3,
        // Count provenance: import, Parameters/ReturnType projections, and call
        // lower a validated transform into command descriptions; no device write.
        'src/modules/AiRuntime/useCases/executeTransformCompile.ts': 4,
        // Count provenance: new file entry, measured 11 — `compileArbitraryCommandList`
        // and `compilePlannedActionCommandBatch` (each an import, module-path literal,
        // and call), the exported `compilePreviewMeasurementProposal` declaration,
        // plus `compileSemanticList` and `compileRetainedPreview` (each a declaration
        // and call). These pure helpers compile or admit data into a versioned Command
        // envelope; they do not perform device IO or hydration.
        'src/modules/AiRuntime/useCases/compilePreviewMeasurementProposal.ts': 11,
        // Count provenance: measured 10 — the `compilePreviewMeasurementProposal`
        // import, module-path literal, one call and two type-level references
        // (`Parameters<…>` and `ReturnType<…>`), plus the local `compileSource`
        // declaration and its two calls and the `compileProposals` declaration and
        // call. A preview of several recipes compiles each cumulative prefix through
        // that one call; the type references add no IO, and measurement keeps the
        // same grounding and versioned-envelope route with no device hydration or write.
        'src/modules/AiRuntime/useCases/executePreviewMeasurement.ts': 10,
        // Count provenance: new file, measured 4 — the `compilePreviewMeasurementProposal`
        // import, module-path literal and one call, plus the `compilePreviewPrefix`
        // declaration. It compiles one prefix's prepared batch into an immutable Command
        // envelope and its content digest; it hydrates no device and writes no engine state.
        'src/modules/AiRuntime/useCases/compilePreviewPrefix.ts': 4,
        // Count provenance: measured 5 — the `compilePreviewPrefix` import, module-path
        // literal and one call, plus the local `compilePrefixes` declaration and call. A
        // preview unit compiles each prefix it reads into an immutable Command envelope
        // through that helper; it hydrates no device and writes no engine state.
        'src/modules/AiRuntime/useCases/measurePreviewUnit.ts': 5,
        // Count provenance: new file, measured 4 — the `compilePreviewPrefix` import and
        // module-path literal, the type-level `Parameters<typeof compilePreviewPrefix>`
        // reference and one call. It compiles a prefix, opens its isolated preview
        // workspace only to read that document's tempo and tempo map, and releases it;
        // it hydrates no device and writes no engine state.
        'src/modules/AiRuntime/useCases/readPreviewPrefixTimeline.ts': 4,
        // Count provenance: new prefix-preview file has an envelope-compiler
        // import, type projection and call, plus a local helper declaration and
        // call. It slices and verifies immutable Command metadata; no device
        // or AudioEngine write occurs here.
        'src/modules/AiRuntime/useCases/prepareMetricGoalPreview.ts': 5,
        // Pending-effect continuation records keep only command-envelope types;
        // their two matches are type imports and type projections, never device IO.
        'src/modules/AiRuntime/useCases/createAgentRunPendingEffectContinuation.ts': 2,
        'src/modules/AiRuntime/useCases/issueAgentCommandApprovalBinding.ts': 3,
        'src/modules/AiRuntime/useCases/validateAgentRiskApproval.ts': 7,
        'src/modules/AiRuntime/useCases/prepareAgentRunPendingEffectContinuation.ts': 2,
        // Isolated Command preview supplies the selection token; the partial compiler
        // closes group dependencies and serializes a new envelope without a device write.
        // Three matches: partial compiler import and call, plus subset helper definition.
        'src/modules/AiRuntime/useCases/agentRequestOrchestration/compileSelectedReproposal.ts': 3,
        // Eleven matches: six risk-approval references, two compileSelection uses,
        // and the subset helper's import, path and call. Re-preview builds and validates
        // Command envelopes; this use case reaches no device write sink.
        'src/modules/AiRuntime/useCases/reproposePendingChatActions.ts': 11,
        'src/modules/AiRuntime/useCases/recordAgentRunPendingEffectContinuation.ts': 2,
        // Count provenance: 0 in code, was 2 — pure receipt projection moved to
        // projectAgentRunReceiptSaga (#3052), taking every
        // `compileVersionedCommandBatchEnvelope` type reference with it;
        // censused below. The wrapper delegates to agentRunLifecycle only.
        // 'src/modules/AiRuntime/useCases/recordAgentRunReceiptSaga.ts': removed (0),
        // Count provenance: new file entry, measured 2 — the
        // `compileVersionedCommandBatchEnvelope` type import and one ReturnType
        // projection, extracted from recordAgentRunReceiptSaga (#3052). Pure
        // receipt projection; no device hydration or write.
        'src/modules/AiRuntime/useCases/projectAgentRunReceiptSaga.ts': 2,
        // Count provenance: type-only compiler import and Parameters projection
        // shape a copied planning snapshot; no device or project write.
        'src/modules/AiRuntime/useCases/projectDeclarativeTransformSnapshot.ts': 2,
        // Count provenance: 0 in code, was 5 — prompt plan materialization and
        // explain-response streaming were extracted to agentRequestOrchestration
        // (#2973, #2975), taking every `compileAgentActionExecution` and
        // `providerProtocol.compileRequest` reference with them; those files
        // are censused below.
        // 'src/modules/AiRuntime/useCases/sendChatMessage.ts': removed (0),
        // Prompt admission owns immutable action-execution compilation; the import,
        // module path, and call are metadata construction, not hydration.
        'src/modules/AiRuntime/useCases/submitAdmittedPromptRequest.ts': 3,
        // Count provenance: the versioned-command argument compiler and its two
        // callers only project immutable envelope metadata. These are bare
        // `compileCommandArgumentMetadata` references, not device compilation,
        // hydration, or engine writes.
        'src/modules/Command/useCases/commandArgumentMetadata.ts': 1,
        // Count provenance: partial acceptance calls the canonical batch compiler;
        // all four compile* references are import, declaration, and call metadata.
        // It neither hydrates devices nor writes project or engine state.
        'src/modules/Command/useCases/compilePartialCommandBatchAcceptance.ts': 4,
        // Count provenance: new file entry, measured 1 — the exported declaration
        // of the declarative transform compiler. It lowers a document to command
        // descriptions only; it hydrates nothing and writes no device or engine
        // state.
        'src/modules/Command/useCases/compileDeclarativeTransform.ts': 1,
        'src/modules/Command/useCases/compileVersionedCommandBatchEnvelope.ts': 1,
        'src/modules/Command/useCases/createExecutionCommandEnvelope.ts': 2,
        'src/modules/Command/useCases/getCommandDivergenceTargetIds.ts': 2,
        // Count provenance: two new matches are the pure transform compiler's
        // function export and module path; the earlier four remain unchanged.
        'src/modules/Command/useCases/index.ts': 6,
        'src/modules/Command/useCases/parseVersionedCommandEnvelope.ts': 2,
        'src/modules/Command/useCases/refreshVersionedCommandBatchForApproval.ts': 3,
        'src/modules/Command/useCases/resolveVersionedCommandBatchBindings.ts': 2,
        // Count provenance: 0 in code, was 1 lexical — a doc-comment
        // cross-reference to `compileAutomationEvents` in the editor-readout
        // evaluator's AU-1 delegation note (#747). The transformer computes
        // curve values only, holds no device writes.
        // 'src/modules/Arrangement/transformers/automationTransformers.ts': removed (0),
        // Count provenance: new file entry, measured 2 — the declaration and the
        // one call of `compileSlices`, the pure planner that turns detected
        // onsets into slice positions for a transient quantize. It returns plain
        // data; the plan is applied through `restoreStripSilenceState` as a clip
        // replacement and touches no device, parameter or engine state.
        'src/modules/Arrangement/useCases/prepareTransientQuantize.ts': 2,
        // Count provenance: 0 in code, was 1 lexical — a doc-comment
        // cross-reference to `compileAutomationEvents` in the live evaluator's
        // AU-1 delegation note (#747) — not a sink.
        // 'src/modules/Automation/services/automationPointAlgorithms.ts': removed (0),
        'src/modules/AudioEngine/repositories/faustDeviceFactory.ts': 3,
        // Count provenance: the offline automation compilers
        // (compileAutomationEvents/compileAutomationSegments and their callers)
        // are pure point-list → scheduling-event transforms introduced with the
        // offline automation region/curve work; they hold no device writes.
        // Counts are bare `compile[A-Z]…` identifier references (import + call
        // sites), censused so any future real sink added to these files still
        // trips the closure.
        // Count provenance (#4437): measured 6, was 4 — the two added
        // occurrences are the `compileAutomationEvents` import the curve-write
        // branch added and its single call, both bare `compile[A-Z]…`
        // identifiers this family counts. Measured in code they are
        // `compileAutomationEvents` three times (the identifier and the module
        // path in that same import line, plus the call) and
        // `compileAutomationSegments` three times (its identifier and module
        // path in the older import line, plus its call). The ceiling write the
        // branch schedules, `applyLimiterCeilingWrite`, is named by no pattern
        // in this family, so it is not one of these six: the scheduler and
        // device specs are what observe that the ceiling gain and the rebuilt
        // `WaveShaper` clip curve are written. The file still writes no project
        // device state.
        // Count provenance: measured 8 after the export scope law (#4912) —
        // the six below plus the two merged-group application calls the
        // post-loop pass adds: one scheduleCurveWritePoints and one
        // scheduleCompiledEventsOnParam, each delegating to the extracted
        // files that own the write loops. The file still writes no project
        // device state.
        // Count provenance: measured 11 after the strip-scope merge (#4909) —
        // the gain, pan, and send branches each issue their own
        // compileAutomationEvents call when they join the merged-group
        // collection, adding three bare family identifiers. The branches'
        // scheduleCompiledEventsOnParam references sit inside the apply
        // closures the post-loop pass owns; the file still writes no project
        // device state.
        // Count provenance (#5329): one more compileAutomationEvents call turns
        // the resolved modulated lane into local canonical device-unit events.
        // The existing audioParam, curveWrite, and segments bindings own output.
        // Count provenance: 0 in code, was 12 — the scheduling-owner split
        // moved every compiler import and call out of the composition entry
        // into automationLaneSource, deviceAutomationScheduling and
        // stripAutomationScheduling; the entry now only composes them and
        // writes no project device state. Row removed rather than zeroed,
        // since this census only records files that match.
        // 'src/modules/AudioEngine/repositories/offlineScheduler/automationScheduling.ts': removed (0),
        // Count provenance: new with the scheduling-owner split — each file
        // carries one type-only `compileAutomationEvents` module-path reference
        // for the moved event types; neither calls a compiler or writes state.
        'src/modules/AudioEngine/repositories/offlineScheduler/automationCurveWrites.ts': 1,
        'src/modules/AudioEngine/repositories/offlineScheduler/automationEventGroups.ts': 1,
        // Count provenance: new with the scheduling-owner split — the lane
        // source owner carries one type-only `compileAutomationEvents`
        // module-path reference for the compile options; it calls no compiler
        // and writes no project device state. Measured 1.
        'src/modules/AudioEngine/repositories/offlineScheduler/automationLaneSource.ts': 1,
        // Count provenance: new with the export scope law (#4912) — the
        // shared events-to-segments conversion compileAutomationSegments
        // also calls; one family member for its own conversion call.
        'src/modules/AudioEngine/repositories/offlineScheduler/compiledEventsToSegments.ts': 1,
        // Count provenance: new with the scheduling-owner split — the device
        // family's compileAutomationEvents and compileAutomationSegments
        // imports and calls are the same pure transforms moved from the
        // composition entry; it writes no project device state. Measured 9:
        // four compileAutomationEvents calls and one compileAutomationSegments
        // call alongside both import identifiers and module paths.
        'src/modules/AudioEngine/repositories/offlineScheduler/deviceAutomationScheduling.ts': 9,
        // Count provenance: new with the export scope law (#4912) — resolves
        // overlapping event streams through the segment merge; one family
        // member for the merged-stream call it issues.
        'src/modules/AudioEngine/repositories/offlineScheduler/mergeAutomationEventStreams.ts': 1,
        // Count provenance: new with the export scope law (#4912) — the
        // param write loop extracted verbatim from
        // scheduleAutomationOnParam; one family member for the loop's own
        // write call.
        'src/modules/AudioEngine/repositories/offlineScheduler/scheduleCompiledEventsOnParam.ts': 1,
        'src/modules/AudioEngine/repositories/offlineScheduler/compileAutomationEvents.ts': 1,
        'src/modules/AudioEngine/repositories/offlineScheduler/compileAutomationSegments.ts': 4,
        // Count provenance: new with the scheduling-owner split — the strip
        // families' compileAutomationEvents import and three calls are the
        // same pure transforms moved from the composition entry; it writes no
        // project device state. Measured 5: three calls alongside the import
        // identifier and module path.
        'src/modules/AudioEngine/repositories/offlineScheduler/stripAutomationScheduling.ts': 5,
        'src/modules/AudioEngine/useCases/buildDeviceChain.ts': 2,
        // Count provenance: the AC-011 topology compiler only validates and
        // projects immutable node IDs/edge counts. The implementation hit is
        // its declaration; the barrel hits are its export name and module path.
        'src/modules/AudioEngine/useCases/compileAudioGraphTopology.ts': 1,
        'src/modules/AudioEngine/useCases/deviceResolvers/createFaustDeviceNode.ts': 2,
        'src/modules/AudioEngine/useCases/index.ts': 4,
        // Event contract and subscription re-apply the persisted modulation
        // routing to a freshly loaded Bacteria worklet; neither writes project truth.
        'src/modules/Bacteria/useCases/bacteriaSubscriber.ts': 2,
        'src/modules/Crumbs/useCases/crumbsParamBridge/setCrumbsParamImmediate.ts': 1,
        // Count provenance: new file entry, measured 3, all `setCrumbsParamImmediate`
        // and all one write: the imported identifier, the module path in that same
        // import (the family pattern matches inside the string too), and the single
        // call. It runs on the commit branch only, pushing the settled value at the
        // *native* Crumbs instance — the sample-acquisition and disk-streaming
        // engine, which is not the worklet that renders. The commit reaches the
        // worklet, and project truth, through `setDeviceParameter`.
        'src/modules/Crumbs/useCases/setCrumbsParamWithAudio.ts': 3,
        // Two import tokens and four native writes apply detected loop points to the current sample; no project-state writes.
        'src/modules/Crumbs/useCases/smartLoopPoints.ts': 6,
        'src/modules/Fermenter/useCases/fermenterParamBridge/loadFermenterPatchWithAudio.ts': 1,
        // Count provenance: measured 4 — the loader's imported identifier,
        // module-specifier string and the drag's per-sample write and cancel
        // restore. Both calls delegate the guarded engine and project writes.
        'src/modules/Fermenter/useCases/beginFermenterMacroGesture.ts': 4,
        // Count provenance: measured 3 each — loader identifier import,
        // module-specifier string and call. These adapters delegate the actual
        // guarded write to preparation and the shared Command frame.
        'src/modules/Fermenter/useCases/fermenterParamBridge/setFermenterParamWithAudio.ts': 3,
        'src/modules/Fermenter/useCases/presetMorph/applyMorphedPatch.ts': 3,
        // Count provenance: measured 5, was 4 — whole-patch preset auditioning
        // still commits through Command; the remaining macro/mapping preview
        // calls, including the single paired XY macro write, and their shared
        // import are the only live engine-load route.
        'src/modules/Fermenter/presentations/views/useFermenterPatchSession.ts': 5,
        'src/modules/Gluten/useCases/glutenParamBridge/loadGlutenPatchWithAudio.ts': 2,
        'src/modules/Gluten/presentations/views/GlutenTypeRow.tsx': 3,
        'src/modules/GrandBoule/presentations/components/pianoModelRenderer.ts': 4,
        // Event contract and subscription project serialized state to the ready
        // Grand Boule engine; neither writes project truth.
        'src/modules/GrandBoule/useCases/grandBouleSubscriber.ts': 2,
        'src/modules/Grinder/useCases/grinderParamBridge/loadGrinderPatchWithAudio.ts': 2,
        // Event contract and subscription hydrate persisted imported `.nam`
        // models onto newly loaded Grinder nodes; neither writes project truth.
        'src/modules/Grinder/useCases/grinderSubscriber.ts': 2,
        'src/modules/Grinder/useCases/index.ts': 1,
        'src/modules/Grinder/presentations/views/grinderPanel/useGrinderPanel.ts': 3,
        // The declaration and call compile a selection for the guarded Command write.
        'src/modules/Levain/useCases/commitLevainIdentity.ts': 2,
        'src/modules/Levain/useCases/levainParamBridge/helpers.ts': 1,
        'src/modules/Levain/useCases/levainParamBridge/levainSampleLoads.ts': 2,
        'src/modules/Levain/useCases/levainParamBridge/loadSamplesForInstrument.ts': 2,
        // The adapter declares loadInstrument and delegates to commitLevainIdentity.
        'src/modules/Levain/useCases/loadPreset.ts': 1,
        // Named import, module specifier and call load the committed bank into the registered runtime.
        'src/modules/Levain/useCases/reconcileLevainDeviceStateFromProject.ts': 3,
        'src/modules/Levain/presentations/views/LevainPanel.tsx': 2,
        // Count provenance: the helper declaration and the caller's import
        // identifier, import path, declaration, and invocation compile Faust
        // runtime voice/mixer factories. They hydrate the runtime module cache,
        // not the project document.
        'src/modules/PluginHost/useCases/faustEngine/compileEffectFreeFaustPolyDsp.ts': 1,
        'src/modules/PluginHost/useCases/faustEngine/compileFaustDSP.ts': 4,
        'src/modules/PluginHost/useCases/index.ts': 2,
        'src/modules/Proof/useCases/proofParamBridge/loadProofPatchWithAudio.ts': 1,
        // The committed selection applies its decoded patch through the runtime bridge.
        'src/modules/Proof/useCases/proofParamBridge/syncProofPatchSelection.ts': 3,
        // Count provenance: 0 in code, was 1 lexical — `audioDevice.loaded` in
        // the doc comment on the pending-kit-update queue, naming the event
        // whose handler creates the store record the queued writes wait for.
        // The file's executable writes are register/unregister/loadKit/updateKit
        // store writes, none of which is a load/compile/hydration sink.
        // 'src/modules/Toaster/stores/toasterStore.ts': removed (0),
        'src/modules/Toaster/useCases/loadToasterKit.ts': 1,
        // Count provenance (#4764): new file entry, measured 2 — the
        // `loadToasterKitPreset` named import and its single call, the same
        // re-apply door the loaded path uses; the reconcile itself writes no
        // project store (it re-reads project truth and pushes to the engine).
        'src/modules/Toaster/useCases/reconcileToasterKitFromProject.ts': 2,
        // Count provenance: 0 in code, was 1 lexical — `audioDevice.loaded` in
        // the doc comment explaining why an offline path is needed: that event
        // never fires offline, so the live subscriber never runs. No load or
        // hydration sink in the file.
        // 'src/modules/Toaster/useCases/prepareOfflineToaster.ts': removed (0),
        'src/modules/Toaster/useCases/toasterSubscriber.ts': 2,
        // Count provenance: 0 in code, was 1 lexical — a doc-comment
        // cross-reference to the sibling offline compiler
        // `compileAutomationEvents` from the AU-1 shared curve kernel (#747) —
        // a pure curve-math utility, not a device-write sink.
        // 'src/utils/automationCurve.ts': removed (0),
        // Count provenance: 0 in code, was 1 lexical — a doc-comment mention of
        // `compileAutomationEvents` naming the offline compile path that
        // evaluates this shared lane bound per segment. The kernel is pure
        // clamp arithmetic over an interpolated value; it holds no write.
        // 'src/utils/automationLaneBound.ts': removed (0),
        // Count provenance (#1994): lexical compile* matches after the
        // runtime-graph-delta split. None is a new raw store write.
        // AiRuntime: compileRequest / command-envelope compilers (not device
        // hydration). sendChatMessage 3→5 is the same family, documented above.
        'src/modules/AiRuntime/models/ModelProviderProtocol.ts': 1,
        // Count provenance: measured 4 — one import and one call of the provider
        // adapter registry compiler plus the declaration and one call of the
        // hosted OpenAI adapter selector; the file compiles provider transport
        // adapters and holds no device or AudioEngine write.
        'src/modules/AiRuntime/repositories/cloudLlm/setCloudProviderConfig.ts': 4,
        'src/modules/AiRuntime/repositories/providerAdapterRegistry.ts': 3,
        // Count provenance: new file entry, measured 2 — one import and one call
        // of the pure topology compiler, which the domain preview runs over the
        // isolated projection to report the proposed graph; the file holds no
        // device or AudioEngine write.
        'src/modules/AiRuntime/useCases/agentDomainPreview/previewDeviceGraph.ts': 2,
        'src/modules/AiRuntime/useCases/bridgeLlmCommandBatch.ts': 1,
        // Count provenance: new helper split from `bridgeLlmCommandBatch.ts`,
        // measured 1 — the module path in the type-only import of
        // `ArbitraryCommandListEvidence` (the family pattern matches inside the
        // string). Pure validation and prospective-context projection; holds no
        // device or AudioEngine write.
        'src/modules/AiRuntime/useCases/bridgeLlmCommandBatchValidation.ts': 1,
        // Count provenance: new file entry, measured 1 — the module path in a
        // type-only import of `ArbitraryCommandListEvidence` (the family
        // pattern matches inside the string). The composer projects immutable
        // agent-run scope metadata; it holds no device write.
        'src/modules/AiRuntime/useCases/workflowScopes/composeVerifiedProviderProposalScope.ts': 1,
        // Count provenance: new file entry, measured 4 — prompt plan
        // materialization moved out of sendChatMessage (#2973): the
        // `compileAgentActionExecution` named import, its module path in that
        // same import line, one ReturnType projection, and the one call.
        // Immutable Command-envelope compilation; no device hydration or write.
        'src/modules/AiRuntime/useCases/agentRequestOrchestration/materializePromptCommandPlan.ts': 4,
        // Count provenance: new file entry, measured 1 — the module path in the
        // `ArbitraryCommandListEvidence` type import from compileArbitraryCommandList.
        // The file only reads back a serialized compiled slice; no device hydration or write.
        'src/modules/AiRuntime/useCases/agentRequestOrchestration/readBulkSetSliceEvidence.ts': 1,
        // Count provenance: new file entry, measured 1 — the module path in the
        // `ArbitraryCommandListEvidence` type import from compileArbitraryCommandList.
        // The file only re-fingerprints a compiled slice's preconditions; no device hydration or write.
        'src/modules/AiRuntime/useCases/agentRequestOrchestration/rebaseBulkSetSliceEvidence.ts': 1,
        // Count provenance: new file entry, measured 2 — the
        // `compileVersionedCommandBatchEnvelope` type import and one ReturnType
        // projection in the manual-repair missing-effects branch (#2988). Agent-run
        // persistence only; no device hydration or write.
        'src/modules/AiRuntime/useCases/agentRequestOrchestration/requireSectionRenderManualRepair.ts': 2,
        // Count provenance: new file entry, measured 3 — the `compileAgentRiskApproval`
        // import, its module path in that same import, and the one call in the
        // in-flight gate, extracted from confirmPendingChatActions (#3048). Immutable
        // approval metadata only; no device hydration or write.
        'src/modules/AiRuntime/useCases/agentRequestOrchestration/resolveConfirmationAdmission.ts': 3,
        // Count provenance: new file entry, measured 2 — the
        // `compileVersionedCommandBatchEnvelope` type import and one ReturnType
        // projection in section-render command-id resolution, extracted from
        // confirmPendingChatActions (#3147). Command settlement only; no device
        // hydration or write.
        'src/modules/AiRuntime/useCases/agentRequestOrchestration/settleConfirmedCommandExecution.ts': 2,
        // Count provenance: new file entry, measured 3 — the
        // `compileVibeBatchMetricState` import, its module path in that same
        // import, and the one call that reads a vibe-run batch's measured metric
        // state. Grounding builds immutable batch actions only; no device
        // hydration or write.
        'src/modules/AiRuntime/useCases/agentRequestOrchestration/groundVibeRunBatch.ts': 3,
        // Count provenance: new file entry, measured 6 — the `compileAgentActionExecution`
        // type import identifier and its module path (2), its `ReturnType<typeof ...>`
        // alias (1), and the `compileAgentRiskApproval` import identifier, module path
        // and one call that seals the adopted-recipe proposal's approval snapshot (3).
        // Measurement and immutable approval metadata only; no device hydration or write.
        'src/modules/AiRuntime/useCases/agentRequestOrchestration/measureAdoptedRecipeProposal.ts': 6,
        // Count provenance: new file entry, measured 3 — the
        // `compileAgentRiskApproval` import, its module path in that same import,
        // and the one call that seals the next scheduled batch's approval
        // snapshot. Immutable approval metadata only; no device hydration or write.
        'src/modules/AiRuntime/useCases/agentRequestOrchestration/proposeNextScheduledBatch.ts': 3,
        // Count provenance: new file entry, measured 3 — the `compileAgentActionExecution`
        // type import identifier, its module path, and its `ReturnType<typeof ...>`
        // use in the parameter type. It only reads the metric goal state off a compiled
        // execution; no device hydration or write.
        'src/modules/AiRuntime/useCases/agentRequestOrchestration/readAdoptedRecipeMetricState.ts': 3,
        'src/modules/AiRuntime/useCases/aiRuntimeQueries/runLocalModelTextCompletion.ts': 1,
        // Count provenance: new file entry, measured 1 — the exported
        // `compileMidiTransformItem` declaration. It expands a MIDI transform
        // into immutable `addNotes` command metadata; no device hydration or write.
        'src/modules/AiRuntime/useCases/arbitraryCommandList/commandListMidiTransform.ts': 1,
        // Count provenance: new file entry, measured 3 — the
        // `compileCommandListSelector` declaration and call plus the exported
        // `compileSelectedCommandListItem` declaration. It expands a selected
        // list item into immutable command metadata; no device hydration or write.
        'src/modules/AiRuntime/useCases/arbitraryCommandList/commandListSelector.ts': 3,
        // Count provenance: measured 5, was 3 — the exported batch compiler's
        // declaration plus the imported `compileMidiTransformItem` and
        // `compileSelectedCommandListItem` names and their calls. Nothing here
        // hydrates or writes a device.
        'src/modules/AiRuntime/useCases/compileArbitraryCommandList.ts': 5,
        // Count provenance: new file entry, measured 4 — the
        // `compileRecipeBatchSteps` import identifier and its module path, plus
        // its one call that expands the adopted recipe's batch steps. The
        // declaration of `compileAdoptedRecipeMetricAuthority` is the fourth.
        // Pure compilation of immutable metric authority; no device hydration or write.
        'src/modules/AiRuntime/useCases/compileAdoptedRecipeMetricAuthority.ts': 4,
        // Count provenance: new file entry, measured 4 — the
        // `compilePreviewMeasurementProposal` import identifier and its module path,
        // the exported `compileRecipeBatchSteps` declaration, and one call that
        // measures each step's preview. Measurement over an isolated projection;
        // no device hydration or write.
        'src/modules/AiRuntime/useCases/compileRecipeBatchSteps.ts': 4,
        // Count provenance: new file entry, measured 1 — the `ArbitraryCommandListEvidence`
        // type import from compileArbitraryCommandList. The file only projects compiler
        // evidence into match selector records; no device hydration or write.
        'src/modules/AiRuntime/useCases/deriveMatchSelectorPredicates.ts': 1,
        // Count provenance: new file entry, measured 1 — the module path in the
        // `ArbitraryCommandListEvidence` type import from compileArbitraryCommandList.
        // The grounding extracted from parsePromptToActions builds immutable actions;
        // no device hydration or write.
        'src/modules/AiRuntime/useCases/groundCompiledCommandBatch.ts': 1,
        // Count provenance: 0 in code, was 1 lexical — the planning execution moved
        // into the planning modules below, leaving this facade with no
        // compile/load/hydration name. Row removed rather than zeroed, since this
        // census only records files that match.
        // 'src/modules/AiRuntime/useCases/llmOrchestration/inference.ts': removed (0),
        // Count provenance: new file entry, measured 9 — the
        // `compilePlanningProviderRequest` declaration and call (2), `compileInput`
        // bindings and assignments (6), and the protocol's `compileRequest` call.
        // It builds the request input only; no device hydration or write.
        'src/modules/AiRuntime/useCases/llmOrchestration/planning/prepareProviderTurnRequest.ts': 9,
        // Count provenance: measured 4, was 3 — the `compileRequest` protocol
        // member now joins the `compileProviderRequest` import identifier, module
        // path and call. Pure request compilation; no device hydration or write.
        'src/modules/AiRuntime/useCases/modelProviderProtocol.ts': 4,
        // Count provenance: measured 3, was 9 — after prompt planning moved out,
        // this file names only `compilePromptProposal` (import identifier, module
        // path and one call). It orchestrates immutable compilation only; no
        // device hydration or write.
        'src/modules/AiRuntime/useCases/parsePromptToActions.ts': 3,
        // Count provenance: new file entry, measured 14 — `compilePromptProposal`'s
        // declaration, the local `compileOrdinaryCommandList`,
        // `compileInput`, `compileStemImportWithoutScope` and
        // `compileStemImportProposal` references, plus the
        // `compileArbitraryCommandList` import/path/type/call. It compiles a prompt
        // proposal into immutable command metadata; no device hydration or write.
        'src/modules/AiRuntime/useCases/promptPlanning/compilePromptProposal.ts': 14,
        // Count provenance: new file entry, measured 3 — the
        // `compileAdoptedRecipeMetricAuthority` import identifier, module path and
        // call. It compiles immutable metric authority; no device hydration or write.
        'src/modules/AiRuntime/useCases/promptPlanning/fastPromptPlanning.ts': 3,
        // Count provenance: new file entry, measured 3 — the
        // `compilePreviewMeasurementProposal` import identifier, module path and
        // call. It compiles an isolated preview; no device hydration or write.
        'src/modules/AiRuntime/useCases/promptPlanning/groundPromptProposal.ts': 3,
        // Count provenance: new file entry, measured 1 — the exported
        // `compileProviderRequest` declaration. Pure request compilation; no device
        // hydration or write.
        'src/modules/AiRuntime/useCases/providerProtocol/compileProviderRequest.ts': 1,
        // Count provenance: new file entry, measured 1 — the module path in the
        // compiled-evidence type import from compileArbitraryCommandList. The file
        // splits immutable compiled evidence into slices; no device hydration or write.
        'src/modules/AiRuntime/useCases/splitCompiledCommandList.ts': 1,
        'src/modules/AiRuntime/useCases/streamHostedModelText.ts': 1,
        'src/modules/AiRuntime/useCases/validateArbitraryCommandListEvidence.ts': 1,
        // Count provenance: new file entry, measured 4 — the exported
        // `compileVibeBatchMetricState` declaration, plus the
        // `compilePreviewMeasurementProposal` import, its module path and one
        // call that measures a batch preview. Measurement compiles a versioned
        // Command envelope over an isolated projection; no device hydration or write.
        'src/modules/AiRuntime/useCases/vibeRun/compileVibeBatchMetricState.ts': 4,
        // Arrangement: compileAddDeviceAction / compileReorderDevicesAction /
        // compileLoadPresetActions / compileTrackStripInitializationSnapshot.
        // Compilers, barrel re-exports, the loadPreset handler, and
        // projectTrackToLiveStrip all name those compilers; they do not write
        // stores. Handlers commit through executeAppAction.
        'src/modules/Arrangement/handlers/preset/handleLoadPreset.ts': 3,
        // Count provenance: 0 in code, was 3 — the plugin-drop branch now
        // dispatches through `executeAddDeviceAction`, which owns the compile
        // step; the hook no longer names a compiler.
        // 'src/modules/Arrangement/presentations/hooks/useTimelineFileDrop.ts': removed (0),
        // Count provenance: measured 4 after the creation-route conversion
        // (#4618), and still 4 after the sample branch moved into
        // `placeLibrarySample`: the hook now names `compileNewAudioTrackAction`
        // (the family-patterned `compile[A-Z]…` identifier) as an import
        // identifier, the module path in that import line, and two calls (the
        // AI-render and file-import branches). The declaration it used to hold
        // moved to its own file, censused below. The hook writes no store
        // directly: every mutation lands through `executeAppActionBatch`.
        'src/modules/Arrangement/presentations/hooks/useTimelineFileDrop.ts': 4,
        // Count provenance: new file entry, measured 1 — the declaration of
        // `compileNewAudioTrackAction`, moved out of useTimelineFileDrop.ts
        // unchanged so the drop hook and `placeLibrarySample` share it. It
        // returns an `addTrack` action for executeAppActionBatch to commit; it
        // reads and writes no store or device.
        'src/modules/Arrangement/useCases/compileNewAudioTrackAction.ts': 1,
        'src/modules/Arrangement/useCases/compileTrackStripInitializationSnapshot.ts': 1,
        'src/modules/Arrangement/useCases/device/compileAddDeviceAction.ts': 1,
        'src/modules/Arrangement/useCases/device/compileReorderDevicesAction.ts': 1,
        // Count provenance: new file entry, measured 3 — the
        // `compileAddDeviceAction` named import, its module path in that same
        // import line (the family pattern matches inside the string), and the
        // one compile call in the dispatch door. The compiled action commits
        // through `executeAppAction`; the file holds no store or engine write.
        'src/modules/Arrangement/useCases/device/executeAddDeviceAction.ts': 3,
        // Count provenance: was 8, measured 10 — the `compileNewAudioTrackAction`
        // re-export adds an identifier and a module path, so the shared
        // add-track builder reaches ContentBrowser's `placeLibrarySample`
        // through the barrel. Earlier: was 4, measured 8 — the compileReorderDevicesAction and
        // compileLoadPresetActions re-exports remain (identifier + module path
        // each), and the compileSendLevelAction and compileSendPreFaderAction
        // re-exports add an identifier and a module path apiece. The send
        // builders return a send action; the barrel writes nothing.
        'src/modules/Arrangement/useCases/index.ts': 10,
        // Count provenance: new file entry, measured 1 — the declaration of
        // `compileSendLevelAction`. It returns a setSend/addSend action for
        // executeAppAction to commit; it reads and writes no store or device.
        'src/modules/Arrangement/useCases/device/sendManagement/compileSendLevelAction.ts': 1,
        // Count provenance: new file entry, measured 3 — the `compileSendLevelAction`
        // import (identifier and module path) and its call. It reads the send from
        // the track repository and commits the compiled action through
        // `commitSendEdit`; no store or device write.
        'src/modules/Arrangement/useCases/device/sendManagement/commitSendLevel.ts': 3,
        // Count provenance: new file entry, measured 1 — the declaration of
        // `compileSendPreFaderAction`, which returns a setSend action; no store
        // or device write.
        'src/modules/Arrangement/useCases/device/sendManagement/compileSendPreFaderAction.ts': 1,
        'src/modules/Arrangement/useCases/preset/compileLoadPresetActions.ts': 1,
        'src/modules/Arrangement/useCases/projectTrackToLiveStrip.ts': 3,
        // AudioEngine: compileRuntimeDeviceControl / compileRuntimeGraphDelta /
        // compileRuntimeGrinderNeuralPatch. Node apply sites plus the pure
        // delta compiler; the web audio engine's delta application unit
        // (webAudioEngine/createRuntimeGraphDeltaApplication) compiles and
        // applies accepted deltas.
        'src/modules/AudioEngine/engine/BacteriaNode.ts': 3,
        'src/modules/AudioEngine/engine/CrustNode.ts': 3,
        'src/modules/AudioEngine/engine/GlutenNode.ts': 3,
        'src/modules/AudioEngine/engine/GrinderNode.ts': 6,
        // The named import, module path and call all name `compileRuntimeGrinderPreset`.
        // The control validates the packet before posting to its live worklet and
        // correlates the reply with the target, worklet generation and sequence.
        'src/modules/AudioEngine/engine/GrinderPresetControl.ts': 3,
        // Count provenance: new file entry, measured 3 with `grep -oE` over the
        // family pattern — all three are `compileRuntimeDeviceControl`
        // (`compileRuntimeGraphDelta` 0, `compileRuntimeGrinderNeuralPatch` 0),
        // and the other three sink families score 0 here: `setParam` appears but
        // `direct-built-in` only includes `*/useCases/` paths, and this file is
        // under `engine/`. The 3 are the named import, the module path in that
        // same import line (the family pattern matches inside the string too),
        // and the single call in `postControl`.
        //
        // Introduced by #2240 ("harden Proof runtime controls and faults"),
        // which added the sink and did not update this census — the same
        // worklet-control hardening #2151/#2152/#2153 applied to Bacteria,
        // Crust and Gluten, whose nodes sit directly above at the identical
        // count of 3 for the identical identifier.
        //
        // Same family and same semantics as those three siblings.
        // `compileRuntimeDeviceControl` is a pure validator: its only import is
        // the `RuntimeDeviceControlCompilation` type, and it returns either
        // `{ status: 'invalid', reason }` or a frozen control envelope. It
        // touches no store, no Automerge document, and no `executeAppAction`
        // path, so this row is the hydration-shaped compile step in front of a
        // MessagePort post — `node.port.postMessage(compilation.control)` — and
        // not a project-truth write. Proof's persistence continues to run
        // through `proofParamBridge`, which is censused separately under
        // 'persistence-runtime' and guard-listed below.
        'src/modules/AudioEngine/engine/ProofNode.ts': 3,
        // The retired-Crumbs rehydration entry point adds a fifth compile call
        // over the same immutable snapshot boundary.
        'src/modules/AudioEngine/repositories/webAudioEngine/createRuntimeGraphDeltaApplication.ts': 5,
        'src/modules/AudioEngine/services/compileRuntimeDeviceControl.ts': 1,
        // Device-list admission extracts a pure compiler helper and its call.
        'src/modules/AudioEngine/services/compileRuntimeGraphDelta.ts': 22,
        'src/modules/AudioEngine/services/compileRuntimeGrinderNeuralPatch.ts': 3,
        // The declaration of `compileRuntimeGrinderPreset` plus the named import,
        // module path and call of `compileRuntimeGrinderNeuralPatch`. This compiler
        // validates the whole packet and freezes its output without writing project
        // or runtime state.
        'src/modules/AudioEngine/services/compileRuntimeGrinderPreset.ts': 4,
        'src/modules/AudioEngine/useCases/compileRuntimeGraphDelta.ts': 2,
        // UI: compileLoadPresetActions / compileReorderDevicesAction /
        // compileToasterTrackStackActions in browser, mixer, and inspector.
        // They compile then dispatch; they do not name loadInstrument. Device
        // adds compile inside `executeAddDeviceAction` (censused above), so
        // add-device UI no longer names a compiler.
        // Count provenance: was 4, measured 2 — the compileAddDeviceAction
        // import and call moved into the dispatch door (#2980); the
        // compileLoadPresetActions import + call remain.
        'src/modules/ContentBrowser/presentations/views/Sidebar/EffectsTab.tsx': 2,
        // Count provenance: new file entry, measured 2 — the
        // `compileNewAudioTrackAction` named import and its single call, which
        // lands the new audio track in the same batch as the sample's clip. The
        // call moved here from useTimelineFileDrop.ts's sample branch (the
        // sidebar add used to build the same `addTrack` action inline). The
        // compiled action commits through `executeAppActionBatch`; the file
        // writes no store or device.
        'src/modules/ContentBrowser/useCases/placeLibrarySample.ts': 2,
        // Count provenance: measured 4 — compileLoadPresetActions import/call
        // and compilePreviewDevices declaration/call. Compiled actions are read
        // only to construct disposable offline input, never executed or hydrated
        // into live project/device state. The device-data census below is scoped
        // to Arrangement/Project; this foreign request-local projection writes neither.
        'src/modules/ContentBrowser/useCases/renderPresetPreview.ts': 4,
        // Count provenance: moved from InstrumentsTab.tsx by #8902 — the
        // compileLoadPresetActions and compileToasterTrackStackActions import
        // and call pairs. Compiled actions commit through executePresetLoad;
        // the file names no direct store or device write.
        'src/modules/ContentBrowser/presentations/views/Sidebar/instrumentsTab/useInstrumentPresetActions.ts': 4,
        // Count provenance: 0 in code, was 2 — addDeviceThroughAction now
        // delegates to `executeAddDeviceAction`; no compiler named.
        // 'src/modules/ContentBrowser/presentations/views/Sidebar/effectsTabHelpers.tsx': removed (0),
        'src/modules/MixerConsole/presentations/views/Mixer/DeviceChainSection.tsx': 2,
        // Count provenance: the strip's send row, measured 2 — the `compileSendPreFaderAction`
        // import and its call for the menu's Pre-fader entry; level commits go through
        // `commitSendLevel`. The compiled send action is committed through
        // executeAppAction; the strip writes no store or device.
        'src/modules/MixerConsole/presentations/views/Mixer/sends/SendRow.tsx': 2,
        // Count provenance: new file entry, measured 2 — the `compileSendLevelAction`
        // import and its single call for a connect click. The compiled send action
        // is committed through executeAppAction; no device write.
        'src/modules/Routing/presentations/views/RoutingMatrix.tsx': 2,
        // Count provenance: 0 in code, was 2 — the Enable Pitch Editor button
        // now dispatches through `executeAddDeviceAction`; no compiler named.
        // 'src/modules/TimelineEditor/presentations/views/ClipView/KneadEditor.tsx': removed (0),
        // Count provenance: new file entry, measured 2 — the `compileReorderDevicesAction`
        // import and its call on a device card drop. The compiled action is committed
        // through executeUserAppAction; no device write.
        'src/modules/TimelineEditor/presentations/views/Inspector/DeviceCard.tsx': 2,
        // Count provenance: new file entry, measured 2 — the `compileSendPreFaderAction`
        // import and its call for a row's Pre-fader toggle; level commits go
        // through `commitSendLevel`. The compiled send action is committed
        // through executeAppAction; no store or device write.
        'src/modules/TimelineEditor/presentations/views/Inspector/SendRow.tsx': 2,
        // Count provenance: was 2 for the pre-fader builder, which the send row
        // now names; measured 2 — the `compileSendLevelAction` import and its
        // single call for adding a send. The compiled send action is committed
        // through executeAppAction; no store or device write.
        'src/modules/TimelineEditor/presentations/views/Inspector/SendsEditor.tsx': 2,
        'src/modules/Toaster/useCases/compileToasterTrackStackActions.ts': 3,
        'src/modules/Toaster/useCases/index.ts': 2,
    },
};

const DEVICE_DATA_COUNTS = {
    executable: {
        // Count provenance: new file entry, measured 1 — the `devices:` copies a planned
        // duplicate takes, cloned from the planned source with planned ids. A pure plan
        // value returned to the batch planner; nothing is published.
        'src/modules/Arrangement/handlers/plannedTrackConstruction.ts': 1,
        // Count provenance: member assignment, measured 1 — `projected.devices = devices`
        // in the prior-batch track projection (#7166 counts member writes).
        'src/modules/Arrangement/handlers/projectTrackThroughPriorBatchActions.ts': 1,
        // Count provenance: measured 3 — `parameterValues:` in pure `midiFx` projections
        // (`projectAddedMidiFx` add/restore and `projectUpdatedMidiFxParam`) onto the
        // detached cloned `Track`; never publishes store or CRDT state.
        'src/modules/Arrangement/handlers/projectTrackMidiFxAction.ts': 3,
        // A local parameterValues map captures the projected numeric leaves for metadata-aware comparison.
        'src/modules/Arrangement/models/CapturedDevicePatchProjection.ts': 1,
        // Count provenance: measured 3 — the restore and write projectors and the
        // projector-table type each name a detached `devices: Device[]` chain
        // parameter. Pure projections over a passed-in chain; nothing is published.
        'src/modules/Arrangement/models/DeviceChainProjectorByActionType.ts': 3,
        // The typed patch helpers operate on detached chains. Toaster's kit
        // snapshots declare two empty scalar footprints. Count provenance: 6
        // lexical device keys plus 0 member assignments (#7166) plus 1 nested
        // device-data write (#7213), `device.parameterValues[paramId] = …` in
        // `projectDeviceWrite`. Its only caller is the projector table in
        // `DeviceChainProjectorByActionType.ts`, reached only through
        // `DeviceChainActionProjection.ts`, whose `lookup` hands the projector
        // `source.map((device) => structuredClone(device))`. The callers of that
        // entry point (`projectTrackThroughPriorBatchActions.ts`,
        // `PlannedOwnerProjection.ts`) may pass live state; the clone is that
        // `lookup`, so the write lands on a copy, never a store.
        'src/modules/Arrangement/models/DeviceChainProjectors.ts': 7,
        // `applyLinkedParameterWrites` puts the values set along with a
        // parameter into a map its caller owns: the detached clone in
        // `projectDeviceWrite`, or the new map `setDeviceParameter` publishes
        // through its own classified `updateTrack` write.
        'src/modules/Arrangement/models/LinkedParameterWrites.ts': 1,
        // Count provenance: measured 3 — the empty working-owner parameter map,
        // plus the two snapshot projections of owner and source devices. These
        // return values and never publish project state. Plus 1 member
        // assignment (#7166): `target.owner.devices = …map(…)`.
        'src/modules/Arrangement/models/DevicePatchWritePlan.ts': 4,
        'src/modules/Arrangement/models/DeviceSnapshotProjection.ts': 1,
        // Count provenance: new file entry, measured 2 — the copies type's `devices`
        // field and the `devices:` the duplicate field law returns. A pure function of
        // its arguments: duplicateTrack writes its result through `updateTrack` (counted
        // there) and the batch planner keeps it as a plan value.
        'src/modules/Arrangement/models/DuplicatedTrackFields.ts': 2,
        // Count provenance: measured 2 — the `Owner` type's `devices` field and
        // the owner pushed from a track's devices, both moved unchanged out of
        // DevicePatchWritePlan, plus 1 member assignment (#7166):
        // `owner.devices = devices`. Pure owner projection; nothing is published.
        'src/modules/Arrangement/models/PlannedOwnerProjection.ts': 3,
        'src/modules/Arrangement/models/PlannedDeviceOwnerSource.ts': 2,
        // Count provenance: new file entry, measured 1 — `devices:` on the replacement
        // tracks a time-operation restore publishes, the snapshot's chain keeping each
        // live device's save-written fields. The registered restore action applies it.
        'src/modules/Arrangement/models/SaveWrittenDeviceFields.ts': 1,
        // Guarded clip-state restoration rebuilds the stored device chain inside
        // the registered action transaction.
        'src/modules/Arrangement/handlers/clip/handleRestoreTrackClipStates.ts': 3,
        // Count provenance: 0 -> 1, measured. The typed `devices` local holding
        // the guarded track's devices with each `externalStateChunk` stripped,
        // compared against the creation fingerprint. A pure comparison; nothing
        // is published.
        'src/modules/Arrangement/handlers/matchesCreatedTrackFingerprint.ts': 1,
        // Count provenance: 0 -> 1 -> 3, measured. `devices:` on the restore
        // snapshot copy that overlays the plugin chunks recorded at undo, inside
        // the restore handler's materialize step, plus the two typed `devices`
        // parameters of the removal-route record and overlay helpers. The
        // registered restore actions commit the overlaid snapshots through
        // executeAppAction; no store or CRDT write here.
        'src/modules/Arrangement/handlers/track/discardedPluginStateCarry.ts': 3,
        // Count provenance: measured 1 — `devices:` on the after-track snapshot
        // the Arrangement handler commits through executeAppAction. Project
        // writer is `writeDeviceToProject`; this is the handler's topology
        // result, not a foreign store write.
        'src/modules/Arrangement/handlers/device/handleAddDevice.ts': 1,
        // Count provenance: measured 2 — `parameterValues: {}` on the `expectedFx`
        // snapshot DTO built for the `removeMidiFx` inverse in `describe`, plus
        // `parameterValues: fx.parameterValues` forwarded from the restore
        // snapshot to `addMidiFx` inside `execute`.
        'src/modules/Arrangement/handlers/device/handleAddMidiFx.ts': 2,
        // Count provenance: measured 2 — planned-owner and parameter DTOs read
        // the prior batch prefix. The parameter owner still performs the write.
        'src/modules/Arrangement/handlers/device/handleSetDeviceParameter.ts': 2,
        // Count provenance: measured 1 — `devices:` on the after-track snapshot
        // for the registered load-external-plugin handler.
        'src/modules/Arrangement/handlers/device/handleLoadExternalPlugin.ts': 1,
        // The `devices:` field on the reorder handler's projected after-track
        // snapshot uses a detached chain. The existing `reorderDevicesInProject`
        // writer publishes it through the registered action.
        'src/modules/Arrangement/handlers/device/handleReorderDevices.ts': 1,
        // Count provenance: measured 8 — lexical `devices:` / `parameterValues:`
        // in payload types and replacement topology. Writes go through the
        // registered loadPreset handler after executeAppAction, not a raw store
        // write from a foreign module.
        'src/modules/Arrangement/handlers/preset/handleLoadPreset.ts': 8,
        // Count provenance: measured 1, was 2 — only the wrapper's typed
        // devices input remains; reconstruction moved to projectDeviceSnapshots.
        // Both are pure planning, not project publication.
        'src/modules/Arrangement/handlers/preset/toPresetProjectDevices.ts': 1,
        'src/modules/Arrangement/handlers/preset/handleSavePreset.ts': 2,
        // Count provenance: was 1 in `static`, then 2, now measured 4 — two
        // `devices: Device[]` parameter annotations in `readSidecarEntry` and
        // `readSidecars` sit alongside the static `const devices: Device[] = [];`
        // accumulator and `parameterValues: migrateStoredDeviceParameterValues(...)`
        // executable device-data construction. A path may carry only one
        // classification, and recording a runtime construction under `static`
        // would understate it, so it sits here with its twin
        // `hydrateArrangementTracks.ts`.
        //
        // Read direction only. This is the repository half of template load:
        // `validateStoredDevice` validates untrusted JSON off disk and returns a
        // `Device`. It reaches no store, no Automerge document, and no
        // `executeAppAction` — the migration it calls is a pure function that
        // returns its input untouched when nothing applies.
        'src/modules/Arrangement/repositories/trackTemplate/loadTrackTemplates.ts': 4,
        'src/modules/Arrangement/services/createTrackFreezeSourceSignature.ts': 2,
        // The explicit parameter map and shorthand returned device chain are both
        // part of the owning store write.
        'src/modules/Arrangement/stores/persistDeviceParam.ts': 2,
        'src/modules/Arrangement/stores/resolveEligibleDeviceWriteTarget.ts': 1,
        // Count provenance: 2 — the normalized device parameter map and the MIDI
        // FX parameter map. Both moved from trackStore.ts with the snapshot split.
        'src/modules/Arrangement/stores/trackDeviceSnapshot.ts': 2,
        // Count provenance: 1 member assignment (#7166), `target.devices = devices`,
        // moved from trackStore.ts with the snapshot split.
        'src/modules/Arrangement/stores/trackSnapshotDecode.ts': 1,
        // Snapshot capture reads serializable device topology for a later command.
        'src/modules/Arrangement/useCases/captureTrackClipStates.ts': 1,
        // Count provenance: was 2, measured 1 — the second hit was the
        // `parameterValues: Record<string, number>` annotation on a local the
        // added-device composition built. That composition moved to the pure
        // `composeAddedDeviceParameterValues`, which writes nothing, so the
        // remaining hit is the device chain this file writes to the project.
        'src/modules/Arrangement/useCases/device/addDevice.ts': 1,
        // Count provenance: measured 1 — devices in the sole updateTrack
        // publication, after eligible-owner/frozen guards and all scalar laws.
        'src/modules/Arrangement/useCases/device/applyDevicePatchState.ts': 1,
        // The two Toaster patch snapshots declare the same empty scalar
        // footprint when adapting a prior batch action into the owner plan.
        'src/modules/Arrangement/useCases/device/getPlannedDevicePatchState.ts': 2,
        'src/modules/Arrangement/useCases/device/addExternalDevice.ts': 2,
        'src/modules/Arrangement/useCases/device/addMidiFx.ts': 1,
        'src/modules/Arrangement/useCases/device/bypassDevice.ts': 1,
        // Count provenance: measured 2 — `devices:` on the after-track snapshot
        // and on the live-strip projection. `removeDevice.ts` no longer exists;
        // prepareRemoveDevice is the Arrangement-owned compiler for the
        // registered remove handler.
        'src/modules/Arrangement/useCases/device/prepareRemoveDevice.ts': 2,
        // Count provenance: new file entry, measured 1 — the shorthand
        // `devices` on the updater's returned track, counted by the AST half
        // (no lexical `devices:` match). #2942 narrowed the reorder write to
        // `{ ...current, devices }`; the handler-private project write behind
        // the registered reorderDevices action.
        'src/modules/Arrangement/useCases/device/reorderDevices.ts': 1,
        // Device reconstruction and the shorthand chain replacement are the
        // registered restore action's complete project write.
        'src/modules/Arrangement/useCases/device/restoreDevice.ts': 2,
        // Each parameter mutation returns its updated shorthand map alongside the
        // explicit device-chain replacement.
        'src/modules/Arrangement/useCases/device/setDeviceParameter/persistDevicePatch.ts': 2,
        // Two existing device-data writes remain; the third match is the `devices:` type
        // in the recording-admission helper's track argument, not a write.
        'src/modules/Arrangement/useCases/device/setDeviceParameter/setDeviceParameter.ts': 3,
        // Count provenance: PH-3 (#730) — setExternalPluginState maps track
        // devices to store the captured native-plugin state chunk; the single
        // `devices:` is the reviewed CRDT-backed write through executeAppAction.
        'src/modules/Arrangement/useCases/device/setExternalPluginState.ts': 1,
        // Count provenance: 0 -> 1, measured. New sink. `setDeviceState` maps
        // track devices to store a built-in device's own versioned state chunk —
        // the non-numeric half of device state that `parameterValues` cannot
        // hold. The single `devices:` is the reviewed CRDT-backed write through
        // executeAppAction, the same shape as setExternalPluginState above.
        'src/modules/Arrangement/useCases/device/setDeviceState.ts': 1,
        'src/modules/Arrangement/useCases/device/updateMidiFxParam.ts': 1,
        // Count provenance: new file entry, measured 1 — `devices:` on the track copies
        // with the save-written fields set aside, compared against the restore's
        // expected snapshot. A pure comparison; nothing is published.
        'src/modules/Arrangement/useCases/timeOperations/timeOperationStateCodec.ts': 1,
        // Count provenance: 1 -> 3, measured. The entity-id guard extraction added
        // two read-only id-source descriptors: the `DuplicateTrackCopies` type's
        // `devices` field and the `copiedTrackParts` return property. Both copy
        // device rows to mint ids; neither is a device-data write. The remaining
        // `devices:` is still the updateTrack call's duplicated track shape.
        'src/modules/Arrangement/useCases/duplicateTrack.ts': 3,
        'src/modules/Arrangement/useCases/freezeBounce/flattenTrack.ts': 1,
        // Count provenance: 0 -> 1. Freeze now sizes its tail from the device
        // tail declarations instead of a substring test on the device type, so
        // it passes `devices: track.devices` to `getDeviceChainTailSeconds` — a
        // pure calculator that returns a number of seconds. This does not undo
        // the retirement noted below: freeze still does not build its own
        // device chain from `track.devices`, it only measures how long that
        // chain rings. Read, not write; no live device is touched.
        'src/modules/Arrangement/useCases/freezeBounce/freezeTrack.ts': 1,
        // Count provenance: measured 1 — `devices:` in trackRows retains
        // device topology as read-only source identity for selection-render
        // admission and global compensation. The projection reaches canonicalJson,
        // not a store, CRDT or runtime device write.
        'src/modules/Arrangement/useCases/freezeBounce/selectionBounceSourceProjection.ts': 1,
        // Moved verbatim from bounceTrack.ts (writeReplacedBounceTrack + writeNewBounceTrack).
        'src/modules/Arrangement/useCases/freezeBounce/writeBounceTracks.ts': 2,
        // MD-4 (#716) retired the two sinks this file used to carry: the freeze/
        // bounce renderer no longer reads `track.devices` to build its own device
        // chain — it hands the render subgraph to the AudioEngine offline graph,
        // which owns device instantiation.
        'src/modules/Arrangement/useCases/loadTrackTemplate.ts': 1,
        // Count provenance: measured 3 — `devices:` in the LoadPresetAction
        // payload type, the action constructor, and a placeholder topology
        // snapshot. Compiler only; the handler commits.
        'src/modules/Arrangement/useCases/preset/compileLoadPresetActions.ts': 3,
        'src/modules/Arrangement/useCases/preset/presetStorage/saveCurrentAsPreset.ts': 3,
        'src/modules/Arrangement/useCases/preset/presetStorage/saveUserPreset.ts': 2,
        'src/modules/Arrangement/useCases/saveTrackAsTemplate.ts': 1,
        // Count provenance: measured 3 — type field, read-only Yeast-stripped
        // project identity, and read-only synth/drum-filtered Web Audio projection.
        'src/modules/Arrangement/useCases/runtimeGraphTopology.ts': 3,
        'src/modules/Project/stores/arrangementStore.ts': 3,
        // Count provenance: 4 lexical device keys plus 1 member assignment (#7166),
        // `track.devices = preset.devices.map(…)`.
        'src/modules/Project/useCases/demoProjects/demoUtils/applyPreset.ts': 5,
        // Count provenance: measured 3 — device arrays passed to `createBus`,
        // which owns their track assignment.
        'src/modules/Project/useCases/demoProjects/concretePulse/createConcretePulseTracks.ts': 3,
        // Count provenance: measured 8 — the Proof Chamber device array plus seven
        // template-local chain assignments before finalizeTemplate publishes the tracks.
        'src/modules/Project/useCases/demoProjects/concretePulse/createConcretePulseShowcase.ts': 8,
        // Count provenance: measured 1 — the Master Width chain assignment before
        // finalizeTemplate publishes the master track.
        'src/modules/Project/useCases/demoProjects/concretePulse/setupConcretePulseMaster.ts': 1,
        // Count provenance: measured 19 — the `parameterValues:` literals for the
        // Toaster, Levain, keys, Crumbs, Proof Chamber, Tape Delay and the `addDev`
        // device object. Plus 12 member assignments (#7166): `.devices = …` on
        // `time` twice (the explicit empty-chain guard), the Toaster folder, the
        // five levain tracks, tGrandCrystal, tCrumbsHaze, tSpaceBus and tDelayBus.
        'src/modules/Project/useCases/demoProjects/nebulaDrift/configureNebulaDriftDevices.ts': 19,
        // Count provenance: measured 1 — member assignment, the Toaster pad child
        // `child.devices = []`. The folder's device chain is configured by
        // `configureNebulaDriftDevices`.
        'src/modules/Project/useCases/demoProjects/nebulaDrift/createNebulaDriftTracks.ts': 1,
        // Count provenance: measured 8 — Levain string-section device arrays plus template-local
        // chain assignments before finalizeTemplate publishes the tracks.
        'src/modules/Project/useCases/demoProjects/glassCanopy/createGlassCanopyBuses.ts': 8,
        // Count provenance: measured 1 — the first Levain device assignment before the template
        // publishes its track rows.
        'src/modules/Project/useCases/demoProjects/glassCanopy/createGlassCanopyTracks.ts': 1,
        // Count provenance: measured 1 — the master chain assignment before finalizeTemplate
        // publishes the master track.
        'src/modules/Project/useCases/demoProjects/glassCanopy/setupGlassCanopyMaster.ts': 1,
        // Count provenance: measured 6 — the six device arrays passed to createBus for
        // Spring Room, Tape Echo, Dust Bus, Drums Bus, Keys Bus, and Texture Bus before
        // finalizeTemplate publishes the tracks.
        'src/modules/Project/useCases/demoProjects/amberCrumb/createAmberCrumbBuses.ts': 6,
        // Count provenance: measured 4 — member assignments on the Toaster folder, its
        // child pads, Warm Sub Bass, and Muted Pluck before finalizeTemplate publishes
        // the tracks.
        'src/modules/Project/useCases/demoProjects/amberCrumb/createAmberCrumbTracks.ts': 4,
        // Count provenance: measured 1 — the master chain assignment before finalizeTemplate
        // publishes the master track.
        'src/modules/Project/useCases/demoProjects/amberCrumb/setupAmberCrumbMaster.ts': 1,
        // Immutable agent-facing project projection; it performs no write.
        'src/modules/Project/useCases/getAgentProjectModelContract.ts': 1,
        'src/modules/Project/useCases/projectPersistence/fileIO/hydrateArrangementTracks.ts': 2,
        'src/modules/Project/useCases/projectPersistence/fileIO/serializeArrangementTracks.ts': 1,
        'src/modules/Project/useCases/projectPersistence/helpers/applyLegacyVcaGroupMigration.ts': 1,
        'src/modules/Project/useCases/projectPersistence/helpers/migrateLegacyVcaGroups.ts': 1,
        'src/modules/Project/useCases/projectPersistence/helpers/migrateLoadedLegacyVcaGroups.ts': 1,
        // Count provenance: 1 lexical device key plus 1 member assignment (#7166), `track.devices = […]`.
        'src/modules/Project/useCases/projectTemplates/templateHelpers/addDeviceChain.ts': 2,
        // Count provenance: 1 lexical device key plus 1 member assignment (#7166), `input.track.devices = …`.
        'src/modules/Project/useCases/projectTemplates/templateHelpers/attachSidechainCompressor.ts': 2,
        'src/modules/Project/useCases/projectTemplates/templateHelpers/buildDevice.ts': 1,
        // Count provenance: member assignment, measured 1 — `track.devices = …map(buildDevice)` (#7166).
        'src/modules/Project/useCases/projectTemplates/templateHelpers/createAudioTrack.ts': 1,
        // Count provenance: 1 lexical device key plus 1 member assignment (#7166), `bus.devices = …`.
        'src/modules/Project/useCases/projectTemplates/templateHelpers/createBus.ts': 2,
        // Count provenance: member assignment, measured 1 — `track.devices = [instrument, …extras]` (#7166).
        'src/modules/Project/useCases/projectTemplates/templateHelpers/createInstrumentTrack.ts': 1,
        // Count provenance: member assignment, measured 1 — `masterTrack.devices = …` (#7166).
        'src/modules/Project/useCases/projectTemplates/templateHelpers/setMasterChain.ts': 1,
    },
    static: {
        // The resolver's `devices:` match is a readonly parameter type, not a write.
        'src/modules/Arrangement/useCases/getDeviceAutomationUnavailableReason.ts': 1,
        // Count provenance: measured 2 — the `expectedBefore.devices` guard type on
        // the `reorderDevices` payload, moved from `src/utils/handlerContract.ts`
        // (outside this census) when the device action types joined their module,
        // plus `MidiFxSnapshot.parameterValues` on `addMidiFx` restore payloads.
        // Type-only device-data shapes: action payload declarations, not accesses.
        'src/modules/Arrangement/events/arrangementDeviceAppActions.ts': 2,
        // Count provenance: measured 1 — the `devices` field of the preset chain
        // restore payload, moved from `src/utils/handlerContract.ts` with the
        // preset action types. Type-only payload declaration, not an access.
        'src/modules/Arrangement/events/arrangementPresetAppActions.ts': 1,
        // Count provenance: measured 2 — the `devices` fields of the track and
        // track-removal snapshot types, moved from `src/utils/handlerContract.ts`
        // with the track action types. Type-only snapshot shapes, not accesses.
        'src/modules/Arrangement/events/arrangementTrackSnapshots.ts': 2,
        // Count provenance: measured 1 — the device snapshot shape moved from
        // `src/utils/handlerContract.ts` when the legacy union retired.
        // Type-only snapshot declaration, not an access.
        'src/modules/Arrangement/models/DeviceSnapshot.ts': 1,
        // Count provenance: measured 1 each — only neutral footprint and
        // planned-owner type fields; neither file executes a project write.
        'src/modules/Arrangement/models/DevicePatchState.ts': 1,
        'src/modules/Arrangement/models/PlannedDeviceWrite.ts': 1,
        'src/modules/Arrangement/models/SoundPreset.ts': 2,
        // Count provenance: new file entry from #2347 ("migrate stored device
        // parameters before preset load"), was 1, measured 2 — the `parameterValues:
        // Record<string, number>` parameter types on
        // `migrateStoredDeviceParameterValues` and its inverse
        // `encodeStoredDeviceParameterValues`. Type-only device-data shapes, the
        // same class as `trackEligibility.ts` below: static declarations, not
        // executable accesses. The module holds no store or CRDT write, and both
        // functions return their input untouched when nothing applies.
        'src/modules/Arrangement/models/StoredDeviceParameterMigration.ts': 2,
        'src/modules/Arrangement/models/Track.ts': 8,
        'src/modules/Arrangement/models/TrackTemplate.ts': 1,
        'src/modules/Arrangement/repositories/presets/bassPresets.ts': 7,
        'src/modules/Arrangement/repositories/presets/expandedFx/chainsCreativePresets.ts': 7,
        'src/modules/Arrangement/repositories/presets/expandedFx/eqDynamicsPresets.ts': 11,
        'src/modules/Arrangement/repositories/presets/expandedFx/modulationDistortionPresets.ts': 10,
        'src/modules/Arrangement/repositories/presets/expandedFx/reverbDelayPresets.ts': 16,
        'src/modules/Arrangement/repositories/presets/expandedSynthPresets.ts': 16,
        'src/modules/Arrangement/repositories/presets/factoryPresets.ts': 8,
        'src/modules/Arrangement/repositories/presets/faustEffectPresets.ts': 10,
        'src/modules/Arrangement/repositories/presets/faustInstruments/acidSupersawPresets.ts': 9,
        'src/modules/Arrangement/repositories/presets/faustInstruments/additionalBassPresets.ts': 2,
        'src/modules/Arrangement/repositories/presets/faustInstruments/hammondRhodesPresets.ts': 10,
        'src/modules/Arrangement/repositories/presets/faustInstruments/minimoogFmPresets.ts': 11,
        'src/modules/Arrangement/repositories/presets/faustInstruments/morphingAdditivePresets.ts': 6,
        'src/modules/Arrangement/repositories/presets/faustInstruments/physicalModelPresets.ts': 3,
        'src/modules/Arrangement/repositories/presets/keysPresets.ts': 4,
        'src/modules/Arrangement/repositories/presets/leadPresets.ts': 8,
        'src/modules/Arrangement/repositories/presets/padPresets.ts': 6,
        'src/modules/Arrangement/repositories/presets/presetHelpers/autopan.ts': 1,
        'src/modules/Arrangement/repositories/presets/presetHelpers/bitcrusher.ts': 1,
        'src/modules/Arrangement/repositories/presets/presetHelpers/chorus.ts': 1,
        'src/modules/Arrangement/repositories/presets/presetHelpers/comp.ts': 1,
        'src/modules/Arrangement/repositories/presets/presetHelpers/convReverb.ts': 1,
        'src/modules/Arrangement/repositories/presets/presetHelpers/delay.ts': 1,
        'src/modules/Arrangement/repositories/presets/presetHelpers/distortion.ts': 1,
        'src/modules/Arrangement/repositories/presets/presetHelpers/eq.ts': 1,
        'src/modules/Arrangement/repositories/presets/presetHelpers/faust/chorus.ts': 1,
        'src/modules/Arrangement/repositories/presets/presetHelpers/faust/comp.ts': 1,
        'src/modules/Arrangement/repositories/presets/presetHelpers/faust/delay.ts': 1,
        'src/modules/Arrangement/repositories/presets/presetHelpers/faust/distortion.ts': 1,
        'src/modules/Arrangement/repositories/presets/presetHelpers/faust/eq.ts': 1,
        'src/modules/Arrangement/repositories/presets/presetHelpers/faust/faust.ts': 1,
        'src/modules/Arrangement/repositories/presets/presetHelpers/faust/reverb.ts': 1,
        'src/modules/Arrangement/repositories/presets/presetHelpers/filter.ts': 1,
        'src/modules/Arrangement/repositories/presets/presetHelpers/flanger.ts': 1,
        'src/modules/Arrangement/repositories/presets/presetHelpers/limiter.ts': 1,
        'src/modules/Arrangement/repositories/presets/presetHelpers/phaser.ts': 1,
        'src/modules/Arrangement/repositories/presets/presetHelpers/reverb.ts': 1,
        'src/modules/Arrangement/repositories/presets/presetHelpers/synth.ts': 1,
        'src/modules/Arrangement/repositories/presets/presetHelpers/tremolo.ts': 1,
        'src/modules/Arrangement/repositories/presets/stringsPresets.ts': 6,
        // Count provenance: measured 1 — read-only `devices: readonly Device[]`
        // parameter annotation on `captureTemplateDeviceStates`. Pure reader
        // delegating to registered sidecar adapters; reaches no store or CRDT write.
        'src/modules/Arrangement/useCases/device/captureTemplateDeviceStates.ts': 1,
        // Count provenance: measured 1 — parameter type `devices:` on a catalog
        // equality predicate. No write.
        'src/modules/Arrangement/useCases/preset/matchesMaterializedPresetDevices.ts': 1,
        // Count provenance: measured 1 — parameter type `devices:` on the
        // compensation-omit helper (#3047). Read-only input; no store write.
        'src/modules/Arrangement/useCases/freezeBounce/freezeCompensationOmitTypes.ts': 1,
        // Count provenance: measured 10 — factory sidebar preset literals
        // (`devices:` + empty `parameterValues:` per instrument). Catalog data,
        // same class as factoryPresets.ts.
        'src/modules/Arrangement/useCases/preset/sidebarInstrumentPresets.ts': 10,
        // Type-only device-data shape: LiveStripTrack declares `devices` so
        // shouldCreateLiveTrackStrip can read device types for folder-strip
        // eligibility (#584) — a static declaration, not an executable access.
        'src/modules/Arrangement/stores/trackEligibility.ts': 1,
        'src/modules/Project/models/AgentProjectModelContract.ts': 1,
        'src/modules/Project/models/ProjectData.ts': 4,
        'src/modules/Project/models/VcaTrackMigration.ts': 1,
        // Count provenance: measured 2 — `Device.parameterValues` and
        // `RoleInput.track.devices` are type-only declarations. The classifier
        // reads its supplied capture and reaches no store, Automerge, or action.
        'src/modules/Project/useCases/getCanonicalTrackRole.ts': 2,
        'src/modules/Project/useCases/projectTemplates/templateFiles/ambient.ts': 3,
        'src/modules/Project/useCases/projectTemplates/templateFiles/cinematic.ts': 3,
        'src/modules/Project/useCases/projectTemplates/templateFiles/edm.ts': 4,
        'src/modules/Project/useCases/projectTemplates/templateFiles/hipHopTrap.ts': 4,
        'src/modules/Project/useCases/projectTemplates/templateFiles/lofi.ts': 3,
        'src/modules/Project/useCases/projectTemplates/templateFiles/podcast.ts': 5,
        'src/modules/Project/useCases/projectTemplates/templateFiles/popSong.ts': 5,
        'src/modules/Project/useCases/projectTemplates/templateFiles/rockBand.ts': 11,
        'src/modules/Project/useCases/projectTemplates/templateFiles/singerSongwriter.ts': 4,
    },
} satisfies Record<'executable' | 'static', CountByPath>;

const GUARDED_EXECUTABLE_PATHS = [
    'src/modules/Arrangement/stores/persistDeviceParam.ts',
    'src/modules/Arrangement/useCases/device/setDeviceParameter/persistDevicePatch.ts',
    'src/modules/Arrangement/useCases/device/setDeviceParameter/setDeviceParameter.ts',
    'src/modules/Arrangement/useCases/projectTrackToLiveStrip.ts',
    'src/modules/Arrangement/useCases/setTrackGainPan/helpers.ts',
    'src/modules/Automation/useCases/modulation/applyModulationToEngine.ts',
    'src/modules/Automation/useCases/modulation/revertMappingsToBase.ts',
    'src/modules/Bacteria/useCases/bacteriaParamBridge/createFlushParam.ts',
    'src/modules/Bacteria/useCases/bacteriaParamBridge/reconcileBacteriaFactoryPatch.ts',
    'src/modules/Bacteria/useCases/bacteriaParamBridge/setBacteriaBandParamWithAudio.ts',
    'src/modules/Bacteria/useCases/bacteriaParamBridge/setBacteriaParamWithAudio.ts',
    'src/modules/Crust/useCases/crustParamBridge/createFlushHandlers.ts',
    'src/modules/Crust/useCases/readCrustFactoryPresetTarget.ts',
    'src/modules/Crust/useCases/crustParamBridge/setCrustParamWithAudio.ts',
    'src/modules/Fermenter/useCases/applyFermenterRuntimeParam.ts',
    // Preparation guards before optimistic feedback; the Arrangement owner
    // independently guards the actual atomic project publication.
    'src/modules/Fermenter/useCases/prepareFermenterPatchWrite.ts',
    'src/modules/Arrangement/useCases/device/applyDevicePatchState.ts',
    'src/modules/Gluten/useCases/glutenParamBridge/createFlushHandlers.ts',
    'src/modules/Gluten/useCases/glutenParamBridge/loadGlutenPatchWithAudio.ts',
    'src/modules/Gluten/useCases/glutenParamBridge/setGlutenParamWithAudio.ts',
    'src/modules/Grinder/useCases/grinderParamBridge/beginMicDrag.ts',
    'src/modules/Grinder/useCases/grinderParamBridge/createFlushParam.ts',
    'src/modules/Grinder/useCases/grinderParamBridge/loadGrinderPatchWithAudio.ts',
    'src/modules/Grinder/useCases/grinderParamBridge/moveGrinderPedalInChainWithAudio.ts',
    'src/modules/Grinder/useCases/grinderParamBridge/recallGrinderSnapshotWithAudio.ts',
    'src/modules/Grinder/useCases/grinderParamBridge/setGrinderMicParamWithAudio.ts',
    'src/modules/Grinder/useCases/grinderParamBridge/setGrinderParamWithAudio.ts',
    'src/modules/Grinder/useCases/grinderParamBridge/setGrinderPedalParamWithAudio.ts',
    'src/modules/Grinder/useCases/grinderParamBridge/syncGrinderPatchToAudio.ts',
    'src/modules/Grinder/useCases/hydrateGrinderNeuralModelFromProject.ts',
    'src/modules/Levain/useCases/commitLevainIdentity.ts',
    'src/modules/Levain/useCases/levainParamBridge/levainBridgeRegistration.ts',
    'src/modules/Levain/useCases/levainParamBridge/levainParamWrites.ts',
    'src/modules/Levain/useCases/levainParamBridge/levainSampleLoads.ts',
    'src/modules/Proof/useCases/proofParamBridge/loadProofPatchWithAudio.ts',
    'src/modules/Proof/useCases/readProofPatchSelectionOwner.ts',
    'src/modules/Proof/useCases/proofParamBridge/helpers.ts',
    'src/modules/Proof/useCases/proofParamBridge/setProofParamWithPatch.ts',
    'src/modules/Proof/useCases/proofParamBridge/syncFullPatch.ts',
    'src/modules/Toaster/useCases/loadToasterKit.ts',
    'src/modules/Toaster/useCases/toasterSubscriber.ts',
    'src/modules/Toaster/useCases/toasterParamBridge/writeToasterKitScalar.ts',
    'src/modules/Toaster/useCases/toasterParamBridge/setToasterPadParam.ts',
    'src/modules/Transport/useCases/scheduling/applyAutomation/applyDeviceParameterLane.ts',
    'src/modules/Transport/useCases/scheduling/applyAutomation/restoreAutomationBaseValue.ts',
    'src/modules/Tuner/useCases/setA4Reference.ts',
] as const;

// Raw-source tokens for every census the closure runs: sink regex families,
// device-data property names and AST entry points, and the executable guard.
// Files whose raw text contains none of these cannot contribute a match, so
// they skip code preparation entirely. Comment-free censused files use raw
// source as code and skip stripping. Sources with comment introducers still
// require a scan so comment text is stripped before counting.
const CENSUS_TOKENS = [
    'persistDeviceParam',
    'persistDevicePatch',
    'updateDeviceParam',
    'updateDevicePatch',
    'addDeviceToStrip',
    'setParam',
    'setPadParam',
    'loadToasterKitPreset',
    'loadSamplesForInstrument',
    'loadInstrument',
    'audioDevice.loaded',
    'compile',
    'PatchWithAudio',
    'Immediate',
    'devices',
    'parameterValues',
    'updateTrack',
    'trackStore',
    'resolveEligibleDeviceWriteTarget',
] as const;

function rawSourceContainsCensusToken(source: string): boolean {
    for (const token of CENSUS_TOKENS) {
        if (source.includes(token)) {
            return true;
        }
    }
    return false;
}

function rawSourceContainsCommentIntroducer(source: string): boolean {
    return source.includes('//') || source.includes('/*');
}

// Scanner comment removal, not a parse+print and not a regex stripper: censused
// sources carry comment-like text inside string literals (`'audio/*,.wav'`
// accept filters) and regex bodies (`/a\/*b/`). The TypeScript scanner keeps
// those intact while skipping comment trivia, provided a `/` in regex position
// is re-scanned as one token — otherwise `/*` or `//` inside the body is trivia.
const commentScanner = createScanner(ScriptTarget.Latest, false);

function isIgnorableTrivia(kind: SyntaxKind): boolean {
    return (
        kind === SyntaxKind.WhitespaceTrivia ||
        kind === SyntaxKind.NewLineTrivia ||
        kind === SyntaxKind.ShebangTrivia ||
        kind === SyntaxKind.ConflictMarkerTrivia ||
        kind === SyntaxKind.NonTextFileMarkerTrivia
    );
}

type BraceContext = 'expression' | 'statement';

// `/` after `}` is regex only when that brace closed a statement block.
// Object literals (and nested objects) close expressions, so the same `/` is
// division — putting CloseBraceToken on the always-division list would turn
// `} /re/` into division.
function contextOpenedByBrace(previousKind: SyntaxKind | undefined, enclosing: BraceContext | undefined): BraceContext {
    switch (previousKind) {
        case SyntaxKind.EqualsToken:
        case SyntaxKind.OpenParenToken:
        case SyntaxKind.OpenBracketToken:
        case SyntaxKind.CommaToken:
        case SyntaxKind.ColonToken:
            return 'expression';
        case SyntaxKind.OpenBraceToken:
            return enclosing ?? 'statement';
        default:
            return 'statement';
    }
}

function slashStartsRegularExpression(
    previousKind: SyntaxKind | undefined,
    lastCloseBraceContext: BraceContext | undefined
): boolean {
    if (previousKind === undefined) {
        return true;
    }
    if (previousKind === SyntaxKind.CloseBraceToken) {
        return lastCloseBraceContext !== 'expression';
    }
    switch (previousKind) {
        case SyntaxKind.Identifier:
        case SyntaxKind.PrivateIdentifier:
        case SyntaxKind.StringLiteral:
        case SyntaxKind.NumericLiteral:
        case SyntaxKind.BigIntLiteral:
        case SyntaxKind.RegularExpressionLiteral:
        case SyntaxKind.ThisKeyword:
        case SyntaxKind.TrueKeyword:
        case SyntaxKind.FalseKeyword:
        case SyntaxKind.NullKeyword:
        case SyntaxKind.SuperKeyword:
        case SyntaxKind.CloseParenToken:
        case SyntaxKind.CloseBracketToken:
        case SyntaxKind.GreaterThanToken:
        case SyntaxKind.PlusPlusToken:
        case SyntaxKind.MinusMinusToken:
        case SyntaxKind.NoSubstitutionTemplateLiteral:
        case SyntaxKind.TemplateTail:
            return false;
        default:
            return true;
    }
}

function stripComments(path: string, source: string): string {
    if (path.endsWith('.tsx')) {
        const sourceFile = createSourceFile(path, source, ScriptTarget.Latest, false, ScriptKind.TSX);
        return createPrinter({ removeComments: true }).printFile(sourceFile);
    }

    commentScanner.setLanguageVariant(LanguageVariant.Standard);
    commentScanner.setScriptKind(ScriptKind.TS);
    commentScanner.setText(source);

    const parts: string[] = [];
    const templates: Array<{ braceDepth: number }> = [];
    const braces: BraceContext[] = [];
    let copyFrom = 0;
    let previousKind: SyntaxKind | undefined;
    let lastCloseBraceContext: BraceContext | undefined;

    try {
        while (true) {
            let kind = commentScanner.scan();
            if (kind === SyntaxKind.EndOfFileToken) {
                parts.push(source.slice(copyFrom));
                break;
            }

            if (
                (kind === SyntaxKind.SlashToken || kind === SyntaxKind.SlashEqualsToken) &&
                slashStartsRegularExpression(previousKind, lastCloseBraceContext)
            ) {
                kind = commentScanner.reScanSlashToken();
            }

            if (kind === SyntaxKind.SingleLineCommentTrivia || kind === SyntaxKind.MultiLineCommentTrivia) {
                parts.push(source.slice(copyFrom, commentScanner.getTokenStart()));
                copyFrom = commentScanner.getTokenEnd();
                continue;
            }

            if (!isIgnorableTrivia(kind)) {
                if (kind === SyntaxKind.OpenBraceToken) {
                    braces.push(contextOpenedByBrace(previousKind, braces.at(-1)));
                } else if (kind === SyntaxKind.CloseBraceToken) {
                    const template = templates.at(-1);
                    const closesInterpolation = template !== undefined && template.braceDepth === 0;
                    if (!closesInterpolation) {
                        lastCloseBraceContext = braces.pop() ?? 'statement';
                    }
                }
                previousKind = kind;
            }

            if (kind === SyntaxKind.TemplateHead) {
                templates.push({ braceDepth: 0 });
                continue;
            }

            const template = templates.at(-1);
            if (template === undefined) {
                continue;
            }

            if (kind === SyntaxKind.OpenBraceToken) {
                template.braceDepth += 1;
                continue;
            }
            if (kind !== SyntaxKind.CloseBraceToken) {
                continue;
            }
            if (template.braceDepth > 0) {
                template.braceDepth -= 1;
                continue;
            }

            kind = commentScanner.reScanTemplateToken(false);
            previousKind = kind;
            if (kind === SyntaxKind.TemplateTail) {
                templates.pop();
            }
        }

        return parts.join('');
    } finally {
        commentScanner.setText(undefined);
    }
}

function productionSource(path: string, source: string): ProductionSource {
    let code = '';
    if (rawSourceContainsCensusToken(source)) {
        code = rawSourceContainsCommentIntroducer(source) ? stripComments(path, source) : source;
    }
    return {
        path,
        source,
        code,
    };
}

function productionSources(root: string): ProductionSource[] {
    const files: ProductionSource[] = [];
    function visit(directory: string): void {
        for (const entry of readdirSync(directory, { withFileTypes: true })) {
            const absolutePath = join(directory, entry.name);
            if (entry.isDirectory()) {
                if (entry.name !== '__tests__') {
                    visit(absolutePath);
                }
                continue;
            }
            if (!/\.tsx?$/.test(entry.name) || entry.name.endsWith('.spec.ts') || entry.name.endsWith('.spec.tsx')) {
                continue;
            }
            files.push(productionSource(relative(root, absolutePath), readFileSync(absolutePath, 'utf8')));
        }
    }
    visit(join(root, 'src'));
    return files;
}

/**
 * One sweep of `src/`, shared by every case below. Walking the tree and
 * stripping comments still costs real time; doing it once per case put every
 * case in this file over its timeout. The working tree cannot change mid-run,
 * so one sweep is the same evidence as fourteen, and each case still composes
 * its own synthetic file onto a copy.
 */
const productionSourcesByRoot = new Map<string, ProductionSource[]>();

function readProductionSources(root: string): ProductionSource[] {
    const cached = productionSourcesByRoot.get(root);
    if (cached) {
        return cached;
    }
    const files = productionSources(root);
    productionSourcesByRoot.set(root, files);
    return files;
}

function countByPath(files: ReadonlyArray<ProductionSource>, definition: SinkDefinition): Record<string, number> {
    const result: Record<string, number> = {};
    for (const file of files) {
        if (!definition.includes(file.path)) {
            continue;
        }
        const matches = file.code.match(definition.pattern);
        if (matches && matches.length > 0) {
            result[file.path] = matches.length;
        }
    }
    return result;
}

const DEVICE_DATA_PROPERTIES = new Set(['devices', 'parameterValues']);

type LocalUpdater = ArrowFunction | FunctionDeclaration | FunctionExpression;
type LocalBinding =
    | { readonly kind: 'expression'; readonly expression: Expression }
    | { readonly kind: 'parameter' }
    | { readonly kind: 'unclassifiable' }
    | { readonly kind: 'updater'; readonly updater: LocalUpdater };
type LexicalScope = {
    readonly parent: LexicalScope | null;
    readonly bindings: Map<string, LocalBinding>;
};

function addLocalBinding(scope: LexicalScope, name: string, binding: LocalBinding): void {
    scope.bindings.set(name, scope.bindings.has(name) ? { kind: 'unclassifiable' } : binding);
}

function isConstVariableDeclaration(node: Node): boolean {
    return (
        isVariableDeclaration(node) &&
        isVariableDeclarationList(node.parent) &&
        (node.parent.flags & NodeFlags.Const) > 0
    );
}

function indexLocalUpdaters(sourceFile: Node): ReadonlyMap<Node, LexicalScope> {
    const scopeByNode = new Map<Node, LexicalScope>();
    const rootScope: LexicalScope = { parent: null, bindings: new Map() };
    const visit = (node: Node, scope: LexicalScope): void => {
        scopeByNode.set(node, scope);
        if (isFunctionDeclaration(node) && node.name) {
            addLocalBinding(scope, node.name.text, { kind: 'updater', updater: node });
        }
        if (isVariableDeclaration(node) && isIdentifier(node.name)) {
            const initializer = node.initializer;
            const updater =
                initializer && (isArrowFunction(initializer) || isFunctionExpression(initializer)) ? initializer : null;
            if (updater) {
                addLocalBinding(scope, node.name.text, { kind: 'updater', updater });
            } else if (initializer && isConstVariableDeclaration(node)) {
                addLocalBinding(scope, node.name.text, { kind: 'expression', expression: initializer });
            } else {
                addLocalBinding(scope, node.name.text, { kind: 'unclassifiable' });
            }
        }

        let childScope = scope;
        if (isArrowFunction(node) || isFunctionExpression(node) || isFunctionDeclaration(node)) {
            childScope = { parent: scope, bindings: new Map() };
            for (const parameter of node.parameters) {
                if (isIdentifier(parameter.name)) {
                    addLocalBinding(childScope, parameter.name.text, { kind: 'parameter' });
                }
            }
        } else if (isBlock(node)) {
            childScope = { parent: scope, bindings: new Map() };
        }
        forEachChild(node, (child) => visit(child, childScope));
    };
    visit(sourceFile, rootScope);
    return scopeByNode;
}

function resolveLocalBinding(name: string, scope: LexicalScope | undefined): LocalBinding | undefined {
    for (let current: LexicalScope | null | undefined = scope; current; current = current.parent) {
        const binding = current.bindings.get(name);
        if (binding) {
            return binding;
        }
    }
    return undefined;
}

function resolveLocalUpdater(name: string, scope: LexicalScope | undefined): LocalUpdater | null {
    const binding = resolveLocalBinding(name, scope);
    return binding?.kind === 'updater' ? binding.updater : null;
}

function isUpdateTrackCall(node: Node): node is CallExpression {
    return isCallExpression(node) && isIdentifier(node.expression) && node.expression.text === 'updateTrack';
}

function isTrackStoreSetCall(node: Node): node is CallExpression {
    return (
        isCallExpression(node) &&
        isPropertyAccessExpression(node.expression) &&
        isIdentifier(node.expression.expression) &&
        node.expression.expression.text === 'trackStore' &&
        node.expression.name.text === 'set'
    );
}

function unwrapStateExpression(expression: Expression): Expression {
    if (
        isParenthesizedExpression(expression) ||
        isAsExpression(expression) ||
        isSatisfiesExpression(expression) ||
        isNonNullExpression(expression)
    ) {
        return unwrapStateExpression(expression.expression);
    }
    return expression;
}

function returnedStateExpressions(updater: LocalUpdater): Expression[] {
    const body = updater.body;
    if (!body) {
        return [];
    }
    if (!isBlock(body)) {
        return [body];
    }

    const expressions: Expression[] = [];
    const visit = (node: Node): void => {
        if (node !== body && (isArrowFunction(node) || isFunctionExpression(node) || isFunctionDeclaration(node))) {
            return;
        }
        if (isReturnStatement(node)) {
            if (node.expression) {
                expressions.push(node.expression);
            }
            return;
        }
        forEachChild(node, visit);
    };
    visit(body);
    return expressions;
}

function countDeviceDataAstWrites(file: SourceText): number {
    const sourceFile = createSourceFile(
        file.path,
        file.source,
        ScriptTarget.Latest,
        true,
        file.path.endsWith('.tsx') ? ScriptKind.TSX : ScriptKind.TS
    );
    const scopeByNode = indexLocalUpdaters(sourceFile);
    const writes = new Set<Node>();
    const visiting = new Set<Expression>();
    const seen = new Set<Expression>();

    // Bindings stand for a returned state expression, not nested data: resolving a
    // device variable inside that state would double-count its construction.
    // A returned identifier may pass as "no change" only when it resolves to a
    // proven binding; a missing binding means the state shape is unsupported and
    // must reject the audit rather than silently clear the census.
    const collectStateExpression = (candidate: Expression, resolveBinding = true): void => {
        const expression = unwrapStateExpression(candidate);
        if (visiting.has(expression)) {
            throw new Error('cyclic local state binding');
        }
        if (seen.has(expression)) {
            return;
        }
        visiting.add(expression);
        try {
            if (isObjectLiteralExpression(expression)) {
                for (const property of expression.properties) {
                    if (isShorthandPropertyAssignment(property) && DEVICE_DATA_PROPERTIES.has(property.name.text)) {
                        writes.add(property);
                        continue;
                    }
                    if (!isPropertyAssignment(property)) {
                        continue;
                    }
                    if (
                        isComputedPropertyName(property.name) &&
                        isStringLiteral(property.name.expression) &&
                        DEVICE_DATA_PROPERTIES.has(property.name.expression.text)
                    ) {
                        writes.add(property);
                    }
                    collectStateExpression(property.initializer, false);
                }
                return;
            }
            if (isArrayLiteralExpression(expression)) {
                for (const element of expression.elements) {
                    collectStateExpression(element, false);
                }
                return;
            }
            if (isConditionalExpression(expression)) {
                collectStateExpression(expression.whenTrue);
                collectStateExpression(expression.whenFalse);
                return;
            }
            if (resolveBinding && isIdentifier(expression)) {
                const binding = resolveLocalBinding(expression.text, scopeByNode.get(expression));
                if (!binding) {
                    throw new Error(`unresolved local state binding: ${expression.text}`);
                }
                if (binding.kind === 'parameter') {
                    return;
                }
                if (binding.kind !== 'expression') {
                    throw new Error(`unclassifiable local state binding: ${expression.text}`);
                }
                collectStateExpression(binding.expression);
                return;
            }
            if (isCallExpression(expression)) {
                for (const argument of expression.arguments) {
                    if (isArrowFunction(argument) || isFunctionExpression(argument)) {
                        for (const returned of returnedStateExpressions(argument)) {
                            collectStateExpression(returned);
                        }
                    }
                }
            }
        } finally {
            visiting.delete(expression);
            seen.add(expression);
        }
    };

    const collectUpdater = (updater: LocalUpdater): void => {
        for (const expression of returnedStateExpressions(updater)) {
            collectStateExpression(expression);
        }
    };

    const visit = (node: Node): void => {
        if (isUpdateTrackCall(node)) {
            const updaterArgument = node.arguments[1];
            if (updaterArgument && (isArrowFunction(updaterArgument) || isFunctionExpression(updaterArgument))) {
                collectUpdater(updaterArgument);
            } else if (updaterArgument && isIdentifier(updaterArgument)) {
                const updater = resolveLocalUpdater(updaterArgument.text, scopeByNode.get(node));
                if (updater) {
                    collectUpdater(updater);
                }
            }
        } else if (isTrackStoreSetCall(node)) {
            const stateArgument = node.arguments[0];
            if (stateArgument) {
                collectStateExpression(stateArgument);
            }
        }
        forEachChild(node, visit);
    };
    visit(sourceFile);
    return writes.size;
}

// AST census walks updateTrack and trackStore.set; property-syntax
// devices:/parameterValues: hits remain regex-owned apart from ternary separators.
function codeMayContainDeviceDataAstWrites(code: string): boolean {
    if (code.length === 0) {
        return false;
    }
    return code.includes('updateTrack') || code.includes('trackStore');
}

function isAssignmentOperator(kind: SyntaxKind): boolean {
    return kind >= SyntaxKind.FirstAssignment && kind <= SyntaxKind.LastAssignment;
}

function isDeviceDataMember(expression: Expression): boolean {
    if (isPropertyAccessExpression(expression)) {
        return DEVICE_DATA_PROPERTIES.has(expression.name.text);
    }
    if (isElementAccessExpression(expression)) {
        const argument = expression.argumentExpression;
        return (
            (isStringLiteral(argument) || isNoSubstitutionTemplateLiteral(argument)) &&
            DEVICE_DATA_PROPERTIES.has(argument.text)
        );
    }
    return false;
}

// True when the member chain of an assignment target is a device-data member or
// passes through one, as in `a.devices[0].parameterValues[k]`. The caller
// passes the target already unwrapped.
function targetsDeviceData(target: Expression): boolean {
    let current = target;
    while (isPropertyAccessExpression(current) || isElementAccessExpression(current)) {
        if (isDeviceDataMember(current)) {
            return true;
        }
        current = unwrapStateExpression(current.expression);
    }
    return false;
}

// A member target writes device data when its chain is or passes through
// `.devices` / `.parameterValues` (`x.devices`, `x['devices']`,
// `x.parameterValues[k]`), or it is a destructuring pattern whose targets
// include one. The operand of a prefix or postfix `++` / `--` is a target too,
// as an increment writes it. A nested `a = b` default is its own assignment,
// counted when the walk reaches it.
function collectDeviceDataTargets(target: Expression, writes: Set<Node>): void {
    const expression = unwrapStateExpression(target);
    if (isPropertyAccessExpression(expression) || isElementAccessExpression(expression)) {
        if (targetsDeviceData(expression)) {
            writes.add(expression);
        }
        return;
    }
    if (isArrayLiteralExpression(expression)) {
        for (const element of expression.elements) {
            collectDeviceDataTargets(isSpreadElement(element) ? element.expression : element, writes);
        }
        return;
    }
    if (isObjectLiteralExpression(expression)) {
        for (const property of expression.properties) {
            if (isPropertyAssignment(property)) {
                collectDeviceDataTargets(property.initializer, writes);
            } else if (isSpreadAssignment(property)) {
                collectDeviceDataTargets(property.expression, writes);
            }
        }
    }
}

function isIncrementOrDecrement(node: Node): node is PrefixUnaryExpression | PostfixUnaryExpression {
    if (isPrefixUnaryExpression(node) || isPostfixUnaryExpression(node)) {
        return node.operator === SyntaxKind.PlusPlusToken || node.operator === SyntaxKind.MinusMinusToken;
    }
    return false;
}

function countDeviceDataMemberAssignments(file: SourceText): number {
    const sourceFile = createSourceFile(
        file.path,
        file.source,
        ScriptTarget.Latest,
        true,
        file.path.endsWith('.tsx') ? ScriptKind.TSX : ScriptKind.TS
    );
    const writes = new Set<Node>();
    const visit = (node: Node): void => {
        if (isBinaryExpression(node) && isAssignmentOperator(node.operatorToken.kind)) {
            collectDeviceDataTargets(node.left, writes);
        } else if ((isForOfStatement(node) || isForInStatement(node)) && !isVariableDeclarationList(node.initializer)) {
            collectDeviceDataTargets(node.initializer, writes);
        } else if (isIncrementOrDecrement(node)) {
            collectDeviceDataTargets(node.operand, writes);
        }
        forEachChild(node, visit);
    };
    visit(sourceFile);
    return writes.size;
}

function codeMayContainDeviceDataMemberAssignments(code: string): boolean {
    return code.includes('devices') || code.includes('parameterValues');
}

const DEVICE_DATA_COLON_PATTERN = /\b(?:parameterValues|devices)\s*:/g;

function conditionalColonOffsets(file: ProductionSource): ReadonlySet<number> {
    const sourceFile = createSourceFile(
        file.path,
        file.code,
        ScriptTarget.Latest,
        true,
        file.path.endsWith('.tsx') ? ScriptKind.TSX : ScriptKind.TS
    );
    const offsets = new Set<number>();
    const visit = (node: Node): void => {
        if (isConditionalExpression(node)) {
            offsets.add(node.colonToken.getStart(sourceFile));
        }
        forEachChild(node, visit);
    };
    visit(sourceFile);
    return offsets;
}

function countDeviceDataByPath(files: ReadonlyArray<ProductionSource>): CountByPath {
    const result = countByPath(files, {
        pattern: DEVICE_DATA_COLON_PATTERN,
        includes: includeAllPaths,
    });
    for (const file of files) {
        const lexicalCount = result[file.path];
        if (lexicalCount !== undefined && file.code.includes('?')) {
            const offsets = conditionalColonOffsets(file);
            let reads = 0;
            for (const match of file.code.matchAll(DEVICE_DATA_COLON_PATTERN)) {
                const colonOffset = match.index + match[0].lastIndexOf(':');
                if (offsets.has(colonOffset)) {
                    reads += 1;
                }
            }
            const remaining = lexicalCount - reads;
            if (remaining === 0) {
                delete result[file.path];
            } else {
                result[file.path] = remaining;
            }
        }
        if (codeMayContainDeviceDataMemberAssignments(file.code)) {
            const memberWrites = countDeviceDataMemberAssignments({ path: file.path, source: file.code });
            if (memberWrites > 0) {
                result[file.path] = (result[file.path] ?? 0) + memberWrites;
            }
        }
        if (!codeMayContainDeviceDataAstWrites(file.code)) {
            continue;
        }
        const astWrites = countDeviceDataAstWrites(file);
        if (astWrites > 0) {
            result[file.path] = (result[file.path] ?? 0) + astWrites;
        }
    }
    return result;
}

function sortedEntries(counts: CountByPath): Array<[string, number]> {
    return Object.entries(counts).sort(([left], [right]) => left.localeCompare(right));
}

function assertCounts(family: string, actual: CountByPath, expected: CountByPath): void {
    if (JSON.stringify(sortedEntries(actual)) === JSON.stringify(sortedEntries(expected))) {
        return;
    }

    const changedPaths = new Set([...Object.keys(actual), ...Object.keys(expected)]);
    const changes = [...changedPaths]
        .sort((left, right) => left.localeCompare(right))
        .filter((path) => actual[path] !== expected[path])
        .map((path) => `${path}: expected ${expected[path] ?? 0}, received ${actual[path] ?? 0}`);
    throw new Error(`${family} sink census changed: ${changes.join('; ')}`);
}

function classifiedDeviceDataCounts(): CountByPath {
    const counts: Record<string, number> = {};
    for (const classification of Object.values(DEVICE_DATA_COUNTS)) {
        for (const [path, count] of Object.entries(classification)) {
            if (path in counts) {
                throw new Error(`device-data path has multiple classifications: ${path}`);
            }
            counts[path] = count;
        }
    }
    return counts;
}

function assertProductionClosure(files: ReadonlyArray<ProductionSource>): void {
    for (const family of Object.keys(SINK_DEFINITIONS) as SinkFamily[]) {
        assertCounts(family, countByPath(files, SINK_DEFINITIONS[family]), EXPECTED_SINK_COUNTS[family]);
    }

    const projectDataFiles = files.filter(
        (file) => file.path.startsWith('src/modules/Arrangement/') || file.path.startsWith('src/modules/Project/')
    );
    assertCounts('device-data', countDeviceDataByPath(projectDataFiles), classifiedDeviceDataCounts());

    // The guard must appear in code: a doc-comment mention names the guard, it
    // does not apply it.
    const codeByPath = new Map(files.map((file) => [file.path, file.code]));
    for (const path of GUARDED_EXECUTABLE_PATHS) {
        const code = codeByPath.get(path);
        if (!code?.includes('resolveEligibleDeviceWriteTarget')) {
            throw new Error(`guard missing from executable path: ${path}`);
        }
    }
}

describe('device write boundary closure', () => {
    let productionFiles: ProductionSource[];

    // A full production-source census can exceed Vitest's default setup timeout on a cold checkout.
    beforeAll(() => {
        productionFiles = readProductionSources(process.cwd());
    }, 30_000);

    it('classifies every production sink by family, path, and exact count', () => {
        expect(() => assertProductionClosure(productionFiles)).not.toThrow();
    }, 30_000);

    it('rejects a persistence writer added to the Proof A/B operation', () => {
        const path = 'src/modules/Proof/useCases/proofParamBridge/setProofAbCompare.ts';
        const source = productionFiles.find((file) => file.path === path);
        if (!source) {
            throw new Error(`missing production source: ${path}`);
        }
        const files = productionFiles.map((file) => {
            if (file !== source) {
                return file;
            }
            return productionSource(path, `${source.source}\npersistDeviceParam('device', 'ab_bypass', 1);`);
        });
        expect(() => assertProductionClosure(files)).toThrow(
            `persistence-runtime sink census changed: ${path}: expected 0, received 1`
        );
    });

    it('rejects an immediate device writer added to the classified offline scheduler', () => {
        const path = 'src/modules/AudioEngine/repositories/offlineScheduler/automationScheduling.ts';
        const scheduler = productionFiles.find((file) => file.path === path);
        if (!scheduler) {
            throw new Error(`missing production source: ${path}`);
        }

        const files = productionFiles.map((file) => {
            if (file === scheduler) {
                return productionSource(path, `${scheduler.source}\nsetCrumbsParamImmediate('instance', 'gain', 1);`);
            }
            return file;
        });
        expect(() => assertProductionClosure(files)).toThrow(
            `load-compile-hydration sink census changed: ${path}: expected 0, received 1`
        );
    });

    it('skips comment stripping when raw source has no census tokens', () => {
        const skipped = productionSource('src/modules/Arrangement/tokenless.ts', 'export const value = 1;');
        expect(skipped.code).toBe('');
        const sinkCounts = countByPath([skipped], SINK_DEFINITIONS['persistence-runtime']);
        expect(sinkCounts['src/modules/Arrangement/tokenless.ts']).toBeUndefined();
        const deviceDataCounts = countDeviceDataByPath([skipped]);
        expect(deviceDataCounts['src/modules/Arrangement/tokenless.ts']).toBeUndefined();
    });

    it('uses raw source as code when a census token appears without comment introducers', () => {
        const source = 'const devices: string[] = [];\nexport const count = devices.length;';
        const parsed = productionSource('src/modules/Arrangement/tokenNoComments.ts', source);
        expect(parsed.code).toBe(source);
        const counts = countDeviceDataByPath([parsed]);
        expect(counts['src/modules/Arrangement/tokenNoComments.ts']).toBe(1);
    });

    it('still strips comments when a census token appears only in a comment', () => {
        const parsed = productionSource(
            'src/modules/Arrangement/commentToken.ts',
            '// persistDeviceParam is documented here\nexport const value = 1;'
        );
        expect(parsed.code).not.toContain('persistDeviceParam');
        expect(parsed.code).toContain('export const value = 1;');
        const counts = countByPath([parsed], SINK_DEFINITIONS['persistence-runtime']);
        expect(counts['src/modules/Arrangement/commentToken.ts']).toBeUndefined();
    });

    it('does not count device-data properties quoted in comments', () => {
        const counts = countDeviceDataByPath([
            productionSource(
                'src/modules/Arrangement/proseDeviceData.ts',
                [
                    '// devices: [] was the chain this handler replaced',
                    '/* parameterValues: { gain: 1 } is rebuilt by the owner */',
                    'export const unchanged = true;',
                ].join('\n')
            ),
        ]);
        expect(counts['src/modules/Arrangement/proseDeviceData.ts']).toBeUndefined();
    });

    it('does not count sink identifiers quoted in comments', () => {
        const counts = countByPath(
            [
                productionSource(
                    'src/modules/Arrangement/proseSink.ts',
                    '// persistDeviceParam owns project truth; updateDeviceParam reaches the engine.'
                ),
            ],
            SINK_DEFINITIONS['persistence-runtime']
        );
        expect(counts['src/modules/Arrangement/proseSink.ts']).toBeUndefined();
    });

    it('does not treat comment-like text inside string literals as comments', () => {
        const parsed = productionSource(
            'src/modules/Arrangement/stringLiteralCommentText.ts',
            [
                'const accept = "audio/*,.wav,.flac";',
                'const docs = "https://sourdaw.dev/panels";',
                'const devices: string[] = [];',
            ].join('\n')
        );
        expect(parsed.code).toContain('"audio/*,.wav,.flac"');
        expect(parsed.code).toContain('"https://sourdaw.dev/panels"');
        const counts = countDeviceDataByPath([parsed]);
        expect(counts['src/modules/Arrangement/stringLiteralCommentText.ts']).toBe(1);
    });

    it('does not treat regex-literal bodies as comments', () => {
        const nestedBlock = productionSource(
            'src/modules/Arrangement/regexComment.ts',
            'const re = /a\\/*b/;\nexport const x = persistDeviceParam;\n'
        );
        expect(nestedBlock.code).toContain('persistDeviceParam');
        expect(
            countByPath([nestedBlock], SINK_DEFINITIONS['persistence-runtime'])[
                'src/modules/Arrangement/regexComment.ts'
            ]
        ).toBe(1);

        const escapedSlashes = productionSource(
            'src/modules/Arrangement/regexLineComment.ts',
            'const re = /\\/\\//; const x = persistDeviceParam;'
        );
        expect(escapedSlashes.code).toContain('persistDeviceParam');
        expect(
            countByPath([escapedSlashes], SINK_DEFINITIONS['persistence-runtime'])[
                'src/modules/Arrangement/regexLineComment.ts'
            ]
        ).toBe(1);

        const afterDivision = productionSource(
            'src/modules/Arrangement/divisionLineComment.ts',
            'const x = a / b; // persistDeviceParam'
        );
        expect(afterDivision.code).not.toContain('persistDeviceParam');
        expect(
            countByPath([afterDivision], SINK_DEFINITIONS['persistence-runtime'])[
                'src/modules/Arrangement/divisionLineComment.ts'
            ]
        ).toBeUndefined();

        const genericDiv = productionSource(
            'src/modules/Arrangement/genericDiv.ts',
            'const x = Array<number>/2; // persistDeviceParam\nexport const y = persistDeviceParam;\n'
        );
        expect(genericDiv.code).not.toContain('// persistDeviceParam');
        expect(genericDiv.code).toContain('export const y = persistDeviceParam;');
        expect(
            countByPath([genericDiv], SINK_DEFINITIONS['persistence-runtime'])['src/modules/Arrangement/genericDiv.ts']
        ).toBe(1);

        const genericDivSpaced = productionSource(
            'src/modules/Arrangement/genericDivSpaced.ts',
            'const x = Array<number> / 2; // persistDeviceParam\nexport const y = persistDeviceParam;\n'
        );
        expect(genericDivSpaced.code).not.toContain('// persistDeviceParam');
        expect(genericDivSpaced.code).toContain('export const y = persistDeviceParam;');
        expect(
            countByPath([genericDivSpaced], SINK_DEFINITIONS['persistence-runtime'])[
                'src/modules/Arrangement/genericDivSpaced.ts'
            ]
        ).toBe(1);

        const braceRegex = productionSource(
            'src/modules/Arrangement/braceRegex.ts',
            'if (x) { return 1; } /a\\/*b/; export const z = persistDeviceParam;\n'
        );
        expect(braceRegex.code).toContain('/a\\/*b/');
        expect(braceRegex.code).toContain('persistDeviceParam');
        expect(
            countByPath([braceRegex], SINK_DEFINITIONS['persistence-runtime'])['src/modules/Arrangement/braceRegex.ts']
        ).toBe(1);

        const objectLiteralDiv = productionSource(
            'src/modules/Arrangement/objectLiteralDiv.ts',
            'const x = { n: 1 }/2; // persistDeviceParam\nexport const y = persistDeviceParam;\n'
        );
        expect(objectLiteralDiv.code).not.toContain('// persistDeviceParam');
        expect(objectLiteralDiv.code).toContain('export const y = persistDeviceParam;');
        expect(
            countByPath([objectLiteralDiv], SINK_DEFINITIONS['persistence-runtime'])[
                'src/modules/Arrangement/objectLiteralDiv.ts'
            ]
        ).toBe(1);

        const objectLiteralDivSpaced = productionSource(
            'src/modules/Arrangement/objectLiteralDivSpaced.ts',
            'const x = { n: 1 } / 2; // persistDeviceParam\nexport const y = persistDeviceParam;\n'
        );
        expect(objectLiteralDivSpaced.code).not.toContain('// persistDeviceParam');
        expect(objectLiteralDivSpaced.code).toContain('export const y = persistDeviceParam;');
        expect(
            countByPath([objectLiteralDivSpaced], SINK_DEFINITIONS['persistence-runtime'])[
                'src/modules/Arrangement/objectLiteralDivSpaced.ts'
            ]
        ).toBe(1);
    });

    it('does not treat http:// in JSX text as a line comment', () => {
        const parsed = productionSource(
            'src/modules/Arrangement/jsxHttpText.tsx',
            'export const C = () => <div>http://x.com</div>; const x = persistDeviceParam;\n'
        );
        expect(parsed.code).toContain('persistDeviceParam');
        const counts = countByPath([parsed], SINK_DEFINITIONS['persistence-runtime']);
        expect(counts['src/modules/Arrangement/jsxHttpText.tsx']).toBe(1);
    });

    it('still counts code occurrences after comment stripping', () => {
        const deviceData = countDeviceDataByPath([
            productionSource(
                'src/modules/Arrangement/codeDeviceData.ts',
                'const before = { devices: [], parameterValues: {} }; // devices: [] replaced'
            ),
        ]);
        expect(deviceData['src/modules/Arrangement/codeDeviceData.ts']).toBe(2);
        const sinks = countByPath(
            [
                productionSource(
                    'src/modules/Arrangement/codeSink.ts',
                    'updateDeviceParam("track", "device", "gain", 1); // updateDeviceParam again'
                ),
            ],
            SINK_DEFINITIONS['persistence-runtime']
        );
        expect(sinks['src/modules/Arrangement/codeSink.ts']).toBe(1);
    });

    it.each([
        'const devices = Object.hasOwn(track, "devices") ? track.devices : [];',
        'const devices = present ? track?.devices : fallback;',
        'const value = present ? (nested ? track.parameterValues : fallback) : {};',
        'const value = present ? track.devices /* read */ : fallback;',
    ])('does not count a device-data ternary read as a property write: %s', (source) => {
        const path = 'src/modules/Arrangement/readDeviceData.ts';
        expect(countDeviceDataByPath([productionSource(path, source)])[path]).toBeUndefined();
    });

    it.each([
        ['const value = present ? { devices: [] } : fallback;', 1],
        ['const value = present ? { parameterValues: {} } : fallback;', 1],
        ['const value = present ? track.devices : { devices: [] };', 1],
        ['const value = present ? track.parameterValues : { parameterValues: {} };', 1],
        ['const devices: string[] = [];', 1],
    ])('keeps real device-data colons in the lexical census: %s', (source, expected) => {
        const path = 'src/modules/Arrangement/propertyDeviceData.ts';
        expect(countDeviceDataByPath([productionSource(path, source)])[path]).toBe(expected);
    });

    it.each([
        ['track.devices = [];', 1],
        ['device.parameterValues = {};', 1],
        ['track.devices ??= [];', 1],
        ['track.devices ||= [];', 1],
        ['track.parameterValues &&= {};', 1],
        ['track.devices += [];', 1],
        ['track.parameterValues ^= 1;', 1],
        ['device.parameterValues -= 1;', 1],
        ["track['devices'] = [];", 1],
        ['track[`parameterValues`] = {};', 1],
        ['(track as Track).devices = [];', 1],
        ['(track.devices) = [];', 1],
        ['(track.devices as Device[]) = [];', 1],
        ['track.devices! = [];', 1],
        ['(track.parameterValues satisfies object) = {};', 1],
        ['[track.devices] = [[]];', 1],
        ['[...track.devices] = [];', 1],
        ['({ chain: track.devices } = source);', 1],
        ['({ chain: track.parameterValues = {} } = source);', 1],
        ['({ ...track.devices } = source);', 1],
        ['for (track.devices of chains) { void 0; }', 1],
        ['for (track.devices in chains) { void 0; }', 1],
        ['track.devices = []; device.parameterValues = {};', 2],
        ['x.parameterValues[k] = v;', 1],
        ['x.parameterValues.gain = 1;', 1],
        ["x['parameterValues'][k] = v;", 1],
        ['x[`devices`][0] = d;', 1],
        ['x.parameterValues["gain"] += 1;', 1],
        ['track.devices[0] = device;', 1],
        ['track.devices.length += 1;', 1],
        ['track.devices.length = 0;', 1],
        ['a.devices[0].parameterValues[k] = v;', 1],
        ['a.devices[0].parameterValues.gain = v;', 1],
        ['(a.devices[0] as Device).parameterValues[k] = v;', 1],
        ['a.devices![0]!.name = n;', 1],
        ['(x.parameterValues as Record<string, number>)[k] = v;', 1],
        ['x.parameterValues[k] = v; y.devices[0] = d;', 2],
        ['x.parameterValues[k] = v; x.parameterValues[j] = w;', 2],
        ['[x.parameterValues[k]] = [v];', 1],
        ['({ gain: x.parameterValues.gain } = source);', 1],
        ['for (x.parameterValues[k] of values) { void 0; }', 1],
        ['for (x.devices[0] in chains) { void 0; }', 1],
        ['track.devices = (x.parameterValues[k] = v);', 2],
        ['t.parameterValues[k]++;', 1],
        ['--t.devices.length;', 1],
        ['x.parameterValues.gain--;', 1],
        ['++a.devices[0].parameterValues[k];', 1],
        ['(t.parameterValues[k])++;', 1],
        ['t.devices.length++; --t.parameterValues[k];', 2],
    ])('counts a device-data member assignment: %s', (source, expected) => {
        const file = { path: 'src/modules/Arrangement/memberWrite.ts', source };
        expect(countDeviceDataMemberAssignments(file)).toBe(expected);
        const counts = countDeviceDataByPath([productionSource(file.path, source)]);
        expect(counts[file.path]).toBe(expected);
    });

    it('adds member assignments to the lexical device-data count of the same file', () => {
        const path = 'src/modules/Arrangement/memberAndLexical.ts';
        const source = 'const seed = { devices: [] }; track.devices = [];';
        expect(countDeviceDataByPath([productionSource(path, source)])[path]).toBe(2);
    });

    it.each([
        'const chain = track.devices;',
        'const { devices, parameterValues } = track;',
        'track.name = "x";',
        'track.devices.push(device);',
        'const p = x.parameterValues[k];',
        'const d = track.devices[0].parameterValues.gain;',
        'const same = x.parameterValues[k] === y.parameterValues[k];',
        'x.parameterValues.set(k, v);',
        'track.name[0] = "x";',
        'x[devices] = v;',
        'x.gain[parameterValues] = v;',
        "track['name'] = 'devices';",
        'const same = track.devices === other.devices;',
        '({ chain: track.name } = source);',
        '({ chain: track.devices || [] } = source);',
        'for (const devices of chains) { void devices; }',
        'for (const parameterValues in chains) { void parameterValues; }',
        'let i = 0; i++;',
        '-t.parameterValues[k];',
        '!t.devices;',
        '+t.devices.length;',
        'let i = 0; i++; --i; t.name++;',
    ])('does not count a read or unrelated assignment as a member write: %s', (source) => {
        expect(countDeviceDataMemberAssignments({ path: 'src/modules/Arrangement/readOnly.ts', source })).toBe(0);
    });

    it('does not classify read-only destructuring or projection as a shorthand write', () => {
        expect(
            countDeviceDataAstWrites({
                path: 'src/modules/Arrangement/readDeviceData.ts',
                source: 'const { devices, parameterValues } = track; const snapshot = { devices, parameterValues };',
            })
        ).toBe(0);
    });

    it('does not classify a discarded projection inside an updater as a device-data write', () => {
        expect(
            countDeviceDataAstWrites({
                path: 'src/modules/Arrangement/discardedDeviceProjection.ts',
                source: 'const devices = []; const parameterValues = {}; updateTrack("track", (current) => { const snapshot = { devices, parameterValues }; void snapshot; return current; });',
            })
        ).toBe(0);
    });

    it('does not classify a discarded projection inside trackStore.set as a device-data write', () => {
        expect(
            countDeviceDataAstWrites({
                path: 'src/modules/Arrangement/discardedSetProjection.ts',
                source: 'trackStore.set({ ...state, tracks: state.tracks.map((track) => { const devices = track.devices; const parameterValues = devices[0]?.parameterValues; const snapshot = { devices, parameterValues }; void snapshot; return track; }) });',
            })
        ).toBe(0);
    });

    it('counts shorthand devices in trackStore.set when .set is split across a line break', () => {
        const source = 'const state = {}; const devices = []; trackStore.\nset({ ...state, devices });';
        const parsed = productionSource('src/modules/Arrangement/splitTrackStoreSet.ts', source);
        expect(countDeviceDataAstWrites({ path: parsed.path, source: parsed.source })).toBe(1);
        const counts = countDeviceDataByPath([parsed]);
        expect(counts['src/modules/Arrangement/splitTrackStoreSet.ts']).toBe(1);
    });

    it('resolves only the nearest local updater declaration', () => {
        expect(
            countDeviceDataAstWrites({
                path: 'src/modules/Arrangement/localUpdater.ts',
                source: 'const devices = []; function replace(current) { return { ...current, devices }; } updateTrack("track", replace);',
            })
        ).toBe(1);
        expect(
            countDeviceDataAstWrites({
                path: 'src/modules/Arrangement/shadowedUpdater.ts',
                source: 'const devices = []; const replace = (current) => ({ ...current, devices }); { const replace = (current) => ({ ...current }); updateTrack("track", replace); }',
            })
        ).toBe(0);
    });

    it('detects a local state expression returned from an updater', () => {
        expect(
            countDeviceDataAstWrites({
                path: 'src/modules/Arrangement/localStateExpression.ts',
                source: 'const devices = []; updateTrack("track", (current) => { const next = { ...current, devices }; return next; });',
            })
        ).toBe(1);
    });

    it('accepts a no-change updater return and resolves only its legitimate nearest shadow', () => {
        expect(
            countDeviceDataAstWrites({
                path: 'src/modules/Arrangement/noChangeUpdater.ts',
                source: 'updateTrack("track", (current) => current);',
            })
        ).toBe(0);
        expect(
            countDeviceDataAstWrites({
                path: 'src/modules/Arrangement/shadowedStateExpression.ts',
                source: 'const devices = []; updateTrack("track", (current) => { const next = { ...current, devices }; { const next = current; return next; } });',
            })
        ).toBe(0);
    });

    it('rejects mutable, ambiguous, or cyclic returned local state expressions', () => {
        expect(() =>
            countDeviceDataAstWrites({
                path: 'src/modules/Arrangement/mutableStateExpression.ts',
                source: 'const devices = []; updateTrack("track", (current) => { let next = { ...current, devices }; return next; });',
            })
        ).toThrow(/unclassifiable local state binding/);
        expect(() =>
            countDeviceDataAstWrites({
                path: 'src/modules/Arrangement/ambiguousStateExpression.ts',
                source: 'const devices = []; updateTrack("track", (current) => { const next = { ...current, devices }; const next = current; return next; });',
            })
        ).toThrow(/unclassifiable local state binding/);
        expect(() =>
            countDeviceDataAstWrites({
                path: 'src/modules/Arrangement/cyclicStateExpression.ts',
                source: 'const first = second; const second = first; updateTrack("track", () => first);',
            })
        ).toThrow(/cyclic local state binding/);
    });

    it('rejects a returned local whose binding cannot be resolved', () => {
        expect(() =>
            countDeviceDataAstWrites({
                path: 'src/modules/Arrangement/blockScopedStateExpression.ts',
                source: 'const devices = []; updateTrack("track", (current) => { { var next = { ...current, devices }; } return next; });',
            })
        ).toThrow(/unresolved local state binding/);
    });

    it.each([
        {
            name: 'an aliased persistence/runtime writer',
            path: 'src/modules/Unexpected/newRuntimeWriter.ts',
            source: 'const { updateDeviceParam: write } = dependencies; write("t", "d", "p", 1);',
        },
        {
            name: 'an aliased batch runtime writer',
            path: 'src/modules/Unexpected/newBatchedRuntimeWriter.ts',
            source: [
                "import { updateDeviceParameters as write } from '#/modules/AudioEngine/useCases';",
                'write("t", "d", [["gain", 1]]);',
            ].join('\n'),
        },
        {
            name: 'a strip-add writer',
            path: 'src/modules/Unexpected/newStripWriter.ts',
            source: 'addDeviceToStrip("track", device);',
        },
        {
            name: 'an aliased direct built-in writer',
            path: 'src/modules/Toaster/useCases/newBuiltInWriter.ts',
            source: 'const { setParam: write } = controls; write("gain", 1);',
        },
        {
            name: 'a compile caller',
            path: 'src/modules/Unexpected/newCompileWriter.ts',
            source: 'compileFaustDSP("device");',
        },
        {
            name: 'a patch-load caller',
            path: 'src/modules/Unexpected/newLoadWriter.ts',
            source: 'loadUnexpectedPatchWithAudio("device", patch);',
        },
        {
            name: 'an immediate caller',
            path: 'src/modules/Unexpected/newImmediateWriter.ts',
            source: 'setUnexpectedParamImmediate("device", "gain", 1);',
        },
        {
            name: 'an audioDevice.loaded hydration path',
            path: 'src/modules/Unexpected/newHydrationWriter.ts',
            source: 'eventBus.on("audioDevice.loaded", hydrate);',
        },
        {
            name: 'a direct devices writer',
            path: 'src/modules/Arrangement/newDeviceWriter.ts',
            source: 'const devices = []; updateTrack("track", (current) => ({ ...current, devices }));',
        },
        {
            name: 'an extracted direct devices writer',
            path: 'src/modules/Arrangement/newExtractedDeviceWriter.ts',
            source: 'const devices = []; const replace = (current) => ({ ...current, devices }); updateTrack("track", replace);',
        },
        {
            name: 'a direct trackStore.set shorthand writer',
            path: 'src/modules/Arrangement/newSetDeviceWriter.ts',
            source: 'const devices = []; trackStore.set({ ...state, devices });',
        },
        {
            name: 'a computed devices writer',
            path: 'src/modules/Arrangement/newComputedDeviceWriter.ts',
            source: 'const devices = []; updateTrack("track", (current) => ({ ...current, ["devices"]: devices }));',
        },
        {
            name: 'a direct parameterValues writer',
            path: 'src/modules/Project/newParameterWriter.ts',
            source: 'const parameterValues = {}; updateTrack("track", (current) => ({ ...current, parameterValues }));',
        },
    ])('rejects $name through the production closure assertion', ({ path, source }) => {
        const files = readProductionSources(process.cwd());
        expect(() => assertProductionClosure([...files, productionSource(path, source)])).toThrow(path);
    });
});

function importsStoreWriter(source: string): boolean {
    const file = createSourceFile('bridge.ts', source, ScriptTarget.Latest, true);
    return file.statements.some((statement) => {
        if (
            !isImportDeclaration(statement) ||
            !isStringLiteral(statement.moduleSpecifier) ||
            statement.moduleSpecifier.text !== '#/modules/Arrangement/stores'
        ) {
            return false;
        }
        const clause = statement.importClause;
        if (!clause || clause.isTypeOnly || !clause.namedBindings || !isNamedImports(clause.namedBindings)) {
            return false;
        }
        return clause.namedBindings.elements.some(
            (element) => !element.isTypeOnly && (element.propertyName ?? element.name).text === 'persistDeviceParam'
        );
    });
}

describe('device bridge persistence ownership', () => {
    it('does not import the Arrangement store writer by name in migrated bindings', () => {
        const paths = [
            'src/modules/Bacteria/useCases/bacteriaParamBridge/bacteriaParamBridgeDependencies.ts',
            'src/modules/Crust/useCases/crustParamBridge/helpers.ts',
            'src/modules/Gluten/useCases/glutenParamBridge/helpers.ts',
            'src/modules/Grinder/useCases/grinderParamBridge/grinderParamBridgeDependencies.ts',
            'src/modules/Levain/useCases/levainParamBridge/levainBridgeDependencies.ts',
        ];
        for (const path of paths) {
            expect(importsStoreWriter(readFileSync(path, 'utf8')), path).toBe(false);
        }
    });

    it('distinguishes writer imports from legal read and type imports', () => {
        expect(importsStoreWriter("import { persistDeviceParam as write } from '#/modules/Arrangement/stores';")).toBe(
            true
        );
        expect(
            importsStoreWriter("import { trackStore, type persistDeviceParam } from '#/modules/Arrangement/stores';")
        ).toBe(false);
        expect(importsStoreWriter("import type { persistDeviceParam } from '#/modules/Arrangement/stores';")).toBe(
            false
        );
    });
});
