/**
 * The live MIDI programme, read off project truth (#3892).
 *
 * `projectLiveMidiProgramme` is pure and takes its clock, its notes and its
 * projectors as values; this is the one place that binds them to the stores —
 * the same split `readLiveGraphProgramme` makes, and the same reason: the
 * projection is what a spec drives, and the binding is what a session runs.
 *
 * The projectors are the composition root's (`bootstrap.ts`), which is what
 * keeps the engine's take, the browser's and the bounce on one groove, one
 * chord track and one tempo map. An unconfigured projector answers no notes
 * rather than a guessed placement, exactly as the audio programme refuses.
 */

import { takeLaneStore, type Track } from '#/modules/Arrangement/stores';
import { midiStore } from '#/modules/MIDI/stores';
import { DEFAULT_TEMPO_BPM, tempoMapStore, transportStore } from '#/modules/Transport/stores';

import { type AudioGraphMidiNoteEvent } from '../../models/AudioGraphBackend';
import { registeredParameterChase } from '../../ports/registeredParameterChase';
import { offlineMidiEventProjectorState } from '../../repositories/offlineScheduler/offlineMidiEventProjectorState';
import { offlinePpqEndpointProjectorState } from '../../repositories/offlineScheduler/offlinePpqEndpointProjectorState';
import { audioBufferCache } from '../../stores/audioBufferCache';
import { getCompensationDelay } from '../latencyCompensation/compensation/getCompensationDelay';

import { admissionSpan } from './admissionSpan';
import { bakedStripIds } from './bakedStripIds';
import { carriedEngineHostedStripIds } from './carriedEngineHostedStripIds';
import { compareMidiEventsOnFrames } from './compareMidiEventsOnFrames';
import { placeDelayedInLoopPass, type LoopPassRegion, type LoopPassScope } from './delayedLoopPassPlacement';
import { isMidiNoteEvent } from './isMidiNoteEvent';
import { liveTempoTimeline } from './liveTempoTimeline';
import { projectLiveMidiProgramme, type LiveMidiProgramme, type LiveMidiSpan } from './projectLiveMidiProgramme';
import { secondsToFrames } from './secondsToFrames';

export type ReadLiveMidiProgrammeInput = Readonly<{
    /** The strips this session built, in project order. */
    stripTracks: readonly Track[];
    /**
     * The instances the native engine currently owns, from {@link readAttachedEngineInstanceIds}.
     *
     * The caller's, not read here, for the same reason `readLiveGraphProgramme`
     * takes it: one arm threads a single attach state through every projection
     * it makes, so the notes and the strips they are sent to cannot disagree
     * about which instruments the engine holds.
     */
    attachedInstanceIds: ReadonlySet<string>;
    /** The strips the topology batch built with `contributesAudio: true`. */
    carriedStripIds: ReadonlySet<string>;
    /** The frame grid this session's notes are placed on. */
    sampleRate: number;
    span: LiveMidiSpan;
    /**
     * The region the engine wraps this pass over, or `null` when it plays
     * straight through. Its edges are the transport's exact seconds; every
     * comparison against them is made on frames.
     */
    loopRegion?: LoopPassRegion | null;
    /**
     * The compensation the same play's clips were placed with. A strip it names
     * keeps that figure however the live one moves afterwards; one it does not
     * name (a session with no clip programme to match, or a strip the programme
     * never saw) is read live.
     */
    compensationDelaysByStripId?: ReadonlyMap<string, number>;
}>;

/**
 * The programme, plus the seed every `schedule-midi` has to state.
 *
 * Carried beside the notes rather than inside them: the seed is a property of
 * the project, and this producer has already spent it deciding which notes it
 * emits at all.
 */
export type LiveMidiProgrammeRead = Omit<LiveMidiProgramme, 'targets'> &
    Readonly<{ targets: readonly LiveMidiReadTarget[]; probabilitySeed: number }>;

type LiveMidiTarget = LiveMidiProgramme['targets'][number];
type LiveMidiEvent = LiveMidiTarget['events'][number];

/** A target's events with the passes each belongs to, index for index. */
export type LiveMidiReadTarget = LiveMidiTarget & Readonly<{ passScopes: readonly LoopPassScope[] }>;

type StrikePlacement = Readonly<{ shiftFrames: number; scope: LoopPassScope }>;
type PlacedEvent = Readonly<{ event: LiveMidiEvent; scope: LoopPassScope }>;

function noteKey(event: AudioGraphMidiNoteEvent): number {
    return event.channel * 128 + event.note;
}

function placeOnOwnTime(
    event: LiveMidiEvent,
    delayFrames: number,
    sampleRate: number,
    loop?: LoopPassRegion | null
): PlacedEvent {
    const placement = placeDelayedInLoopPass(event.time, delayFrames, sampleRate, loop);
    return { event: { ...event, time: placement.time }, scope: placement.scope };
}

function strikesOfScope(
    placed: readonly PlacedEvent[],
    targetScope: LoopPassScope,
    sampleRate: number
): AudioGraphMidiNoteEvent[] {
    const strikes: AudioGraphMidiNoteEvent[] = [];
    for (const { event, scope } of placed) {
        if (scope === targetScope && isMidiNoteEvent(event) && event.isNoteOn) {
            strikes.push(event);
        }
    }
    return strikes.sort(
        (left, right) => secondsToFrames(left.time, sampleRate) - secondsToFrames(right.time, sampleRate)
    );
}

type NoteInterval = Readonly<{ key: number; startFrame: number; endFrame: number }>;

/**
 * Folded active frame intervals `[startFrame, endFrame)` for `later-passes`
 * notes. An unpaired strike (no release) occupies `[startFrame, startFrame + 1)`
 * so exact same-frame collisions are caught without blocking the rest of the loop.
 */
function laterPassIntervalsOf(placed: readonly PlacedEvent[], sampleRate: number): NoteInterval[] {
    const openByKey = new Map<number, number>();
    const intervals: NoteInterval[] = [];
    for (const { event, scope } of placed) {
        if (scope !== 'later-passes' || !isMidiNoteEvent(event)) {
            continue;
        }
        const key = noteKey(event);
        const frame = secondsToFrames(event.time, sampleRate);
        if (event.isNoteOn) {
            const priorStart = openByKey.get(key);
            if (priorStart !== undefined) {
                intervals.push({ key, startFrame: priorStart, endFrame: priorStart + 1 });
            }
            openByKey.set(key, frame);
            continue;
        }
        const startFrame = openByKey.get(key);
        if (startFrame !== undefined) {
            openByKey.delete(key);
            intervals.push({ key, startFrame, endFrame: Math.max(frame, startFrame + 1) });
        }
    }
    for (const [key, startFrame] of openByKey) {
        intervals.push({ key, startFrame, endFrame: startFrame + 1 });
    }
    return intervals;
}

/**
 * Trim a release one frame before the next same-key strike in `strikes` when
 * the release would otherwise run into or past that strike.
 */
function trimReleaseBeforeStrike(
    input: Readonly<{
        entry: PlacedEvent;
        event: AudioGraphMidiNoteEvent;
        struck: number;
        strikes: readonly AudioGraphMidiNoteEvent[];
        sampleRate: number;
    }>
): PlacedEvent {
    const { entry, event, struck, strikes, sampleRate } = input;
    function frameOf(candidate: LiveMidiEvent): number {
        return secondsToFrames(candidate.time, sampleRate);
    }
    const key = noteKey(event);
    const nextStrike = strikes.find(
        (strike) => noteKey(strike) === key && frameOf(strike) > struck && frameOf(strike) < frameOf(event)
    );
    if (!nextStrike) {
        return entry;
    }
    // A note lasts at least one frame, as `resolveSameKeyOverlaps` keeps it.
    const releaseFrame = Math.max(frameOf(nextStrike) - 1, struck + 1);
    return { ...entry, event: { ...event, time: releaseFrame / sampleRate } };
}

/**
 * End each wrapped note one frame before the loop's own next strike of its key,
 * and resolve pass-2 collisions between `post-entry-pass` and `later-passes`.
 *
 * The projection resolves same-key overlaps on written times, where notes that
 * fold onto the same pass never meet; on pass 2 a `post-entry-pass` note and a
 * `later-passes` note share the engine's one-bit-per-key store. A
 * `post-entry-pass` pair whose strike falls inside an active same-key
 * `later-passes` interval `[on, off)` is dropped so pass 2 never emits an
 * overlapping or duplicate same-key strike while `later-passes` stays intact
 * for passes 3+. Compared and moved on whole frames.
 */
function endWrappedNotesBeforeLoopStrikes(placed: readonly PlacedEvent[], sampleRate: number): PlacedEvent[] {
    function frameOf(event: LiveMidiEvent): number {
        return secondsToFrames(event.time, sampleRate);
    }
    const everyPassStrikes = strikesOfScope(placed, 'every-pass', sampleRate);
    const laterPassStrikes = strikesOfScope(placed, 'later-passes', sampleRate);
    const laterPassIntervals = laterPassIntervalsOf(placed, sampleRate);
    const wrappedStrikeFrames = new Map<number, number>();
    const postEntryStrikeFrames = new Map<number, number>();
    const droppedPostEntryKeys = new Set<number>();
    const result: PlacedEvent[] = [];
    for (const entry of placed) {
        const { event } = entry;
        if (!isMidiNoteEvent(event)) {
            result.push(entry);
            continue;
        }
        const key = noteKey(event);
        if (entry.scope === 'later-passes') {
            if (event.isNoteOn) {
                wrappedStrikeFrames.set(key, frameOf(event));
                result.push(entry);
                continue;
            }
            const struck = wrappedStrikeFrames.get(key);
            wrappedStrikeFrames.delete(key);
            if (struck === undefined) {
                result.push(entry);
                continue;
            }
            result.push(trimReleaseBeforeStrike({ entry, event, struck, strikes: everyPassStrikes, sampleRate }));
            continue;
        }
        if (entry.scope === 'post-entry-pass') {
            if (event.isNoteOn) {
                const strikeFrame = frameOf(event);
                const insideLaterPassNote = laterPassIntervals.some(
                    (interval) =>
                        interval.key === key && interval.startFrame <= strikeFrame && strikeFrame < interval.endFrame
                );
                if (insideLaterPassNote) {
                    droppedPostEntryKeys.add(key);
                    continue;
                }
                postEntryStrikeFrames.set(key, strikeFrame);
                result.push(entry);
                continue;
            }
            if (droppedPostEntryKeys.delete(key)) {
                continue;
            }
            const struck = postEntryStrikeFrames.get(key);
            postEntryStrikeFrames.delete(key);
            if (struck === undefined) {
                result.push(entry);
                continue;
            }
            result.push(trimReleaseBeforeStrike({ entry, event, struck, strikes: laterPassStrikes, sampleRate }));
            continue;
        }
        result.push(entry);
    }
    return result;
}

/**
 * Place one target's events in the pass, sorted as the projection sorts them.
 *
 * A release follows its strike: it takes the strike's scope and is moved by the
 * strike's own shift, so a wrapped note wraps whole and a note that only rings
 * past the seam keeps the release the seam already gives it. Every other event,
 * a channel message included, is placed on its own written time, so a
 * controller the delay pushes past the loop end wraps as a strike does. The
 * shift a release takes from its strike is a whole number of frames.
 */
function placeTargetEvents(
    events: readonly LiveMidiEvent[],
    delayFrames: number,
    sampleRate: number,
    loop?: LoopPassRegion | null
): Readonly<{ events: LiveMidiEvent[]; passScopes: LoopPassScope[] }> {
    function frameOf(event: LiveMidiEvent): number {
        return secondsToFrames(event.time, sampleRate);
    }
    const strikes = new Map<number, StrikePlacement>();
    const placed = events.map((event): PlacedEvent => {
        if (!isMidiNoteEvent(event)) {
            return placeOnOwnTime(event, delayFrames, sampleRate, loop);
        }
        const strike = event.isNoteOn ? undefined : strikes.get(noteKey(event));
        if (strike) {
            strikes.delete(noteKey(event));
            return {
                event: { ...event, time: (frameOf(event) + strike.shiftFrames) / sampleRate },
                scope: strike.scope,
            };
        }
        const entry = placeOnOwnTime(event, delayFrames, sampleRate, loop);
        if (event.isNoteOn) {
            strikes.set(noteKey(event), { shiftFrames: frameOf(entry.event) - frameOf(event), scope: entry.scope });
        }
        return entry;
    });
    const resolved = endWrappedNotesBeforeLoopStrikes(placed, sampleRate);
    resolved.sort((left, right) => compareMidiEventsOnFrames(left.event, right.event, sampleRate));
    return { events: resolved.map((entry) => entry.event), passScopes: resolved.map((entry) => entry.scope) };
}

/**
 * Move every note of a target by its strip's compensation, once, here.
 *
 * Not in the projection: the export calls that projection too and adds its own
 * shift (`projectNativeOfflineMidiCommands`), so a shift inside it would move
 * an exported note twice. The figure is read as the audio programme reads its
 * clips' (`readLiveGraphProgramme`), so a strip's notes and clips keep the
 * offset they have in the mix.
 *
 * Across a loop seam the delay wraps (`placeDelayedInLoopPass`): what it pushes
 * past the loop end sounds at the next pass's start, and what it carries in
 * from before the loop start sounds on the entry pass alone.
 */
function compensateTargets(
    targets: LiveMidiProgramme['targets'],
    compensationDelayFrames: (stripId: string) => number,
    sampleRate: number,
    loop?: LoopPassRegion | null
): LiveMidiReadTarget[] {
    return targets.map((entry) => ({
        ...entry,
        ...placeTargetEvents(entry.events, compensationDelayFrames(entry.target.trackId), sampleRate, loop),
    }));
}

const EMPTY_PROGRAMME: Omit<LiveMidiProgrammeRead, 'probabilitySeed'> = {
    targets: [],
    exclusions: [],
    nativeVoicedStripIds: new Set(),
};

export function readLiveMidiProgramme(input: ReadLiveMidiProgrammeInput): LiveMidiProgrammeRead {
    const midi = midiStore.value;
    const probabilitySeed = midi?.probabilitySeed ?? 0;
    const { project } = offlinePpqEndpointProjectorState;
    const {
        createProjector,
        createChordPitchProjector,
        selectProbability,
        resolveArticulationId,
        projectClipControllers,
        projectChannelBend,
    } = offlineMidiEventProjectorState;
    if (!midi || !project || !createProjector || !selectProbability) {
        return { ...EMPTY_PROGRAMME, probabilitySeed };
    }
    const hostedStripIds = carriedEngineHostedStripIds(input.carriedStripIds, input.stripTracks);
    // The one place the delay crosses from seconds to frames on the MIDI path:
    // every stamp it moves, the admission span it shifts and the entry chase it
    // is taken off take these whole frames and never convert it again.
    function compensationDelayFrames(stripId: string): number {
        const delaySeconds =
            input.compensationDelaysByStripId?.get(stripId) ?? getCompensationDelay(stripId, undefined, hostedStripIds);
        return secondsToFrames(delaySeconds, input.sampleRate);
    }
    const projected = projectLiveMidiProgramme({
        stripTracks: input.stripTracks,
        attachedInstanceIds: input.attachedInstanceIds,
        carriedStripIds: input.carriedStripIds,
        bakedStripIds: bakedStripIds({
            stripTracks: input.stripTracks,
            readBuffer: (bufferId) => audioBufferCache.get(bufferId),
        }),
        notesByClipId: midi.notesByClipId,
        takeLanes: takeLaneStore.value,
        tempoTimeline: liveTempoTimeline,
        probabilitySeed,
        defaultTempo: transportStore.value?.tempo ?? DEFAULT_TEMPO_BPM,
        sampleRate: input.sampleRate,
        changes: tempoMapStore.value?.changes ?? [],
        projectPpqEndpoints: project,
        projectMidiEvents: createProjector(),
        selectProbability,
        projectChordPitch: createChordPitchProjector?.() ?? null,
        resolveArticulationId,
        hostedChannelMessages: {
            ccByClipId: midi.ccByClipId,
            pitchBendByClipId: midi.pitchBendByClipId,
            projectClipControllers,
            projectChannelBend,
            registeredParameterChase: registeredParameterChase.read('readLiveMidiProgramme'),
        },
        span: input.span,
        spanForStrip: (stripId) =>
            admissionSpan(input.span, compensationDelayFrames(stripId), input.sampleRate, input.loopRegion),
        chaseForStrip: (stripId) => ({
            loopStartSeconds: input.loopRegion?.startSeconds ?? null,
            compensationDelayFrames: compensationDelayFrames(stripId),
        }),
    });
    return {
        ...projected,
        targets: compensateTargets(projected.targets, compensationDelayFrames, input.sampleRate, input.loopRegion),
        probabilitySeed,
    };
}
