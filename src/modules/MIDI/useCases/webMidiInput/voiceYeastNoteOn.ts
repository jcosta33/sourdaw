import { type Device } from '#/modules/Arrangement/stores';
import {
    isBypassedNoteReceiver,
    type readAudioEngine,
    resolveDrumKitBy,
    resolveDrumKitOutputGain,
    resolveLiveNoteControls,
    type resolveNoteReceivingInstrument,
} from '#/modules/AudioEngine/useCases';
import { resolveToasterPadIndex, TOASTER_NEUTRAL_MIDI_NOTE } from '#/utils/toasterNoteProjection';

import { type midiMessageHandlerDependencies } from './midiMessageHandlerDependencies';
import { resolveDeviceNode } from './resolveDeviceNode';
import { startsToasterPad } from './startsToasterPad';
import { velocityCalibration } from './velocityCalibration';

/**
 * Length for a Yeast-generated note that reports no lifetime of its own, on a
 * voice that is not released by its note-off event.
 */
const FALLBACK_GENERATED_NOTE_SECONDS = 0.5;

/** Releases one captured voice at a sample frame, or at once when none is given. */
type CapturedVoiceRelease = (sampleFrame?: number, releaseVelocity?: number) => void;

type YeastVoicingStrip = ReturnType<ReturnType<typeof readAudioEngine>['getTrackStrip']>;

type YeastDeviceNode = NonNullable<YeastVoicingStrip>['deviceNodes'][number];

/** The note surface Fermenter and Levain share: velocity in MIDI units, release by pitch and channel. */
type KeyboardVoice = Readonly<{
    noteOn: (note: number, velocity: number, sampleFrame?: number, channel?: number) => void;
    noteOff: (note: number, sampleFrame?: number, channel?: number) => void;
}>;

type YeastVoicingDependencies = Pick<
    typeof midiMessageHandlerDependencies,
    | 'getDrumKitByIndex'
    | 'getDrumKitDefByIndex'
    | 'getSynthParamsForTrack'
    | 'scheduleDrumKitNote'
    | 'scheduleKitNote'
    | 'scheduleNote'
> & {
    /** The event bus instance the handlers are injected with. */
    eventBus: Pick<InstanceType<(typeof midiMessageHandlerDependencies)['eventBus']>, 'emit'>;
};

type VoiceYeastNoteOnInput = Readonly<{
    note: number;
    velocity: number;
    channel: number;
    /** Source-owned voice identity, threaded to destinations that allocate voices by it. */
    voiceId?: number;
    sampleFrame: number;
    /** The held lifetime a generated note carries, when it carries one. */
    durationSamples: number | undefined;
    /** The instrument track's receiving instrument (`resolveLiveInputNoteReceiver`). */
    receiver: ReturnType<typeof resolveNoteReceivingInstrument<Device>>;
    instrumentTrackId: string;
    trackDevices: readonly Device[];
    /** The child pad a Toaster child's key plays, or null for the instrument track's own key. */
    toasterChildPad: number | null;
    strip: YeastVoicingStrip;
    /** Keys a Faust instrument's voice on and off at a time, as `startFaustNote` does. */
    engine: Pick<ReturnType<typeof readAudioEngine>, 'scheduleDeviceKeyOn' | 'scheduleDeviceKeyOff'>;
    context: BaseAudioContext;
    /** The strip input a kit or built-in synth voice connects to. */
    resolveDestination: () => AudioNode;
    deps: YeastVoicingDependencies;
    /** Starts a voice and keeps its release, so the note-off reaches the device that note-on reached. */
    capture: (start: () => void, release: CapturedVoiceRelease) => void;
}>;

function toasterPad(note: number, toasterChildPad: number | null): { pad: number; midiNote: number } | null {
    if (toasterChildPad !== null && toasterChildPad !== -1) {
        return toasterChildPad >= 0 && toasterChildPad < 16 ? { pad: toasterChildPad, midiNote: note } : null;
    }
    const pad = resolveToasterPadIndex(note);
    return pad === null ? null : { pad, midiNote: TOASTER_NEUTRAL_MIDI_NOTE };
}

/**
 * A generated voice starts ahead of the key that caused it, by the Yeast
 * worker's lookahead, while a key-up releases at its own frame. A note-off
 * framed before its note-on leaves the voice sounding on an instrument that
 * orders its events by frame, so a timed release never precedes the voice's
 * onset.
 */
function captureReleasingAfterOnset(input: VoiceYeastNoteOnInput): VoiceYeastNoteOnInput['capture'] {
    return (start, release) =>
        input.capture(start, (releaseFrame, releaseVelocity) => {
            if (releaseFrame === undefined) {
                release(undefined, releaseVelocity);
                return;
            }
            release(Math.max(releaseFrame, input.sampleFrame), releaseVelocity);
        });
}

function generatedNoteSeconds(input: VoiceYeastNoteOnInput): number {
    if (input.durationSamples === undefined) {
        return FALLBACK_GENERATED_NOTE_SECONDS;
    }
    return Math.max(0, input.durationSamples) / input.context.sampleRate;
}

function voiceGrandBoule(
    input: VoiceYeastNoteOnInput,
    device: Device,
    deviceNode: YeastDeviceNode | undefined,
    scaleVelocity: (velocity: number) => number
): void {
    const { note, velocity, channel, sampleFrame, capture } = input;
    const control = deviceNode?.grandBouleControls;
    let calibratedVelocity: number | null = null;
    if (control?.ready && deviceNode) {
        calibratedVelocity = velocityCalibration
            .read('voiceYeastNoteOn')
            .calibratedVelocity(deviceNode.deviceId, velocity);
    }
    const scaledVelocity = calibratedVelocity ?? scaleVelocity(velocity);
    if (control) {
        capture(
            () => control.noteOn(note, scaledVelocity, sampleFrame, channel),
            (releaseFrame, releaseVelocity) => {
                control.noteOff(note, releaseFrame, releaseVelocity, channel);
                void input.deps.eventBus.emit('midi.noteOff', {
                    deviceId: device.id,
                    midiNote: note,
                    releaseVelocity,
                });
            }
        );
    }
    void input.deps.eventBus.emit('midi.noteOn', { deviceId: device.id, midiNote: note, velocity: scaledVelocity });
}

function voiceCrumbs(
    input: VoiceYeastNoteOnInput,
    deviceNode: YeastDeviceNode | undefined,
    scaledVelocity: number
): void {
    const { note, channel, voiceId, sampleFrame, capture } = input;
    const control = deviceNode?.crumbsControls;
    if (control) {
        capture(
            () => control.noteOn(note, scaledVelocity, sampleFrame, { channel, voiceId }),
            (releaseFrame) => control.noteOff(note, releaseFrame, channel, voiceId)
        );
    }
}

function voiceWorkletSynth(input: VoiceYeastNoteOnInput, device: Device): void {
    const { note, velocity, channel, sampleFrame, capture } = input;
    const deviceNode = resolveDeviceNode(input.strip, { deviceId: device.id, type: device.type });
    const liveNoteControls = resolveLiveNoteControls(device.type);
    if (liveNoteControls === null) {
        return;
    }
    if (liveNoteControls.controlsKey === 'grandBouleControls') {
        voiceGrandBoule(input, device, deviceNode, liveNoteControls.scaleVelocity);
        return;
    }
    const scaledVelocity = liveNoteControls.scaleVelocity(velocity);
    if (liveNoteControls.controlsKey === 'crumbsControls') {
        voiceCrumbs(input, deviceNode, scaledVelocity);
        return;
    }
    const voice: KeyboardVoice | undefined = deviceNode?.[liveNoteControls.controlsKey];
    if (!voice) {
        return;
    }
    capture(
        () => voice.noteOn(note, scaledVelocity, sampleFrame, channel),
        (releaseFrame) => voice.noteOff(note, releaseFrame, channel)
    );
}

function voiceToaster(input: VoiceYeastNoteOnInput, device: Device): void {
    const control = resolveDeviceNode(input.strip, { deviceId: device.id, type: 'toaster' })?.toasterControls;
    const target = toasterPad(input.note, input.toasterChildPad);
    if (!control || !target || !startsToasterPad(device.id, target.pad)) {
        return;
    }
    input.capture(
        () =>
            control.noteOn(target.pad, input.velocity, target.midiNote, {
                sampleFrame: input.sampleFrame,
                channel: input.channel,
                voiceId: input.voiceId,
            }),
        (releaseFrame) => control.noteOff(target.pad, releaseFrame, input.channel, input.voiceId)
    );
}

function voiceDrumKit(input: VoiceYeastNoteOnInput): void {
    const { deps, context } = input;
    const time = input.sampleFrame / context.sampleRate;
    const kitGain = resolveDrumKitOutputGain(input.trackDevices);
    const kitDefinition = resolveDrumKitBy(input.trackDevices, deps.getDrumKitDefByIndex);
    if (kitDefinition) {
        deps.scheduleDrumKitNote(
            context,
            input.resolveDestination(),
            kitDefinition,
            input.note,
            time,
            input.velocity,
            1,
            kitGain
        );
        return;
    }
    const kit = resolveDrumKitBy(input.trackDevices, deps.getDrumKitByIndex);
    if (kit) {
        deps.scheduleKitNote(
            context,
            input.resolveDestination(),
            kit,
            input.note,
            time,
            generatedNoteSeconds(input),
            input.velocity,
            1,
            kitGain
        );
    }
}

function voiceFaust(input: VoiceYeastNoteOnInput, device: Device): void {
    const { instrumentTrackId, note, context, engine } = input;
    input.capture(
        () =>
            engine.scheduleDeviceKeyOn(
                instrumentTrackId,
                device.id,
                note,
                input.velocity,
                input.sampleFrame / context.sampleRate
            ),
        (releaseFrame) =>
            engine.scheduleDeviceKeyOff(
                instrumentTrackId,
                device.id,
                note,
                0,
                releaseFrame === undefined ? context.currentTime : releaseFrame / context.sampleRate
            )
    );
}

function voiceBuiltinSynth(input: VoiceYeastNoteOnInput): void {
    const { deps, context } = input;
    deps.scheduleNote(
        context,
        input.resolveDestination(),
        input.note,
        input.sampleFrame / context.sampleRate,
        generatedNoteSeconds(input),
        input.velocity,
        deps.getSynthParamsForTrack(input.instrumentTrackId)
    );
}

/**
 * Voice one note-on Yeast generated from live input on the instrument track's
 * receiving instrument, the one the key itself reaches without Yeast and the
 * one sequenced playback and the export voice. Each kind is delivered as the
 * live path delivers it; a voice whose note-off event releases it is captured
 * with that release, so the note-off reaches the device its note-on reached.
 * A bypassed receiver plays nothing, and a chain with no instrument plays the
 * built-in synth.
 */
export function voiceYeastNoteOn(voicing: VoiceYeastNoteOnInput): void {
    const input: VoiceYeastNoteOnInput = { ...voicing, capture: captureReleasingAfterOnset(voicing) };
    const { receiver } = input;
    if (isBypassedNoteReceiver(receiver)) {
        return;
    }
    switch (receiver?.kind) {
        case 'worklet-synth':
            voiceWorkletSynth(input, receiver.device);
            return;
        case 'toaster':
            voiceToaster(input, receiver.device);
            return;
        case 'drum':
            voiceDrumKit(input);
            return;
        case 'faust':
            voiceFaust(input, receiver.device);
            return;
        default:
            voiceBuiltinSynth(input);
    }
}
