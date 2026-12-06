import { resolveClipLoopPassGrid } from '#/utils/clipLoopOrigin';
import { projectClipLoopExpansion } from '#/utils/clipLoopProjection';

import { type MidiTakeSourceSnapshot } from '../../events/midiClipDataSnapshots';
import { type MidiNote, type MidiPitchBend } from '../../models/MidiNote';
import { SAME_BEAT_TOLERANCE } from '../../models/SameBeatTolerance';
import { type FrozenMidiTakeFragment, type FrozenMidiTakeRepeat } from '../../stores/frozenMidiTakeRepeats';
import { projectFrozenMidiTakeWindow } from '../../stores/projectFrozenMidiTakeWindow';
import { getGrooveProjection, type ProjectedSegment } from '../grooveTemplates/getGrooveProjection';

import { projectClipPitchBendEvents } from './projectClipPitchBendEvents';

type TimelineChannelBend = {
    readonly beat: number;
    readonly recordedBeat: number;
    readonly channel: number;
    readonly channelScoped: boolean;
    readonly clipOrder: number;
};

type FrozenTakeBendOwnerCheckInput = {
    readonly kind?: 'frozen';
    readonly clipOrder: number;
    readonly source: MidiTakeSourceSnapshot;
    readonly recordingPassIndex?: number;
    readonly fragment: FrozenMidiTakeFragment;
    readonly fragmentStartInSource: number;
    readonly repeats: readonly FrozenMidiTakeRepeat[];
    readonly nextNotes: readonly MidiNote[];
    readonly nextPitchBends: readonly MidiPitchBend[];
    readonly prePrecedingPitchBends: readonly TimelineChannelBend[];
    readonly postPrecedingPitchBends: readonly TimelineChannelBend[];
};

type NonFrozenClipBendOwnerCheckInput = {
    readonly kind: 'clip';
    readonly clipOrder: number;
    readonly clipId: string;
    readonly startBeat: number;
    readonly endBeat: number;
    readonly midiOffsetBeats: number;
    readonly loopEnabled: boolean;
    readonly loopLength?: number;
    readonly loopOriginBeat?: number;
    readonly notes: readonly MidiNote[];
    readonly pitchBends: readonly MidiPitchBend[];
    readonly prePrecedingPitchBends: readonly TimelineChannelBend[];
    readonly postPrecedingPitchBends: readonly TimelineChannelBend[];
};

type HasFrozenMidiBendOwnerInversionInput = FrozenTakeBendOwnerCheckInput | NonFrozenClipBendOwnerCheckInput;

type SoundingSegment = {
    readonly id: string;
    readonly startBeat: number;
    readonly duration: number;
    readonly channel: number | undefined;
    readonly ownBendBeat: number | undefined;
};

const straightProjection = getGrooveProjection({ templates: [], assignments: [] });

function bendReachesNoteChannel(bend: TimelineChannelBend, noteChannel: number | undefined): boolean {
    return !bend.channelScoped || noteChannel === undefined || bend.channel === noteChannel;
}

function supersedesTimelineBend(candidate: TimelineChannelBend, current: TimelineChannelBend | undefined): boolean {
    if (!current) {
        return true;
    }
    if (candidate.beat > current.beat + SAME_BEAT_TOLERANCE) {
        return true;
    }
    return Math.abs(candidate.beat - current.beat) <= SAME_BEAT_TOLERANCE && candidate.clipOrder >= current.clipOrder;
}

function findInForceTimelineBend(
    bends: readonly TimelineChannelBend[],
    atBeat: number,
    noteChannel: number | undefined
): TimelineChannelBend | undefined {
    let best: TimelineChannelBend | undefined;
    for (const bend of bends) {
        if (
            bend.beat <= atBeat + SAME_BEAT_TOLERANCE &&
            bendReachesNoteChannel(bend, noteChannel) &&
            supersedesTimelineBend(bend, best)
        ) {
            best = bend;
        }
    }
    return best;
}

function channelOwnsBend(ownBendBeat: number | undefined, inForce: TimelineChannelBend | undefined): boolean {
    if (!inForce) {
        return false;
    }
    return ownBendBeat === undefined || inForce.recordedBeat > ownBendBeat + SAME_BEAT_TOLERANCE;
}

function frozenWindowNoteOwnBendBeat(
    note: Pick<MidiNote, 'startBeat' | 'pitchBend' | 'expression'> & { readonly recordedOwnBendBeat?: number }
): number | undefined {
    let bendBeat = note.recordedOwnBendBeat ?? (note.pitchBend === undefined ? undefined : note.startBeat);
    for (const point of note.expression?.pitchBend ?? []) {
        const pointBeat = note.startBeat + point.offsetBeats;
        if (pointBeat > note.startBeat + SAME_BEAT_TOLERANCE) {
            break;
        }
        bendBeat = pointBeat;
    }
    return bendBeat;
}

function projectedSegmentOwnBendBeat(segment: ProjectedSegment<MidiNote>): number | undefined {
    const noteStartBeat = segment.startBeat - (segment.beatsIntoNote ?? 0);
    let bendBeat = segment.pitchBend === undefined ? undefined : noteStartBeat;
    for (const point of segment.expression?.pitchBend ?? []) {
        const pointBeat = noteStartBeat + point.offsetBeats;
        if (pointBeat > segment.startBeat + SAME_BEAT_TOLERANCE) {
            break;
        }
        bendBeat = pointBeat;
    }
    return bendBeat;
}

function compareTimelineBends(left: TimelineChannelBend, right: TimelineChannelBend): number {
    return left.beat - right.beat || left.clipOrder - right.clipOrder;
}

function compareSegments(left: SoundingSegment, right: SoundingSegment): number {
    if (left.id !== right.id) {
        return left.id < right.id ? -1 : 1;
    }
    if (Math.abs(left.startBeat - right.startBeat) > SAME_BEAT_TOLERANCE) {
        return left.startBeat - right.startBeat;
    }
    return left.duration - right.duration;
}

function precedingBendsDiffer(pre: readonly TimelineChannelBend[], post: readonly TimelineChannelBend[]): boolean {
    if (pre.length !== post.length) {
        return true;
    }
    for (let index = 0; index < pre.length; index++) {
        const left = pre[index];
        const right = post[index];
        if (
            !left ||
            !right ||
            left.channel !== right.channel ||
            left.channelScoped !== right.channelScoped ||
            left.clipOrder !== right.clipOrder ||
            Math.abs(left.beat - right.beat) > SAME_BEAT_TOLERANCE ||
            Math.abs(left.recordedBeat - right.recordedBeat) > SAME_BEAT_TOLERANCE
        ) {
            return true;
        }
    }
    return false;
}

function findLatestOverlappingExternalBendBeat(
    preBends: readonly TimelineChannelBend[],
    postBends: readonly TimelineChannelBend[],
    clipEndBeat: number
): number | undefined {
    let latest: number | undefined;
    for (const bend of [...preBends, ...postBends]) {
        if (bend.beat <= clipEndBeat + SAME_BEAT_TOLERANCE && (latest === undefined || bend.beat > latest)) {
            latest = bend.beat;
        }
    }
    return latest;
}

function resolveCheckedNonFrozenPassCount({
    firstPassStartBeat,
    loopLengthBeats,
    passCount,
    latestExternalBeat,
}: {
    firstPassStartBeat: number;
    loopLengthBeats: number;
    passCount: number;
    latestExternalBeat: number | undefined;
}): number {
    let required = 2;
    if (
        latestExternalBeat !== undefined &&
        loopLengthBeats > 0 &&
        latestExternalBeat >= firstPassStartBeat - SAME_BEAT_TOLERANCE
    ) {
        const passContainingBend = Math.floor(
            (latestExternalBeat - firstPassStartBeat + SAME_BEAT_TOLERANCE) / loopLengthBeats
        );
        required = Math.max(2, passContainingBend + 2);
    }
    return Math.min(passCount, required);
}

function resolveCheckedFrozenRepeatCount(
    repeats: readonly FrozenMidiTakeRepeat[],
    latestExternalBeat: number | undefined
): number {
    let required = 2;
    if (latestExternalBeat !== undefined) {
        let lastOverlapIndex = -1;
        for (let index = 0; index < repeats.length; index++) {
            const repeat = repeats[index];
            if (repeat && repeat.startBeat <= latestExternalBeat + SAME_BEAT_TOLERANCE) {
                lastOverlapIndex = index;
            }
        }
        required = Math.max(2, lastOverlapIndex + 2);
    }
    return Math.min(repeats.length, required);
}

function collectPreFlattenRepeats(
    input: FrozenTakeBendOwnerCheckInput,
    checkedRepeats: readonly FrozenMidiTakeRepeat[]
): { bends: TimelineChannelBend[]; segmentsByRepeat: SoundingSegment[][] } | null {
    const bends: TimelineChannelBend[] = [...input.prePrecedingPitchBends];
    const segmentsByRepeat: SoundingSegment[][] = [];
    for (const repeat of checkedRepeats) {
        const window = projectFrozenMidiTakeWindow({
            source: input.source,
            fragment: input.fragment,
            recordingPassIndex: input.recordingPassIndex,
            absoluteOccurrenceIndex: repeat.absoluteOccurrenceIndex,
            fromBeat: input.fragment.startBeat,
            toBeat: input.fragment.endBeat,
        });
        if (!window) {
            return null;
        }
        const beatOffset = repeat.passHeadBeat - input.source.sourceEntryBeat;
        for (const bend of window.pitchBends) {
            bends.push({
                beat: bend.beat,
                recordedBeat: bend.sourceRecordedBeat + beatOffset,
                channel: bend.channel,
                channelScoped: bend.channelScoped === true,
                clipOrder: input.clipOrder,
            });
        }
        segmentsByRepeat.push(
            window.notes
                .map((note) => ({
                    id: note.id,
                    startBeat: note.startBeat,
                    duration: note.duration,
                    channel: note.channel,
                    ownBendBeat: frozenWindowNoteOwnBendBeat(note),
                }))
                .toSorted(compareSegments)
        );
    }
    bends.sort(compareTimelineBends);
    return { bends, segmentsByRepeat };
}

function collectPostFlattenRepeats(
    input: FrozenTakeBendOwnerCheckInput,
    checkedRepeats: readonly FrozenMidiTakeRepeat[],
    checkedEndBeat: number
): { bends: TimelineChannelBend[]; segmentsByRepeat: SoundingSegment[][] } {
    const clipEndBeat = Math.min(input.fragment.endBeat, checkedEndBeat);
    const clipBends = projectClipPitchBendEvents({
        pitchBends: input.nextPitchBends,
        clip: {
            startBeat: input.fragment.startBeat,
            endBeat: clipEndBeat,
            midiOffsetBeats: input.fragmentStartInSource,
            loopEnabled: input.fragment.loopEnabled,
            loopLength: checkedRepeats[0]?.strideBeats ?? input.fragment.loopLength,
        },
        fromBeat: Number.NEGATIVE_INFINITY,
        toBeat: clipEndBeat,
    }).map((bend) => ({
        beat: bend.beat,
        recordedBeat: bend.recordedBeat,
        channel: bend.channel,
        channelScoped: bend.channelScoped === true,
        clipOrder: input.clipOrder,
    }));
    const bends = [...input.postPrecedingPitchBends, ...clipBends].toSorted(compareTimelineBends);
    const segmentsByRepeat = checkedRepeats.map((repeat) =>
        straightProjection
            .projectClipMidiEvents({
                events: input.nextNotes,
                clipId: 'flattened-frozen-take',
                clipStartBeat: input.fragment.startBeat,
                clipEndBeat,
                iterationStartBeat: repeat.startBeat,
                loopLengthBeats: repeat.strideBeats,
                midiOffsetBeats: input.fragmentStartInSource,
                loopEnabled: repeat.loops,
            })
            .map((segment) => ({
                id: segment.id,
                startBeat: segment.startBeat,
                duration: segment.duration,
                channel: segment.channel,
                ownBendBeat: projectedSegmentOwnBendBeat(segment),
            }))
            .toSorted(compareSegments)
    );
    return { bends, segmentsByRepeat };
}

function repeatHasBendOwnerMismatch(
    origSegments: readonly SoundingSegment[],
    nextSegments: readonly SoundingSegment[],
    origBends: readonly TimelineChannelBend[],
    nextBends: readonly TimelineChannelBend[]
): boolean {
    if (origSegments.length !== nextSegments.length) {
        return true;
    }
    for (let index = 0; index < origSegments.length; index++) {
        const orig = origSegments[index];
        const next = nextSegments[index];
        if (!orig || !next || orig.id !== next.id || Math.abs(orig.startBeat - next.startBeat) > SAME_BEAT_TOLERANCE) {
            return true;
        }
        if (orig.ownBendBeat === undefined && next.ownBendBeat === undefined) {
            continue;
        }
        const origChannelWins = channelOwnsBend(
            orig.ownBendBeat,
            findInForceTimelineBend(origBends, orig.startBeat, orig.channel)
        );
        const nextChannelWins = channelOwnsBend(
            next.ownBendBeat,
            findInForceTimelineBend(nextBends, next.startBeat, next.channel)
        );
        if (origChannelWins !== nextChannelWins) {
            return true;
        }
    }
    return false;
}

function projectNonFrozenOwnBends(
    input: NonFrozenClipBendOwnerCheckInput,
    checkedEndBeat: number,
    loopLengthBeats: number
): TimelineChannelBend[] {
    return projectClipPitchBendEvents({
        pitchBends: input.pitchBends,
        clip: {
            startBeat: input.startBeat,
            endBeat: checkedEndBeat,
            midiOffsetBeats: input.midiOffsetBeats,
            loopEnabled: input.loopEnabled,
            loopLength: loopLengthBeats,
            loopOriginBeat: input.loopOriginBeat,
        },
        fromBeat: Number.NEGATIVE_INFINITY,
        toBeat: checkedEndBeat,
    }).map((bend) => ({
        beat: bend.beat,
        recordedBeat: bend.recordedBeat,
        channel: bend.channel,
        channelScoped: bend.channelScoped === true,
        clipOrder: input.clipOrder,
    }));
}

function segmentsFlipBendOwner(
    segments: readonly ProjectedSegment<MidiNote>[],
    preBends: readonly TimelineChannelBend[],
    postBends: readonly TimelineChannelBend[]
): boolean {
    for (const segment of segments) {
        const ownBendBeat = projectedSegmentOwnBendBeat(segment);
        if (ownBendBeat === undefined) {
            continue;
        }
        const preChannelWins = channelOwnsBend(
            ownBendBeat,
            findInForceTimelineBend(preBends, segment.startBeat, segment.channel)
        );
        const postChannelWins = channelOwnsBend(
            ownBendBeat,
            findInForceTimelineBend(postBends, segment.startBeat, segment.channel)
        );
        if (preChannelWins !== postChannelWins) {
            return true;
        }
    }
    return false;
}

function hasNonFrozenClipBendOwnerInversion(input: NonFrozenClipBendOwnerCheckInput): boolean {
    if (
        input.notes.length === 0 ||
        !precedingBendsDiffer(input.prePrecedingPitchBends, input.postPrecedingPitchBends)
    ) {
        return false;
    }
    const expansion = projectClipLoopExpansion({
        clipDurationBeats: input.endBeat - input.startBeat,
        configuredLoopLengthBeats: input.loopLength,
        loopEnabled: input.loopEnabled,
    });
    const loopPassGrid = resolveClipLoopPassGrid({
        startBeat: input.startBeat,
        endBeat: input.endBeat,
        loopOriginBeat: input.loopOriginBeat,
        loopEnabled: input.loopEnabled,
        loopLengthBeats: expansion.loopLengthBeats,
        iterationCount: expansion.iterationCount,
    });
    const latestExternalBeat = findLatestOverlappingExternalBendBeat(
        input.prePrecedingPitchBends,
        input.postPrecedingPitchBends,
        input.endBeat
    );
    const checkedPassCount = resolveCheckedNonFrozenPassCount({
        firstPassStartBeat: loopPassGrid.firstPassStartBeat,
        loopLengthBeats: expansion.loopLengthBeats,
        passCount: loopPassGrid.passCount,
        latestExternalBeat,
    });
    if (checkedPassCount <= 0) {
        return false;
    }
    const checkedEndBeat = Math.min(
        input.endBeat,
        loopPassGrid.firstPassStartBeat + checkedPassCount * expansion.loopLengthBeats
    );
    const ownBends = projectNonFrozenOwnBends(input, checkedEndBeat, expansion.loopLengthBeats);
    const preBends = [...input.prePrecedingPitchBends, ...ownBends].toSorted(compareTimelineBends);
    const postBends = [...input.postPrecedingPitchBends, ...ownBends].toSorted(compareTimelineBends);
    for (let iteration = 0; iteration < checkedPassCount; iteration++) {
        const segments = straightProjection.projectClipMidiEvents({
            events: input.notes,
            clipId: input.clipId,
            clipStartBeat: input.startBeat,
            clipEndBeat: checkedEndBeat,
            iterationStartBeat: loopPassGrid.firstPassStartBeat + iteration * expansion.loopLengthBeats,
            loopLengthBeats: expansion.loopLengthBeats,
            midiOffsetBeats: input.midiOffsetBeats,
            loopEnabled: input.loopEnabled,
            loopOriginBeat: input.loopOriginBeat,
        });
        if (segmentsFlipBendOwner(segments, preBends, postBends)) {
            return true;
        }
    }
    return false;
}

function hasAnyFrozenBendInput(input: FrozenTakeBendOwnerCheckInput): boolean {
    return (
        input.source.rows.pitchBends.value.length > 0 ||
        input.nextPitchBends.length > 0 ||
        input.prePrecedingPitchBends.length > 0 ||
        input.postPrecedingPitchBends.length > 0
    );
}

function hasFrozenTakeBendOwnerInversion(input: FrozenTakeBendOwnerCheckInput): boolean {
    if (!hasAnyFrozenBendInput(input) || input.repeats.length === 0) {
        return false;
    }
    const latestExternalBeat = findLatestOverlappingExternalBendBeat(
        input.prePrecedingPitchBends,
        input.postPrecedingPitchBends,
        input.fragment.endBeat
    );
    const checkedCount = resolveCheckedFrozenRepeatCount(input.repeats, latestExternalBeat);
    const checkedRepeats = input.repeats.slice(0, checkedCount);
    const lastChecked = checkedRepeats.at(-1);
    if (!lastChecked) {
        return false;
    }

    const preFlatten = collectPreFlattenRepeats(input, checkedRepeats);
    if (!preFlatten) {
        return true;
    }
    const postFlatten = collectPostFlattenRepeats(input, checkedRepeats, lastChecked.endBeat);

    for (let index = 0; index < checkedRepeats.length; index++) {
        const origSegments = preFlatten.segmentsByRepeat[index] ?? [];
        const nextSegments = postFlatten.segmentsByRepeat[index] ?? [];
        if (repeatHasBendOwnerMismatch(origSegments, nextSegments, preFlatten.bends, postFlatten.bends)) {
            return true;
        }
    }
    return false;
}

/**
 * Checks whether flattening a frozen MIDI take (or a downstream/overlapping
 * non-frozen MIDI fragment observing another frozen take's collapsed channel
 * bends) would invert `startNoteExpression`'s note-own vs channel pitch-bend
 * ownership on any audible note segment, comparing the exact pre-flatten and
 * post-flatten projections across the deciding passes.
 */
export function hasFrozenMidiBendOwnerInversion(input: HasFrozenMidiBendOwnerInversionInput): boolean {
    if (input.kind === 'clip') {
        return hasNonFrozenClipBendOwnerInversion(input);
    }
    return hasFrozenTakeBendOwnerInversion(input);
}
