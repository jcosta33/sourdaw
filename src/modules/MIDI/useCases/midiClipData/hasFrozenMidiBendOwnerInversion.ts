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
};

type FrozenTakeBendOwnerCheckInput = {
    readonly kind?: 'frozen';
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

function findInForceTimelineBend(
    bends: readonly TimelineChannelBend[],
    atBeat: number,
    noteChannel: number | undefined
): TimelineChannelBend | undefined {
    let best: TimelineChannelBend | undefined;
    for (const bend of bends) {
        if (bend.beat <= atBeat + SAME_BEAT_TOLERANCE && bendReachesNoteChannel(bend, noteChannel)) {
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
            Math.abs(left.beat - right.beat) > SAME_BEAT_TOLERANCE ||
            Math.abs(left.recordedBeat - right.recordedBeat) > SAME_BEAT_TOLERANCE
        ) {
            return true;
        }
    }
    return false;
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
            });
        }
        segmentsByRepeat.push(
            window.notes
                .map((note) => ({
                    id: note.id,
                    startBeat: note.startBeat,
                    duration: note.duration,
                    channel: note.channel,
                    ownBendBeat:
                        note.recordedOwnBendBeat ?? (note.pitchBend === undefined ? undefined : note.startBeat),
                }))
                .toSorted(compareSegments)
        );
    }
    bends.sort((left, right) => left.beat - right.beat);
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
    }));
    const bends = [...input.postPrecedingPitchBends, ...clipBends].toSorted((left, right) => left.beat - right.beat);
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
    const checkedPassCount = Math.min(loopPassGrid.passCount, 2);
    if (checkedPassCount <= 0) {
        return false;
    }
    const checkedEndBeat = Math.min(
        input.endBeat,
        loopPassGrid.firstPassStartBeat + checkedPassCount * expansion.loopLengthBeats
    );
    const ownBends = projectClipPitchBendEvents({
        pitchBends: input.pitchBends,
        clip: {
            startBeat: input.startBeat,
            endBeat: checkedEndBeat,
            midiOffsetBeats: input.midiOffsetBeats,
            loopEnabled: input.loopEnabled,
            loopLength: expansion.loopLengthBeats,
            loopOriginBeat: input.loopOriginBeat,
        },
        fromBeat: Number.NEGATIVE_INFINITY,
        toBeat: checkedEndBeat,
    }).map((bend) => ({
        beat: bend.beat,
        recordedBeat: bend.recordedBeat,
        channel: bend.channel,
        channelScoped: bend.channelScoped === true,
    }));
    const preBends = [...input.prePrecedingPitchBends, ...ownBends].toSorted((left, right) => left.beat - right.beat);
    const postBends = [...input.postPrecedingPitchBends, ...ownBends].toSorted((left, right) => left.beat - right.beat);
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
    }
    return false;
}

function hasFrozenTakeBendOwnerInversion(input: FrozenTakeBendOwnerCheckInput): boolean {
    const hasAnyBends =
        input.source.rows.pitchBends.value.length > 0 ||
        input.nextPitchBends.length > 0 ||
        input.prePrecedingPitchBends.length > 0 ||
        input.postPrecedingPitchBends.length > 0;
    if (!hasAnyBends || input.repeats.length === 0) {
        return false;
    }
    // Repeat 0 observes preceding clips + Repeat 0; Repeat 1 observes Repeat 0's
    // trailing bends + Repeat 1. Every later repeat shifts Repeat 1 identically.
    const checkedRepeats = input.repeats.slice(0, 2);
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
 * Checks whether flattening a frozen MIDI take (or a downstream non-frozen MIDI
 * fragment observing an earlier frozen take's collapsed channel bends) would
 * invert `startNoteExpression`'s note-own vs channel pitch-bend ownership on
 * any audible note segment, by comparing the exact pre-flatten projection
 * against the exact post-flatten projection across the first two passes.
 */
export function hasFrozenMidiBendOwnerInversion(input: HasFrozenMidiBendOwnerInversionInput): boolean {
    if (input.kind === 'clip') {
        return hasNonFrozenClipBendOwnerInversion(input);
    }
    return hasFrozenTakeBendOwnerInversion(input);
}
