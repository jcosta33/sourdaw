import { isDeviceReleaseAdmitted } from '#/infra/release/deviceReleaseAdmission';
import { type trackStore } from '#/modules/Arrangement/stores';
import { getSynthParamsForTrack } from '#/modules/Arrangement/useCases';
import {
    type builtinSynthVoice,
    type classifyNoteReceivingDevice,
    ensureTrackStrip,
    findMidiTransformDevice,
    findPadOutputHost,
    getNoteExpressionDimensions,
    hostsPadOutputs,
    hostsStoredControllers,
    isBypassedNoteReceiver,
    resolveDrumKitVoice,
    resolveLiveNoteControls,
} from '#/modules/AudioEngine/useCases';
import { type automationStore } from '#/modules/Automation/stores';
import { getAutomationValueAtBeat, isRecordingAutomation } from '#/modules/Automation/useCases';
import { getToasterSwingOffsetBeats } from '#/utils/toasterSwingProjection';

import { kitSwing } from './kitSwing';
import { resolveDrumKit } from './resolveDrumKit';
import { resolvePlaybackNoteReceiver } from './resolvePlaybackNoteReceiver';

export type SchedulerTrack = NonNullable<(typeof trackStore)['value']>['tracks'][number];
export type SchedulerTrackStrip = ReturnType<typeof ensureTrackStrip>;

export type SchedulerTrackDevice = SchedulerTrack['devices'][number];
type SchedulerTrackStripNode = SchedulerTrackStrip['deviceNodes'][number];
type SchedulerLane = NonNullable<(typeof automationStore)['value']>['lanes'][number];
type NoteReceivingInstrumentKind = NonNullable<ReturnType<typeof classifyNoteReceivingDevice>>;
type BuiltinSynthVoicePort = ReturnType<typeof builtinSynthVoice.read>;
export type DrumKitDef = NonNullable<ReturnType<BuiltinSynthVoicePort['getDrumKitDefByIndex']>>;
export type FactoryDrumKit = NonNullable<ReturnType<typeof resolveDrumKit>>;
export type SynthParams = ReturnType<typeof getSynthParamsForTrack>;
type WorkletSynthEntry = NonNullable<ReturnType<typeof resolveLiveNoteControls>>;
type WorkletSynthControls = NonNullable<SchedulerTrackStripNode[WorkletSynthEntry['controlsKey']]>;

export type ToasterControls = {
    noteOn: (pad: number, velocity: number, pitchNote: number, sampleFrame?: number) => void;
};

export type ToasterRoute = {
    controls: ToasterControls;
    pad: number;
    getSwingOffsetBeats: (noteStartBeat: number) => number;
};

export type WorkletSynthRoute = {
    device: SchedulerTrackDevice;
    entry: WorkletSynthEntry;
    node: SchedulerTrackStripNode;
    controls: WorkletSynthControls;
};

export type StoredControllerTarget = {
    device: SchedulerTrackDevice;
    node: SchedulerTrackStripNode;
};

type MidiNoteRouteBase = {
    playbackReceiverId: string | undefined;
    drumKitGain: number;
    storedControllerTarget: StoredControllerTarget | null;
    channelBendEligible: boolean;
    /**
     * The toaster swing the per-note admission applies, kept apart from the emission
     * family because a bypassed toaster receiver still swung the note before the
     * receiver test.
     */
    admissionSwingOffsetBeats: ((noteStartBeat: number) => number) | undefined;
    /** Whether following the chord track transposes these notes; never for a drum kit or Toaster route. */
    chordTranspositionAllowed: boolean;
};

export type MidiNoteRoute =
    | (MidiNoteRouteBase & { family: 'silent'; synthParams: SynthParams | null })
    | (MidiNoteRouteBase & { family: 'toaster'; toaster: ToasterRoute; synthParams: SynthParams | null })
    | (MidiNoteRouteBase & { family: 'drumKitDef'; kitDef: DrumKitDef; synthParams: null })
    | (MidiNoteRouteBase & { family: 'drumKit'; kit: FactoryDrumKit; synthParams: null })
    | (MidiNoteRouteBase & { family: 'workletSynth'; worklet: WorkletSynthRoute; synthParams: SynthParams | null })
    | (MidiNoteRouteBase & { family: 'faust'; faustDevice: SchedulerTrackDevice; synthParams: SynthParams | null })
    | (MidiNoteRouteBase & { family: 'withheld'; synthParams: null })
    | (MidiNoteRouteBase & { family: 'builtin'; synthParams: SynthParams });

export type MidiTrackPlaybackFacts = {
    playbackReceiverId: string | undefined;
    frozenBufferId: string | undefined;
    hasYeastTransform: boolean;
    drumKitDef: DrumKitDef | null;
    drumKit: FactoryDrumKit | null;
    drumKitGain: number;
    withheldNoteVoicingDevice: { type: string } | undefined;
};

export type MidiTrackPlaybackInput = {
    track: SchedulerTrack;
    tracks: readonly SchedulerTrack[];
    voice: BuiltinSynthVoicePort;
    automationLanes: readonly SchedulerLane[];
};

export type MidiTrackPlayback = MidiTrackPlaybackFacts & {
    resolveStoredControllerTarget(strip: SchedulerTrackStrip): StoredControllerTarget | null;
    resolveRoute(strip: SchedulerTrackStrip): MidiNoteRoute;
};

type ToasterTarget = {
    ownerTrack: SchedulerTrack;
    device: SchedulerTrackDevice;
    pad: number;
    controls: ToasterControls;
};

type WorkletLookup = {
    device: SchedulerTrackDevice;
    entry: WorkletSynthEntry | null;
    node: SchedulerTrackStripNode | null;
    controls: WorkletSynthControls | null;
};

type NoteVoicingLookupTrack = {
    id: string;
    parentId?: string | null;
    devices: readonly { type: string }[];
};

// A Toaster child's notes go to its parent's kit, whatever else the parent's
// chain holds; only this parent arm looks for a toaster outside the receiver.
function findToasterDevice<TDevice extends { type: string }>(devices: readonly TDevice[]): TDevice | undefined {
    return findPadOutputHost(devices);
}

// The receiver of a track's own notes when it is of one family, else undefined.
// The note loop and `resolveNoteVoicingDevice` both read the one receiver
// `resolvePlaybackNoteReceiver` chooses, so they cannot name different devices.
function findReceiverOfKind<TDevice extends { type: string }>(
    devices: readonly TDevice[],
    kind: NoteReceivingInstrumentKind
): TDevice | undefined {
    const receiver = resolvePlaybackNoteReceiver(devices);
    if (!receiver || receiver.kind !== kind) {
        return undefined;
    }
    return receiver.device;
}

/** The instrument that plays a track's notes now, undefined when it is bypassed or the track has none. */
function resolvePlaybackReceiverId(devices: SchedulerTrack['devices']): string | undefined {
    const receiver = resolvePlaybackNoteReceiver(devices);
    if (isBypassedNoteReceiver(receiver)) {
        return undefined;
    }
    return receiver?.device.id;
}

/** The buffer a frozen track plays in place of its instrument, undefined when the instrument plays. */
function frozenBufferIdOf(track: SchedulerTrack): string | undefined {
    return track.freezeState.status === 'frozen' ? track.freezeState.frozenBufferId : undefined;
}

/**
 * The toaster a track's notes are dispatched to, when one has live controls: the
 * track's own when it is the track's receiving instrument, or its parent's when the
 * parent carries one (a child is a pad of the parent's kit, numbered among the
 * parent's children).
 */
function resolveToasterTarget(
    track: SchedulerTrack,
    tracks: readonly SchedulerTrack[],
    strip: SchedulerTrackStrip
): ToasterTarget | null {
    let ownerTrack = track;
    let device = findReceiverOfKind(track.devices, 'toaster');
    let pad = -1;
    const parentTrack = track.parentId ? tracks.find((candidate) => candidate.id === track.parentId) : undefined;
    let parentDevice: SchedulerTrackDevice | undefined;
    if (parentTrack) {
        parentDevice = findToasterDevice(parentTrack.devices);
    }
    if (parentTrack && parentDevice) {
        ownerTrack = parentTrack;
        device = parentDevice;
        pad = tracks.filter((candidate) => candidate.parentId === parentTrack.id).findIndex((c) => c.id === track.id);
    }
    if (!device) {
        return null;
    }
    const toasterDevice = device;
    let ownerStrip: SchedulerTrackStrip;
    if (ownerTrack.id === track.id) {
        ownerStrip = strip;
    } else {
        ownerStrip = ensureTrackStrip(ownerTrack.id);
    }
    const node = ownerStrip.deviceNodes.find(
        (data) => data.deviceId === toasterDevice.id || hostsPadOutputs(data.type)
    );
    if (!node?.toasterControls) {
        return null;
    }
    return { ownerTrack, device: toasterDevice, pad, controls: node.toasterControls };
}

/**
 * The node-backed device on this rack that would voice the track's notes.
 *
 * It is the track's receiving instrument (`resolvePlaybackNoteReceiver`, the
 * first note-accepting instrument in chain order) when that instrument needs a
 * node: a Toaster, a worklet synth or a Faust instrument. A device further back
 * is never in the note's signal path, so it must not answer questions about the
 * device it does not stand in for.
 *
 * Effects never answer. A MIDI track whose rack holds only effects is *supposed*
 * to reach the builtin fallback synth, so letting an effect answer would invent
 * a new defect rather than fix one — the same MD-4 shape `acceptsNotes` prevents
 * offline.
 *
 * A drum kit or built-in synth receiver answers nothing: both are voiced without
 * a node, so admission of a node never decides whether they sound. Whether
 * admission should gate sample kits at all is a separate question about a
 * separate mechanism.
 *
 * Resolved without consulting `strip.deviceNodes`, which is what keeps this
 * answerable for a device that has no node. When the receiver's node is missing
 * for an environment reason, the note loop reaches the fallback synth, which is
 * the behaviour we intend to keep.
 */
function resolveNoteVoicingDevice<TDevice extends { type: string }>(devices: readonly TDevice[]): TDevice | undefined {
    const receiver = resolvePlaybackNoteReceiver(devices);
    if (!receiver || receiver.kind === 'drum' || receiver.kind === 'builtin-synth') {
        return undefined;
    }
    return receiver.device;
}

/**
 * The device that would voice this track's notes, when the build refuses to
 * provide it.
 *
 * Asked of release admission rather than of `strip.deviceNodes`, and the
 * difference is the whole point. A node can be missing because the device is
 * withheld or because it failed to construct for an environment reason — a
 * missing wasm asset, an unavailable worklet — and those two must not share an
 * outcome. A runtime failure keeps the behaviour it has always had, including
 * the fallback synth, because the device was supposed to work and the user can
 * fix it. A withheld device is never going to work in this build, so voicing
 * its part on a sawtooth misrepresents the project every time it is played.
 *
 * It takes the track rather than a device list because for one topology the
 * voicing device is not on the track at all. A toaster child's notes are
 * dispatched to the *parent's* toaster device — the note loop reassigns
 * `toasterOwnerTrack` to `track.parentId` — so a lookup over `track.devices`
 * alone would answer "nothing withheld" for a child under a withheld toaster
 * and hand its part straight to the fallback synth. That is the defect this
 * whole guard exists to close, so it must not survive in a corner of it.
 *
 * The track's own devices are asked first, and the parent only if they answer
 * nothing.
 *
 * **A result here is not a claim that the track is silent.** It names the
 * withheld device the track would otherwise have been voiced on, and its only
 * sanctioned use is the terminal fallback branch: suppressing the builtin synth
 * and the `getSynthParamsForTrack` call that configures it. Do not read it as
 * audibility anywhere else, because for one topology the track sounds with this
 * set — a child whose own rack holds a withheld instrument, under a parent
 * carrying an *admitted* toaster with a live node. The own arm returns the
 * child's device, but the dispatch gives the parent's toaster precedence over
 * the child's whole rack: the parent branch reassigns `toasterDevice`, and both
 * the worklet and Faust categories are gated on `!toasterRoute`. So the notes
 * audibly reach the toaster while this reports a withheld device.
 *
 * That is the right sound — the toaster is what the dispatch selects — and it is
 * harmless today only because both consumers sit on a branch the toaster route
 * preempts. A second consumer that treats this as "the track is silent", a
 * warning or a freeze refusal, would be wrong about exactly that track. Such a
 * consumer needs the dispatch's precedence, not this flag.
 */
function findWithheldNoteVoicingDevice(
    track: NoteVoicingLookupTrack,
    tracks: readonly NoteVoicingLookupTrack[]
): { type: string } | undefined {
    // The device the dispatch would actually select — not whichever withheld
    // device happens to be findable. Asking the second question suppresses the
    // fallback over a device that was never going to be reached, which takes an
    // admitted instrument that merely failed to construct and strips it of the
    // fallback this guard exists to preserve for it.
    const own = resolveNoteVoicingDevice(track.devices);
    if (own && !isDeviceReleaseAdmitted(own.type)) {
        return own;
    }
    if (!track.parentId) {
        return undefined;
    }
    // Mirrors the note loop's own parent resolution: a parent counts as the
    // owner only when it actually carries a toaster device.
    const parentTrack = tracks.find((candidate) => candidate.id === track.parentId);
    let parentToaster: { type: string } | undefined;
    if (parentTrack) {
        parentToaster = findToasterDevice(parentTrack.devices);
    }
    if (!parentToaster || isDeviceReleaseAdmitted(parentToaster.type)) {
        return undefined;
    }
    return parentToaster;
}

function readTrackPlaybackFacts(input: MidiTrackPlaybackInput): MidiTrackPlaybackFacts {
    const { track, tracks, voice } = input;
    const receivesOnDrumKit = findReceiverOfKind(track.devices, 'drum') !== undefined;
    const drumKitVoice = resolveDrumKitVoice({
        devices: track.devices,
        receivesOnDrumKit,
        getDrumKitDefByIndex: voice.getDrumKitDefByIndex,
        resolveFactoryKit: resolveDrumKit,
    });
    return {
        playbackReceiverId: resolvePlaybackReceiverId(track.devices),
        frozenBufferId: frozenBufferIdOf(track),
        hasYeastTransform: findMidiTransformDevice(track.devices) !== undefined,
        drumKitDef: drumKitVoice.kitDef,
        drumKit: drumKitVoice.drumKit,
        drumKitGain: drumKitVoice.gain,
        withheldNoteVoicingDevice: findWithheldNoteVoicingDevice(track, tracks),
    };
}

/**
 * The device and node a track's stored controllers are posted to, or null when the
 * window would post them nowhere. The one decision the window and a relocation's
 * restore (inside a clip or across a gap) share: only the instruments that honour
 * stored controllers take any, and only through the note path's own dispatch, so a
 * Yeast-routed, drum-kit or Toaster track, or one whose instrument has no node,
 * sends its notes elsewhere and its controllers nowhere.
 */
function resolveStoredControllerTarget({
    track,
    tracks,
    strip,
    hasYeastTransform,
}: {
    track: SchedulerTrack;
    tracks: readonly SchedulerTrack[];
    strip: SchedulerTrackStrip;
    hasYeastTransform: boolean;
}): StoredControllerTarget | null {
    if (hasYeastTransform) {
        return null;
    }
    if (resolveToasterTarget(track, tracks, strip)) {
        return null;
    }
    const device = findReceiverOfKind(track.devices, 'worklet-synth');
    if (!device || !hostsStoredControllers(device.type)) {
        return null;
    }
    const node = strip.deviceNodes.find((candidate) => candidate.deviceId === device.id);
    if (!node) {
        return null;
    }
    return { device, node };
}

function buildToasterRoute(input: MidiTrackPlaybackInput, target: ToasterTarget | null): ToasterRoute | null {
    if (!target) {
        return null;
    }
    return {
        controls: target.controls,
        pad: target.pad,
        getSwingOffsetBeats: (noteStartBeat) =>
            getToasterSwingOffsetBeats({
                parentTrackId: target.ownerTrack.id,
                toasterDeviceId: target.device.id,
                automationMode: target.ownerTrack.automationMode,
                devices: target.ownerTrack.devices,
                lanes: input.automationLanes,
                noteStartBeat,
                evaluateAutomationValue: getAutomationValueAtBeat,
                isAutomationRecording: isRecordingAutomation,
                getCurrentSwingValue: (deviceId) =>
                    kitSwing.read('scheduleMidiNotes').currentSwing(deviceId) ??
                    target.device.parameterValues.swing ??
                    0,
            }),
    };
}

// A bypassed receiver plays none of the track's notes, as the export renders
// none: the toaster a child's pads reach is that child's receiver, and the
// track's own receiver otherwise.
function isReceiverBypassedForTrack(track: SchedulerTrack, toasterTarget: ToasterTarget | null): boolean {
    if (toasterTarget) {
        return toasterTarget.device.bypassed === true;
    }
    return isBypassedNoteReceiver(resolvePlaybackNoteReceiver(track.devices));
}

function readWorkletLookup(
    track: SchedulerTrack,
    strip: SchedulerTrackStrip,
    toasterRoute: ToasterRoute | null
): WorkletLookup | null {
    if (toasterRoute) {
        return null;
    }
    const device = findReceiverOfKind(track.devices, 'worklet-synth');
    if (!device) {
        return null;
    }
    const entry = resolveLiveNoteControls(device.type);
    const node = strip.deviceNodes.find((data) => data.deviceId === device.id) ?? null;
    let controls: WorkletSynthControls | null = null;
    if (entry && node) {
        controls = node[entry.controlsKey] ?? null;
    }
    return { device, entry, node, controls };
}

function readChannelBendEligible(worklet: WorkletLookup | null, hasYeastTransform: boolean): boolean {
    if (!worklet || !worklet.entry || !worklet.node || !worklet.controls || hasYeastTransform) {
        return false;
    }
    return getNoteExpressionDimensions(worklet.device.type).includes('pitchBend');
}

// The `faust-` prefix is carried by every Faust module, effect or instrument, so
// matching it took a MIDI track's notes into the first Faust *effect* in the rack —
// freq/gain/gate written into a reverb voice nothing. Because the route selection
// is exclusive, taking it would also skip the builtin-synth fallback, so such a
// track was silent live while the export rendered the fallback: offline picks its
// note target from `instrumentControls`, which `buildDeviceChain` only attaches
// when the strategy declares `acceptsNotes` — and `FaustDeviceStrategy` takes that
// from `isFaustInstrumentModule`. The shared receiver asks the same question,
// which is what keeps the two runtimes on the same device.
function resolveFaustDevice(
    track: SchedulerTrack,
    toasterRoute: ToasterRoute | null,
    facts: MidiTrackPlaybackFacts,
    worklet: WorkletLookup | null
): SchedulerTrackDevice | null {
    if (toasterRoute || facts.drumKitDef || facts.drumKit || worklet?.controls) {
        return null;
    }
    return findReceiverOfKind(track.devices, 'faust') ?? null;
}

function toWorkletRoute(worklet: WorkletLookup | null): WorkletSynthRoute | null {
    if (!worklet || !worklet.entry || !worklet.node || !worklet.controls) {
        return null;
    }
    return { device: worklet.device, entry: worklet.entry, node: worklet.node, controls: worklet.controls };
}

function readSynthParams(facts: MidiTrackPlaybackFacts, track: SchedulerTrack): SynthParams | null {
    if (facts.drumKit || facts.drumKitDef || facts.withheldNoteVoicingDevice) {
        return null;
    }
    return getSynthParamsForTrack(track.id);
}

function selectRouteFamily({
    input,
    facts,
    base,
    receiverBypassed,
    toasterRoute,
    worklet,
    faustDevice,
}: {
    input: MidiTrackPlaybackInput;
    facts: MidiTrackPlaybackFacts;
    base: MidiNoteRouteBase;
    receiverBypassed: boolean;
    toasterRoute: ToasterRoute | null;
    worklet: WorkletLookup | null;
    faustDevice: SchedulerTrackDevice | null;
}): MidiNoteRoute {
    if (receiverBypassed) {
        return { ...base, family: 'silent', synthParams: readSynthParams(facts, input.track) };
    }
    if (toasterRoute) {
        return { ...base, family: 'toaster', toaster: toasterRoute, synthParams: readSynthParams(facts, input.track) };
    }
    if (facts.drumKitDef) {
        return { ...base, family: 'drumKitDef', kitDef: facts.drumKitDef, synthParams: null };
    }
    if (facts.drumKit) {
        return { ...base, family: 'drumKit', kit: facts.drumKit, synthParams: null };
    }
    const workletRoute = toWorkletRoute(worklet);
    if (workletRoute) {
        return {
            ...base,
            family: 'workletSynth',
            worklet: workletRoute,
            synthParams: readSynthParams(facts, input.track),
        };
    }
    if (faustDevice) {
        return { ...base, family: 'faust', faustDevice, synthParams: readSynthParams(facts, input.track) };
    }
    if (facts.withheldNoteVoicingDevice) {
        return { ...base, family: 'withheld', synthParams: null };
    }
    return { ...base, family: 'builtin', synthParams: getSynthParamsForTrack(input.track.id) };
}

function resolveRoute(
    input: MidiTrackPlaybackInput,
    facts: MidiTrackPlaybackFacts,
    strip: SchedulerTrackStrip
): MidiNoteRoute {
    const storedControllerTarget = resolveStoredControllerTarget({
        track: input.track,
        tracks: input.tracks,
        strip,
        hasYeastTransform: facts.hasYeastTransform,
    });
    const toasterTarget = resolveToasterTarget(input.track, input.tracks, strip);
    const toasterRoute = buildToasterRoute(input, toasterTarget);
    const receiverBypassed = isReceiverBypassedForTrack(input.track, toasterTarget);
    const worklet = readWorkletLookup(input.track, strip, toasterRoute);
    const faustDevice = resolveFaustDevice(input.track, toasterRoute, facts, worklet);
    const base: MidiNoteRouteBase = {
        playbackReceiverId: facts.playbackReceiverId,
        drumKitGain: facts.drumKitGain,
        storedControllerTarget,
        channelBendEligible: !receiverBypassed && readChannelBendEligible(worklet, facts.hasYeastTransform),
        admissionSwingOffsetBeats: toasterRoute?.getSwingOffsetBeats,
        chordTranspositionAllowed: !facts.drumKitDef && !facts.drumKit && !toasterRoute,
    };
    return selectRouteFamily({ input, facts, base, receiverBypassed, toasterRoute, worklet, faustDevice });
}

/**
 * One track's note route for a scheduler window: the cheap receiver, frozen,
 * yeast and drum facts read before any strip exists, then the single full route
 * decision resolved against the caller's strip after the yeast preparation.
 */
export function createMidiTrackPlayback(input: MidiTrackPlaybackInput): MidiTrackPlayback {
    const facts = readTrackPlaybackFacts(input);
    return {
        ...facts,
        resolveStoredControllerTarget(strip) {
            return resolveStoredControllerTarget({
                track: input.track,
                tracks: input.tracks,
                strip,
                hasYeastTransform: facts.hasYeastTransform,
            });
        },
        resolveRoute(strip) {
            return resolveRoute(input, facts, strip);
        },
    };
}
