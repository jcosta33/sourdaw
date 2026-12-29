import { projectCommittedGroove } from '#/modules/MIDI/useCases';
import {
    CLIP_LOOP_WINDOW_BEAT_TOLERANCE,
    isBeatInEnabledClipLoopWindow,
    resolveClipLoopOriginAdvance,
} from '#/utils/clipLoopOrigin';
import {
    LOOP_PASS_GROOVE_INSTANCE_SUFFIX,
    LOOP_PASS_OVERFLOW_INSTANCE_SUFFIX,
    loopPassGrooveDisplacedNoteStartBeat,
    loopPassNoteEndBeat,
    loopPassNoteOverflowBeats,
    loopPassProducedNoteStartBeat,
    passSegmentSoundingEndBeat,
} from '#/utils/loopPassNoteSegments';

import { beatToSamples, getTempoAtBeat, type TempoChange } from '../../models/TempoMap';
import { type TransportState } from '../../models/TransportState';

import { type LiveYeastIteration, type LiveYeastNote } from './liveYeastNoteContract';
import { type LiveMidiProcessorEvent } from './liveMidiProcessor';

export type LiveYeastRackPlanInput = {
    iterations: readonly LiveYeastIteration[];
    changes: readonly TempoChange[];
    transport: TransportState;
    sampleRate: number;
};

export type LiveYeastBlock = { fromBeat: number; toBeat: number };

export type LiveYeastRackInstanceRecords = {
    headCutBeatsByInstance: ReadonlyMap<string, number>;
    sequencerGroovedInstances: ReadonlySet<string>;
};

export type LiveYeastRackPlanner = {
    planBlock(block: LiveYeastBlock): LiveMidiProcessorEvent[];
    instanceRecords(): LiveYeastRackInstanceRecords;
};

type RackPlanningState = LiveYeastRackPlanInput & {
    headCutBeatsByInstance: Map<string, number>;
    sequencerGroovedInstances: Set<string>;
};

/** One note a pass hands the rack: a segment of a source note, by its own instance. */
type LivePassSegment = {
    instanceId: string;
    startBeat: number;
    endBeat: number;
    velocity: number;
    /** How far into its source note the segment begins. */
    headCutBeats: number;
    /** Set when the project groove was applied before the rack; it is not applied again. */
    sequencerGrooveApplied?: boolean;
};

type LivePassGeometry = {
    noteId: string;
    passStartBeat: number;
    loopLengthBeats: number;
    clipHeadBeat: number | undefined;
};

type LivePassPlacement = LivePassGeometry & {
    loops: boolean;
    audibleStartBeat: number;
    passNoteStartBeat: number;
    passNoteEndBeat: number;
    overflowBeats: number;
};

type LiveSegmentEventContext = {
    block: LiveYeastBlock;
    changes: readonly TempoChange[];
    transport: TransportState;
    sampleRate: number;
    routeId: string;
    channel: number;
    pitch: number;
    /** The note-on's duration when the pass does not loop; a looped segment's is its own length. */
    durationPpq: number | undefined;
    clipEndBeat: number | undefined;
};

/** A head off the grid opens the first pass before the clip does; the clip head cuts what that pass places ahead of it. */
function cutLiveSegmentAtClipHead(segment: LivePassSegment, clipHeadBeat: number | undefined): LivePassSegment {
    let cutBeats = 0;
    if (clipHeadBeat !== undefined) {
        cutBeats = Math.max(0, clipHeadBeat - segment.startBeat);
    }
    return { ...segment, startBeat: segment.startBeat + cutBeats, headCutBeats: segment.headCutBeats + cutBeats };
}

/** The segment cut at its pass's sounding end, or none when nothing of it sounds (`passSegmentSoundingEndBeat`). */
function cutLiveSegmentAtSoundingEnd(segment: LivePassSegment, soundingEndBeat: number): LivePassSegment[] {
    const endBeat = passSegmentSoundingEndBeat(segment.startBeat, segment.endBeat, soundingEndBeat);
    if (endBeat === undefined) {
        return [];
    }
    return [{ ...segment, endBeat }];
}

/**
 * The pass segment as the rack is handed it. Where the project groove would
 * move its start out of its pass (`loopPassGrooveDisplacedNoteStartBeat`),
 * the segment is placed where the loop puts it, grooved, and what then rings
 * past the pass end is its own note struck on the pass head. The project
 * groove follows the rack, and by the time the rack returns this note the
 * windows of its pass may have played the beat it lands on, so the placement
 * happens before the rack, where the window holding each landing owns it, as
 * the bounce places it. Otherwise the segment is handed on unchanged.
 */
function placeProjectGrooveDisplacement(
    segment: LivePassSegment,
    { noteId, passStartBeat, loopLengthBeats, clipHeadBeat }: LivePassGeometry
): LivePassSegment[] {
    const [groovedNote] = projectCommittedGroove({
        events: [{ id: noteId, startBeat: segment.startBeat, velocity: segment.velocity }],
        consumerType: 'sequencer',
        consumerId: 'project',
    });
    const displacedStartBeat =
        groovedNote && loopPassGrooveDisplacedNoteStartBeat(groovedNote.startBeat, passStartBeat, loopLengthBeats);
    if (!groovedNote || displacedStartBeat === undefined) {
        return [segment];
    }
    const durationBeats = segment.endBeat - segment.startBeat;
    const displacedEndBeat = loopPassNoteEndBeat(displacedStartBeat, durationBeats, passStartBeat, loopLengthBeats);
    const overflowBeats = loopPassNoteOverflowBeats(displacedStartBeat, durationBeats, passStartBeat, loopLengthBeats);
    const displacedInstanceId = `${segment.instanceId}${LOOP_PASS_GROOVE_INSTANCE_SUFFIX}`;
    const placedSegments = [
        cutLiveSegmentAtClipHead(
            {
                instanceId: displacedInstanceId,
                startBeat: displacedStartBeat,
                endBeat: displacedEndBeat,
                velocity: groovedNote.velocity,
                headCutBeats: segment.headCutBeats,
                sequencerGrooveApplied: true,
            },
            clipHeadBeat
        ),
    ];
    if (overflowBeats > 0) {
        placedSegments.push(
            cutLiveSegmentAtClipHead(
                {
                    instanceId: `${displacedInstanceId}${LOOP_PASS_OVERFLOW_INSTANCE_SUFFIX}`,
                    startBeat: passStartBeat,
                    endBeat: passStartBeat + overflowBeats,
                    velocity: groovedNote.velocity,
                    headCutBeats: segment.headCutBeats + displacedEndBeat - displacedStartBeat,
                    sequencerGrooveApplied: true,
                },
                clipHeadBeat
            )
        );
    }
    return placedSegments;
}

/** Records what the rack's output needs to know of a segment's instance: the cut it begins with, and a groove already applied. */
function recordLiveSegmentInstance(
    { instanceId, headCutBeats, sequencerGrooveApplied }: LivePassSegment,
    headCutBeatsByInstance: Map<string, number>,
    sequencerGroovedInstances: Set<string>
): void {
    if (headCutBeats > 0) {
        headCutBeatsByInstance.set(instanceId, headCutBeats);
    }
    if (sequencerGrooveApplied === true) {
        sequencerGroovedInstances.add(instanceId);
    }
}

/**
 * Whether the block owns a release at `endBeat`: the block whose `[from, to)` holds it, except on the clip's
 * closing line, where the block with `from < clipEnd <= to` (the last the clip plays in) owns it. A window that
 * opens on the clip end no longer schedules the clip, so a release there would otherwise reach no live block,
 * while the bounce hands it to the rack; an inner loop seam stays half-open.
 */
function ownsLiveRelease(
    endBeat: number,
    block: LiveYeastBlock,
    clipEndBeat: number | undefined
): boolean {
    if (clipEndBeat !== undefined && Math.abs(endBeat - clipEndBeat) <= CLIP_LOOP_WINDOW_BEAT_TOLERANCE) {
        return clipEndBeat > block.fromBeat && clipEndBeat <= block.toBeat;
    }
    return endBeat >= block.fromBeat && endBeat < block.toBeat;
}

/**
 * Hands the rack the segment's note-on this block owns, the one whose beat lies in `[from, to)`, and the
 * note-off it owns (`ownsLiveRelease`).
 */
function pushLiveSegmentEvents(
    inputEvents: LiveMidiProcessorEvent[],
    { instanceId, startBeat, endBeat, velocity }: LivePassSegment,
    {
        block,
        changes,
        transport,
        sampleRate,
        routeId,
        channel,
        pitch,
        durationPpq,
        clipEndBeat,
    }: LiveSegmentEventContext
): void {
    const noteStartSamples = beatToSamples(changes, startBeat, transport.tempo, sampleRate);
    const noteEndSamples = beatToSamples(changes, endBeat, transport.tempo, sampleRate);
    if (startBeat >= block.fromBeat && startBeat < block.toBeat) {
        inputEvents.push({
            timeSamples: noteStartSamples,
            durationSamples: Math.max(0, noteEndSamples - noteStartSamples),
            durationPpq: durationPpq ?? endBeat - startBeat,
            trackId: routeId,
            sourceEventId: `${instanceId}:on`,
            noteInstanceId: instanceId,
            timePpq: startBeat,
            tempoBpm: getTempoAtBeat(changes, startBeat, transport.tempo),
            kind: { type: 'noteOn', channel, note: pitch, velocity },
        });
    }
    if (ownsLiveRelease(endBeat, block, clipEndBeat)) {
        inputEvents.push({
            timeSamples: noteEndSamples,
            trackId: routeId,
            sourceEventId: `${instanceId}:off`,
            noteInstanceId: instanceId,
            timePpq: endBeat,
            tempoBpm: getTempoAtBeat(changes, endBeat, transport.tempo),
            kind: { type: 'noteOff', channel, note: pitch },
        });
    }
}

// #5198 — the loop window owns membership on the row's stored figure, the
// same relative beat the synth path's admission reads. A descriptor without
// the clip's anchor pair predates the field and admits without the window.
function sourceNoteAdmitted(iteration: LiveYeastIteration, sourceNote: LiveYeastNote): boolean {
    if (iteration.clipStartBeat === undefined) {
        return true;
    }
    return isBeatInEnabledClipLoopWindow({
        relativeBeat: sourceNote.startBeat - iteration.midiOffsetBeats,
        startBeat: iteration.clipStartBeat,
        loopOriginBeat: iteration.loopOriginBeat,
        loopLengthBeats: iteration.loopLengthBeats ?? 0,
        loopEnabled: iteration.loopEnabled === true,
    });
}

function groovedSourceNote(iteration: LiveYeastIteration, sourceNote: LiveYeastNote): LiveYeastNote | null {
    const [groovedNote] = projectCommittedGroove({
        events: [sourceNote],
        consumerType: 'clip',
        consumerId: iteration.clipId,
    });
    return groovedNote ?? null;
}

// #4655 — own the note at its audible beat, the same coordinate every other
// path uses: `iterationStartBeat + startBeat − midiOffsetBeats`, plus the trim
// advance on the anchor's pass grid. The offset locates the content inside the
// clip. A non-looped clip clamps a displaced start to the iteration start and
// keeps its original end, up to where the pass stops sounding. A looped clip
// re-anchors by the loop, keeps at most one loop of its length and hands a tail
// past the pass end to the rack as its own note struck on the pass head.
function placeLivePass(
    iteration: LiveYeastIteration,
    sourceNote: LiveYeastNote,
    groovedNote: LiveYeastNote
): LivePassPlacement {
    const loopLengthBeats = iteration.loopLengthBeats ?? 0;
    let loopAdvanceBeats = 0;
    if (iteration.clipStartBeat !== undefined) {
        loopAdvanceBeats = resolveClipLoopOriginAdvance({
            startBeat: iteration.clipStartBeat,
            loopOriginBeat: iteration.loopOriginBeat,
            loopEnabled: iteration.loopEnabled === true,
        });
    }
    const audibleStartBeat =
        iteration.iterationStartBeat + loopAdvanceBeats + groovedNote.startBeat - iteration.midiOffsetBeats;
    const loops = iteration.loopEnabled === true && loopLengthBeats > 0;
    const passStartBeat = iteration.iterationStartBeat;
    let passNoteStartBeat = Math.max(audibleStartBeat, passStartBeat);
    if (loops) {
        passNoteStartBeat = loopPassProducedNoteStartBeat(audibleStartBeat, passStartBeat, loopLengthBeats);
    }
    let passNoteEndBeat = audibleStartBeat + groovedNote.duration;
    if (loops) {
        passNoteEndBeat = loopPassNoteEndBeat(passNoteStartBeat, groovedNote.duration, passStartBeat, loopLengthBeats);
    }
    let overflowBeats = 0;
    if (loops) {
        overflowBeats = loopPassNoteOverflowBeats(
            passNoteStartBeat,
            groovedNote.duration,
            passStartBeat,
            loopLengthBeats
        );
    }
    let clipHeadBeat: number | undefined;
    if (loops) {
        clipHeadBeat = iteration.clipStartBeat;
    }
    return {
        noteId: sourceNote.id,
        passStartBeat,
        loopLengthBeats,
        clipHeadBeat,
        loops,
        audibleStartBeat,
        passNoteStartBeat,
        passNoteEndBeat,
        overflowBeats,
    };
}

function buildRackSegments(
    iteration: LiveYeastIteration,
    sourceNote: LiveYeastNote,
    groovedNote: LiveYeastNote,
    placement: LivePassPlacement
): LivePassSegment[] {
    const sourceInstanceId = `${iteration.routeId}:${sourceNote.id}`;
    let headCutBeats = 0;
    if (!placement.loops) {
        headCutBeats = placement.passNoteStartBeat - placement.audibleStartBeat;
    }
    const passSegments: LivePassSegment[] = [
        cutLiveSegmentAtClipHead(
            {
                instanceId: sourceInstanceId,
                startBeat: placement.passNoteStartBeat,
                endBeat: placement.passNoteEndBeat,
                velocity: groovedNote.velocity,
                headCutBeats,
            },
            placement.clipHeadBeat
        ),
    ];
    if (placement.overflowBeats > 0) {
        passSegments.push(
            cutLiveSegmentAtClipHead(
                {
                    instanceId: `${sourceInstanceId}${LOOP_PASS_OVERFLOW_INSTANCE_SUFFIX}`,
                    startBeat: placement.passStartBeat,
                    endBeat: placement.passStartBeat + placement.overflowBeats,
                    velocity: groovedNote.velocity,
                    headCutBeats: placement.passNoteEndBeat - placement.passNoteStartBeat,
                },
                placement.clipHeadBeat
            )
        );
    }
    const rackSegments: LivePassSegment[] = [];
    for (const passSegment of passSegments) {
        let grooveSegments: LivePassSegment[];
        if (placement.loops) {
            grooveSegments = placeProjectGrooveDisplacement(passSegment, placement);
        } else {
            grooveSegments = [passSegment];
        }
        for (const grooveSegment of grooveSegments) {
            rackSegments.push(...cutLiveSegmentAtSoundingEnd(grooveSegment, iteration.iterationEndBeat));
        }
    }
    return rackSegments;
}

function planSourceNote({
    state,
    block,
    iteration,
    sourceNote,
    inputEvents,
}: {
    state: RackPlanningState;
    block: LiveYeastBlock;
    iteration: LiveYeastIteration;
    sourceNote: LiveYeastNote;
    inputEvents: LiveMidiProcessorEvent[];
}): void {
    if (!sourceNoteAdmitted(iteration, sourceNote)) {
        return;
    }
    const groovedNote = groovedSourceNote(iteration, sourceNote);
    if (!groovedNote) {
        return;
    }
    const placement = placeLivePass(iteration, sourceNote, groovedNote);
    const rackSegments = buildRackSegments(iteration, sourceNote, groovedNote, placement);
    let durationPpq: number | undefined;
    if (!placement.loops) {
        durationPpq = Math.max(
            0,
            Math.min(groovedNote.duration, iteration.iterationEndBeat - placement.audibleStartBeat)
        );
    }
    const eventContext: LiveSegmentEventContext = {
        block,
        changes: state.changes,
        transport: state.transport,
        sampleRate: state.sampleRate,
        routeId: iteration.routeId,
        channel: sourceNote.channel ?? 0,
        pitch: groovedNote.pitch,
        durationPpq,
        clipEndBeat: iteration.clipEndBeat,
    };
    for (const rackSegment of rackSegments) {
        recordLiveSegmentInstance(
            rackSegment,
            state.headCutBeatsByInstance,
            state.sequencerGroovedInstances
        );
        pushLiveSegmentEvents(inputEvents, rackSegment, eventContext);
    }
}

function planBlockFor(
    state: RackPlanningState,
    block: LiveYeastBlock
): LiveMidiProcessorEvent[] {
    const inputEvents: LiveMidiProcessorEvent[] = [];
    for (const iteration of state.iterations) {
        for (const sourceNote of iteration.sourceNotes) {
            planSourceNote({ state, block, iteration, sourceNote, inputEvents });
        }
    }
    return inputEvents;
}

export function createLiveYeastRackPlanner(input: LiveYeastRackPlanInput): LiveYeastRackPlanner {
    const state: RackPlanningState = {
        ...input,
        headCutBeatsByInstance: new Map(),
        sequencerGroovedInstances: new Set(),
    };

    function planBlock(block: LiveYeastBlock): LiveMidiProcessorEvent[] {
        return planBlockFor(state, block);
    }

    function instanceRecords(): LiveYeastRackInstanceRecords {
        return {
            headCutBeatsByInstance: state.headCutBeatsByInstance,
            sequencerGroovedInstances: state.sequencerGroovedInstances,
        };
    }

    return { planBlock, instanceRecords };
}
