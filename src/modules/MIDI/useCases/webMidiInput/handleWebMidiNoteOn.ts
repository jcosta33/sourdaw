import { inject } from '#/infra/di/inject';
import { logger } from '#/infra/logger/appLogger';
import { activeRecordingRef } from '#/modules/Arrangement/stores';
import {
    isBypassedNoteReceiver,
    readAudioEngine,
    resolveDrumKitBy,
    resolveDrumKitOutputGain,
    resolveLiveNoteControls,
    startFaustNote,
} from '#/modules/AudioEngine/useCases';

import { MPE_FIRST_MEMBER_CHANNEL } from '../../models/MidiControllerState';
import { createWebMidiNoteKey, type ActiveNoteData } from '../../models/WebMidiTypes';
import { type AdmittedChannelWheels } from '../../repositories/webMidi/captureAdmittedWheels';
import { getMpeEnabled } from '../../repositories/webMidi/getMpeEnabled';
import { getTargetTrackId } from '../../repositories/webMidi/getTargetTrackId';
import { allocateLiveVoiceId } from '../../repositories/webMidi/liveVoiceIdentity';
import { memberExpressionGeneration } from '../../repositories/webMidi/memberExpressionGeneration';
import { memberExpressionState } from '../../repositories/webMidi/memberExpressionState';
import { pendingMemberAdmission } from '../../repositories/webMidi/pendingMemberAdmission';
import { pendingYeastRelease } from '../../repositories/webMidi/pendingYeastRelease';
import { type RealtimeMidiEvent } from '../../repositories/webMidi/realtimeMidiProcessorState';
import { releaseCapturedYeastVoices } from '../../repositories/webMidi/releaseCapturedYeastVoices';
import { activeNotes, channelToNote } from '../../repositories/webMidi/state';

import { applyHeldNoteExpression } from './applyHeldNoteExpression';
import { handleWebMidiNoteOff } from './handleWebMidiNoteOff';
import { isRoutedLiveInputWithheld } from './isRoutedLiveInputWithheld';
import { midiMessageHandlerDependencies } from './midiMessageHandlerDependencies';
import { prepareMonitoredSynthVoice } from './prepareMonitoredSynthVoice';
import { recordHeldNoteExpression } from './recordHeldNoteExpression';
import { resolveAdmittedEventPosition } from './resolveAdmittedEventPosition';
import { resolveBendRangeSemitones } from './resolveBendRangeSemitones';
import { resolveDeviceNode } from './resolveDeviceNode';
import { resolveHostedLiveSink } from './resolveHostedLiveSink';
import { resolveInputDispatchFrame } from './resolveInputDispatchFrame';
import { resolveInputEventTime, type CapturedInputEventTime } from './resolveInputEventTime';
import { resolveLiveInputNoteReceiver } from './resolveLiveInputNoteReceiver';
import { resolveLiveNoteOnTarget } from './resolveLiveNoteOnTarget';
import { resolveLiveYeastOwner } from './resolveLiveYeastOwner';
import { resolveNativeNoteSink } from './resolveNativeNoteSink';
import { resolveOpeningNoteExpression } from './resolveOpeningNoteExpression';
import { retireDrainOfRemovedYeast } from './retireDrainOfRemovedYeast';
import { HOLD_UNTIL_NOTE_OFF_SECONDS, startMonitoredWebMidiSynthNote } from './startMonitoredWebMidiSynthNote';
import { startsToasterPad } from './startsToasterPad';
import { calibrateNativeLiveVelocity, velocityCalibration } from './velocityCalibration';
import { voiceYeastNoteOn } from './voiceYeastNoteOn';

let nextNoteInstanceSerial = 0;

export const handleWebMidiNoteOn = inject({
    ...midiMessageHandlerDependencies,
    handleWebMidiNoteOff,
})(
    ({ handleWebMidiNoteOff, ...deps }) =>
        async function handleWebMidiNoteOn(
            channel: number,
            note: number,
            velocity: number,
            timeStamp?: number | CapturedInputEventTime,
            admittedWheels?: AdmittedChannelWheels
        ): Promise<void> {
            if (velocity === 0) {
                await handleWebMidiNoteOff(channel, note, 0, timeStamp);
                return;
            }

            const generation = memberExpressionGeneration.current;
            const eventTime = resolveInputEventTime({ timeStamp });
            const admittedPosition = resolveAdmittedEventPosition({ timeStamp, eventTime });

            const noteKey = createWebMidiNoteKey(channel, note);
            const mpeEnabled = getMpeEnabled();
            const isMember = mpeEnabled && channel >= MPE_FIRST_MEMBER_CHANNEL;
            const memberExpression = isMember ? memberExpressionState.get(channel) : undefined;
            const initialPitchBend =
                memberExpression?.pitchBend !== undefined && memberExpression.pitchBend !== 0
                    ? memberExpression.pitchBend
                    : undefined;
            let initialBendRangeSemitones: number | undefined;
            if (initialPitchBend !== undefined) {
                initialBendRangeSemitones = resolveBendRangeSemitones({ channel, mpeEnabled });
            }
            const memberAdmission = isMember ? pendingMemberAdmission.begin(channel) : undefined;
            const channelNoteKey = isMember ? channelToNote.get(channel) : undefined;
            const noteToRelease =
                activeNotes.get(noteKey) ??
                (channelNoteKey === undefined ? undefined : activeNotes.get(channelNoteKey));
            let admittedChanges: ReturnType<typeof pendingMemberAdmission.take>;
            try {
                if (noteToRelease) {
                    await handleWebMidiNoteOff(noteToRelease.channel, noteToRelease.note, 0, timeStamp);
                } else if (channelNoteKey !== undefined) {
                    channelToNote.delete(channel);
                }
            } finally {
                admittedChanges = pendingMemberAdmission.take(memberAdmission);
            }
            if (generation !== memberExpressionGeneration.current) {
                return;
            }

            deps.stepRecordNoteOn(note, velocity);

            const targetTrackId = getTargetTrackId();
            if (!targetTrackId) {
                logger.warn('[MIDI] No target track set — select a MIDI track first');
                return;
            }

            const noteTarget = resolveLiveNoteOnTarget(deps.getTrackStoreState(), targetTrackId);
            if (!noteTarget) {
                return;
            }
            const { targetTrack, instrumentTrack, instrumentTrackId, toasterChildPad } = noteTarget;

            const transport = deps.getTransportStoreValue();
            let recordingClipId: string | undefined;
            if (transport?.isRecording) {
                recordingClipId = targetTrack?.clips.find(
                    (clip) => clip.type === 'midi' && activeRecordingRef.current.includes(clip.id)
                )?.id;
            }
            const engine = readAudioEngine();
            // When the key was struck, not when this handler got its turn on
            // the main thread (audit MD-1). Everything downstream — the voice
            // dispatch frame and the recorded note length — is measured from
            // this instant instead of the clock reading at handler-run time.
            const dispatchFrame = resolveInputDispatchFrame({ eventTime });
            const dispatchTime = dispatchFrame / engine.context.sampleRate;
            const noteInstanceId = `${targetTrackId}:${channel}:${note}:${Math.round(eventTime * engine.context.sampleRate)}:${++nextNoteInstanceSerial}`;
            const pitchBendRangeSemitones = initialBendRangeSemitones;

            const noteData: ActiveNoteData = {
                startTime: eventTime,
                startBeat: transport ? admittedPosition.beat : 0,
                recordingPassIndex: transport ? admittedPosition.passIndex : undefined,
                recordingAdmissionId:
                    typeof timeStamp === 'object' && timeStamp !== null ? timeStamp.recordingAdmissionId : undefined,
                recordingExcluded:
                    typeof timeStamp === 'object' && timeStamp !== null ? timeStamp.recordingExcluded : undefined,
                channel,
                note,
                velocity,
                trackId: targetTrackId,
                recordingClipId,
                instrumentTrackId,
                toasterChildPad,
                voiceId: allocateLiveVoiceId(),
                noteInstanceId,
                pressure: memberExpression?.pressure,
                slide: memberExpression?.slide,
                pitchBend: initialPitchBend,
                pitchBendRangeSemitones,
            };
            for (const change of admittedChanges) {
                recordHeldNoteExpression(noteData, change);
                noteData[change.dimension] = change.value;
                if (change.dimension === 'pitchBend') {
                    noteData.pitchBendRangeSemitones = change.bendRangeSemitones;
                }
            }
            activeNotes.set(noteKey, noteData);

            if (isMember) {
                channelToNote.set(channel, noteKey);
            }

            // The note remains registered so its recording and its future
            // note-off survive a withheld route; only voicing on the routed
            // destination is withheld while the source is muted or disabled,
            // or the destination itself is disabled.
            if (isRoutedLiveInputWithheld(deps.getTrackStoreState(), targetTrackId)) {
                return;
            }

            // A note starts under the bend and MPE expression in force at onset.
            // The engines reset a voice's expression at its note-on, so opening
            // expression is posted behind the note-on on the same frame, and
            // skipped only when all expression dimensions are absent.
            const openingDetuneCents = resolveOpeningNoteExpression({
                noteData,
                channel,
                mpeEnabled,
                admittedWheels,
            });

            const strip = engine.ensureTrackStrip(instrumentTrackId);

            const yeastOwner = resolveLiveYeastOwner(targetTrack, instrumentTrack);
            const yeastDevice = yeastOwner?.device;
            const yeastOwnerTrackId = yeastOwner?.track.id ?? targetTrackId;
            if (instrumentTrack && yeastDevice) {
                noteData.yeastDeviceId = yeastDevice.id;
                const sampleTime = dispatchFrame;
                let processedEvents;
                try {
                    processedEvents = await deps.processRealtimeMidiInput({
                        context: engine.context,
                        rackId: yeastDevice.id,
                        routeId: instrumentTrackId,
                        trackId: instrumentTrackId,
                        note,
                        velocity,
                        channel,
                        isNoteOn: true,
                        sampleTime,
                        sampleRate: engine.context.sampleRate,
                        noteInstanceId,
                        onDrainedEvents: (drainedEvents) => {
                            // A reset ended the input session that owns this
                            // note's voices; the pump retires with it (#4870).
                            if (generation !== memberExpressionGeneration.current) {
                                return false;
                            }
                            if (isRoutedLiveInputWithheld(deps.getTrackStoreState(), targetTrackId)) {
                                noteData.yeastSessionEnded = true;
                                return false;
                            }
                            // The Yeast left the chain: its rack is still
                            // generating, but the notes are no longer the
                            // musician's to hear (#5222).
                            if (
                                retireDrainOfRemovedYeast({
                                    noteData,
                                    yeastDeviceId: yeastDevice.id,
                                    chainDevices: deps
                                        .getTrackStoreState()
                                        ?.tracks.find((track) => track.id === yeastOwnerTrackId)?.devices,
                                    sampleFrame: Math.round(engine.context.currentTime * engine.context.sampleRate),
                                })
                            ) {
                                return false;
                            }
                            voiceYeastEvents(drainedEvents);
                            return undefined;
                        },
                    });
                } catch (error: unknown) {
                    // The note was registered before this awaited step; un-register it so a
                    // rejected note-on leaves no phantom active note behind.
                    // After a reset, the same key can belong to a new note.
                    if (activeNotes.get(noteKey) === noteData) {
                        activeNotes.delete(noteKey);
                        if (channelToNote.get(channel) === noteKey) {
                            channelToNote.delete(channel);
                        }
                    }
                    throw error;
                }
                // Reset released the registered note while the worker was
                // processing. Never voice its late result in the new session.
                if (generation !== memberExpressionGeneration.current || activeNotes.get(noteKey) !== noteData) {
                    if (activeNotes.get(noteKey) === noteData) {
                        activeNotes.delete(noteKey);
                        if (channelToNote.get(channel) === noteKey) {
                            channelToNote.delete(channel);
                        }
                    }
                    return;
                }
                if (isRoutedLiveInputWithheld(deps.getTrackStoreState(), targetTrackId)) {
                    noteData.yeastSessionEnded = true;
                    return;
                }
                const earliestDispatchFrame = Math.round(engine.context.currentTime * engine.context.sampleRate);
                const startCapturedVoice = (
                    pitch: number,
                    voiceChannel: number,
                    generatedId: string | undefined,
                    sampleFrame: number,
                    start: () => void,
                    release: (sampleFrame?: number, releaseVelocity?: number) => void
                ): void => {
                    pendingYeastRelease.retire(
                        `${instrumentTrackId}:${yeastDevice.id}`,
                        voiceChannel,
                        pitch,
                        sampleFrame
                    );
                    if (generatedId === undefined) {
                        noteData.yeastVoiceReleases?.get(pitch)?.(sampleFrame, 0);
                        start();
                        (noteData.yeastVoiceReleases ??= new Map()).set(pitch, release);
                    } else {
                        start();
                        // The voice registers in the shared route-keyed
                        // registry at start, not in this note's map (#4870):
                        // the drain that supersedes this session's pump must
                        // be able to release a voice this session started.
                        pendingYeastRelease.registerVoice(
                            `${instrumentTrackId}:${yeastDevice.id}`,
                            instrumentTrackId,
                            generatedId,
                            pitch,
                            voiceChannel,
                            release
                        );
                        // Recorded on the note as well, so its key-up can still
                        // release the voice when the chain no longer holds the
                        // Yeast that would send the note-off.
                        (noteData.yeastGeneratedVoices ??= []).push({
                            channel: voiceChannel,
                            noteInstanceId: generatedId,
                            pitch,
                        });
                    }
                };
                // Generated notes reach the receiving instrument the key itself
                // would reach without Yeast.
                const yeastReceiver = resolveLiveInputNoteReceiver(instrumentTrack.devices, toasterChildPad !== null);
                // One voicing path for the ingress batch and for every drained
                // idle-pump batch, so generated voices are owned identically
                // however they arrive (#4870).
                const voiceYeastEvents = (events: readonly RealtimeMidiEvent[]): void => {
                    for (const event of events) {
                        const eventSampleFrame = Math.max(earliestDispatchFrame, Math.round(event.timeSamples));
                        if (event.kind.type === 'noteOn') {
                            const eventNote = event.kind.note;
                            const eventChannel = event.kind.channel;
                            voiceYeastNoteOn({
                                note: eventNote,
                                velocity: event.kind.velocity,
                                channel: eventChannel,
                                sampleFrame: eventSampleFrame,
                                // A generated note carries its own held lifetime;
                                // only a source event without one falls back to a
                                // fixed length (#4870).
                                durationSamples: event.durationSamples,
                                receiver: yeastReceiver,
                                instrumentTrackId,
                                trackDevices: instrumentTrack.devices,
                                toasterChildPad,
                                voiceId: noteData.voiceId,
                                strip,
                                engine,
                                context: engine.context,
                                resolveDestination: () => strip.gainNode,
                                deps,
                                capture: (start, release) =>
                                    startCapturedVoice(
                                        eventNote,
                                        eventChannel,
                                        event.noteInstanceId,
                                        eventSampleFrame,
                                        start,
                                        release
                                    ),
                            });
                        } else if (event.kind.type === 'noteOff') {
                            const eventNote = event.kind.note;
                            if (
                                pendingYeastRelease.releaseEvent({
                                    routeId: `${instrumentTrackId}:${yeastDevice.id}`,
                                    trackId: event.trackId,
                                    noteInstanceId: event.noteInstanceId,
                                    channel: event.kind.channel,
                                    pitch: eventNote,
                                    sampleFrame: eventSampleFrame,
                                })
                            ) {
                                continue;
                            }
                            if (event.trackId !== undefined && event.trackId !== instrumentTrackId) {
                                continue;
                            }
                            if (event.noteInstanceId !== undefined) {
                                // Instance-keyed voices release through the
                                // shared registry's releaseEvent above, from
                                // any session's drain (#4870). A note-off
                                // that did not resolve there is a repeat and
                                // must not fall through to the source-pitch
                                // release below.
                                continue;
                            }
                            if (event.kind.channel !== channel) {
                                continue;
                            }
                            noteData.yeastVoiceReleases?.get(eventNote)?.(eventSampleFrame);
                            noteData.yeastVoiceReleases?.delete(eventNote);
                        }
                    }
                };
                voiceYeastEvents(processedEvents);
                return;
            }

            // The native body precedes every built-in branch below: a device the
            // engine is carrying is silent on Web Audio, so a carried device must
            // never fall into a built-in branch that would voice it there instead.
            const rawNativeSink = instrumentTrack ? resolveNativeNoteSink(instrumentTrack, deps) : null;
            let nativeSink = rawNativeSink;
            if (rawNativeSink?.externalInstanceId !== undefined) {
                nativeSink = resolveHostedLiveSink(instrumentTrack, deps, targetTrack);
            }
            if (nativeSink) {
                let nativeVelocity = velocity;
                if (nativeSink.type === 'grand-boule' && nativeSink.externalInstanceId === undefined) {
                    nativeVelocity = calibrateNativeLiveVelocity(nativeSink.id, velocity);
                }

                noteData.nativeDeviceId = nativeSink.id;
                const usesVoiceIdentity = nativeSink.type === 'builtin-crumbs' || nativeSink.type === 'toaster';
                if (usesVoiceIdentity) {
                    noteData.nativeVoiceId = noteData.voiceId;
                }
                let nativeNote: Parameters<typeof deps.sendNativeLiveMidiNote>[0] = {
                    trackId: instrumentTrackId,
                    deviceId: nativeSink.id,
                    note,
                    velocity: nativeVelocity,
                    channel,
                    isNoteOn: true,
                };
                if (noteData.nativeVoiceId !== undefined) {
                    nativeNote = { ...nativeNote, voiceId: noteData.nativeVoiceId };
                }
                void deps.sendNativeLiveMidiNote(nativeNote);
                return;
            }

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
);
