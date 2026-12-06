import { isPedalControllerLift } from '#/utils/pianoPedalController';

import { type MidiTakeSourceSnapshot } from '../../events/midiClipDataSnapshots';
import { type MidiCC, type MidiNote, type MidiPitchBend } from '../../models/MidiNote';
import { SAME_BEAT_TOLERANCE } from '../../models/SameBeatTolerance';
import { projectMidiClipWindow } from '../../services/projectMidiClipWindow';
import {
    isRegisteredParameterController,
    reconcileRegisteredParameterMessages,
} from '../../services/registeredParameterState';
import { sliceMidiNoteExtent } from '../../services/sliceMidiNoteExtent';
import {
    frozenMidiTakeRepeats,
    frozenMidiTakeSourceBeat,
    type FrozenMidiTakeRepeat,
} from '../../stores/frozenMidiTakeRepeats';
import { projectFrozenMidiTakeWindow } from '../../stores/projectFrozenMidiTakeWindow';
import { selectMidiNotesForRecordingPass } from '../../stores/selectMidiNotesForRecordingPass';

import { createStoredBendRangeReader } from './createStoredBendRangeReader';
import { type hasFrozenMidiBendOwnerInversion } from './hasFrozenMidiBendOwnerInversion';

type PrecedingTimelineBend = Parameters<typeof hasFrozenMidiBendOwnerInversion>[0]['prePrecedingPitchBends'][number];

type MaterializeFrozenMidiTakeRowsInput = {
    readonly source: MidiTakeSourceSnapshot;
    readonly recordingPassIndex?: number;
    readonly fragmentStartBeat?: number;
    readonly fragmentEndBeat?: number;
    readonly loopEnabled?: boolean;
    readonly loopLength?: number;
    readonly clipOrder?: number;
};

type MaterializedFrozenMidiTakeRows = {
    readonly notes: readonly MidiNote[];
    readonly controlChanges: readonly MidiCC[];
    readonly pitchBends: readonly MidiPitchBend[];
    readonly fragmentStartInSource: number;
    readonly repeats: readonly FrozenMidiTakeRepeat[];
    readonly preFlattenPitchBends: readonly PrecedingTimelineBend[];
};

type FrozenWindowGeometry = {
    readonly fragmentStartInSource: number;
    readonly repeats: readonly FrozenMidiTakeRepeat[];
    readonly droppedTrailingRepeats: readonly FrozenMidiTakeRepeat[];
    readonly repeatMaxEndInSource: number | undefined;
    readonly lastRepeatEndInSource: number | undefined;
    readonly emptyRepeats: boolean;
};

function capNoteToLoopLength(note: MidiNote, loopLengthBeats: number): MidiNote {
    if (note.duration <= loopLengthBeats) {
        return note;
    }
    return sliceMidiNoteExtent(note, { fromOffset: 0, duration: loopLengthBeats });
}

function clipNoteToReadBounds(note: MidiNote, readStart: number, readEnd: number): MidiNote | null {
    if (note.duration === 0) {
        return note.startBeat >= readStart && note.startBeat < readEnd ? note : null;
    }
    const clippedStart = Math.max(note.startBeat, readStart);
    const clippedEnd = Math.min(note.startBeat + note.duration, readEnd);
    if (clippedEnd <= clippedStart) {
        return null;
    }
    return {
        ...sliceMidiNoteExtent(note, {
            fromOffset: clippedStart - note.startBeat,
            duration: clippedEnd - clippedStart,
        }),
        startBeat: clippedStart,
    };
}

function resolveLoopCapBeats(geometry: FrozenWindowGeometry): number | undefined {
    const firstRepeat = geometry.repeats[0];
    return firstRepeat?.loops ? firstRepeat.strideBeats : undefined;
}

function hasDroppedWrappedTail(capped: MidiNote, clipped: MidiNote, loopEndSourceBeat: number): boolean {
    return capped.startBeat < loopEndSourceBeat && clipped.startBeat >= loopEndSourceBeat - SAME_BEAT_TOLERANCE;
}

function materializeFrozenNotes(
    input: MaterializeFrozenMidiTakeRowsInput,
    geometry: FrozenWindowGeometry,
    loopCapBeats: number | undefined
): readonly MidiNote[] | null {
    const { source, recordingPassIndex } = input;
    const passNotes = selectMidiNotesForRecordingPass(source.rows.notes.value, recordingPassIndex);
    if (source.readStartBeat === undefined && source.readEndBeat === undefined) {
        return passNotes;
    }
    const readStart = source.readStartBeat ?? Number.NEGATIVE_INFINITY;
    const readEnd = source.readEndBeat ?? Number.POSITIVE_INFINITY;
    const loopEndSourceBeat = loopCapBeats !== undefined ? geometry.fragmentStartInSource + loopCapBeats : undefined;
    const notes: MidiNote[] = [];
    for (const note of passNotes) {
        const capped = loopCapBeats !== undefined ? capNoteToLoopLength(note, loopCapBeats) : note;
        const clipped = clipNoteToReadBounds(capped, readStart, readEnd);
        if (!clipped) {
            continue;
        }
        if (loopEndSourceBeat !== undefined && hasDroppedWrappedTail(capped, clipped, loopEndSourceBeat)) {
            return null;
        }
        notes.push(clipped);
    }
    return notes;
}

function resolveFrozenWindowGeometry(input: MaterializeFrozenMidiTakeRowsInput): FrozenWindowGeometry {
    const { source, fragmentStartBeat, fragmentEndBeat, loopEnabled, loopLength } = input;
    if (fragmentStartBeat === undefined || fragmentEndBeat === undefined) {
        return {
            fragmentStartInSource: source.sourceEntryBeat,
            repeats: [],
            droppedTrailingRepeats: [],
            repeatMaxEndInSource: undefined,
            lastRepeatEndInSource: undefined,
            emptyRepeats: false,
        };
    }
    const fragmentStartInSource = frozenMidiTakeSourceBeat(source, fragmentStartBeat);
    // Drop zero-/float-overshoot trailing repeats (matches `countPasses` in `listClipControllerPasses`),
    // while keeping Pass 0 and tracking dropped trailing repeats to refuse if they emit controls pre-flatten.
    const allRepeats = frozenMidiTakeRepeats(
        source,
        { startBeat: fragmentStartBeat, endBeat: fragmentEndBeat, loopEnabled, loopLength },
        fragmentStartBeat,
        fragmentEndBeat
    );
    const repeats: FrozenMidiTakeRepeat[] = [];
    const droppedTrailingRepeats: FrozenMidiTakeRepeat[] = [];
    for (let index = 0; index < allRepeats.length; index++) {
        const repeat = allRepeats[index];
        if (!repeat) {
            continue;
        }
        if (index === 0 || repeat.endBeat - repeat.startBeat > SAME_BEAT_TOLERANCE) {
            repeats.push(repeat);
        } else {
            droppedTrailingRepeats.push(repeat);
        }
    }
    const firstRepeat = repeats[0];
    const lastRepeat = repeats.at(-1);
    if (!firstRepeat || !lastRepeat) {
        return {
            fragmentStartInSource,
            repeats,
            droppedTrailingRepeats,
            repeatMaxEndInSource: fragmentStartInSource,
            lastRepeatEndInSource: fragmentStartInSource,
            emptyRepeats: true,
        };
    }
    const repeatSpanBeats = repeats.length > 1 ? firstRepeat.strideBeats : firstRepeat.endBeat - firstRepeat.startBeat;
    const repeatMaxEndInSource = fragmentStartInSource + repeatSpanBeats;
    const lastRepeatEndInSource = fragmentStartInSource + (lastRepeat.endBeat - lastRepeat.startBeat);
    return {
        fragmentStartInSource,
        repeats,
        droppedTrailingRepeats,
        repeatMaxEndInSource,
        lastRepeatEndInSource,
        emptyRepeats: false,
    };
}

function hasMidLoopClosingLiftConflict(
    source: MidiTakeSourceSnapshot,
    geometry: FrozenWindowGeometry,
    closingLineBeat: number | undefined
): boolean {
    const firstRepeat = geometry.repeats[0];
    if (
        closingLineBeat === undefined ||
        source.readEndBeat === undefined ||
        geometry.repeats.length <= 1 ||
        !firstRepeat
    ) {
        return false;
    }
    const loopEndInSource = geometry.fragmentStartInSource + firstRepeat.strideBeats;
    if (closingLineBeat >= loopEndInSource - SAME_BEAT_TOLERANCE) {
        return false;
    }
    const readEndCutoff = source.readEndBeat - SAME_BEAT_TOLERANCE;
    return source.rows.controlChanges.value.some(
        (row) =>
            row.beat >= readEndCutoff &&
            Math.abs(row.beat - closingLineBeat) <= SAME_BEAT_TOLERANCE &&
            isPedalControllerLift(row.controller, row.value)
    );
}

function hasBendRangeMismatch(
    sourceControlChanges: readonly MidiCC[],
    nextControlChanges: readonly MidiCC[],
    bends: readonly { readonly channel: number; readonly sourceBeat: number; readonly nextBeat: number }[]
): boolean {
    if (bends.length === 0) {
        return false;
    }
    const readOriginalRange = createStoredBendRangeReader(sourceControlChanges);
    const readNextRange = createStoredBendRangeReader(nextControlChanges);
    return bends.some(
        (bend) => readOriginalRange(bend.channel, bend.sourceBeat) !== readNextRange(bend.channel, bend.nextBeat)
    );
}

function projectRowsAtSourceHead({
    sourceControlChanges,
    endFilteredCcs,
    endFilteredBends,
    rpnBeforeHead,
    headBeat,
    readEnd,
    closingLineBeat,
}: {
    sourceControlChanges: readonly MidiCC[];
    endFilteredCcs: readonly MidiCC[];
    endFilteredBends: readonly MidiPitchBend[];
    rpnBeforeHead: readonly MidiCC[];
    headBeat: number;
    readEnd: number;
    closingLineBeat: number | undefined;
}): { controlChanges: readonly MidiCC[]; pitchBends: readonly MidiPitchBend[] } | null {
    const readEndCutoff = readEnd - SAME_BEAT_TOLERANCE;
    const visibleCcs = endFilteredCcs.filter((row) => row.beat < readEndCutoff);
    const closingCcs: MidiCC[] = [];
    if (closingLineBeat !== undefined) {
        for (const row of endFilteredCcs) {
            if (row.beat >= readEndCutoff) {
                closingCcs.push({ ...row, beat: closingLineBeat });
            }
        }
    }
    const projected = projectMidiClipWindow({
        notes: [],
        controlChanges: visibleCcs,
        pitchBends: endFilteredBends.map((bend) => ({ ...bend, sourceRecordedBeat: bend.beat })),
        window: {
            beatOffset: 0,
            timelineStartBeat: headBeat,
            visibleStartBeat: headBeat,
            visibleEndBeat: readEnd,
        },
        carriesRegisteredParameterLanes: false,
    });
    const syntheticRpns: MidiCC[] = reconcileRegisteredParameterMessages({
        current: [],
        target: rpnBeforeHead,
    }).map((message, index) => ({
        ...message,
        id: `frozen-rpn-${index}`,
        beat: headBeat,
    }));
    const nextControlChanges = [...syntheticRpns, ...projected.controlChanges, ...closingCcs];

    // Collapsing a carried bend onto `headBeat` alongside reconciled RPN state is lossless
    // only when every bend still evaluates under the exact RPN 0 range it was recorded with.
    const bendRangeChanged = hasBendRangeMismatch(
        sourceControlChanges,
        nextControlChanges,
        projected.pitchBends.map((bend) => ({
            channel: bend.channel,
            sourceBeat: bend.sourceRecordedBeat,
            nextBeat: bend.beat,
        }))
    );
    if (bendRangeChanged) {
        return null;
    }

    const nextPitchBends: MidiPitchBend[] = projected.pitchBends.map(
        ({ sourceRecordedBeat: _sourceRecordedBeat, ...bend }) => bend
    );
    return { controlChanges: nextControlChanges, pitchBends: nextPitchBends };
}

function filterControlChangesToReadEnd(
    controlChanges: readonly MidiCC[],
    readEnd: number,
    closingLineBeat: number | undefined
): MidiCC[] {
    return controlChanges.filter((row) => {
        if (row.beat < readEnd - SAME_BEAT_TOLERANCE) {
            return true;
        }
        return (
            closingLineBeat !== undefined &&
            Math.abs(row.beat - closingLineBeat) <= SAME_BEAT_TOLERANCE &&
            isPedalControllerLift(row.controller, row.value)
        );
    });
}

function windowEmitsControls(window: ReturnType<typeof projectFrozenMidiTakeWindow>): boolean {
    if (!window) {
        return false;
    }
    return window.controlChanges.length > 0 || window.closingControlChanges.length > 0 || window.pitchBends.length > 0;
}

function repeatEmitsControls(input: MaterializeFrozenMidiTakeRowsInput, repeat: FrozenMidiTakeRepeat): boolean {
    if (input.fragmentStartBeat === undefined || input.fragmentEndBeat === undefined) {
        return false;
    }
    const window = projectFrozenMidiTakeWindow({
        source: input.source,
        fragment: {
            startBeat: input.fragmentStartBeat,
            endBeat: input.fragmentEndBeat,
            loopEnabled: input.loopEnabled,
            loopLength: input.loopLength,
        },
        recordingPassIndex: input.recordingPassIndex,
        absoluteOccurrenceIndex: repeat.absoluteOccurrenceIndex,
        fromBeat: input.fragmentStartBeat,
        toBeat: input.fragmentEndBeat,
    });
    return windowEmitsControls(window);
}

function isSpanlessSubToleranceRow(row: MidiCC, readEnd: number): boolean {
    return (
        row.beat < readEnd ||
        (Math.abs(row.beat - readEnd) <= SAME_BEAT_TOLERANCE && isPedalControllerLift(row.controller, row.value))
    );
}

function hasSubToleranceEmittedControls(
    input: MaterializeFrozenMidiTakeRowsInput,
    geometry: FrozenWindowGeometry,
    readEnd: number
): boolean {
    const { source, fragmentStartBeat, fragmentEndBeat } = input;
    if (fragmentStartBeat === undefined || fragmentEndBeat === undefined || geometry.repeats.length === 0) {
        if (Math.max(geometry.fragmentStartInSource, source.readStartBeat ?? Number.NEGATIVE_INFINITY) >= readEnd) {
            return false;
        }
        return (
            source.rows.controlChanges.value.some((row) => isSpanlessSubToleranceRow(row, readEnd)) ||
            source.rows.pitchBends.value.some((row) => row.beat < readEnd)
        );
    }
    const checkedRepeats = new Set<FrozenMidiTakeRepeat>(geometry.droppedTrailingRepeats);
    const first = geometry.repeats[0];
    const last = geometry.repeats.at(-1);
    if (first) {
        checkedRepeats.add(first);
    }
    if (last) {
        checkedRepeats.add(last);
    }
    for (const repeat of checkedRepeats) {
        if (repeatEmitsControls(input, repeat)) {
            return true;
        }
    }
    return false;
}

function hasPartialOrDroppedSubToleranceControls(
    input: MaterializeFrozenMidiTakeRowsInput,
    geometry: FrozenWindowGeometry,
    headBeat: number,
    readEnd: number
): boolean {
    if (geometry.droppedTrailingRepeats.some((repeat) => repeatEmitsControls(input, repeat))) {
        return true;
    }
    const lastRepeat = geometry.repeats.at(-1);
    if (!lastRepeat || geometry.lastRepeatEndInSource === undefined) {
        return false;
    }
    const lastWindowEnd = Math.min(geometry.lastRepeatEndInSource, readEnd);
    if (Math.abs(headBeat - lastWindowEnd) <= SAME_BEAT_TOLERANCE) {
        return repeatEmitsControls(input, lastRepeat);
    }
    return false;
}

function resolvePreFlattenClosingLine(
    input: MaterializeFrozenMidiTakeRowsInput,
    geometry: FrozenWindowGeometry,
    readEnd: number
): { granted: boolean; lastVisibleEnd: number | undefined } {
    const { source, fragmentEndBeat } = input;
    const lastRepeat = geometry.repeats.at(-1);
    if (fragmentEndBeat === undefined || !lastRepeat) {
        return { granted: false, lastVisibleEnd: undefined };
    }
    const beatOffset = lastRepeat.passHeadBeat - source.sourceEntryBeat;
    const lastVisibleStart = Math.max(
        lastRepeat.startBeat - beatOffset,
        source.readStartBeat ?? Number.NEGATIVE_INFINITY
    );
    const lastVisibleEnd = Math.min(lastRepeat.endBeat - beatOffset, readEnd);
    const granted =
        lastRepeat.endBeat === fragmentEndBeat &&
        lastVisibleStart < lastVisibleEnd &&
        lastVisibleEnd + beatOffset === fragmentEndBeat;
    return { granted, lastVisibleEnd };
}

function isPostFlattenClosingLift(row: MidiCC, fragmentStartInSource: number, lastRepeatEndInSource: number): boolean {
    return (
        row.beat >= fragmentStartInSource &&
        Math.abs(row.beat - lastRepeatEndInSource) <= SAME_BEAT_TOLERANCE &&
        isPedalControllerLift(row.controller, row.value)
    );
}

function reconcileClosingLine({
    resolved,
    closingLineGranted,
    geometry,
    maxWindowEnd,
}: {
    resolved: { controlChanges: readonly MidiCC[]; pitchBends: readonly MidiPitchBend[] } | null;
    closingLineGranted: boolean;
    geometry: FrozenWindowGeometry;
    maxWindowEnd: number;
}): { controlChanges: readonly MidiCC[]; pitchBends: readonly MidiPitchBend[] } | null {
    const { lastRepeatEndInSource, fragmentStartInSource } = geometry;
    if (!resolved || closingLineGranted || lastRepeatEndInSource === undefined) {
        return resolved;
    }
    const closingLifts = resolved.controlChanges.filter((row) =>
        isPostFlattenClosingLift(row, fragmentStartInSource, lastRepeatEndInSource)
    );
    if (closingLifts.length === 0) {
        return resolved;
    }
    if (geometry.repeats.length > 1 && closingLifts.some((row) => row.beat < maxWindowEnd - SAME_BEAT_TOLERANCE)) {
        return null;
    }
    return {
        controlChanges: resolved.controlChanges.filter(
            (row) => !isPostFlattenClosingLift(row, fragmentStartInSource, lastRepeatEndInSource)
        ),
        pitchBends: resolved.pitchBends,
    };
}

function resolveHeadControlAndBendRows({
    source,
    geometry,
    headBeat,
    readEnd,
    closingLineBeat,
}: {
    source: MidiTakeSourceSnapshot;
    geometry: FrozenWindowGeometry;
    headBeat: number;
    readEnd: number;
    closingLineBeat: number | undefined;
}): { controlChanges: readonly MidiCC[]; pitchBends: readonly MidiPitchBend[] } | null {
    const endFilteredCcs = filterControlChangesToReadEnd(source.rows.controlChanges.value, readEnd, closingLineBeat);
    const endFilteredBends = source.rows.pitchBends.value.filter((row) => row.beat < readEnd - SAME_BEAT_TOLERANCE);

    const rpnBeforeHead = endFilteredCcs
        .filter((row) => row.beat < headBeat && isRegisteredParameterController(row.controller))
        .toSorted((left, right) => left.beat - right.beat);
    const hasReadStartOverhang =
        source.readStartBeat !== undefined && geometry.fragmentStartInSource < source.readStartBeat;

    if (rpnBeforeHead.length === 0 && !hasReadStartOverhang) {
        if (
            source.readEndBeat !== undefined &&
            hasBendRangeMismatch(
                source.rows.controlChanges.value,
                endFilteredCcs,
                endFilteredBends.map((bend) => ({ channel: bend.channel, sourceBeat: bend.beat, nextBeat: bend.beat }))
            )
        ) {
            return null;
        }
        return { controlChanges: endFilteredCcs, pitchBends: endFilteredBends };
    }
    return projectRowsAtSourceHead({
        sourceControlChanges: source.rows.controlChanges.value,
        endFilteredCcs,
        endFilteredBends,
        rpnBeforeHead,
        headBeat,
        readEnd,
        closingLineBeat,
    });
}

function materializeFrozenControlAndBendRows(
    input: MaterializeFrozenMidiTakeRowsInput,
    geometry: FrozenWindowGeometry
): { controlChanges: readonly MidiCC[]; pitchBends: readonly MidiPitchBend[] } | null {
    const { source } = input;
    const readStart = source.readStartBeat ?? Number.NEGATIVE_INFINITY;
    const readEnd = source.readEndBeat ?? Number.POSITIVE_INFINITY;
    const headBeat = Math.max(geometry.fragmentStartInSource, readStart);
    const maxWindowEnd =
        geometry.repeatMaxEndInSource === undefined ? readEnd : Math.min(geometry.repeatMaxEndInSource, readEnd);
    if (geometry.emptyRepeats || headBeat > maxWindowEnd + SAME_BEAT_TOLERANCE) {
        return { controlChanges: [], pitchBends: [] };
    }
    // A strictly non-empty window narrower than SAME_BEAT_TOLERANCE emits carried CCs/RPNs/bends
    // pre-flatten, whereas post-flatten `projectMidiClipWindow` drops rows at `>= visibleEnd - tol`.
    if (headBeat >= maxWindowEnd - SAME_BEAT_TOLERANCE) {
        if (hasSubToleranceEmittedControls(input, geometry, readEnd)) {
            return null;
        }
        return { controlChanges: [], pitchBends: [] };
    }
    if (hasPartialOrDroppedSubToleranceControls(input, geometry, headBeat, readEnd)) {
        return null;
    }

    const closingLine = resolvePreFlattenClosingLine(input, geometry, readEnd);
    const closingLineBeat = closingLine.granted ? closingLine.lastVisibleEnd : undefined;
    if (hasMidLoopClosingLiftConflict(source, geometry, closingLineBeat)) {
        return null;
    }
    const resolved = resolveHeadControlAndBendRows({ source, geometry, headBeat, readEnd, closingLineBeat });
    return reconcileClosingLine({
        resolved,
        closingLineGranted: closingLine.granted,
        geometry,
        maxWindowEnd,
    });
}

function collectPreFlattenAllRepeatBends(
    input: MaterializeFrozenMidiTakeRowsInput,
    geometry: FrozenWindowGeometry
): PrecedingTimelineBend[] {
    if (
        input.source.rows.pitchBends.value.length === 0 ||
        input.fragmentStartBeat === undefined ||
        input.fragmentEndBeat === undefined ||
        geometry.repeats.length === 0
    ) {
        return [];
    }
    const fragment = {
        startBeat: input.fragmentStartBeat,
        endBeat: input.fragmentEndBeat,
        loopEnabled: input.loopEnabled,
        loopLength: input.loopLength,
    };
    const bends: PrecedingTimelineBend[] = [];
    for (const repeat of geometry.repeats) {
        const window = projectFrozenMidiTakeWindow({
            source: input.source,
            fragment,
            recordingPassIndex: input.recordingPassIndex,
            absoluteOccurrenceIndex: repeat.absoluteOccurrenceIndex,
            fromBeat: fragment.startBeat,
            toBeat: fragment.endBeat,
        });
        if (!window) {
            continue;
        }
        const beatOffset = repeat.passHeadBeat - input.source.sourceEntryBeat;
        const clipOrder = input.clipOrder ?? 0;
        for (const bend of window.pitchBends) {
            bends.push({
                beat: bend.beat,
                recordedBeat: bend.sourceRecordedBeat + beatOffset,
                channel: bend.channel,
                channelScoped: bend.channelScoped === true,
                clipOrder,
            });
        }
    }
    return bends.toSorted((left, right) => left.beat - right.beat || left.clipOrder - right.clipOrder);
}

/**
 * Materialize a frozen MIDI take's rows for flattening onto an ordinary clip,
 * or `null` when the fragment's playback semantics cannot be preserved
 * losslessly on one stored clip (mid-loop closing pedal lift, carried pitch
 * bend whose recorded RPN 0 sensitivity differs from the head's sensitivity,
 * wrapped loop tail dropped past loop end, or sub-tolerance emitted controls).
 */
export function materializeFrozenMidiTakeRows(
    input: MaterializeFrozenMidiTakeRowsInput
): MaterializedFrozenMidiTakeRows | null {
    const geometry = resolveFrozenWindowGeometry(input);
    const loopCapBeats = resolveLoopCapBeats(geometry);
    const notes = materializeFrozenNotes(input, geometry, loopCapBeats);
    if (!notes) {
        return null;
    }
    const controlAndBend = materializeFrozenControlAndBendRows(input, geometry);
    if (!controlAndBend) {
        return null;
    }
    return {
        notes,
        controlChanges: controlAndBend.controlChanges,
        pitchBends: controlAndBend.pitchBends,
        fragmentStartInSource: geometry.fragmentStartInSource,
        repeats: geometry.repeats,
        preFlattenPitchBends: collectPreFlattenAllRepeatBends(input, geometry),
    };
}
