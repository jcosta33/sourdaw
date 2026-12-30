import { type Device, type Track } from '#/modules/Arrangement/stores';
import {
    isBypassedNoteReceiver,
    type readAudioEngine,
    resolveDrumKitBy,
    resolveDrumKitOutputGain,
    resolveLiveNoteControls,
    startFaustNote,
} from '#/modules/AudioEngine/useCases';

import { type ActiveNoteData } from '../../models/WebMidiTypes';
import { releaseCapturedYeastVoices } from '../../repositories/webMidi/releaseCapturedYeastVoices';

import { applyHeldNoteExpression } from './applyHeldNoteExpression';
import { type midiMessageHandlerDependencies } from './midiMessageHandlerDependencies';
import { prepareMonitoredSynthVoice } from './prepareMonitoredSynthVoice';
import { resolveDeviceNode } from './resolveDeviceNode';
import { resolveLiveInputNoteReceiver } from './resolveLiveInputNoteReceiver';
import { HOLD_UNTIL_NOTE_OFF_SECONDS, startMonitoredWebMidiSynthNote } from './startMonitoredWebMidiSynthNote';
import { startsToasterPad } from './startsToasterPad';
import { velocityCalibration } from './velocityCalibration';

type LiveNoteOnDependencies = Pick<
    typeof midiMessageHandlerDependencies,
    | 'getCompensationDelay'
    | 'getDrumKitByIndex'
    | 'getDrumKitDefByIndex'
    | 'getSynthParamsForTrack'
    | 'scheduleDrumKitNote'
    | 'scheduleKitNote'
> & {
    scheduleNote: (
        ...args: Parameters<typeof midiMessageHandlerDependencies.scheduleNote>
    ) => ReturnType<typeof midiMessageHandlerDependencies.scheduleNote> | null;
    eventBus: Pick<InstanceType<(typeof midiMessageHandlerDependencies)['eventBus']>, 'emit'>;
};

type LiveNoteOnInput = {
    noteData: ActiveNoteData;
    instrumentTrack: Track | undefined;
    instrumentTrackId: string;
    toasterChildPad: number | null;
    channel: number;
    note: number;
    velocity: number;
    dispatchFrame: number;
    openingDetuneCents: number | undefined;
    transport: ReturnType<typeof midiMessageHandlerDependencies.getTransportStoreValue>;
    engine: ReturnType<typeof readAudioEngine>;
    strip: ReturnType<ReturnType<typeof readAudioEngine>['ensureTrackStrip']>;
    deps: LiveNoteOnDependencies;
};

type LiveNoteReceiver = ReturnType<typeof resolveLiveInputNoteReceiver<Device>>;

export function voiceLiveNoteOn(input: LiveNoteOnInput): void {
    // The key reaches the track's receiving instrument, the one sequenced
    // playback and the export voice; each branch below only delivers to it.
    const receiver = resolveLiveInputNoteReceiver(input.instrumentTrack?.devices ?? [], input.toasterChildPad !== null);

    if (isBypassedNoteReceiver(receiver)) {
        return;
    }

    // A voice a removed Yeast left sounding at this pitch and channel is
    // addressed by pitch, as this key's voice is: the key takes the pitch
    // over, so the removed rack's last key-up cannot end the key's voice.
    releaseCapturedYeastVoices(input.instrumentTrackId, input.channel, input.note, input.dispatchFrame);

    // Each branch below addresses the receiver's node, or the first node of
    // its kind when the receiver's own is not built, and records the node it
    // played: the key-up and panic release by that id alone.
    if (voiceWorkletReceiver(input, receiver)) {
        return;
    }
    if (voiceOtherReceiver(input, receiver)) {
        return;
    }
    voiceBuiltinSynthKey(input, receiver);
}

function voiceWorkletReceiver(input: LiveNoteOnInput, receiver: LiveNoteReceiver): boolean {
    const device = receiver?.device;
    if (device === undefined) {
        return false;
    }
    const liveNoteControls = resolveLiveNoteControls(device.type);
    if (liveNoteControls === null) {
        return false;
    }
    if (liveNoteControls.controlsKey === 'fermenterControls') {
        voiceFermenterKey(input, device, liveNoteControls.scaleVelocity);
        return true;
    }
    if (liveNoteControls.controlsKey === 'grandBouleControls') {
        voiceGrandBouleKey(input, device, liveNoteControls.scaleVelocity);
        return true;
    }
    if (liveNoteControls.controlsKey === 'levainControls') {
        voiceLevainKey(input, device, liveNoteControls.scaleVelocity);
        return true;
    }
    if (liveNoteControls.controlsKey === 'crumbsControls') {
        voiceCrumbsKey(input, device, liveNoteControls.scaleVelocity);
        return true;
    }
    return false;
}

function voiceOtherReceiver(input: LiveNoteOnInput, receiver: LiveNoteReceiver): boolean {
    if (receiver === null) {
        return false;
    }
    if (receiver.kind === 'toaster') {
        voiceToasterKey(input, receiver.device);
        return true;
    }
    if (receiver.kind === 'drum') {
        voiceDrumKey(input);
        return true;
    }
    if (receiver.kind === 'faust') {
        voiceFaustKey(input, receiver.device);
        return true;
    }
    return false;
}

function voiceFermenterKey(
    input: LiveNoteOnInput,
    device: Device,
    scaleVelocity: (velocity: number) => number
): void {
    const { noteData, velocity, dispatchFrame, channel, strip } = input;
    const deviceNode = resolveDeviceNode(strip, {
        deviceId: device.id,
        type: device.type,
    });
    if (deviceNode?.fermenterControls?.ready) {
        deviceNode.fermenterControls.noteOn(note, scaleVelocity(velocity), dispatchFrame, channel);
        applyHeldNoteExpression(noteData, dispatchFrame);
        noteData.fermenterDeviceId = deviceNode.deviceId;
    }
}

function voiceGrandBouleKey(
    input: LiveNoteOnInput,
    device: Device,
    scaleVelocity: (velocity: number) => number
): void {
    const { noteData, velocity, dispatchFrame, channel, strip, deps } = input;
    const deviceNode = resolveDeviceNode(strip, {
        deviceId: device.id,
        type: device.type,
    });
    if (deviceNode?.grandBouleControls?.ready) {
        const playedDeviceId = deviceNode.deviceId;
        const finalVelocity =
            velocityCalibration.read('handleWebMidiNoteOn').calibratedVelocity(playedDeviceId, velocity) ??
            scaleVelocity(velocity);
        deviceNode.grandBouleControls.noteOn(note, finalVelocity, dispatchFrame, channel);
        applyHeldNoteExpression(noteData, dispatchFrame);
        noteData.grandBouleDeviceId = playedDeviceId;
        void deps.eventBus.emit('midi.noteOn', {
            deviceId: playedDeviceId,
            midiNote: note,
            velocity: finalVelocity,
        });
    }
}

function voiceLevainKey(
    input: LiveNoteOnInput,
    device: Device,
    scaleVelocity: (velocity: number) => number
): void {
    const { noteData, velocity, dispatchFrame, channel, strip } = input;
    const deviceNode = resolveDeviceNode(strip, { deviceId: device.id, type: device.type });
    if (deviceNode?.levainControls?.ready) {
        deviceNode.levainControls.noteOn(note, scaleVelocity(velocity), dispatchFrame, channel);
        applyHeldNoteExpression(noteData, dispatchFrame);
        noteData.levainDeviceId = deviceNode.deviceId;
    }
}

function voiceCrumbsKey(
    input: LiveNoteOnInput,
    device: Device,
    scaleVelocity: (velocity: number) => number
): void {
    const { noteData, velocity, dispatchFrame, channel, strip } = input;
    const deviceNode = resolveDeviceNode(strip, { deviceId: device.id, type: device.type });
    if (deviceNode?.crumbsControls?.ready) {
        deviceNode.crumbsControls.noteOn(note, scaleVelocity(velocity), dispatchFrame, {
            channel,
            voiceId: noteData.voiceId,
        });
        noteData.crumbsDeviceId = deviceNode.deviceId;
    }
}

function voiceToasterKey(input: LiveNoteOnInput, device: Device): void {
    const { noteData, toasterChildPad, note, velocity, dispatchFrame, channel, strip } = input;
    const deviceNode = resolveDeviceNode(strip, { deviceId: device.id, type: 'toaster' });
    if (!deviceNode?.toasterControls) {
        return;
    }
    let pad = toasterChildPad;
    let pitchNote = note;

    if (pad === null || pad === -1) {
        pad = note - 36;
        if (pad >= 24 && pad <= 39) {
            pad = pad - 24;
        }
        pitchNote = 60;
    }
    if (!startsToasterPad(deviceNode.deviceId, pad)) {
        return;
    }
    deviceNode.toasterControls.noteOn(pad, velocity, pitchNote, {
        sampleFrame: dispatchFrame,
        channel,
        voiceId: noteData.voiceId,
    });
    noteData.toasterRoute = { deviceId: deviceNode.deviceId, pad };
}

function voiceDrumKey(input: LiveNoteOnInput): void {
    const { noteData, instrumentTrack, engine, strip, note, velocity, dispatchFrame, deps } = input;
    const dispatchTime = dispatchFrame / engine.context.sampleRate;
    // The same drum device and kit index sequenced playback, audition and
    // export resolve; only the kit lookups differ.
    const trackDevices = instrumentTrack?.devices ?? [];
    const kitGain = resolveDrumKitOutputGain(trackDevices);
    const kitDefinition = resolveDrumKitBy(trackDevices, deps.getDrumKitDefByIndex);
    if (kitDefinition) {
        deps.scheduleDrumKitNote(
            engine.context,
            strip.gainNode,
            kitDefinition,
            note,
            dispatchTime,
            velocity,
            1,
            kitGain
        );
        return;
    }
    const kit = resolveDrumKitBy(trackDevices, deps.getDrumKitByIndex);
    if (!kit) {
        return;
    }
    const oscillator = deps.scheduleKitNote(
        engine.context,
        strip.gainNode,
        kit,
        note,
        dispatchTime,
        60,
        velocity,
        1,
        kitGain
    );
    if (oscillator) {
        noteData.osc = oscillator;
    }
}

function voiceFaustKey(input: LiveNoteOnInput, device: Device): void {
    const { noteData, instrumentTrackId, note, velocity, dispatchFrame, engine } = input;
    const dispatchTime = dispatchFrame / engine.context.sampleRate;
    // A Faust pro-synth instrument (electric piano, FM synth, supersaw, …) voices
    // its notes through the same live control path the piano-roll audition
    // uses: `startFaustNote` writes freq/gain/gate on the device and hands
    // back the release that gates it off. Without this branch the note fell
    // through to the default-parameter builtin synth below, so monitoring
    // played a different instrument from playback and the offline render
    // (issue #3726).
    noteData.faustRelease = startFaustNote(instrumentTrackId, device.id, note, velocity, dispatchTime);
}

function voiceBuiltinSynthKey(input: LiveNoteOnInput, receiver: LiveNoteReceiver): void {
    const {
        noteData,
        instrumentTrackId,
        note,
        velocity,
        dispatchFrame,
        openingDetuneCents,
        transport,
        engine,
        strip,
        deps,
    } = input;
    const dispatchTime = dispatchFrame / engine.context.sampleRate;
    // The built-in synth, set from the track's synth device when it is the
    // receiver and from its defaults when the chain holds no instrument
    // live input can voice.
    const storedParams = deps.getSynthParamsForTrack(instrumentTrackId);
    if (transport?.isPlaying && receiver?.kind === 'builtin-synth') {
        const startMonitored = prepareMonitoredSynthVoice(instrumentTrackId, receiver.device.id);
        if (startMonitored) {
            const started = startMonitoredWebMidiSynthNote({
                startMonitored,
                context: engine.context,
                destination: strip.gainNode,
                dispatchFrame,
                compensationDelay: deps.getCompensationDelay(instrumentTrackId),
                velocity,
                params: storedParams,
                openingDetuneCents,
                noteData,
            });
            if (started) {
                return;
            }
        }
    }
    const oscillator = deps.scheduleNote(
        engine.context,
        strip.gainNode,
        note,
        dispatchTime,
        HOLD_UNTIL_NOTE_OFF_SECONDS,
        velocity,
        storedParams
    );

    if (oscillator) {
        noteData.osc = oscillator;
        if (openingDetuneCents !== undefined) {
            oscillator.detune.setValueAtTime(storedParams.detune + openingDetuneCents, dispatchTime);
        }
    }
}
