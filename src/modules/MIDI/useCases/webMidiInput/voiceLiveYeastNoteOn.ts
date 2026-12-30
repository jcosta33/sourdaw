import { type Device, type Track } from '#/modules/Arrangement/stores';
import { type readAudioEngine } from '#/modules/AudioEngine/useCases';

import { createWebMidiNoteKey, type ActiveNoteData } from '../../models/WebMidiTypes';
import { memberExpressionGeneration } from '../../repositories/webMidi/memberExpressionGeneration';
import { pendingYeastRelease } from '../../repositories/webMidi/pendingYeastRelease';
import { type RealtimeMidiEvent } from '../../repositories/webMidi/realtimeMidiProcessorState';
import { activeNotes, channelToNote } from '../../repositories/webMidi/state';

import { isRoutedLiveInputWithheld } from './isRoutedLiveInputWithheld';
import { type midiMessageHandlerDependencies } from './midiMessageHandlerDependencies';
import { resolveLiveInputNoteReceiver } from './resolveLiveInputNoteReceiver';
import { retireDrainOfRemovedYeast } from './retireDrainOfRemovedYeast';
import { voiceYeastNoteOn } from './voiceYeastNoteOn';

type LiveYeastNoteOnDependencies = Pick<
    typeof midiMessageHandlerDependencies,
    | 'processRealtimeMidiInput'
    | 'getTrackStoreState'
    | 'getDrumKitByIndex'
    | 'getDrumKitDefByIndex'
    | 'getSynthParamsForTrack'
    | 'scheduleDrumKitNote'
    | 'scheduleKitNote'
    | 'scheduleNote'
> & {
    eventBus: Pick<InstanceType<(typeof midiMessageHandlerDependencies)['eventBus']>, 'emit'>;
};

type LiveYeastNoteOnInput = {
    noteData: ActiveNoteData;
    targetTrack: Track | undefined;
    instrumentTrack: Track;
    instrumentTrackId: string;
    toasterChildPad: number | null;
    yeastDevice: Device;
    yeastOwnerTrackId: string;
    targetTrackId: string;
    generation: number;
    channel: number;
    note: number;
    velocity: number;
    dispatchFrame: number;
    engine: ReturnType<typeof readAudioEngine>;
    strip: ReturnType<ReturnType<typeof readAudioEngine>['ensureTrackStrip']>;
    deps: LiveYeastNoteOnDependencies;
};

export async function voiceLiveYeastNoteOn(input: LiveYeastNoteOnInput): Promise<void> {
    const {
        noteData,
        instrumentTrack,
        instrumentTrackId,
        toasterChildPad,
        yeastDevice,
        yeastOwnerTrackId,
        targetTrackId,
        generation,
        channel,
        note,
        velocity,
        dispatchFrame,
        engine,
        strip,
        deps,
    } = input;
    const noteKey = createWebMidiNoteKey(channel, note);
    const noteInstanceId = noteData.noteInstanceId;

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
