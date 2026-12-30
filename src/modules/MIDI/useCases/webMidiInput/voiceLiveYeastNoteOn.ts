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

type YeastVoicing = {
    earliestDispatchFrame: number;
    receiver: ReturnType<typeof resolveLiveInputNoteReceiver<Device>>;
};

type CapturedYeastVoice = {
    pitch: number;
    voiceChannel: number;
    generatedId: string | undefined;
    sampleFrame: number;
    start: () => void;
    release: (sampleFrame?: number, releaseVelocity?: number) => void;
};

type YeastNoteOnEvent = RealtimeMidiEvent & {
    kind: Extract<RealtimeMidiEvent['kind'], { type: 'noteOn' }>;
};

type YeastNoteOffEvent = RealtimeMidiEvent & {
    kind: Extract<RealtimeMidiEvent['kind'], { type: 'noteOff' }>;
};

function isYeastNoteOnEvent(event: RealtimeMidiEvent): event is YeastNoteOnEvent {
    return event.kind.type === 'noteOn';
}

function isYeastNoteOffEvent(event: RealtimeMidiEvent): event is YeastNoteOffEvent {
    return event.kind.type === 'noteOff';
}

export async function voiceLiveYeastNoteOn(input: LiveYeastNoteOnInput): Promise<void> {
    const {
        noteData,
        instrumentTrack,
        instrumentTrackId,
        toasterChildPad,
        yeastDevice,
        targetTrackId,
        generation,
        channel,
        note,
        velocity,
        dispatchFrame,
        engine,
        deps,
    } = input;
    const noteKey = createWebMidiNoteKey(channel, note);
    const noteInstanceId = noteData.noteInstanceId;

    noteData.yeastDeviceId = yeastDevice.id;
    const sampleTime = dispatchFrame;
    let processedEvents;
    // A drain can arrive before the continuation that sets the voicing.
    let voicing: YeastVoicing | undefined;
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
                if (voicing === undefined) {
                    throw new ReferenceError('The Yeast input session ended before its drain could be voiced');
                }
                return drainYeastEvents(input, voicing, drainedEvents);
            },
        });
    } catch (error: unknown) {
        // The note was registered before this awaited step; un-register it so a
        // rejected note-on leaves no phantom active note behind.
        // After a reset, the same key can belong to a new note.
        unregisterOwnedNote(input, noteKey);
        throw error;
    }
    // Reset released the registered note while the worker was
    // processing. Never voice its late result in the new session.
    if (generation !== memberExpressionGeneration.current || activeNotes.get(noteKey) !== noteData) {
        unregisterOwnedNote(input, noteKey);
        return;
    }
    if (isRoutedLiveInputWithheld(deps.getTrackStoreState(), targetTrackId)) {
        noteData.yeastSessionEnded = true;
        return;
    }
    voicing = {
        earliestDispatchFrame: Math.round(engine.context.currentTime * engine.context.sampleRate),
        receiver: resolveLiveInputNoteReceiver(instrumentTrack.devices, toasterChildPad !== null),
    };
    voiceYeastEvents(input, voicing, processedEvents);
}

function drainYeastEvents(
    input: LiveYeastNoteOnInput,
    voicing: YeastVoicing,
    drainedEvents: readonly RealtimeMidiEvent[]
): false | undefined {
    const { noteData, yeastDevice, yeastOwnerTrackId, targetTrackId, generation, deps, engine } = input;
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
    voiceYeastEvents(input, voicing, drainedEvents);
    return undefined;
}

function voiceYeastEvents(
    input: LiveYeastNoteOnInput,
    voicing: YeastVoicing,
    events: readonly RealtimeMidiEvent[]
): void {
    for (const event of events) {
        if (isYeastNoteOnEvent(event)) {
            voiceGeneratedYeastNoteOn(input, voicing, event);
        } else if (isYeastNoteOffEvent(event)) {
            voiceGeneratedYeastNoteOff(input, voicing, event);
        }
    }
}

function voiceGeneratedYeastNoteOn(
    input: LiveYeastNoteOnInput,
    voicing: YeastVoicing,
    event: YeastNoteOnEvent
): void {
    const { noteData, instrumentTrack, instrumentTrackId, toasterChildPad, engine, strip, deps } = input;
    const eventNote = event.kind.note;
    const eventChannel = event.kind.channel;
    const eventSampleFrame = Math.max(voicing.earliestDispatchFrame, Math.round(event.timeSamples));
    voiceYeastNoteOn({
        note: eventNote,
        velocity: event.kind.velocity,
        channel: eventChannel,
        sampleFrame: eventSampleFrame,
        // A generated note carries its own held lifetime;
        // only a source event without one falls back to a
        // fixed length (#4870).
        durationSamples: event.durationSamples,
        receiver: voicing.receiver,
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
            captureStartedYeastVoice(input, {
                pitch: eventNote,
                voiceChannel: eventChannel,
                generatedId: event.noteInstanceId,
                sampleFrame: eventSampleFrame,
                start,
                release,
            }),
    });
}

function voiceGeneratedYeastNoteOff(
    input: LiveYeastNoteOnInput,
    voicing: YeastVoicing,
    event: YeastNoteOffEvent
): void {
    const { noteData, instrumentTrackId, yeastDevice, channel } = input;
    const eventNote = event.kind.note;
    const eventSampleFrame = Math.max(voicing.earliestDispatchFrame, Math.round(event.timeSamples));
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
        return;
    }
    if (event.trackId !== undefined && event.trackId !== instrumentTrackId) {
        return;
    }
    if (event.noteInstanceId !== undefined) {
        // Instance-keyed voices release through the
        // shared registry's releaseEvent above, from
        // any session's drain (#4870). A note-off
        // that did not resolve there is a repeat and
        // must not fall through to the source-pitch
        // release below.
        return;
    }
    if (event.kind.channel !== channel) {
        return;
    }
    noteData.yeastVoiceReleases?.get(eventNote)?.(eventSampleFrame);
    noteData.yeastVoiceReleases?.delete(eventNote);
}

function captureStartedYeastVoice(input: LiveYeastNoteOnInput, capture: CapturedYeastVoice): void {
    const { noteData, instrumentTrackId, yeastDevice } = input;
    pendingYeastRelease.retire(
        `${instrumentTrackId}:${yeastDevice.id}`,
        capture.voiceChannel,
        capture.pitch,
        capture.sampleFrame
    );
    if (capture.generatedId === undefined) {
        noteData.yeastVoiceReleases?.get(capture.pitch)?.(capture.sampleFrame, 0);
        capture.start();
        (noteData.yeastVoiceReleases ??= new Map()).set(capture.pitch, capture.release);
        return;
    }
    capture.start();
    // The voice registers in the shared route-keyed
    // registry at start, not in this note's map (#4870):
    // the drain that supersedes this session's pump must
    // be able to release a voice this session started.
    pendingYeastRelease.registerVoice(
        `${instrumentTrackId}:${yeastDevice.id}`,
        instrumentTrackId,
        capture.generatedId,
        capture.pitch,
        capture.voiceChannel,
        capture.release
    );
    // Recorded on the note as well, so its key-up can still
    // release the voice when the chain no longer holds the
    // Yeast that would send the note-off.
    (noteData.yeastGeneratedVoices ??= []).push({
        channel: capture.voiceChannel,
        noteInstanceId: capture.generatedId,
        pitch: capture.pitch,
    });
}

function unregisterOwnedNote(input: LiveYeastNoteOnInput, noteKey: string): void {
    if (activeNotes.get(noteKey) !== input.noteData) {
        return;
    }
    activeNotes.delete(noteKey);
    if (channelToNote.get(input.channel) === noteKey) {
        channelToNote.delete(input.channel);
    }
}
