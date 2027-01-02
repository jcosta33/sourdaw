import { type RuntimeGraphCorrelation } from '../RuntimeGraphDelta';

import { type AudioGraphClearClipsCommand, type AudioGraphScheduleClipCommand } from './AudioGraphClipContract';
import {
    type AudioGraphHostedParameterTouchCommand,
    type AudioGraphSetDeviceBypassCommand,
    type AudioGraphSetDeviceModAssignmentsCommand,
    type AudioGraphSetDeviceParametersCommand,
    type AudioGraphSetGrinderModelCommand,
    type AudioGraphWriteDeviceParameterCommand,
    type NativeGrinderModelReceipt,
    type NativeHostedParameterTouchReceipt,
} from './AudioGraphDeviceContract';
import {
    type AudioGraphChaseMidiChannelCommand,
    type AudioGraphClearMidiCommand,
    type AudioGraphGrandBoulePreviewTarget,
    type AudioGraphReleaseGrandBoulePreviewCommand,
    type AudioGraphReleaseLiveHoldsCommand,
    type AudioGraphScheduleMidiCommand,
    type AudioGraphSendMidiChannelCommand,
    type AudioGraphSendMidiControlCommand,
    type AudioGraphSendMidiNoteCommand,
    type AudioGraphStartGrandBoulePreviewCommand,
} from './AudioGraphMidiContract';
import {
    type AudioGraphAddSendCommand,
    type AudioGraphClapAuxReturnCommand,
    type AudioGraphVst3AuxReturnCommand,
    type AudioGraphCreateBusStripCommand,
    type AudioGraphCreateTrackStripCommand,
    type AudioGraphCreateVcaTrackCommand,
    type AudioGraphInsertDeviceCommand,
    type AudioGraphReleaseTrackInputCarrierCommand,
    type AudioGraphRemoveDeviceCommand,
    type AudioGraphRemoveSendCommand,
    type AudioGraphRemoveVcaTrackCommand,
    type AudioGraphSavedDetectorCommand,
    type AudioGraphSetStripSoloCommand,
    type AudioGraphSetStripSoloSafeCommand,
    type AudioGraphSetStripVcaAssignmentCommand,
    type AudioGraphSetStripVcaMultiplierCommand,
    type AudioGraphSetTrackInputMonitoringCommand,
    type AudioGraphSetTrackOutputCommand,
    type AudioGraphSetVcaMultiplierCommand,
    type AudioGraphSetVcaMuteCommand,
    type AudioGraphSetVcaSoloCommand,
    type AudioGraphWriteParameterCommand,
} from './AudioGraphMixerCommands';
import {
    type AudioGraphSetMasterGainCommand,
    type AudioGraphSetMonitorShadowCommand,
    type AudioGraphSetPanLawCommand,
    type AudioGraphSetTransportCommand,
    type AudioGraphSetTransportMapsCommand,
} from './AudioGraphSessionCommands';

export type AudioGraphCommand =
    | AudioGraphCreateTrackStripCommand
    | AudioGraphCreateBusStripCommand
    | AudioGraphSetTrackOutputCommand
    | AudioGraphClapAuxReturnCommand
    | AudioGraphVst3AuxReturnCommand
    | AudioGraphSavedDetectorCommand
    | AudioGraphSetTrackInputMonitoringCommand
    | AudioGraphReleaseTrackInputCarrierCommand
    | AudioGraphAddSendCommand
    | AudioGraphRemoveSendCommand
    | AudioGraphInsertDeviceCommand
    | AudioGraphRemoveDeviceCommand
    | AudioGraphWriteParameterCommand
    | AudioGraphWriteDeviceParameterCommand
    | AudioGraphHostedParameterTouchCommand
    | AudioGraphSetStripVcaMultiplierCommand
    | AudioGraphCreateVcaTrackCommand
    | AudioGraphRemoveVcaTrackCommand
    | AudioGraphSetVcaMultiplierCommand
    | AudioGraphSetVcaMuteCommand
    | AudioGraphSetVcaSoloCommand
    | AudioGraphSetStripVcaAssignmentCommand
    | AudioGraphSetStripSoloCommand
    | AudioGraphSetStripSoloSafeCommand
    | AudioGraphSetDeviceParametersCommand
    | AudioGraphSetGrinderModelCommand
    | AudioGraphSetDeviceBypassCommand
    | AudioGraphSetDeviceModAssignmentsCommand
    | AudioGraphScheduleClipCommand
    | AudioGraphClearClipsCommand
    | AudioGraphScheduleMidiCommand
    | AudioGraphSendMidiNoteCommand
    | AudioGraphSendMidiChannelCommand
    | AudioGraphChaseMidiChannelCommand
    | AudioGraphReleaseLiveHoldsCommand
    | AudioGraphStartGrandBoulePreviewCommand
    | AudioGraphReleaseGrandBoulePreviewCommand
    | AudioGraphSendMidiControlCommand
    | AudioGraphClearMidiCommand
    | AudioGraphSetTransportCommand
    | AudioGraphSetTransportMapsCommand
    | AudioGraphSetMonitorShadowCommand
    | AudioGraphSetMasterGainCommand
    | AudioGraphSetPanLawCommand;

/**
 * The correlation a graph write carries, shared with the live delta protocol
 * through the type both name ({@link RuntimeGraphCorrelation}).
 *
 * Shared rather than restated: a second correlation vocabulary with the same
 * job and different words is how two revision checks end up disagreeing about
 * what "stale" means. Bound to the *named* type rather than to
 * `RuntimeGraphDelta['correlation']` so that a reshape of the delta protocol
 * does not silently reshape the contract's `schemaVersion` 1 batches.
 */
export type AudioGraphCorrelation = RuntimeGraphCorrelation;

/**
 * One batch, applied whole.
 *
 * `correlation` is optional and its absence is meaningful: a render of a
 * snapshot cannot go stale, because there is no live document racing it. A
 * write into a graph that *is* racing one carries the correlation and is
 * refused when it has already lost.
 */
export type AudioGraphCommandBatch = Readonly<{
    schemaVersion: 1;
    /** In-memory final admission proof for a rolling clip move; never serialized. */
    nativeLiveClipMoveAdmission?: () => void;
    nativeLiveTempoLoopAdmission?: () => 'eligible' | 'notApplicable';
    /** Native runtime residency authority, never serialized project truth. */
    timelineLease?: string;
    correlation?: AudioGraphCorrelation;
    /**
     * Whether this batch replaces the backend's graph rather than adding to
     * it.
     *
     * A stateful backend keeps its strips between batches and there is no
     * remove-strip command, so a producer that rebuilds a whole topology — the
     * live one rebuilds it every play, because the session drifts between
     * plays — would otherwise collide with the strip ids it created last time.
     * Marking the batch makes the replacement the backend's job, and therefore
     * atomic: nothing is ever observable holding half of each topology.
     *
     * A backend that builds a fresh graph for every batch has nothing to
     * replace and satisfies this by construction.
     */
    replaceTopology?: boolean;
    commands: readonly AudioGraphCommand[];
}>;

/**
 * What one strip a batch touched actually holds after the whole batch.
 *
 * One report law for every backend: a batch reports every strip it created
 * **or whose device chain it edited** (`insert-device`, `remove-device`),
 * each report reading the realized post-batch chain. A backend that refuses
 * chain edits outright (the web backend refuses `insert-device` and
 * `remove-device`) satisfies the law with creation reports alone — the only
 * chain-touching commands it can apply are creates.
 */
export type AudioGraphStripReport = Readonly<{
    kind: 'track' | 'bus';
    id: string;
    /**
     * Device ids present in the built chain, in graph order.
     *
     * An *observation*, not a restatement of what was asked for: a device the
     * backend degraded rather than built is absent here, and a caller that
     * needs to know a chain is intact has to read this rather than trust the
     * command it sent.
     */
    deviceIds: readonly string[];
    grandBoulePreviewTargets?: readonly AudioGraphGrandBoulePreviewTarget[];
}>;

/**
 * One external plugin instance a batch handed to the engine.
 *
 * The instance id is the whole payload. A hosted plugin runs inline on the
 * engine's own clock, so it adds nothing to the device's latency beyond what
 * the plugin itself declares, and the caller needs only to know which instances
 * the start took over.
 */
export type AudioGraphAttachedPlugin = Readonly<{
    instanceId: string;
}>;

/**
 * One Crumbs instance a batch's attach took over.
 *
 * The instance id is the whole payload, and it is the device id too: a Crumbs
 * runtime is created under the id of the device it belongs to, so the caller
 * needs nothing else to know which device just became audible.
 *
 * Reported apart from {@link AudioGraphAttachedPlugin} because the two name
 * different id spaces — a hosted plugin's instance id against a Crumbs device's
 * own id — and a caller writes them into different mirrors.
 */
export type AudioGraphAttachedCrumbsInstance = Readonly<{
    instanceId: string;
}>;

/**
 * Crumbs instances the engine took over while this call ran.
 *
 * Carried by every outcome, because the attach is a fact about the call rather
 * than about the batch: `apply_graph_commands` takes over its dormant Crumbs
 * instances *before* it maps the batch — which is what lets one bind inside the
 * same batch instead of the next — so a batch that is then refused, or that
 * only partly applies, has still attached them. An outcome that dropped the
 * report would leave that sampler on Web Audio until some later batch reported
 * it again, and a refusal is exactly when a producer resends.
 *
 * Empty when the call took none. Absent from a backend that hosts no engine at
 * all, and from one whose payload predates the field; both mean the same thing
 * to a reader, which is why no reader distinguishes them.
 *
 * Note the contrast with `attachedPlugins`, which stays on the applied arm
 * alone: a dormant *plugin* is taken after the batch is fenced, so only an
 * applied answer can ever have taken one.
 */
type AudioGraphCallAttachedCrumbs = Readonly<{
    attachedCrumbs?: readonly AudioGraphAttachedCrumbsInstance[];
}>;

/**
 * The outcome vocabulary of `RuntimeGraphDeltaResult`, applied to a batch.
 *
 * The three states mean exactly what they mean there — `rejected` is refused
 * before the graph changed, `applied` is whole, `needs-reconcile` is a partial
 * application the caller must resolve against project truth — and the extra
 * field is the reports, because a batch that touched a strip has to say what
 * that strip now holds ({@link AudioGraphStripReport}: created or chain-edited
 * alike).
 */
export type AudioGraphApplyResult =
    | (Readonly<{
          acceptance: 'rejected';
          application: 'not-applied';
          /** The transport may have admitted the batch before its reply failed. */
          admissionUnknown?: true;
          phaseFallback?: 'capacity';
          phaseFallbackFence?: number;
          reason: string;
      }> &
          AudioGraphCallAttachedCrumbs)
    | (Readonly<{
          acceptance: 'accepted';
          application: 'applied';
          correlation?: AudioGraphCorrelation;
          runtimeRevision: number;
          /**
           * The engine's fence number for this batch: what its
           * `batchesApplied` count reaches once the audio thread has drained
           * it. Present only from a backend that fenced a batch onto a live
           * engine — a mapping and an in-process renderer have no such count.
           *
           * A caller that needs to know a transport reading postdates this
           * batch compares the two. Nothing else on a reading can say it:
           * this call resolves when the batch is queued, not when it is
           * applied.
           */
          admittedBatch?: number;
          /** Effective loop state echoed by the engine when the batch carried `set-transport-maps`. */
          loopEnabled?: boolean;
          authoredLoopFramesMatch?: boolean;
          phaseContinuityQualified?: boolean;
          /** Same native handle as admittedBatch; absent on legacy or unavailable witnesses. */
          engineIncarnation?: string;
          engineId?: string;
          grinderModels?: readonly NativeGrinderModelReceipt[];
          hostedParameterTouches?: readonly NativeHostedParameterTouchReceipt[];
          reports: readonly AudioGraphStripReport[];
          /**
           * External plugin instances this batch handed to the engine.
           *
           * A native engine starts lazily, on the first batch, and a plugin
           * loaded before that is held by the command layer with no engine
           * behind it — it passes silence. Batches register those instances,
           * and this is the only report of it: the load that created them
           * already answered "no engine", and nothing else revises that answer.
           *
           * Any applied batch may carry one, not only the batch that started
           * the engine, because a batch takes only the instances it reserved
           * room for and leaves the rest to its successor. A caller that reads
           * this on one route and not another leaves an instance the engine is
           * running reported as degraded for the session's whole life.
           *
           * Empty when the batch took none. Absent from a backend that hosts no
           * engine at all, and from one whose payload predates the field.
           */
          attachedPlugins?: readonly AudioGraphAttachedPlugin[];
      }> &
          AudioGraphCallAttachedCrumbs)
    | (Readonly<{
          acceptance: 'accepted';
          application: 'needs-reconcile';
          /**
           * Whether the backend attempted and failed to undo the part it did
           * apply. A failed compensation never claims the graph was restored.
           */
          compensation: 'not-attempted' | 'failed';
          correlation?: AudioGraphCorrelation;
          reason: string;
          runtimeRevision: number;
          reports: readonly AudioGraphStripReport[];
      }> &
          AudioGraphCallAttachedCrumbs);

/**
 * A renderer, behind one seam.
 *
 * Deliberately two methods. Everything a backend does to its graph is a
 * command, so there is exactly one place a new capability can be added and
 * exactly one place a backend can refuse — which is what makes "the native
 * backend does not implement X yet" a value a caller can read rather than a
 * silent no-op.
 */
export type AudioGraphBackend = Readonly<{
    /** Identifies the implementation in diagnostics and in parity reports. */
    backendId: string;
    /** Native model completion requires the actual handle's lifetime readback. */
    disposed?: boolean;
    /**
     * Apply one batch. Commands are applied in order, and a command the
     * backend does not implement refuses the **whole** batch before any of it
     * is applied — a half-applied topology is worse than a refused one.
     *
     * Errors that describe the *project* rather than the command — a device
     * the product claims and this backend cannot render — propagate, because
     * folding them into a result would turn a render the user must be told
     * about into one they are not.
     */
    apply: (batch: AudioGraphCommandBatch) => Promise<AudioGraphApplyResult>;
    /** Release everything the backend holds. Idempotent. */
    dispose: () => void;
}>;
