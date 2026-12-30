import { type trackStore } from '#/modules/Arrangement/stores';
import { applyNoteExpression, getDefaultBendRangeSemitones, getCurrentTime } from '#/modules/AudioEngine/useCases';
import { type MidiStoreState } from '#/modules/MIDI/stores';
import { projectChannelBend } from '#/modules/MIDI/useCases';
import { MAX_MIDI_DATA_7BIT, PITCH_BEND_MAX, PITCH_BEND_MIN } from '#/utils/midiData';

import { type MidiWindowClock } from './createMidiWindowClock';
import { type HeldNote } from './heldNoteExpressionState';
import { holdNoteExpression as holdHeldNoteExpression } from './holdNoteExpression';
import { keepHeldNoteExpressionOnReceiver as keepOnReceiver } from './keepHeldNoteExpressionOnReceiver';
import { relocateHeldNoteExpression } from './relocateHeldNoteExpression';
import { resolveChannelBendClips } from './resolveChannelBendClips';
import { createSameFramePostQueue, type SameFramePostQueue } from './sameFramePostQueue';
import { takeHeldNoteExpression } from './takeHeldNoteExpression';

export type SchedulerTrack = NonNullable<(typeof trackStore)['value']>['tracks'][number];

export type MidiTrackPlaybackReceiverFacts = {
    playbackReceiverId: string | undefined;
    instrumentTrackId: string;
    frozenBufferId: string | undefined;
};

/** Local view of the built-in synth's MPE params (cross-module model isolation). */
export type ScheduledMpeParams = {
    pressure?: number;
    slide?: number;
    pitchBend?: number;
    pitchBendRangeSemitones?: number;
};

export type PostNoteExpressionInput = {
    posts: SameFramePostQueue;
    trackId: string;
    pitch: number;
    channel: number;
    sampleFrame: number;
    expression: ScheduledMpeParams | undefined;
};

export type HoldMidiNoteExpressionInput = Parameters<typeof holdHeldNoteExpression>[0];

export type CreateMidiNoteExpressionWindowInput = {
    midiState: MidiStoreState;
    tracks: readonly SchedulerTrack[];
    fromBeat: number;
    toBeat: number;
    eventSchedulingAnchor: number | undefined;
    soundingAtRelocation: Map<string, HeldNote[]> | undefined;
    clock: MidiWindowClock;
    isCurrent: () => boolean;
    readTrackPlaybackFacts: (track: SchedulerTrack) => MidiTrackPlaybackReceiverFacts;
};

export type MidiNoteExpressionWindow = {
    resolveScheduledMpeParams(note: ScheduledMpeParams): ScheduledMpeParams | undefined;
    postNoteExpression(input: PostNoteExpressionInput): void;
    holdNoteExpression(input: HoldMidiNoteExpressionInput): void;
    createChannelBendReader(
        track: SchedulerTrack,
        instrumentTrackId: string
    ): () => ReturnType<typeof projectChannelBend>;
    postHeldNoteExpression(
        track: SchedulerTrack,
        instrumentTrackId: string,
        posts: SameFramePostQueue,
        resumesAfterMute: boolean
    ): void;
    keepHeldNoteExpressionOnReceiver(trackId: string, receiverId: string | undefined): void;
    carrySoundingNotes(): void;
};

function clampOptional(value: number | undefined, min: number, max: number): number | undefined {
    return value === undefined ? undefined : Math.min(max, Math.max(min, value));
}

/**
 * The built-in synth's MPE params for a scheduled note, or `undefined` when the
 * note carries no expression at all.
 *
 * The bend range rides along only when there is a bend to interpret. A range on
 * a note that never bent describes nothing, the synth never reads it, and
 * emitting it anyway makes every exact-shape assertion downstream pin a
 * fallback instead of a decision (audit MD-8).
 */
function resolveScheduledMpeParams(note: ScheduledMpeParams): ScheduledMpeParams | undefined {
    const hasExpression = note.pressure !== undefined || note.slide !== undefined || note.pitchBend !== undefined;
    if (!hasExpression) {
        return undefined;
    }

    const params: ScheduledMpeParams = {
        pressure: clampOptional(note.pressure, 0, MAX_MIDI_DATA_7BIT),
        slide: clampOptional(note.slide, 0, MAX_MIDI_DATA_7BIT),
        pitchBend: clampOptional(note.pitchBend, PITCH_BEND_MIN, PITCH_BEND_MAX),
    };
    if (note.pitchBend !== undefined) {
        params.pitchBendRangeSemitones = clampOptional(
            note.pitchBendRangeSemitones ?? getDefaultBendRangeSemitones(),
            0,
            127
        );
    }
    return params;
}

/**
 * Queue one expression update for a held note, in the window's same-frame order
 * (after the note-on at its frame). It carries the bend range the bend was
 * recorded under, and only when there is a bend, as the start event always has.
 */
function postNoteExpression({
    posts,
    trackId,
    pitch,
    channel,
    sampleFrame,
    expression,
}: PostNoteExpressionInput): void {
    posts.add('expression', sampleFrame, () =>
        applyNoteExpression({
            trackId,
            note: pitch,
            channel,
            expression: {
                pressure: expression?.pressure,
                slide: expression?.slide,
                pitchBend: expression?.pitchBend,
            },
            sampleFrame,
            bendRangeSemitones: expression?.pitchBendRangeSemitones,
        })
    );
}

function resolveChannelBendClipsOnTrack(state: CreateMidiNoteExpressionWindowInput, track: SchedulerTrack) {
    return resolveChannelBendClips({
        trackId: track.id,
        clips: track.clips,
        ccByClipId: state.midiState.ccByClipId,
        pitchBendByClipId: state.midiState.pitchBendByClipId,
    });
}

// The track's channel pitch bend, which the clips hold as they are now: a bend in
// force when a note starts, and each move while it sounds, reach the voice as its
// expression, because the engines bend a held voice and carry no channel bend of
// their own, so there is nothing to reset.
function createChannelBendReaderFor(
    state: CreateMidiNoteExpressionWindowInput,
    track: SchedulerTrack,
    instrumentTrackId: string
): () => ReturnType<typeof projectChannelBend> {
    let channelBend: ReturnType<typeof projectChannelBend> | undefined;
    return () => {
        channelBend ??= projectChannelBend({
            clips: resolveChannelBendClipsOnTrack(state, track),
            frameAtBeat: state.clock.sampleFrameAtBeatOnTrack(instrumentTrackId),
        });
        return channelBend;
    };
}

// What the sounding notes of the track do in this window, the notes it started
// included: their own curve points, the channel bend moves, and, after a mute, the
// expression in force when it opens. A window that resumes the track or a clip
// after a mute lists the moves from the start of the timeline, because the
// instrument was told none of what the mute kept from it, and a note still
// sounding is given the bend in force.
function postHeldNoteExpressionFor({
    state,
    track,
    instrumentTrackId,
    posts,
    resumesAfterMute,
}: {
    state: CreateMidiNoteExpressionWindowInput;
    track: SchedulerTrack;
    instrumentTrackId: string;
    posts: SameFramePostQueue;
    resumesAfterMute: boolean;
}): void {
    for (const { pitch, channel, change } of takeHeldNoteExpression({
        trackId: track.id,
        fromBeat: state.fromBeat,
        toBeat: state.toBeat,
        fromFrame: state.clock.sampleFrameAtBeatOnTrack(instrumentTrackId)(state.fromBeat),
        readChannelBend: () =>
            projectChannelBend({
                clips: resolveChannelBendClipsOnTrack(state, track),
                frameAtBeat: state.clock.sampleFrameAtBeatOnTrack(instrumentTrackId),
                fromBeat: resumesAfterMute ? Number.NEGATIVE_INFINITY : state.fromBeat,
                toBeat: state.toBeat,
            }),
    })) {
        postNoteExpression({
            posts,
            trackId: instrumentTrackId,
            pitch,
            channel,
            sampleFrame: change.frame,
            expression: change.expression,
        });
    }
}

// The notes a relocation left sounding take the bend in force at its destination,
// on every track whose instrument still voices them and before any track's window
// starts a note, whatever else that window does or skips: a track muted, in a gap,
// or with every clip at the destination muted still has its notes ringing in the
// instrument, and a bend left on them would be stale for as long as they ring.
// A muted track's notes stay registered, so the chase that ends the mute reaches
// them. A frozen track plays its buffer, not its instrument, so its notes are not
// carried; the instrument that voiced a note and no longer does (a swap, a bypass)
// keeps none, and a Yeast track has none to carry.
function carrySoundingNotesFor(state: CreateMidiNoteExpressionWindowInput): void {
    if (!state.soundingAtRelocation || !state.isCurrent()) {
        return;
    }
    const relocationClockTime = state.eventSchedulingAnchor ?? getCurrentTime();
    for (const track of state.tracks) {
        const soundingNotes = state.soundingAtRelocation.get(track.id);
        if (!soundingNotes) {
            continue;
        }
        const facts = state.readTrackPlaybackFacts(track);
        if (facts.frozenBufferId) {
            continue;
        }
        const instrumentTrackId = facts.instrumentTrackId;
        const atFrame = state.clock.sampleFrameAtBeatOnTrack(instrumentTrackId)(state.fromBeat);
        const posts = createSameFramePostQueue();
        for (const { pitch, channel, expression } of relocateHeldNoteExpression({
            trackId: track.id,
            notes: soundingNotes,
            receiverId: facts.playbackReceiverId,
            atFrame,
            frameAtBeat: state.clock.sampleFrameAtBeatOnTrack(instrumentTrackId, relocationClockTime),
            beatAtFrame: state.clock.beatAtFrameOnTrack(instrumentTrackId, relocationClockTime),
            readChannelBend: createChannelBendReaderFor(state, track, instrumentTrackId),
        })) {
            postNoteExpression({
                posts,
                trackId: instrumentTrackId,
                pitch,
                channel,
                sampleFrame: atFrame,
                expression,
            });
        }
        posts.flush(state.isCurrent);
    }
}

/**
 * Owns one scheduler window's note-expression posting: MPE shaping, the lazy
 * channel-bend reader, the held-expression registry's moves, and the carry of
 * notes across a relocation. It never selects a note route; the route supplies
 * its bend eligibility.
 */
export function createMidiNoteExpressionWindow(state: CreateMidiNoteExpressionWindowInput): MidiNoteExpressionWindow {
    return {
        resolveScheduledMpeParams,
        postNoteExpression(request) {
            postNoteExpression(request);
        },
        holdNoteExpression(request) {
            holdHeldNoteExpression(request);
        },
        createChannelBendReader(track, instrumentTrackId) {
            return createChannelBendReaderFor(state, track, instrumentTrackId);
        },
        postHeldNoteExpression(track, instrumentTrackId, posts, resumesAfterMute) {
            postHeldNoteExpressionFor({ state, track, instrumentTrackId, posts, resumesAfterMute });
        },
        keepHeldNoteExpressionOnReceiver(trackId, receiverId) {
            keepOnReceiver(trackId, receiverId);
        },
        carrySoundingNotes() {
            carrySoundingNotesFor(state);
        },
    };
}
