/**
 * The notes each natively voiced instrument plays over one span (#3892).
 *
 * `projectLiveGraphProgramme` says what a strip *plays* as samples; this says
 * what it plays as notes. The two are separate producers because the engine
 * takes them through different commands — `schedule-clip` against a strip,
 * `schedule-midi` against the one device holding a note store — and because
 * only this half has to be re-read as the musician edits notes under a rolling
 * playhead.
 *
 * ── One arithmetic, shared with the export ────────────────────────────────
 *
 * Every number here comes from the offline renderer's own projection: the same
 * comped clip set (`resolveTrackClipsWithComping`), the same loop expansion
 * (`projectClipLoopExpansion`), the same occurrence count
 * (`getSourceOccurrenceOffset`), the same groove and offset projector at phase
 * `'complete'`, the same chord-track transposition, and the same beat-to-second
 * law `projectLiveGraphProgramme` places clips with. A second copy of any of
 * them is how a take stops sounding the same in the browser, in the bounce and
 * through the engine.
 *
 * ── The probability roll is decided here ──────────────────────────────────
 *
 * The wire can carry a chance note and let the engine roll it, but the Web and
 * offline carriers roll it on this side — so a note the browser drops and the
 * engine keeps is one arrangement voiced two ways. This producer therefore
 * rolls the chance itself, emits only what survives, and sends no probability
 * at all: the events it writes are the decision, not the odds. The roll is the
 * composition root's own, taken as a value like every other projector here,
 * because MIDI's use cases already reach back into this module's barrel and
 * calling one directly would close that loop.
 *
 * ── Overlap, because the engine holds one bit per key ─────────────────────
 *
 * The engine's sounding set is one bit per (channel, note), so two overlapping
 * notes at one pitch cannot both sound and the second note-off would release a
 * key the first already released. The common DAW rendering is to end the
 * earlier note just before the later one starts, and that is what happens here
 * — one frame before, on the pass's own grid, and the earlier note is dropped
 * outright when that would end it at or before its own start.
 *
 * ── Unless the sink holds no key at all ───────────────────────────────────
 *
 * A pad-addressed drum machine is the exception, declared per body as
 * `takesClipNoteReleases` (`nativeBuiltinBodies.ts`). Its pads are struck and
 * decay on their own envelopes, so a clip's release chokes a sound the web
 * carrier lets ring, and there is no key for two hits to contend over: such a
 * target gets strikes alone and no overlap trim. The engine's own stop still
 * releases every pad it holds, which is why the exception lives here rather
 * than in the body.
 */

import { type TakeLaneStoreState, type Track } from '#/modules/Arrangement/stores';
import {
    frozenMidiTakeRepeats,
    projectFrozenMidiTakeWindow,
    selectMidiNotesForRecordingPass,
    type MidiStoreState,
} from '#/modules/MIDI/stores';
import { resolveClipLoopPassGrid } from '#/utils/clipLoopOrigin';
import { projectClipLoopExpansion } from '#/utils/clipLoopProjection';
import { CC_RESET_ALL_CONTROLLERS } from '#/utils/midiControllerNumbers';
import { resolveMidiOutputDestinationTrack } from '#/utils/midiOutputRouting';
import { CC_SOSTENUTO_PEDAL, CC_SUSTAIN_PEDAL, CC_UNA_CORDA_PEDAL } from '#/utils/pianoPedalController';
import { applyTrackMidiFx } from '#/utils/trackMidiFx/applyTrackMidiFx';

import {
    type AudioGraphDeviceTarget,
    type AudioGraphMidiChannelEvent,
    type AudioGraphMidiNoteEvent,
    type AudioGraphScheduledMidiEvent,
} from '../../models/AudioGraphBackend';
import { resolveStoredControllerHosting } from '../../models/StoredControllerHostingByDeviceType';
import {
    type OfflineChordPitchProjector,
    type OfflineMidiArticulationResolver,
    type OfflineMidiEventProjector,
    type OfflineMidiProbabilitySelector,
} from '../../repositories/offlineScheduler/offlineMidiEventProjectorState';
import { type OfflinePpqEndpointProjector } from '../../repositories/offlineScheduler/offlinePpqEndpointProjectorState';
import { isMidiTransformDevice } from '../deviceCapabilities/isMidiTransformDevice';
import { getSourceOccurrenceOffset } from '../offlineRender/getSourceOccurrenceOffset';
import { resolveTrackClipsWithComping, type ResolvedClip } from '../offlineRender/resolveTrackClipsWithComping';

import { channelMessagesInSpan } from './channelMessagesInSpan';
import { chaseHostedChannelState } from './chaseHostedChannelState';
import { chaseRegisteredParameterState } from './chaseRegisteredParameterState';
import { compareMidiEventsOnFrames } from './compareMidiEventsOnFrames';
import { firstAdmittedSeconds } from './firstAdmittedSeconds';
import { type ResolutionTempoTimeline } from './liveTempoTimeline';
import { mergeChannelMessages } from './mergeChannelMessages';
import { nativeBuiltinBody } from './nativeBuiltinBodies';
import { nativeMidiNoteSink } from './nativeMidiNoteSink';
import { projectHostedChannelStream, type HostedChannelMessageSource } from './projectHostedChannelStream';
import { secondsToFrames } from './secondsToFrames';

/** The lowest velocity a sounding note may carry; `0` is a release on the wire. */
const MIN_NOTE_ON_VELOCITY = 1;
const MAX_NOTE_VELOCITY = 127;

export type LiveMidiProgrammeTarget = Readonly<{
    target: AudioGraphDeviceTarget;
    /**
     * Ascending by frame; on one frame note-offs, then a hosted instrument's
     * channel messages, then note-ons.
     */
    events: readonly AudioGraphScheduledMidiEvent[];
    /**
     * The state in force at any engine-clock position, folded from this
     * target's whole stored stream with the strip's compensation delay already
     * taken off. Present for a hosted target or a built-in instrument that
     * takes stored controllers (`resolveStoredControllerHosting`) when the
     * caller asked for chases (`chaseForStrip`): a play start folds it where
     * the engine actually rolls, which is only known at the roll's final
     * admission.
     */
    chaseAt?: (engineSeconds: number, entry: ChaseEntry) => readonly AudioGraphMidiChannelEvent[];
}>;

/**
 * The pass that renders after the edge, as the edge's caller knows it: the
 * position it is admitted from (a roll's armed position, a locate's target) and
 * the loop start it wraps to, `null` when it plays straight through. Never read
 * from the pass in flight, which a locate replaces and a non-looping pass has no
 * loop start for.
 */
export type ChaseEntry = Readonly<{ admittedFromSeconds: number; loopStartSeconds: number | null }>;

export type LiveMidiProgrammeExclusion = Readonly<{ stripId: string; reason: string }>;

export type LiveMidiProgramme = Readonly<{
    targets: readonly LiveMidiProgrammeTarget[];
    /** Everything this projection could not carry, and why. */
    exclusions: readonly LiveMidiProgrammeExclusion[];
    /** The strips whose notes the engine takes, whether or not they had any. */
    nativeVoicedStripIds: ReadonlySet<string>;
}>;

/** The stretch of the engine clock this projection covers, half-open. */
export type LiveMidiSpan = Readonly<{ startSeconds: number; endSeconds: number }>;

export type LiveMidiProgrammeInput = Readonly<{
    /** Every track and bus the session builds a strip for, in project order. */
    stripTracks: readonly Track[];
    /**
     * Whether a source track's mute withholds its routed MIDI. Isolated
     * freeze/bounce renders pass false, matching their force-unmuted audio.
     */
    honorMuted?: boolean;
    /** The instances the native engine currently owns, from {@link readAttachedEngineInstanceIds}. */
    attachedInstanceIds: ReadonlySet<string>;
    /** The strips whose device chain the audio programme replaces with a bake. */
    bakedStripIds: ReadonlySet<string>;
    /**
     * The strips the topology batch built with `contributesAudio: true` — the
     * only strips the engine sounds, so the only strips a note may address.
     */
    carriedStripIds: ReadonlySet<string>;
    notesByClipId: MidiStoreState['notesByClipId'];
    /**
     * The take lanes the comped clip set resolves against. Taken as a value
     * because the live session reads the live store and an export reads the
     * lanes it captured; `undefined` falls through to the live store, exactly
     * as `resolveTrackClipsWithComping` does for the audio path.
     */
    takeLanes: TakeLaneStoreState | null | undefined;
    /** The tempo map comp resolution converts against: live's, or the render's own. */
    tempoTimeline: ResolutionTempoTimeline;
    /** `midiStore`'s own seed — what every carrier rolls a chance note with. */
    probabilitySeed: number;
    defaultTempo: number;
    /** The frame grid the span and the overlap trim are measured on. */
    sampleRate: number;
    changes: Parameters<OfflinePpqEndpointProjector>[0]['changes'];
    projectPpqEndpoints: OfflinePpqEndpointProjector;
    /** The groove, offset and loop projector the offline renderer uses. */
    projectMidiEvents: OfflineMidiEventProjector;
    /** The chance roll the browser and the bounce decide a note with. */
    selectProbability: OfflineMidiProbabilitySelector;
    /**
     * The chord track's transposition, or `null` when the composition root has
     * configured none. Null conforms nothing, which is what a project with no
     * chord track means.
     */
    projectChordPitch: OfflineChordPitchProjector | null;
    /**
     * The project-articulation-name to engine-id projection, or `null` when the
     * composition root has configured none.
     *
     * Taken as a value for the reason the chance roll is: the table belongs to
     * the instrument's own module and is read through the composition root, so
     * the engine's take, the browser's and the bounce all number an
     * articulation the same way without this module reaching into MIDI's use
     * cases and closing the loop those already make back into this barrel. Null
     * resolves nothing, which is what a session with no projection configured
     * means — every note then sounds on the device's current articulation, the
     * answer this producer gave before it carried one at all.
     */
    resolveArticulationId: OfflineMidiArticulationResolver | null;
    /** The stored controller and bend rows a hosted instrument plays beside its notes (#7297). */
    hostedChannelMessages: HostedChannelMessageSource;
    span: LiveMidiSpan;
    /**
     * The span one strip's notes are admitted against, in the strip's own
     * (uncompensated) note time; absent, every strip answers to {@link span}.
     * A caller that moves a strip's events after projection widens or narrows
     * the span by that move, so a note is admitted by where it will sound.
     */
    spanForStrip?: (stripId: string) => LiveMidiSpan;
    /**
     * Where one strip's chase is folded, in the strip's own note time: the loop
     * start a wrap returns to. `null` asks for none; absent, no strip chases.
     * Built-ins without stored-controller hosting are never chased.
     */
    chaseForStrip?: (stripId: string) => ChasePositions;
}>;

/**
 * Where a strip's chases fold. The loop start a wrap chase is stored at and the
 * position and entry an entry chase is asked at (`ChaseEntry`) are seconds as the
 * session holds them, and each becomes a whole frame once, with the rounding the
 * stored messages are stamped with; the delay arrives already in whole frames,
 * converted once by the caller. Every chase comparison from there on is a frame
 * comparison.
 */
export type ChasePositions = Readonly<{
    /** The loop start a wrap returns to in the pass this programme is read for, `null` when it plays straight. */
    loopStartSeconds: number | null;
    /** What the strip's compensation holds its material back by, in whole frames; engine frame less it is note frame. */
    compensationDelayFrames: number;
}>;

/** One projected note, before it becomes a note-on and a note-off. */
type ProjectedNote = {
    onSeconds: number;
    offSeconds: number;
    note: number;
    channel: number;
    velocity: number;
    /** The engine's own id, or `null` for a note carrying no articulation. */
    articulationId: number | null;
};

function clampVelocity(velocity: number): number {
    if (!Number.isFinite(velocity)) {
        return MIN_NOTE_ON_VELOCITY;
    }
    return Math.max(MIN_NOTE_ON_VELOCITY, Math.min(MAX_NOTE_VELOCITY, Math.round(velocity)));
}

/**
 * Resolve the same-key overlaps one instrument cannot sound.
 *
 * Walked back to front from each new note rather than pairwise, because ending
 * one note can drop it entirely and expose the note before it to the same
 * overlap. Compared and trimmed on whole frames: an earlier note ends on the
 * frame before the next strike's.
 */
function resolveSameKeyOverlaps(notes: readonly ProjectedNote[], sampleRate: number): ProjectedNote[] {
    function frameOf(seconds: number): number {
        return secondsToFrames(seconds, sampleRate);
    }
    // A note sounds for at least one frame, so no note reaches the instrument
    // released before it is struck.
    function offFrameOf(note: ProjectedNote): number {
        return Math.max(frameOf(note.offSeconds), frameOf(note.onSeconds) + 1);
    }
    const ordered = [...notes].sort((left, right) => frameOf(left.onSeconds) - frameOf(right.onSeconds));
    const kept: ProjectedNote[] = [];
    for (const note of ordered) {
        for (;;) {
            const previous = kept.at(-1);
            if (!previous || offFrameOf(previous) <= frameOf(note.onSeconds)) {
                break;
            }
            if (frameOf(previous.offSeconds) <= frameOf(previous.onSeconds)) {
                // A sub-frame note has no sounding stretch to trim: the re-strike
                // waits for its release, which ranks before a strike on one frame.
                note.onSeconds = offFrameOf(previous) / sampleRate;
                break;
            }
            const trimmedOffFrame = frameOf(note.onSeconds) - 1;
            previous.offSeconds = trimmedOffFrame / sampleRate;
            if (trimmedOffFrame > frameOf(previous.onSeconds)) {
                break;
            }
            // Covered entirely by the note that follows it: there is no
            // sounding stretch left to give it.
            kept.pop();
        }
        kept.push(note);
    }
    for (const note of kept) {
        if (frameOf(note.offSeconds) <= frameOf(note.onSeconds)) {
            note.offSeconds = offFrameOf(note) / sampleRate;
        }
    }
    return kept;
}

/**
 * The strike this note sounds as.
 *
 * The articulation is stated only when the note carries one, because absence is
 * what the contract gives the device's own current articulation — the same law
 * the other optional fields on the wire are written under.
 */
function noteOnEvent(note: ProjectedNote): AudioGraphMidiNoteEvent {
    const strike: AudioGraphMidiNoteEvent = {
        time: note.onSeconds,
        note: note.note,
        velocity: clampVelocity(note.velocity),
        channel: note.channel,
        isNoteOn: true,
    };
    if (note.articulationId === null) {
        return strike;
    }

    return { ...strike, articulationId: note.articulationId };
}

/** A key of one instrument's sounding set: one bit per channel and note. */
function soundingKey(note: ProjectedNote): string {
    return `${note.channel}:${note.note}`;
}

function groupByKey(notes: readonly ProjectedNote[]): ReadonlyMap<string, ProjectedNote[]> {
    const byKey = new Map<string, ProjectedNote[]>();
    for (const note of notes) {
        const existing = byKey.get(soundingKey(note));
        if (existing) {
            existing.push(note);
            continue;
        }
        byKey.set(soundingKey(note), [note]);
    }
    return byKey;
}

/**
 * The events one target owes for the span.
 *
 * A note is admitted by its note-on alone, and its note-off travels with it
 * however far past the span's end it lands: a release the span dropped would
 * leave the key sounding until the engine's own stop or seam released it.
 *
 * The articulation rides the note-on and nothing else: it selects the sound the
 * key is struck with, and a release addresses the key rather than choosing
 * between sounds.
 */
function eventsForSpan(
    notes: readonly ProjectedNote[],
    span: LiveMidiSpan,
    sampleRate: number
): AudioGraphMidiNoteEvent[] {
    const events = notes
        .filter((note) => isStruckInSpan(note, span, sampleRate))
        .flatMap((note): AudioGraphMidiNoteEvent[] => [
            noteOnEvent(note),
            { time: note.offSeconds, note: note.note, velocity: 0, channel: note.channel, isNoteOn: false },
        ]);
    // `try_extend` refuses a batch that is not frame-ordered within itself, and
    // a release settles before the key sounds again at the same frame.
    return events.sort((left, right) => compareMidiEventsOnFrames(left, right, sampleRate));
}

/** Whether a note's strike falls in the half-open span, on whole frames. */
function isStruckInSpan(note: ProjectedNote, span: LiveMidiSpan, sampleRate: number): boolean {
    const onFrame = secondsToFrames(note.onSeconds, sampleRate);
    return (
        onFrame >= secondsToFrames(span.startSeconds, sampleRate) &&
        onFrame < secondsToFrames(span.endSeconds, sampleRate)
    );
}

/**
 * The strikes one target owes for the span, for a sink that takes no clip
 * release (`takesClipNoteReleases`).
 *
 * A pad is struck and decays on its own envelope, so a note is a strike and
 * nothing else — the same events the live Web Audio carrier posts
 * (`scheduleMidiNotes` sends `noteOn` alone) and the same ones the bounce
 * schedules (`scheduleTrackClips` withholds the release for the Toaster). Two
 * hits on one pad are two strikes: nothing is trimmed, because there is no
 * release to shorten and no key either hit is holding.
 */
function strikesForSpan(
    notes: readonly ProjectedNote[],
    span: LiveMidiSpan,
    sampleRate: number
): AudioGraphMidiNoteEvent[] {
    return notes
        .filter((note) => isStruckInSpan(note, span, sampleRate))
        .map(noteOnEvent)
        .sort((left, right) => compareMidiEventsOnFrames(left, right, sampleRate));
}

type ClipProjectionInput = Readonly<{
    clip: ResolvedClip;
    track: Track;
    /** The instrument the strip's notes are addressed at, for the articulation. */
    deviceType: string;
    input: LiveMidiProgrammeInput;
    projectBeatToSeconds: (beat: number) => number;
}>;

function admitPassNotes<Note extends MidiStoreState['notesByClipId'][string][number]>(
    { clip, track, input }: ClipProjectionInput,
    notes: readonly Note[],
    probabilityClipId: string,
    absoluteOccurrenceIndex: number
): Note[] {
    return applyTrackMidiFx({
        midiFx: track.midiFx,
        notes,
        clip,
        projectProbabilitySeed: input.probabilitySeed,
        absoluteOccurrenceIndex,
        selectProbability: input.selectProbability,
    }).filter((note) =>
        input.selectProbability({
            projectProbabilitySeed: input.probabilitySeed,
            clipId: probabilityClipId,
            eventId: note.id,
            absoluteOccurrenceIndex,
            probabilityPercent: note.probability ?? 100,
        })
    );
}

function projectFrozenClipNotes(projection: ClipProjectionInput): ProjectedNote[] {
    const { clip, track, deviceType, input, projectBeatToSeconds } = projection;
    const source = clip.midiTakeSource;
    if (!source) {
        return [];
    }
    const projected: ProjectedNote[] = [];
    // A frozen take counts its occurrences on its own grid, as live does.
    const sourceOccurrenceOffset = getSourceOccurrenceOffset({
        sourceStartBeat: clip.sourceStartBeat,
        segmentStartBeat: clip.startBeat,
        loopLength: projectClipLoopExpansion({
            clipDurationBeats: clip.endBeat - clip.startBeat,
            configuredLoopLengthBeats: clip.loopLength,
            loopEnabled: clip.loopEnabled ?? false,
        }).loopLengthBeats,
        loopEnabled: clip.loopEnabled ?? false,
    });
    for (const repeat of frozenMidiTakeRepeats(source, clip, clip.startBeat, clip.endBeat)) {
        const absoluteOccurrenceIndex = sourceOccurrenceOffset + repeat.absoluteOccurrenceIndex;
        const window = projectFrozenMidiTakeWindow({
            source,
            fragment: clip,
            recordingPassIndex: clip.midiTakeRecordingPassIndex,
            absoluteOccurrenceIndex: repeat.absoluteOccurrenceIndex,
            fromBeat: clip.startBeat,
            toBeat: clip.endBeat,
        });
        if (!window) {
            throw new Error('Invalid frozen MIDI take window');
        }
        const admitted = admitPassNotes(projection, window.notes, source.sourceClipId, absoluteOccurrenceIndex);
        const events = input.projectMidiEvents({
            events: admitted,
            clipId: source.sourceClipId,
            clipStartBeat: clip.startBeat,
            clipEndBeat: Math.min(clip.endBeat, repeat.endBeat),
            iterationStartBeat: repeat.startBeat,
            loopLengthBeats: repeat.strideBeats,
            midiOffsetBeats: 0,
            loopEnabled: false,
            eventsAreAbsolute: true,
            phase: 'complete',
        });
        for (const event of events) {
            projected.push({
                onSeconds: projectBeatToSeconds(event.startBeat),
                offSeconds: projectBeatToSeconds(event.startBeat + event.duration),
                note: conformPitch({
                    projectChordPitch: track.followChordTrack ? input.projectChordPitch : null,
                    pitch: event.pitch,
                    referenceBeat: clip.startBeat,
                    targetBeat: event.startBeat,
                }),
                channel: event.channel ?? 0,
                velocity: event.velocity,
                articulationId: input.resolveArticulationId?.({ deviceType, articulation: event.articulation }) ?? null,
            });
        }
    }
    return projected;
}

/** The notes one clip contributes, expanded over its loop iterations. */
function projectClipNotes(projection: ClipProjectionInput): ProjectedNote[] {
    const { clip, track, deviceType, input, projectBeatToSeconds } = projection;
    if (clip.midiTakeSource) {
        return projectFrozenClipNotes(projection);
    }
    const sourceNotes = selectMidiNotesForRecordingPass(
        input.notesByClipId[clip.id] ?? [],
        clip.midiTakeRecordingPassIndex
    );
    const clipVisualLength = clip.endBeat - clip.startBeat;
    if (clipVisualLength <= 0) {
        return [];
    }
    const loopEnabled = clip.loopEnabled ?? false;
    const { iterationCount, loopLengthBeats } = projectClipLoopExpansion({
        clipDurationBeats: clipVisualLength,
        configuredLoopLengthBeats: clip.loopLength,
        loopEnabled,
    });
    const loopPassGrid = resolveClipLoopPassGrid({
        startBeat: clip.startBeat,
        endBeat: clip.endBeat,
        loopOriginBeat: clip.loopOriginBeat,
        loopEnabled,
        loopLengthBeats,
        iterationCount,
    });
    const sourceOccurrenceOffset =
        getSourceOccurrenceOffset({
            sourceStartBeat: clip.sourceStartBeat,
            segmentStartBeat: clip.startBeat,
            loopLength: loopLengthBeats,
            loopEnabled,
        }) + loopPassGrid.passesAheadOfAnchor;

    const projected: ProjectedNote[] = [];
    for (let iteration = 0; iteration < loopPassGrid.passCount; iteration++) {
        const absoluteOccurrenceIndex = sourceOccurrenceOffset + iteration;
        const admitted = admitPassNotes(projection, sourceNotes, clip.id, absoluteOccurrenceIndex);
        const events = input.projectMidiEvents({
            events: admitted,
            clipId: clip.id,
            clipStartBeat: clip.startBeat,
            clipEndBeat: clip.endBeat,
            iterationStartBeat: loopPassGrid.firstPassStartBeat + iteration * loopLengthBeats,
            loopLengthBeats,
            midiOffsetBeats: clip.midiOffsetBeats ?? 0,
            loopEnabled,
            loopOriginBeat: clip.loopOriginBeat,
            phase: 'complete',
        });
        for (const event of events) {
            projected.push({
                onSeconds: projectBeatToSeconds(event.startBeat),
                offSeconds: projectBeatToSeconds(event.startBeat + event.duration),
                note: conformPitch({
                    projectChordPitch: track.followChordTrack ? input.projectChordPitch : null,
                    pitch: event.pitch,
                    referenceBeat: clip.startBeat,
                    targetBeat: event.startBeat,
                }),
                channel: event.channel ?? 0,
                velocity: event.velocity,
                articulationId: input.resolveArticulationId?.({ deviceType, articulation: event.articulation }) ?? null,
            });
        }
    }
    return projected;
}

/**
 * The pitch this note sounds at, conformed to the chord track exactly as the
 * offline path conforms it: read against the clip's own start, which is the
 * reference beat a clip's harmony is stated at.
 */
function conformPitch(input: {
    projectChordPitch: OfflineChordPitchProjector | null;
    pitch: number;
    referenceBeat: number;
    targetBeat: number;
}): number {
    const { projectChordPitch, pitch, referenceBeat, targetBeat } = input;
    if (!projectChordPitch) {
        return pitch;
    }
    return projectChordPitch({ pitch, referenceBeat, targetBeat });
}

type ScheduledTarget = Readonly<{
    events: readonly AudioGraphScheduledMidiEvent[];
    chaseAt?: (engineSeconds: number, entry: ChaseEntry) => readonly AudioGraphMidiChannelEvent[];
    /** Whether the target stores any channel message, so a chase can ever have state to restore. */
    storesChannelState: boolean;
}>;

/** The controller numbers `GrandBouleBody` accepts on its pedal-positions surface. */
const GRAND_BOULE_SUPPORTED_CONTROLLERS: ReadonlySet<number> = new Set([
    CC_SUSTAIN_PEDAL,
    CC_SOSTENUTO_PEDAL,
    CC_UNA_CORDA_PEDAL,
    CC_RESET_ALL_CONTROLLERS,
]);

type TargetChannelStream = Readonly<{
    stream: AudioGraphMidiChannelEvent[];
    registeredParameterChase: HostedChannelMessageSource['registeredParameterChase'];
    controllerDefaults: ReadonlyMap<number, number> | undefined;
}>;

/**
 * Resolve the channel-message stream, registered-parameter chase mode, and
 * controller defaults a target accepts, or `null` when a built-in takes no
 * stored controllers.
 */
function resolveTargetChannelStream(
    target: Readonly<{ hosted: boolean; deviceType: string; clips: readonly ResolvedClip[] }>,
    input: LiveMidiProgrammeInput,
    projectBeatToSeconds: (beat: number) => number
): TargetChannelStream | null {
    const { hosted, deviceType, clips } = target;
    if (hosted) {
        return {
            stream: projectHostedChannelStream({
                clips,
                source: input.hostedChannelMessages,
                projectBeatToSeconds,
                sampleRate: input.sampleRate,
            }),
            registeredParameterChase: input.hostedChannelMessages.registeredParameterChase,
            controllerDefaults: undefined,
        };
    }

    const hosting = resolveStoredControllerHosting(deviceType);
    if (hosting === null) {
        return null;
    }

    const rawStream = projectHostedChannelStream({
        clips,
        source: {
            ...input.hostedChannelMessages,
            projectChannelBend: null,
            registeredParameterChase: 'none',
        },
        projectBeatToSeconds,
        sampleRate: input.sampleRate,
    });
    if (hosting.moves === 'pedal-positions') {
        return {
            stream: rawStream.filter(
                (event) =>
                    event.message.kind === 'control-change' &&
                    GRAND_BOULE_SUPPORTED_CONTROLLERS.has(event.message.controller)
            ),
            registeredParameterChase: 'none',
            controllerDefaults: undefined,
        };
    }

    return {
        stream: rawStream,
        registeredParameterChase: 'none',
        controllerDefaults: hosting.controllerDefaults,
    };
}

/**
 * What a target is sent: its notes, and — for a hosted plugin or a built-in
 * that takes stored controllers (`resolveStoredControllerHosting`) — the
 * track's stored controllers (and pitch bends for hosted plugins) merged in,
 * admitted against the same strip span as its notes, plus the state chased at
 * the loop start (a wrap's restore, an ordinary stored message) and at the
 * entry (delivered apart). Built-ins without stored-controller hosting (including
 * Fermenter, Toaster and Crumbs) voice keys alone.
 */
function scheduledTarget(
    target: Readonly<{
        stripId: string;
        deviceType: string;
        hosted: boolean;
        events: readonly AudioGraphMidiNoteEvent[];
        clips: readonly ResolvedClip[];
        span: LiveMidiSpan;
    }>,
    input: LiveMidiProgrammeInput,
    projectBeatToSeconds: (beat: number) => number
): ScheduledTarget {
    const resolved = resolveTargetChannelStream(target, input, projectBeatToSeconds);
    if (resolved === null) {
        return { events: target.events, storesChannelState: false };
    }

    const { stream, registeredParameterChase, controllerDefaults } = resolved;
    const positions = input.chaseForStrip?.(target.stripId);
    if (!positions) {
        return {
            events: mergeChannelMessages(
                target.events,
                channelMessagesInSpan(stream, target.span, input.sampleRate),
                input.sampleRate
            ),
            storesChannelState: false,
        };
    }

    // The registered family is folded up to the first written frame the pass
    // replays and no further, so each of its bytes reaches the instrument once.
    function chaseInput(
        atFrame: number,
        registeredBoundaryFrame: number,
        registered: boolean
    ): Parameters<typeof chaseHostedChannelState>[0] {
        return {
            stream,
            atFrame,
            sampleRate: input.sampleRate,
            registeredBoundaryFrame,
            registeredParameterChase: registered ? registeredParameterChase : 'none',
            controllerDefaults,
        };
    }
    const loopStartFrame =
        positions.loopStartSeconds === null ? null : secondsToFrames(positions.loopStartSeconds, input.sampleRate);
    // A wrap's registered restore is the state strictly before the loop start,
    // ahead of that frame's own messages, which the pass replays; the other
    // controllers are folded through the frame and stored after them.
    const wrapRegistered =
        loopStartFrame === null ? [] : chaseRegisteredParameterState(chaseInput(loopStartFrame, loopStartFrame, true));
    const wrapOthers =
        loopStartFrame === null ? [] : chaseHostedChannelState(chaseInput(loopStartFrame, loopStartFrame, false));
    const delayFrames = positions.compensationDelayFrames;
    // The pass that renders after the edge decides, never the pass in flight and
    // never where the roll landed: the first written frame it replays is the one
    // it renders first, or, for a pass that entered inside the loop, the loop
    // start (`admissionSpan`), so the lead-in the delay carried in is folded.
    function chaseAtEntry(engineFrame: number, entry: ChaseEntry): AudioGraphMidiChannelEvent[] {
        const writtenFrame = engineFrame - delayFrames;
        const firstAdmittedFrame = secondsToFrames(
            firstAdmittedSeconds(entry.admittedFromSeconds, delayFrames, input.sampleRate, entry.loopStartSeconds),
            input.sampleRate
        );
        const replaysFrom = Math.max(writtenFrame, firstAdmittedFrame);
        const foldsLeadIn = replaysFrom > writtenFrame;
        return chaseHostedChannelState(chaseInput(foldsLeadIn ? replaysFrom - 1 : writtenFrame, replaysFrom, true));
    }
    return {
        events: mergeChannelMessages(
            target.events,
            [...wrapRegistered, ...channelMessagesInSpan(stream, target.span, input.sampleRate), ...wrapOthers],
            input.sampleRate
        ),
        chaseAt: (engineSeconds, entry) => chaseAtEntry(secondsToFrames(engineSeconds, input.sampleRate), entry),
        storesChannelState: stream.length > 0,
    };
}

function isRoutedDestinationSourceTrack(
    candidate: Track,
    destinationTrack: Track,
    stripTracks: readonly Track[],
    bakedStripIds: ReadonlySet<string>,
    honorMuted: boolean
): boolean {
    if (
        candidate.id === destinationTrack.id ||
        candidate.kind !== 'midi' ||
        candidate.disabled ||
        (honorMuted && candidate.muted) ||
        bakedStripIds.has(candidate.id)
    ) {
        return false;
    }
    if (!candidate.midiOutputTrackId) {
        return false;
    }
    if (candidate.devices.some((device) => isMidiTransformDevice(device.type))) {
        return false;
    }
    return resolveMidiOutputDestinationTrack(stripTracks, candidate)?.id === destinationTrack.id;
}

function collectDestinationSourceTracks(
    destinationTrack: Track,
    stripTracks: readonly Track[],
    bakedStripIds: ReadonlySet<string>,
    honorMuted: boolean
): Track[] {
    const sourceTracks: Track[] = [];
    if (!destinationTrack.midiOutputTrackId) {
        sourceTracks.push(destinationTrack);
    }
    for (const candidate of stripTracks) {
        if (isRoutedDestinationSourceTrack(candidate, destinationTrack, stripTracks, bakedStripIds, honorMuted)) {
            sourceTracks.push(candidate);
        }
    }
    return sourceTracks;
}

function projectDestinationClipNotes(
    sourceTracks: readonly Track[],
    deviceType: string,
    input: LiveMidiProgrammeInput,
    projectBeatToSeconds: (beat: number) => number
): { clips: ResolvedClip[]; notes: ProjectedNote[] } {
    const clips: ResolvedClip[] = [];
    const notes: ProjectedNote[] = [];
    for (const sourceTrack of sourceTracks) {
        const sourceClips = resolveTrackClipsWithComping(
            sourceTrack.id,
            sourceTrack.clips,
            input.takeLanes,
            input.tempoTimeline
        )
            // Muted clips render nothing, exactly as `scheduleMidiNotes` skips
            // them on the Web Audio path.
            .filter((clip) => clip.type === 'midi' && !clip.muted);
        for (const clip of sourceClips) {
            clips.push(clip);
            notes.push(...projectClipNotes({ clip, track: sourceTrack, deviceType, input, projectBeatToSeconds }));
        }
    }
    return { clips, notes };
}

export function projectLiveMidiProgramme(input: LiveMidiProgrammeInput): LiveMidiProgramme {
    const { stripTracks, attachedInstanceIds, bakedStripIds, carriedStripIds, sampleRate, span } = input;
    const honorMuted = input.honorMuted !== false;

    function projectBeatToSeconds(beat: number): number {
        return input.projectPpqEndpoints({
            startPpq: beat,
            endPpq: beat,
            defaultTempo: input.defaultTempo,
            sampleRate,
            changes: input.changes,
        }).startSeconds;
    }

    const targets: LiveMidiProgrammeTarget[] = [];
    const exclusions: LiveMidiProgrammeExclusion[] = [];
    const nativeVoicedStripIds = new Set<string>();

    for (const track of stripTracks) {
        const sink = nativeMidiNoteSink({ track, attachedInstanceIds, bakedStripIds });
        if (sink.outcome === 'none') {
            continue;
        }
        if (sink.outcome === 'excluded') {
            exclusions.push({ stripId: track.id, reason: sink.reason });
            continue;
        }
        // A later carrier rule (`stripCarriers.ts`) can leave this strip on Web
        // Audio even though it holds a voiced sink — an uncarried second device
        // in its chain, or live input monitoring — and Web Audio already sounds
        // a built-in there, so sending it notes too would sound the same
        // generator twice. A hosted instrument on such a strip is already named
        // by `notifySilentHostedPlugins`.
        if (!carriedStripIds.has(track.id)) {
            continue;
        }
        nativeVoicedStripIds.add(track.id);

        const sourceTracks = collectDestinationSourceTracks(track, stripTracks, bakedStripIds, honorMuted);
        const { clips, notes } = projectDestinationClipNotes(
            sourceTracks,
            sink.device.type,
            input,
            projectBeatToSeconds
        );

        // A hosted instrument reports no body here and always takes its
        // releases: the engine holds one key per (channel, note) for it, so the
        // overlap trim and the release both apply.
        const body = nativeBuiltinBody(sink.device.type);
        const stripSpan = input.spanForStrip ? input.spanForStrip(track.id) : span;
        let events: AudioGraphMidiNoteEvent[];
        if (body && !body.takesClipNoteReleases) {
            events = strikesForSpan(notes, stripSpan, sampleRate);
        } else {
            events = eventsForSpan(
                [...groupByKey(notes).values()].flatMap((keyNotes) => resolveSameKeyOverlaps(keyNotes, sampleRate)),
                stripSpan,
                sampleRate
            );
        }
        const hosted = sink.device.externalInstanceId !== undefined;
        const scheduled = scheduledTarget(
            { stripId: track.id, deviceType: sink.device.type, hosted, events, clips, span: stripSpan },
            input,
            projectBeatToSeconds
        );
        if (scheduled.events.length === 0 && !scheduled.storesChannelState) {
            continue;
        }
        targets.push({
            target: { trackId: track.id, deviceId: sink.device.id },
            events: scheduled.events,
            chaseAt: scheduled.chaseAt,
        });
    }

    return { targets, exclusions, nativeVoicedStripIds };
}
