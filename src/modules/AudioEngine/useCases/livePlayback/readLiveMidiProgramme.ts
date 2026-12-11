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
import { offlineMidiEventProjectorState } from '../../repositories/offlineScheduler/offlineMidiEventProjectorState';
import { offlinePpqEndpointProjectorState } from '../../repositories/offlineScheduler/offlinePpqEndpointProjectorState';
import { audioBufferCache } from '../../stores/audioBufferCache';
import { getCompensationDelay } from '../latencyCompensation/compensation/getCompensationDelay';
import { registeredParameterChase } from '../registeredParameterChase';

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
     * The region the engine wraps this pass over, on the engine's whole frames
     * (`loopFrameSeconds`), or `null` when it plays straight through. Every
     * comparison against it is made on frames.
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

/**
 * The span one strip's notes are admitted against, by written time.
 *
 * Straight through, a note is admitted by where it sounds, so the span moves by
 * the delay. A looping pass admits the loop's own material whole, because what
 * the delay pushes past the loop end wraps to the next pass's start, and the
 * lead-in the delay carries into the loop only when the pass enters from before
 * the loop start. The span is moved by the delay's whole frames, on frames.
 */
function admissionSpan(
    span: LiveMidiSpan,
    delayFrames: number,
    sampleRate: number,
    loop?: LoopPassRegion | null
): LiveMidiSpan {
    const startFrame = secondsToFrames(span.startSeconds, sampleRate);
    const writtenStartSeconds = (startFrame - delayFrames) / sampleRate;
    if (!loop) {
        const endFrame = secondsToFrames(span.endSeconds, sampleRate);
        return { startSeconds: writtenStartSeconds, endSeconds: (endFrame - delayFrames) / sampleRate };
    }
    const entersFromBefore = startFrame < secondsToFrames(loop.startSeconds, sampleRate);
    return {
        startSeconds: entersFromBefore ? writtenStartSeconds : loop.startSeconds,
        endSeconds: loop.endSeconds,
    };
}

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

function loopStrikesOf(placed: readonly PlacedEvent[]): AudioGraphMidiNoteEvent[] {
    return placed.flatMap(({ event, scope }) =>
        scope === 'every-pass' && isMidiNoteEvent(event) && event.isNoteOn ? [event] : []
    );
}

/**
 * End each wrapped note one frame before the loop's own next strike of its key.
 *
 * The projection resolves same-key overlaps on written times, where a note near
 * the loop end and one near its start never meet; wrapped, they share the next
 * pass, and the engine holds one bit per key. The wrapped strike always comes
 * first, because its overshoot past the loop end is shorter than the delay
 * every loop strike carries, so only the wrapped release moves. Compared and
 * moved on whole frames.
 */
function endWrappedNotesBeforeLoopStrikes(placed: readonly PlacedEvent[], sampleRate: number): PlacedEvent[] {
    function frameOf(event: LiveMidiEvent): number {
        return secondsToFrames(event.time, sampleRate);
    }
    const loopStrikes = loopStrikesOf(placed);
    const wrappedStrikeFrames = new Map<number, number>();
    return placed.map((entry) => {
        const { event } = entry;
        if (entry.scope !== 'later-passes' || !isMidiNoteEvent(event)) {
            return entry;
        }
        if (event.isNoteOn) {
            wrappedStrikeFrames.set(noteKey(event), frameOf(event));
            return entry;
        }
        const struck = wrappedStrikeFrames.get(noteKey(event));
        wrappedStrikeFrames.delete(noteKey(event));
        if (struck === undefined) {
            return entry;
        }
        const nextLoopStrike = loopStrikes.find(
            (strike) =>
                noteKey(strike) === noteKey(event) && frameOf(strike) > struck && frameOf(strike) < frameOf(event)
        );
        if (!nextLoopStrike) {
            return entry;
        }
        // A note lasts at least one frame, as `resolveSameKeyOverlaps` keeps it.
        const releaseFrame = Math.max(frameOf(nextLoopStrike) - 1, struck + 1);
        return { ...entry, event: { ...event, time: releaseFrame / sampleRate } };
    });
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
