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
    readSoloWithheldPadIndexes,
    resolveDrumKitVoice,
    resolveLiveNoteControls,
} from '#/modules/AudioEngine/useCases';
import { type automationStore } from '#/modules/Automation/stores';
import { getAutomationValueAtBeat, isRecordingAutomation } from '#/modules/Automation/useCases';
import { getToasterSwingOffsetBeats } from '#/utils/toasterSwingProjection';

import { findWithheldNoteVoicingDevice } from './findWithheldNoteVoicingDevice';
import { frozenBufferIdOf } from './frozenBufferIdOf';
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
    ready: boolean;
    noteOn: (pad: number, velocity: number, pitchNote: number, sampleFrame?: number) => void;
};

export type ToasterRoute = {
    controls: ToasterControls;
    pad: number;
    getSwingOffsetBeats: (noteStartBeat: number) => number;
    withheldPadIndexes: ReadonlySet<number>;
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
    | (MidiNoteRouteBase & {
          family: 'faust';
          faustDevice: SchedulerTrackDevice;
          faustVoicesNote: boolean;
          synthParams: SynthParams | null;
      })
    | (MidiNoteRouteBase & { family: 'withheld'; synthParams: null })
    | (MidiNoteRouteBase & { family: 'builtin'; synthParams: SynthParams });

export type MidiTrackPlaybackFacts = {
    playbackReceiverId: string | undefined;
    instrumentTrackId: string;
    frozenBufferId: string | undefined;
    hasYeastTransform: boolean;
    yeastDevice: SchedulerTrackDevice | undefined;
    drumKitDef: DrumKitDef | null;
    drumKit: FactoryDrumKit | null;
    drumKitGain: number;
    withheldNoteVoicingDevice: { type: string } | undefined;
};

export type MidiTrackPlaybackInput = {
    track: SchedulerTrack;
    instrumentTrack: SchedulerTrack;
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

function readTrackPlaybackFacts(input: MidiTrackPlaybackInput): MidiTrackPlaybackFacts {
    const { track, instrumentTrack, tracks, voice } = input;
    const routed = instrumentTrack.id !== track.id;
    const yeastDevice = findMidiTransformDevice(track.devices) ?? findMidiTransformDevice(instrumentTrack.devices);
    const receivesOnDrumKit = findReceiverOfKind(instrumentTrack.devices, 'drum') !== undefined;
    const drumKitVoice = resolveDrumKitVoice({
        devices: instrumentTrack.devices,
        receivesOnDrumKit,
        getDrumKitDefByIndex: voice.getDrumKitDefByIndex,
        resolveFactoryKit: resolveDrumKit,
    });
    return {
        playbackReceiverId: resolvePlaybackReceiverId(instrumentTrack.devices),
        instrumentTrackId: instrumentTrack.id,
        frozenBufferId: routed ? undefined : frozenBufferIdOf(track),
        hasYeastTransform: yeastDevice !== undefined,
        yeastDevice,
        drumKitDef: drumKitVoice.kitDef,
        drumKit: drumKitVoice.drumKit,
        drumKitGain: drumKitVoice.gain,
        withheldNoteVoicingDevice: findWithheldNoteVoicingDevice(instrumentTrack, tracks),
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
    instrumentTrack,
    tracks,
    strip,
    hasYeastTransform,
}: {
    instrumentTrack: SchedulerTrack;
    tracks: readonly SchedulerTrack[];
    strip: SchedulerTrackStrip;
    hasYeastTransform: boolean;
}): StoredControllerTarget | null {
    if (hasYeastTransform) {
        return null;
    }
    if (resolveToasterTarget(instrumentTrack, tracks, strip)) {
        return null;
    }
    const device = findReceiverOfKind(instrumentTrack.devices, 'worklet-synth');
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
        withheldPadIndexes: readSoloWithheldPadIndexes(target.device.id),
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

/** The Faust receiver when it can sound a note through its loaded node, else null. */
function resolveFaustVoicingDevice(
    faustDevice: SchedulerTrackDevice | null,
    deviceNodes: SchedulerTrackStrip['deviceNodes']
): SchedulerTrackDevice | null {
    if (!faustDevice) {
        return null;
    }
    const faustNode = deviceNodes.find((data) => data.deviceId === faustDevice.id);
    if (!isDeviceReleaseAdmitted(faustDevice.type)) {
        return null;
    }
    if (!faustNode) {
        return null;
    }
    const controller = faustNode.controller;
    if (!controller) {
        return null;
    }
    if (controller.ready !== true || typeof controller.keyOn !== 'function') {
        return null;
    }
    return faustDevice;
}

/** A bypassed receiver or a loading worklet synth takes no note from this window. */
function receiverCannotVoiceNote(
    receiverBypassed: boolean,
    workletSynthControls: { ready: boolean } | null,
    workletSynthEntry: WorkletSynthEntry | null
): boolean {
    const workletSynthNotReady =
        workletSynthControls !== null && workletSynthEntry !== null && !workletSynthControls.ready;
    return receiverBypassed || workletSynthNotReady;
}

/** The built-in synth voices a note without a Faust receiver and without a withheld voicing device. */
function shouldUseBuiltinSynthFallback(
    faustDevice: SchedulerTrackDevice | null,
    withheldNoteVoicingDevice: MidiTrackPlaybackFacts['withheldNoteVoicingDevice']
): boolean {
    return !faustDevice && !withheldNoteVoicingDevice;
}

function toWorkletRoute(worklet: WorkletLookup | null): WorkletSynthRoute | null {
    if (!worklet || !worklet.entry || !worklet.node || !worklet.controls) {
        return null;
    }
    return { device: worklet.device, entry: worklet.entry, node: worklet.node, controls: worklet.controls };
}

function readSynthParams(facts: MidiTrackPlaybackFacts): SynthParams | null {
    if (facts.drumKit || facts.drumKitDef || facts.withheldNoteVoicingDevice) {
        return null;
    }
    return getSynthParamsForTrack(facts.instrumentTrackId);
}

function selectRouteFamily({
    input,
    facts,
    base,
    receiverCannotVoice,
    toasterRoute,
    worklet,
    faustDevice,
    faustVoicesNote,
}: {
    input: MidiTrackPlaybackInput;
    facts: MidiTrackPlaybackFacts;
    base: MidiNoteRouteBase;
    receiverCannotVoice: boolean;
    toasterRoute: ToasterRoute | null;
    worklet: WorkletLookup | null;
    faustDevice: SchedulerTrackDevice | null;
    faustVoicesNote: boolean;
}): MidiNoteRoute {
    if (receiverCannotVoice) {
        return { ...base, family: 'silent', synthParams: readSynthParams(facts) };
    }
    if (toasterRoute) {
        return { ...base, family: 'toaster', toaster: toasterRoute, synthParams: readSynthParams(facts) };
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
            synthParams: readSynthParams(facts),
        };
    }
    if (faustDevice) {
        return {
            ...base,
            family: 'faust',
            faustDevice,
            faustVoicesNote,
            synthParams: readSynthParams(facts),
        };
    }
    if (shouldUseBuiltinSynthFallback(faustDevice, facts.withheldNoteVoicingDevice)) {
        return { ...base, family: 'builtin', synthParams: getSynthParamsForTrack(input.instrumentTrack.id) };
    }
    return { ...base, family: 'withheld', synthParams: null };
}

function resolveRoute(
    input: MidiTrackPlaybackInput,
    facts: MidiTrackPlaybackFacts,
    strip: SchedulerTrackStrip
): MidiNoteRoute {
    const storedControllerTarget = resolveStoredControllerTarget({
        instrumentTrack: input.instrumentTrack,
        tracks: input.tracks,
        strip,
        hasYeastTransform: facts.hasYeastTransform,
    });
    const toasterTarget = resolveToasterTarget(input.instrumentTrack, input.tracks, strip);
    const toasterRoute = buildToasterRoute(input, toasterTarget);
    const receiverBypassed = isReceiverBypassedForTrack(input.instrumentTrack, toasterTarget);
    const worklet = readWorkletLookup(input.instrumentTrack, strip, toasterRoute);
    const faustDevice = resolveFaustDevice(input.instrumentTrack, toasterRoute, facts, worklet);
    const receiverCannotVoice = receiverCannotVoiceNote(
        receiverBypassed,
        worklet?.controls ?? null,
        worklet?.entry ?? null
    );
    const faustVoicesNote = resolveFaustVoicingDevice(faustDevice, strip.deviceNodes) !== null;
    const base: MidiNoteRouteBase = {
        playbackReceiverId: facts.playbackReceiverId,
        drumKitGain: facts.drumKitGain,
        storedControllerTarget,
        channelBendEligible: !receiverCannotVoice && readChannelBendEligible(worklet, facts.hasYeastTransform),
        admissionSwingOffsetBeats: toasterRoute?.getSwingOffsetBeats,
        chordTranspositionAllowed: !facts.drumKitDef && !facts.drumKit && !toasterRoute,
    };
    return selectRouteFamily({
        input,
        facts,
        base,
        receiverCannotVoice,
        toasterRoute,
        worklet,
        faustDevice,
        faustVoicesNote,
    });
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
                instrumentTrack: input.instrumentTrack,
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
