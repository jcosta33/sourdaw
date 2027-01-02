/**
 * ═══════════════════════════════════════════════════════════════════════════
 *  AudioGraphBackend — the seam a renderer sits behind
 * ═══════════════════════════════════════════════════════════════════════════
 *
 * One backend turns a mixer configuration and a set of scheduled clips into
 * sound. Web Audio is one; the native `daw-engine` is meant to be another on
 * desktop. This contract is what both answer to, so that swapping them is
 * a composition-root decision rather than a rewrite of the graph code.
 *
 * ── Why the commands look like they do ────────────────────────────────────
 *
 * The shape is deliberately **a command batch applied to a stateful backend**,
 * not a set of imperative methods, because that is the shape the native side
 * already has: a lock-free queue of `GraphCommand` on the audio callback, and
 * every variant that carries heap
 * memory carries it already built. A contract of methods would have to be
 * re-serialised into that queue at the boundary by hand, and each hand
 * translation is somewhere the two runtimes can drift. A contract of commands
 * maps onto it mechanically.
 *
 * It aligns the web audio strip and the native timeline
 * (`crates/daw-engine/src/timeline.rs`) across the four timeline behaviors
 * delivered in jcosta33/sourdaw#2085:
 *
 *   1. A **pre-fader solo gate** distinct from the post-fader mute gate
 *      ({@link AudioGraphParameterTarget}). Placed ahead of send taps and the
 *      fader, so a non-soloed track does not feed its cue bus or reverb tail.
 *   2. **Bus device chains** ({@link AudioGraphCreateBusStripCommand}). A bus
 *      hosts its own insert chain ahead of the bus fader.
 *   3. **Cancel-and-replace automation** ({@link AudioGraphParameterWrite}).
 *      Pending ramps re-anchor and replace on interactive parameter writes.
 *   4. **Per-clip fades, the anti-click micro-fade, and playback rate**
 *      ({@link AudioGraphClipPlayback}).
 *
 * ── Addressing: one strip id space ────────────────────────────────────────
 *
 * **Tracks and buses share a single id space, and every `trackId` in this contract
 * means {@link AudioGraphStripId} — the id of a strip, whatever kind it is.**
 * This is contract law, not an implementation accident: project truth gives a
 * bus and an audio track the same kind of id from the same pool, an output id
 * names either without saying which, and a bus is a strip in every other
 * respect ({@link AudioGraphCreateBusStripCommand}). A backend that kept two
 * id spaces would have to be told which one an output id came from, and the
 * caller does not know.
 *
 * The consequence is that there is no bus-addressed form of
 * {@link AudioGraphSetTrackOutputCommand}, {@link AudioGraphParameterTarget},
 * or the device-chain commands, and none is needed: a bus fader, a bus pan, a
 * bus output and a bus chain edit are all addressed by putting the bus's strip
 * id in `trackId`. `create-track-strip` and `create-bus-strip` are separate
 * only because creation is where the two differ — a bus sums, a track does not.
 *
 * A native backend that splits the spaces internally — `daw-engine` does, with
 * `SetTrackOutput`/`SetBusOutput` and `AutomationTarget::TrackGain`/`BusGain` —
 * resolves the strip id against its own two registries at the boundary. That is
 * a lookup, not a reinterpretation, and it is the backend's job precisely
 * because only the backend knows which of its registries holds the strip.
 *
 * **Routing constraint.** This contract permits any strip to route to any of
 * `master`, a bus, or a track, and does not carve out bus outputs. `daw-engine`
 * honours `bus -> track`: the bus is rendered before the destination strip so
 * the signal enters that strip's device chain. A backend that cannot honour a
 * route must **refuse the batch** rather than drop the route, because a dropped
 * route is a strip that silently stops reaching the mix.
 *
 * ── What is deliberately *not* here ───────────────────────────────────────
 *
 * **Device construction.** A backend routes strips, parameters, clips and
 * transport; which concrete node a `builtin-filter` becomes is the device
 * registry's question, and it is already answered once for both the live and
 * the offline path. Commands therefore carry {@link Device} — project truth —
 * and the backend composes with the registry it has.
 *
 * **Node handles.** Nothing in this contract hands back an `AudioNode`, because
 * a native backend has none to hand back. A backend that needs to expose its
 * own graph to the rest of a runtime does so on its own type, beside this one.
 */

export type {
    AudioGraphStripId,
    AudioGraphSendTap,
    AudioGraphRouteTarget,
    AudioGraphStripState,
    AudioGraphStripParameterTarget,
    AudioGraphDeviceParameterTarget,
    AudioGraphParameterTarget,
    AudioGraphDeviceTarget,
    AudioGraphRampWrite,
    AudioGraphSmoothedWrite,
    AudioGraphStepWrite,
    AudioGraphHoldWrite,
    AudioGraphParameterWrite,
} from './AudioGraph/AudioGraphTargets';

export type {
    NativeModAssignmentRow,
    NativeGrinderModel,
    NativeGrinderModelReceipt,
    AudioGraphDevice,
    AudioGraphDeviceChain,
    AudioGraphWriteDeviceParameterCommand,
    AudioGraphHostedParameterTouchCommand,
    NativeHostedParameterTouchReceipt,
    AudioGraphSetGrinderModelCommand,
    AudioGraphSetDeviceParametersCommand,
    AudioGraphSetDeviceBypassCommand,
    AudioGraphSetDeviceModAssignmentsCommand,
} from './AudioGraph/AudioGraphDeviceContract';
export { MAX_IMMEDIATE_DEVICE_PARAMETERS } from './AudioGraph/AudioGraphDeviceContract';

export type {
    AudioGraphCreateTrackStripCommand,
    AudioGraphCreateBusStripCommand,
    AudioGraphSetTrackOutputCommand,
    AudioGraphSetTrackInputMonitoringCommand,
    AudioGraphClapAuxReturnCommand,
    AudioGraphVst3AuxReturnCommand,
    AudioGraphConnectClapDetectorCommand,
    AudioGraphConnectVst3DetectorCommand,
    AudioGraphSavedDetectorCommand,
    AudioGraphReleaseTrackInputCarrierCommand,
    AudioGraphAddSendCommand,
    AudioGraphRemoveSendCommand,
    AudioGraphInsertDeviceCommand,
    AudioGraphRemoveDeviceCommand,
    AudioGraphWriteParameterCommand,
    AudioGraphSetStripVcaMultiplierCommand,
    AudioGraphCreateVcaTrackCommand,
    AudioGraphRemoveVcaTrackCommand,
    AudioGraphSetVcaMultiplierCommand,
    AudioGraphSetVcaMuteCommand,
    AudioGraphSetVcaSoloCommand,
    AudioGraphSetStripVcaAssignmentCommand,
    AudioGraphSetStripSoloCommand,
    AudioGraphSetStripSoloSafeCommand,
} from './AudioGraph/AudioGraphMixerCommands';

export type {
    AudioGraphClipSource,
    AudioGraphClipPlayback,
    AudioGraphClipWindow,
    AudioGraphClipPassScope,
    AudioGraphClipEnvelopeAnchor,
    AudioGraphFadeInterval,
    AudioGraphFractionalFadeIntervals,
    AudioGraphClipFade,
    AudioGraphScheduleClipCommand,
    AudioGraphClearClipsCommand,
} from './AudioGraph/AudioGraphClipContract';

export type {
    AudioGraphMidiNoteEvent,
    AudioGraphMidiChannelMessage,
    AudioGraphMidiChannelEvent,
    AudioGraphScheduledMidiEvent,
    AudioGraphScheduleMidiCommand,
    AudioGraphSendMidiNoteCommand,
    AudioGraphSendMidiChannelCommand,
    AudioGraphChaseMidiChannelCommand,
    AudioGraphLiveHold,
    AudioGraphReleaseLiveHoldsCommand,
    AudioGraphGrandBoulePreviewTarget,
    AudioGraphStartGrandBoulePreviewCommand,
    AudioGraphReleaseGrandBoulePreviewCommand,
    AudioGraphSendMidiControlCommand,
    AudioGraphClearMidiCommand,
} from './AudioGraph/AudioGraphMidiContract';

export type {
    AudioGraphSetTransportCommand,
    AudioGraphSetMonitorShadowCommand,
    AudioGraphSetMasterGainCommand,
    AudioGraphSetPanLawCommand,
    AudioGraphSetTransportMapsCommand,
} from './AudioGraph/AudioGraphSessionCommands';

export type {
    AudioGraphCommand,
    AudioGraphCorrelation,
    AudioGraphCommandBatch,
    AudioGraphStripReport,
    AudioGraphAttachedPlugin,
    AudioGraphAttachedCrumbsInstance,
    AudioGraphApplyResult,
    AudioGraphBackend,
} from './AudioGraph/AudioGraphBackendContract';
