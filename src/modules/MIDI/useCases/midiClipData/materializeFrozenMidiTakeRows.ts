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
import { frozenMidiTakeRepeats, type FrozenMidiTakeRepeat } from '../../stores/frozenMidiTakeRepeats';
import { projectFrozenMidiTakeWindow } from '../../stores/projectFrozenMidiTakeWindow';
import { selectMidiNotesForRecordingPass } from '../../stores/selectMidiNotesForRecordingPass';

import { createStoredBendRangeReader } from './createStoredBendRangeReader';
import { hasFrozenMidiBendOwnerInversion } from './hasFrozenMidiBendOwnerInversion';

type PrecedingTimelineBend = Parameters<typeof hasFrozenMidiBendOwnerInversion>[0]['prePrecedingPitchBends'][number];

type MaterializeFrozenMidiTakeRowsInput = {
    readonly source: MidiTakeSourceSnapshot;
    readonly recordingPassIndex?: number;
    readonly fragmentStartBeat?: number;
    readonly fragmentEndBeat?: number;
    readonly loopEnabled?: boolean;
    readonly loopLength?: number;
    readonly prePrecedingPitchBends?: readonly PrecedingTimelineBend[];
    readonly postPrecedingPitchBends?: readonly PrecedingTimelineBend[];
};

type MaterializedFrozenMidiTakeRows = {
    readonly notes: readonly MidiNote[];
    readonly controlChanges: readonly MidiCC[];
    readonly pitchBends: readonly MidiPitchBend[];
    readonly preFlattenPitchBends: readonly PrecedingTimelineBend[];
};

type FrozenWindowGeometry = {
    readonly fragmentStartInSource: number;
    readonly repeats: readonly FrozenMidiTakeRepeat[];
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
    return (
        capped.startBeat < loopEndSourceBeat - SAME_BEAT_TOLERANCE &&
        clipped.startBeat >= loopEndSourceBeat - SAME_BEAT_TOLERANCE
    );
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
            repeatMaxEndInSource: undefined,
            lastRepeatEndInSource: undefined,
            emptyRepeats: false,
        };
    }
    const beatOffset = source.phaseHeadBeat - source.sourceEntryBeat;
    const fragmentStartInSource = fragmentStartBeat - beatOffset;
    // Drop zero-/float-overshoot trailing repeats (matches `countPasses` in `listClipControllerPasses`).
    const repeats = frozenMidiTakeRepeats(
        source,
        { startBeat: fragmentStartBeat, endBeat: fragmentEndBeat, loopEnabled, loopLength },
        fragmentStartBeat,
        fragmentEndBeat
    ).filter((repeat) => repeat.endBeat - repeat.startBeat > SAME_BEAT_TOLERANCE);
    const firstRepeat = repeats[0];
    const lastRepeat = repeats.at(-1);
    if (!firstRepeat || !lastRepeat) {
        return {
            fragmentStartInSource,
            repeats,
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
        repeatMaxEndInSource,
        lastRepeatEndInSource,
        emptyRepeats: false,
    };
}

function hasMidLoopClosingLiftConflict(
    source: MidiTakeSourceSnapshot,
    geometry: FrozenWindowGeometry,
    closingLineAtReadEnd: boolean
): boolean {
    const firstRepeat = geometry.repeats[0];
    if (!closingLineAtReadEnd || source.readEndBeat === undefined || geometry.repeats.length <= 1 || !firstRepeat) {
        return false;
    }
    const readEnd = source.readEndBeat;
    const loopEndInSource = geometry.fragmentStartInSource + firstRepeat.strideBeats;
    if (readEnd >= loopEndInSource - SAME_BEAT_TOLERANCE) {
        return false;
    }
    return source.rows.controlChanges.value.some(
        (row) => Math.abs(row.beat - readEnd) <= SAME_BEAT_TOLERANCE && isPedalControllerLift(row.controller, row.value)
    );
}

function projectRowsAtSourceHead({
    sourceControlChanges,
    endFilteredCcs,
    endFilteredBends,
    rpnBeforeHead,
    headBeat,
    readEnd,
    closingLineAtReadEnd,
}: {
    sourceControlChanges: readonly MidiCC[];
    endFilteredCcs: readonly MidiCC[];
    endFilteredBends: readonly MidiPitchBend[];
    rpnBeforeHead: readonly MidiCC[];
    headBeat: number;
    readEnd: number;
    closingLineAtReadEnd: boolean;
}): { controlChanges: readonly MidiCC[]; pitchBends: readonly MidiPitchBend[] } | null {
    const projected = projectMidiClipWindow({
        notes: [],
        controlChanges: endFilteredCcs,
        pitchBends: endFilteredBends.map((bend) => ({ ...bend, sourceRecordedBeat: bend.beat })),
        window: {
            beatOffset: 0,
            timelineStartBeat: headBeat,
            visibleStartBeat: headBeat,
            visibleEndBeat: readEnd,
            closingLineBeat: closingLineAtReadEnd ? readEnd : undefined,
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
    const nextControlChanges = [...syntheticRpns, ...projected.controlChanges, ...projected.closingControlChanges];

    // Collapsing a carried bend onto `headBeat` alongside reconciled RPN state is lossless
    // only when every bend still evaluates under the exact RPN 0 range it was recorded with.
    const readOriginalRange = createStoredBendRangeReader(sourceControlChanges);
    const readNextRange = createStoredBendRangeReader(nextControlChanges);
    const bendRangeChanged = projected.pitchBends.some(
        (bend) => readOriginalRange(bend.channel, bend.sourceRecordedBeat) !== readNextRange(bend.channel, bend.beat)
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
    closingLineAtReadEnd: boolean
): MidiCC[] {
    return controlChanges.filter((row) => {
        if (row.beat < readEnd - SAME_BEAT_TOLERANCE) {
            return true;
        }
        return (
            closingLineAtReadEnd &&
            Math.abs(row.beat - readEnd) <= SAME_BEAT_TOLERANCE &&
            isPedalControllerLift(row.controller, row.value)
        );
    });
}

function isEmptyFrozenControlWindow(geometry: FrozenWindowGeometry, headBeat: number, readEnd: number): boolean {
    if (geometry.emptyRepeats) {
        return true;
    }
    const maxWindowEnd =
        geometry.repeatMaxEndInSource === undefined ? readEnd : Math.min(geometry.repeatMaxEndInSource, readEnd);
    return headBeat >= maxWindowEnd - SAME_BEAT_TOLERANCE;
}

function isClosingLineAtReadEnd(source: MidiTakeSourceSnapshot, geometry: FrozenWindowGeometry): boolean {
    return (
        source.readEndBeat !== undefined &&
        geometry.lastRepeatEndInSource !== undefined &&
        Math.abs(source.readEndBeat - geometry.lastRepeatEndInSource) <= SAME_BEAT_TOLERANCE
    );
}

function materializeFrozenControlAndBendRows(
    source: MidiTakeSourceSnapshot,
    geometry: FrozenWindowGeometry
): { controlChanges: readonly MidiCC[]; pitchBends: readonly MidiPitchBend[] } | null {
    const readStart = source.readStartBeat ?? Number.NEGATIVE_INFINITY;
    const readEnd = source.readEndBeat ?? Number.POSITIVE_INFINITY;
    const headBeat = Math.max(geometry.fragmentStartInSource, readStart);
    if (isEmptyFrozenControlWindow(geometry, headBeat, readEnd)) {
        return { controlChanges: [], pitchBends: [] };
    }

    const closingLineAtReadEnd = isClosingLineAtReadEnd(source, geometry);
    if (hasMidLoopClosingLiftConflict(source, geometry, closingLineAtReadEnd)) {
        return null;
    }

    const endFilteredCcs = filterControlChangesToReadEnd(
        source.rows.controlChanges.value,
        readEnd,
        closingLineAtReadEnd
    );
    const endFilteredBends = source.rows.pitchBends.value.filter((row) => row.beat < readEnd - SAME_BEAT_TOLERANCE);

    const rpnBeforeHead = endFilteredCcs
        .filter((row) => row.beat < headBeat && isRegisteredParameterController(row.controller))
        .toSorted((left, right) => left.beat - right.beat);
    const hasReadStartOverhang =
        source.readStartBeat !== undefined &&
        geometry.fragmentStartInSource < source.readStartBeat - SAME_BEAT_TOLERANCE;

    if (rpnBeforeHead.length === 0 && !hasReadStartOverhang) {
        return { controlChanges: endFilteredCcs, pitchBends: endFilteredBends };
    }
    return projectRowsAtSourceHead({
        sourceControlChanges: source.rows.controlChanges.value,
        endFilteredCcs,
        endFilteredBends,
        rpnBeforeHead,
        headBeat,
        readEnd,
        closingLineAtReadEnd,
    });
}

function collectPreFlattenTrailingBends(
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
    // The last two repeats cover every channel's in-force bend at fragment end,
    // including when the final repeat is partial and inherits from the penultimate full pass.
    for (const repeat of geometry.repeats.slice(-2)) {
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
        for (const bend of window.pitchBends) {
            bends.push({
                beat: bend.beat,
                recordedBeat: bend.sourceRecordedBeat + beatOffset,
                channel: bend.channel,
                channelScoped: bend.channelScoped === true,
            });
        }
    }
    return bends.toSorted((left, right) => left.beat - right.beat);
}

/**
 * Materialize a frozen MIDI take's rows for flattening onto an ordinary clip,
 * or `null` when the fragment's playback semantics cannot be preserved
 * losslessly on one stored clip (mid-loop closing pedal lift, carried pitch
 * bend whose recorded RPN 0 sensitivity differs from the head's sensitivity,
 * wrapped loop tail dropped past loop end, or own-bend vs channel-bend
 * ownership inversion).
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
    const controlAndBend = materializeFrozenControlAndBendRows(input.source, geometry);
    if (!controlAndBend) {
        return null;
    }
    if (
        input.fragmentStartBeat !== undefined &&
        input.fragmentEndBeat !== undefined &&
        hasFrozenMidiBendOwnerInversion({
            source: input.source,
            recordingPassIndex: input.recordingPassIndex,
            fragment: {
                startBeat: input.fragmentStartBeat,
                endBeat: input.fragmentEndBeat,
                loopEnabled: input.loopEnabled,
                loopLength: input.loopLength,
            },
            fragmentStartInSource: geometry.fragmentStartInSource,
            repeats: geometry.repeats,
            nextNotes: notes,
            nextPitchBends: controlAndBend.pitchBends,
            prePrecedingPitchBends: input.prePrecedingPitchBends ?? [],
            postPrecedingPitchBends: input.postPrecedingPitchBends ?? [],
        })
    ) {
        return null;
    }
    return {
        notes,
        controlChanges: controlAndBend.controlChanges,
        pitchBends: controlAndBend.pitchBends,
        preFlattenPitchBends: collectPreFlattenTrailingBends(input, geometry),
    };
}
