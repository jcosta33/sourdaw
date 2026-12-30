import { type Track } from '#/modules/Arrangement/stores';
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
    | 'scheduleNote'
> & {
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

export function voiceLiveNoteOn(input: LiveNoteOnInput): void {
    const {
        noteData,
        instrumentTrack,
        instrumentTrackId,
        toasterChildPad,
        channel,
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

    // The key reaches the track's receiving instrument, the one sequenced
    // playback and the export voice; each branch below only delivers to it.
    const receiver = resolveLiveInputNoteReceiver(instrumentTrack?.devices ?? [], toasterChildPad !== null);
    const receivingDevice = receiver?.device;

    if (isBypassedNoteReceiver(receiver)) {
        return;
    }

    // A voice a removed Yeast left sounding at this pitch and channel is
    // addressed by pitch, as this key's voice is: the key takes the pitch
    // over, so the removed rack's last key-up cannot end the key's voice.
    releaseCapturedYeastVoices(instrumentTrackId, channel, note, dispatchFrame);

    // Each branch below addresses the receiver's node, or the first node of
    // its kind when the receiver's own is not built, and records the node it
    // played: the key-up and panic release by that id alone.
    const liveNoteControls = receivingDevice ? resolveLiveNoteControls(receivingDevice.type) : null;
    if (receivingDevice && liveNoteControls?.controlsKey === 'fermenterControls') {
        const fermenterDevice = receivingDevice;
        const deviceNode = resolveDeviceNode(strip, {
            deviceId: fermenterDevice.id,
            type: fermenterDevice.type,
        });
        if (deviceNode?.fermenterControls?.ready) {
            deviceNode.fermenterControls.noteOn(
                note,
                liveNoteControls.scaleVelocity(velocity),
                dispatchFrame,
                channel
            );
            applyHeldNoteExpression(noteData, dispatchFrame);
            noteData.fermenterDeviceId = deviceNode.deviceId;
        }
        return;
    }

    if (receiver?.kind === 'toaster') {
        const toasterDevice = receiver.device;
        const deviceNode = resolveDeviceNode(strip, { deviceId: toasterDevice.id, type: 'toaster' });
        if (deviceNode?.toasterControls) {
            let pad = toasterChildPad;
            let pitchNote = note;

            if (pad === null || pad === -1) {
                pad = note - 36;
                if (pad >= 24 && pad <= 39) {
                    pad = pad - 24;
                }
                pitchNote = 60;
            }
            if (startsToasterPad(deviceNode.deviceId, pad)) {
                deviceNode.toasterControls.noteOn(pad, velocity, pitchNote, {
                    sampleFrame: dispatchFrame,
                    channel,
                    voiceId: noteData.voiceId,
                });
                noteData.toasterRoute = { deviceId: deviceNode.deviceId, pad };
            }
        }
        return;
    }

    if (receivingDevice && liveNoteControls?.controlsKey === 'grandBouleControls') {
        const grandBouleDevice = receivingDevice;
        const deviceNode = resolveDeviceNode(strip, {
            deviceId: grandBouleDevice.id,
            type: grandBouleDevice.type,
        });
        if (deviceNode?.grandBouleControls?.ready) {
            const playedDeviceId = deviceNode.deviceId;
            const finalVelocity =
                velocityCalibration.read('handleWebMidiNoteOn').calibratedVelocity(playedDeviceId, velocity) ??
                liveNoteControls.scaleVelocity(velocity);
            deviceNode.grandBouleControls.noteOn(note, finalVelocity, dispatchFrame, channel);
            applyHeldNoteExpression(noteData, dispatchFrame);
            noteData.grandBouleDeviceId = playedDeviceId;
            void deps.eventBus.emit('midi.noteOn', {
                deviceId: playedDeviceId,
                midiNote: note,
                velocity: finalVelocity,
            });
        }
        return;
    }

    if (receivingDevice && liveNoteControls?.controlsKey === 'levainControls') {
        const levainDevice = receivingDevice;
        const deviceNode = resolveDeviceNode(strip, { deviceId: levainDevice.id, type: levainDevice.type });
        if (deviceNode?.levainControls?.ready) {
            deviceNode.levainControls.noteOn(
                note,
                liveNoteControls.scaleVelocity(velocity),
                dispatchFrame,
                channel
            );
            applyHeldNoteExpression(noteData, dispatchFrame);
            noteData.levainDeviceId = deviceNode.deviceId;
        }
        return;
    }

    if (receivingDevice && liveNoteControls?.controlsKey === 'crumbsControls') {
        const crumbsDevice = receivingDevice;
        const deviceNode = resolveDeviceNode(strip, { deviceId: crumbsDevice.id, type: crumbsDevice.type });
        if (deviceNode?.crumbsControls?.ready) {
            deviceNode.crumbsControls.noteOn(note, liveNoteControls.scaleVelocity(velocity), dispatchFrame, {
                channel,
                voiceId: noteData.voiceId,
            });
            noteData.crumbsDeviceId = deviceNode.deviceId;
        }
        return;
    }

    let oscillator: (OscillatorNode & { _env?: GainNode }) | null = null;
    if (receiver?.kind === 'drum') {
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
        } else {
            const kit = resolveDrumKitBy(trackDevices, deps.getDrumKitByIndex);
            if (kit) {
                oscillator = deps.scheduleKitNote(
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
            }
        }

        if (oscillator) {
            noteData.osc = oscillator;
        }
        return;
    }

    // A Faust pro-synth instrument (electric piano, FM synth, supersaw, …) voices
    // its notes through the same live control path the piano-roll audition
    // uses: `startFaustNote` writes freq/gain/gate on the device and hands
    // back the release that gates it off. Without this branch the note fell
    // through to the default-parameter builtin synth below, so monitoring
    // played a different instrument from playback and the offline render
    // (issue #3726).
    if (receiver?.kind === 'faust') {
        const faustDevice = receiver.device;
        noteData.faustRelease = startFaustNote(instrumentTrackId, faustDevice.id, note, velocity, dispatchTime);
        return;
    }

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
    oscillator = deps.scheduleNote(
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
