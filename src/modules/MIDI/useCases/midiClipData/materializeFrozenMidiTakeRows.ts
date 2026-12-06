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
import { selectMidiNotesForRecordingPass } from '../../stores/selectMidiNotesForRecordingPass';

import { createStoredBendRangeReader } from './createStoredBendRangeReader';

type MaterializeFrozenMidiTakeRowsInput = {
    readonly source: MidiTakeSourceSnapshot;
    readonly recordingPassIndex?: number;
    readonly fragmentStartBeat?: number;
    readonly fragmentEndBeat?: number;
    readonly loopEnabled?: boolean;
    readonly loopLength?: number;
};

type MaterializedFrozenMidiTakeRows = {
    readonly notes: readonly MidiNote[];
    readonly controlChanges: readonly MidiCC[];
    readonly pitchBends: readonly MidiPitchBend[];
};

type FrozenWindowGeometry = {
    readonly fragmentStartInSource: number;
    readonly repeats: readonly FrozenMidiTakeRepeat[];
    readonly repeatMaxEndInSource: number | undefined;
    readonly lastRepeatEndInSource: number | undefined;
    readonly emptyRepeats: boolean;
};

type MaterializedNotePair = {
    readonly original: MidiNote;
    readonly next: MidiNote;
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

function resolveLoopCapBeats(
    input: MaterializeFrozenMidiTakeRowsInput,
    geometry: FrozenWindowGeometry
): number | undefined {
    if (geometry.emptyRepeats) {
        return undefined;
    }
    const firstRepeat = geometry.repeats[0];
    if (firstRepeat) {
        return firstRepeat.loops ? firstRepeat.strideBeats : undefined;
    }
    if (input.loopEnabled === true && input.loopLength !== undefined) {
        return input.loopLength;
    }
    return undefined;
}

function hasDroppedWrappedTail(capped: MidiNote, clipped: MidiNote, loopEndSourceBeat: number): boolean {
    return (
        capped.startBeat < loopEndSourceBeat - SAME_BEAT_TOLERANCE &&
        clipped.startBeat >= loopEndSourceBeat - SAME_BEAT_TOLERANCE
    );
}

function materializeFrozenNotePairs(
    input: MaterializeFrozenMidiTakeRowsInput,
    geometry: FrozenWindowGeometry,
    loopCapBeats: number | undefined
): MaterializedNotePair[] | null {
    const { source, recordingPassIndex } = input;
    const passNotes = selectMidiNotesForRecordingPass(source.rows.notes.value, recordingPassIndex);
    if (source.readStartBeat === undefined && source.readEndBeat === undefined) {
        return passNotes.map((note) => ({ original: note, next: note }));
    }
    const readStart = source.readStartBeat ?? Number.NEGATIVE_INFINITY;
    const readEnd = source.readEndBeat ?? Number.POSITIVE_INFINITY;
    const loopEndSourceBeat = loopCapBeats !== undefined ? geometry.fragmentStartInSource + loopCapBeats : undefined;
    const pairs: MaterializedNotePair[] = [];
    for (const note of passNotes) {
        const capped = loopCapBeats !== undefined ? capNoteToLoopLength(note, loopCapBeats) : note;
        const clipped = clipNoteToReadBounds(capped, readStart, readEnd);
        if (!clipped) {
            continue;
        }
        if (loopEndSourceBeat !== undefined && hasDroppedWrappedTail(capped, clipped, loopEndSourceBeat)) {
            return null;
        }
        pairs.push({ original: capped, next: clipped });
    }
    return pairs;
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

function lastOwnBendBeatAt(note: MidiNote, atBeat: number): number | undefined {
    let bendBeat = note.pitchBend === undefined ? undefined : note.startBeat;
    for (const point of note.expression?.pitchBend ?? []) {
        const pointBeat = note.startBeat + point.offsetBeats;
        if (pointBeat > atBeat + SAME_BEAT_TOLERANCE) {
            break;
        }
        bendBeat = pointBeat;
    }
    return bendBeat;
}

function bendReachesNoteChannel(bend: MidiPitchBend, noteChannel: number | undefined): boolean {
    return bend.channelScoped !== true || noteChannel === undefined || bend.channel === noteChannel;
}

function findInForceBendBeatAt(
    bends: readonly MidiPitchBend[],
    atBeat: number,
    noteChannel: number | undefined
): number | undefined {
    let bestBeat: number | undefined;
    for (const bend of bends) {
        if (bend.beat > atBeat + SAME_BEAT_TOLERANCE || !bendReachesNoteChannel(bend, noteChannel)) {
            continue;
        }
        if (bestBeat === undefined || bend.beat >= bestBeat) {
            bestBeat = bend.beat;
        }
    }
    return bestBeat;
}

function channelOwnsBendAtHead(ownBendBeat: number | undefined, channelBeat: number | undefined): boolean {
    if (channelBeat === undefined) {
        return false;
    }
    return ownBendBeat === undefined || channelBeat > ownBendBeat + SAME_BEAT_TOLERANCE;
}

type BendOwnerCheckInput = {
    readonly notePairs: readonly MaterializedNotePair[];
    readonly sourceBends: readonly MidiPitchBend[];
    readonly nextBends: readonly MidiPitchBend[];
    readonly headBeat: number;
    readonly loopStart: number;
    readonly loopCapBeats: number | undefined;
    readonly readStartBeat: number | undefined;
    readonly readEnd: number;
};

function hasCrossingHeadBendInversion({
    notePairs,
    sourceBends,
    nextBends,
    headBeat,
}: Pick<BendOwnerCheckInput, 'notePairs' | 'sourceBends' | 'nextBends' | 'headBeat'>): boolean {
    for (const { original, next } of notePairs) {
        const crossesHead =
            original.startBeat < headBeat - SAME_BEAT_TOLERANCE &&
            original.startBeat + original.duration > headBeat + SAME_BEAT_TOLERANCE;
        if (!crossesHead) {
            continue;
        }
        const origChannelWins = channelOwnsBendAtHead(
            lastOwnBendBeatAt(original, headBeat),
            findInForceBendBeatAt(sourceBends, headBeat, original.channel)
        );
        const nextChannelWins = channelOwnsBendAtHead(
            lastOwnBendBeatAt(next, headBeat),
            findInForceBendBeatAt(nextBends, headBeat, next.channel)
        );
        if (origChannelWins !== nextChannelWins) {
            return true;
        }
    }
    return false;
}

function hasWrappedTailBendInversion({
    notePairs,
    sourceBends,
    nextBends,
    loopStart,
    loopCapBeats,
    readEnd,
}: Pick<
    BendOwnerCheckInput,
    'notePairs' | 'sourceBends' | 'nextBends' | 'loopStart' | 'loopCapBeats' | 'readEnd'
>): boolean {
    if (loopCapBeats === undefined) {
        return false;
    }
    const loopEnd = loopStart + loopCapBeats;
    if (loopEnd >= readEnd - SAME_BEAT_TOLERANCE) {
        return false;
    }
    for (const { original, next } of notePairs) {
        const origCapped = capNoteToLoopLength(original, loopCapBeats);
        const wrapsLoopEnd =
            origCapped.startBeat >= loopStart - SAME_BEAT_TOLERANCE &&
            origCapped.startBeat < loopEnd - SAME_BEAT_TOLERANCE &&
            origCapped.startBeat + origCapped.duration > loopEnd + SAME_BEAT_TOLERANCE;
        if (!wrapsLoopEnd) {
            continue;
        }
        const nextCapped = capNoteToLoopLength(next, loopCapBeats);
        const origOwn = lastOwnBendBeatAt(origCapped, loopEnd);
        const nextOwn = lastOwnBendBeatAt(nextCapped, loopEnd);
        const origChannelWins = channelOwnsBendAtHead(
            origOwn === undefined ? undefined : origOwn - loopCapBeats,
            findInForceBendBeatAt(sourceBends, loopStart, original.channel)
        );
        const nextChannelWins = channelOwnsBendAtHead(
            nextOwn === undefined ? undefined : nextOwn - loopCapBeats,
            findInForceBendBeatAt(nextBends, loopStart, next.channel)
        );
        if (origChannelWins !== nextChannelWins) {
            return true;
        }
    }
    return false;
}

function hasFoldedReadStartBendInversion({
    notePairs,
    sourceBends,
    nextBends,
    loopStart,
    loopCapBeats,
    readStartBeat,
}: Pick<
    BendOwnerCheckInput,
    'notePairs' | 'sourceBends' | 'nextBends' | 'loopStart' | 'loopCapBeats' | 'readStartBeat'
>): boolean {
    if (loopCapBeats === undefined || readStartBeat === undefined || readStartBeat >= loopStart - SAME_BEAT_TOLERANCE) {
        return false;
    }
    const shiftBeats = Math.ceil((loopStart - readStartBeat - SAME_BEAT_TOLERANCE) / loopCapBeats) * loopCapBeats;
    const foldedStartBeat = readStartBeat + shiftBeats;
    for (const { original, next } of notePairs) {
        const croppedAtReadStart =
            original.startBeat < readStartBeat - SAME_BEAT_TOLERANCE &&
            original.startBeat + original.duration > readStartBeat + SAME_BEAT_TOLERANCE &&
            next.startBeat > original.startBeat + SAME_BEAT_TOLERANCE;
        if (!croppedAtReadStart) {
            continue;
        }
        const origOwn = lastOwnBendBeatAt(original, readStartBeat);
        const nextOwn = lastOwnBendBeatAt(next, readStartBeat);
        const origChannelWins = channelOwnsBendAtHead(
            origOwn === undefined ? undefined : origOwn + shiftBeats,
            findInForceBendBeatAt(sourceBends, foldedStartBeat, original.channel)
        );
        const nextChannelWins = channelOwnsBendAtHead(
            nextOwn === undefined ? undefined : nextOwn + shiftBeats,
            findInForceBendBeatAt(nextBends, foldedStartBeat, next.channel)
        );
        if (origChannelWins !== nextChannelWins) {
            return true;
        }
    }
    return false;
}

function hasBendOwnerInversion(input: BendOwnerCheckInput): boolean {
    if (input.sourceBends.length === 0 && input.nextBends.length === 0) {
        return false;
    }
    return (
        hasCrossingHeadBendInversion(input) ||
        hasWrappedTailBendInversion(input) ||
        hasFoldedReadStartBendInversion(input)
    );
}

function materializeFrozenControlAndBendRows({
    source,
    geometry,
    notePairs,
    loopCapBeats,
}: {
    source: MidiTakeSourceSnapshot;
    geometry: FrozenWindowGeometry;
    notePairs: readonly MaterializedNotePair[];
    loopCapBeats: number | undefined;
}): { controlChanges: readonly MidiCC[]; pitchBends: readonly MidiPitchBend[] } | null {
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

    let resolved: { controlChanges: readonly MidiCC[]; pitchBends: readonly MidiPitchBend[] } | null = {
        controlChanges: endFilteredCcs,
        pitchBends: endFilteredBends,
    };
    if (rpnBeforeHead.length > 0 || hasReadStartOverhang) {
        resolved = projectRowsAtSourceHead({
            sourceControlChanges: source.rows.controlChanges.value,
            endFilteredCcs,
            endFilteredBends,
            rpnBeforeHead,
            headBeat,
            readEnd,
            closingLineAtReadEnd,
        });
    }
    if (!resolved) {
        return null;
    }
    if (
        hasBendOwnerInversion({
            notePairs,
            sourceBends: endFilteredBends,
            nextBends: resolved.pitchBends,
            headBeat,
            loopStart: geometry.fragmentStartInSource,
            loopCapBeats,
            readStartBeat: source.readStartBeat,
            readEnd,
        })
    ) {
        return null;
    }
    return resolved;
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
    const loopCapBeats = resolveLoopCapBeats(input, geometry);
    const notePairs = materializeFrozenNotePairs(input, geometry, loopCapBeats);
    if (!notePairs) {
        return null;
    }
    const controlAndBend = materializeFrozenControlAndBendRows({
        source: input.source,
        geometry,
        notePairs,
        loopCapBeats,
    });
    if (!controlAndBend) {
        return null;
    }
    return {
        notes: notePairs.map(({ next }) => next),
        controlChanges: controlAndBend.controlChanges,
        pitchBends: controlAndBend.pitchBends,
    };
}
