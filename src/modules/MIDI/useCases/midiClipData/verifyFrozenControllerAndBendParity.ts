import { type MidiTakeSourceSnapshot } from '../../events/midiClipDataSnapshots';
import { type MidiCC, type MidiNote, type MidiPitchBend } from '../../models/MidiNote';
import { SAME_BEAT_TOLERANCE } from '../../models/SameBeatTolerance';
import { isRegisteredParameterController } from '../../services/registeredParameterState';
import { type FrozenMidiTakeFragment, type FrozenMidiTakeRepeat } from '../../stores/frozenMidiTakeRepeats';
import { projectFrozenMidiTakeWindow } from '../../stores/projectFrozenMidiTakeWindow';
import { getGrooveProjection } from '../grooveTemplates/getGrooveProjection';

import { type hasFrozenMidiBendOwnerInversion } from './hasFrozenMidiBendOwnerInversion';
import { projectClipControllerEvents } from './projectClipControllerEvents';
import { projectClipPitchBendEvents } from './projectClipPitchBendEvents';

type PrecedingTimelineBend = Parameters<typeof hasFrozenMidiBendOwnerInversion>[0]['prePrecedingPitchBends'][number];

type EmittedNoteSegment = {
    readonly id: string;
    readonly startBeat: number;
    readonly duration: number;
};

const straightProjection = getGrooveProjection({ templates: [], assignments: [] });

type EmittedControllerMove = {
    readonly beat: number;
    readonly controller: number;
    readonly value: number;
    readonly channel: number;
    readonly closesClip: boolean;
};

type EmittedPitchBend = {
    readonly beat: number;
    readonly value: number;
    readonly channel: number;
    readonly channelScoped: boolean;
};

type PreFlattenPitchBend = PrecedingTimelineBend & {
    readonly value: number;
};

type VerifyFrozenControllerAndBendParityInput = {
    readonly source: MidiTakeSourceSnapshot;
    readonly recordingPassIndex?: number;
    readonly fragmentStartBeat?: number;
    readonly fragmentEndBeat?: number;
    readonly loopEnabled?: boolean;
    readonly loopLength?: number;
    readonly clipOrder: number;
    readonly fragmentStartInSource: number;
    readonly repeats: readonly FrozenMidiTakeRepeat[];
    readonly materializedNotes: readonly MidiNote[];
    readonly materializedControlChanges: readonly MidiCC[];
    readonly materializedPitchBends: readonly MidiPitchBend[];
};

function compareEmittedNoteSegment(left: EmittedNoteSegment, right: EmittedNoteSegment): number {
    if (left.id !== right.id) {
        return left.id < right.id ? -1 : 1;
    }
    return 0;
}

function sameEmittedNoteSegment(left: EmittedNoteSegment, right: EmittedNoteSegment): boolean {
    return (
        left.id === right.id &&
        Math.abs(left.startBeat - right.startBeat) <= SAME_BEAT_TOLERANCE &&
        Math.abs(left.duration - right.duration) <= SAME_BEAT_TOLERANCE
    );
}

function noteSegmentsMatch(preNotes: readonly EmittedNoteSegment[], postNotes: readonly EmittedNoteSegment[]): boolean {
    if (preNotes.length !== postNotes.length) {
        return false;
    }
    const sortedPre = preNotes.toSorted(compareEmittedNoteSegment);
    const sortedPost = postNotes.toSorted(compareEmittedNoteSegment);
    for (let index = 0; index < sortedPre.length; index++) {
        const left = sortedPre[index];
        const right = sortedPost[index];
        if (!left || !right || !sameEmittedNoteSegment(left, right)) {
            return false;
        }
    }
    return true;
}

function notesMatchAcrossRepeats(
    input: VerifyFrozenControllerAndBendParityInput,
    fragment: FrozenMidiTakeFragment,
    preNotesByRepeat: readonly (readonly EmittedNoteSegment[])[]
): boolean {
    for (let index = 0; index < input.repeats.length; index++) {
        const repeat = input.repeats[index];
        const preNotes = preNotesByRepeat[index];
        if (!repeat || !preNotes) {
            return false;
        }
        const postNotes = straightProjection.projectClipMidiEvents({
            events: input.materializedNotes,
            clipId: 'flattened-frozen-take',
            clipStartBeat: fragment.startBeat,
            clipEndBeat: fragment.endBeat,
            iterationStartBeat: repeat.startBeat,
            loopLengthBeats: repeat.strideBeats,
            midiOffsetBeats: input.fragmentStartInSource,
            loopEnabled: repeat.loops,
        });
        if (!noteSegmentsMatch(preNotes, postNotes)) {
            return false;
        }
    }
    return true;
}

function controllerBucket(controller: number): number {
    return isRegisteredParameterController(controller) ? -1 : controller;
}

function compareControllerBucket(left: EmittedControllerMove, right: EmittedControllerMove): number {
    return (
        Number(left.closesClip) - Number(right.closesClip) ||
        left.channel - right.channel ||
        controllerBucket(left.controller) - controllerBucket(right.controller)
    );
}

function sameEmittedController(left: EmittedControllerMove, right: EmittedControllerMove): boolean {
    return (
        left.closesClip === right.closesClip &&
        left.channel === right.channel &&
        left.controller === right.controller &&
        left.value === right.value &&
        Math.abs(left.beat - right.beat) <= SAME_BEAT_TOLERANCE
    );
}

function controllersMatch(
    preControllers: readonly EmittedControllerMove[],
    postControllers: readonly EmittedControllerMove[]
): boolean {
    if (preControllers.length !== postControllers.length) {
        return false;
    }
    const sortedPre = preControllers
        .toSorted((left, right) => left.beat - right.beat)
        .toSorted(compareControllerBucket);
    const sortedPost = postControllers.toSorted(compareControllerBucket);
    for (let index = 0; index < sortedPre.length; index++) {
        const left = sortedPre[index];
        const right = sortedPost[index];
        if (!left || !right || !sameEmittedController(left, right)) {
            return false;
        }
    }
    return true;
}

function compareEmittedPitchBend(left: EmittedPitchBend, right: EmittedPitchBend): number {
    return (
        left.channel - right.channel ||
        Number(left.channelScoped) - Number(right.channelScoped) ||
        left.beat - right.beat
    );
}

function sameEmittedPitchBend(left: EmittedPitchBend, right: EmittedPitchBend): boolean {
    return (
        left.channel === right.channel &&
        left.channelScoped === right.channelScoped &&
        left.value === right.value &&
        Math.abs(left.beat - right.beat) <= SAME_BEAT_TOLERANCE
    );
}

function pitchBendsMatch(preBends: readonly EmittedPitchBend[], postBends: readonly EmittedPitchBend[]): boolean {
    if (preBends.length !== postBends.length) {
        return false;
    }
    const sortedPre = preBends.toSorted(compareEmittedPitchBend);
    const sortedPost = postBends.toSorted(compareEmittedPitchBend);
    for (let index = 0; index < sortedPre.length; index++) {
        const left = sortedPre[index];
        const right = sortedPost[index];
        if (!left || !right || !sameEmittedPitchBend(left, right)) {
            return false;
        }
    }
    return true;
}

function collectPreFlattenEvents(
    input: VerifyFrozenControllerAndBendParityInput,
    fragment: FrozenMidiTakeFragment
): {
    notesByRepeat: EmittedNoteSegment[][];
    controllers: EmittedControllerMove[];
    bends: PreFlattenPitchBend[];
} | null {
    const notesByRepeat: EmittedNoteSegment[][] = [];
    const controllers: EmittedControllerMove[] = [];
    const bends: PreFlattenPitchBend[] = [];
    for (const repeat of input.repeats) {
        const window = projectFrozenMidiTakeWindow({
            source: input.source,
            fragment,
            recordingPassIndex: input.recordingPassIndex,
            absoluteOccurrenceIndex: repeat.absoluteOccurrenceIndex,
            fromBeat: fragment.startBeat,
            toBeat: fragment.endBeat,
        });
        if (!window) {
            return null;
        }
        notesByRepeat.push(
            window.notes.map((note) => ({
                id: note.id,
                startBeat: note.startBeat,
                duration: note.duration,
            }))
        );
        for (const row of window.controlChanges) {
            controllers.push({
                beat: row.beat,
                controller: row.controller,
                value: row.value,
                channel: row.channel,
                closesClip: false,
            });
        }
        for (const row of window.closingControlChanges) {
            controllers.push({
                beat: row.beat,
                controller: row.controller,
                value: row.value,
                channel: row.channel,
                closesClip: true,
            });
        }
        const beatOffset = repeat.passHeadBeat - input.source.sourceEntryBeat;
        for (const bend of window.pitchBends) {
            bends.push({
                beat: bend.beat,
                value: bend.value,
                recordedBeat: bend.sourceRecordedBeat + beatOffset,
                channel: bend.channel,
                channelScoped: bend.channelScoped === true,
                clipOrder: input.clipOrder,
            });
        }
    }
    return { notesByRepeat, controllers, bends };
}

function hasAnyEventRows(input: VerifyFrozenControllerAndBendParityInput): boolean {
    return (
        input.source.rows.notes.value.length > 0 ||
        input.materializedNotes.length > 0 ||
        input.source.rows.controlChanges.value.length > 0 ||
        input.materializedControlChanges.length > 0 ||
        input.source.rows.pitchBends.value.length > 0 ||
        input.materializedPitchBends.length > 0
    );
}

/**
 * Verifies that flattening a frozen MIDI take onto one stored clip emits the
 * exact same sounding note segments, control changes, closing pedal lifts, and
 * channel pitch bends across every repeat as live frozen playback, returning
 * the pre-flatten channel bends in timeline order or `null` when any event is
 * dropped, fabricated, or altered across a boundary (such as a 1-ULP loop-end
 * or `visibleEndBeat` drift on non-dyadic spans).
 */
export function verifyFrozenControllerAndBendParity(
    input: VerifyFrozenControllerAndBendParityInput
): PrecedingTimelineBend[] | null {
    if (
        input.fragmentStartBeat === undefined ||
        input.fragmentEndBeat === undefined ||
        input.repeats.length === 0 ||
        !hasAnyEventRows(input)
    ) {
        return [];
    }
    const fragment: FrozenMidiTakeFragment = {
        startBeat: input.fragmentStartBeat,
        endBeat: input.fragmentEndBeat,
        loopEnabled: input.loopEnabled,
        loopLength: input.loopLength,
    };
    const pre = collectPreFlattenEvents(input, fragment);
    if (!pre || !notesMatchAcrossRepeats(input, fragment, pre.notesByRepeat)) {
        return null;
    }
    const storedClip = {
        startBeat: input.fragmentStartBeat,
        endBeat: input.fragmentEndBeat,
        midiOffsetBeats: input.fragmentStartInSource,
        loopEnabled: input.loopEnabled,
        loopLength: input.loopLength,
    };
    const postControllers = projectClipControllerEvents({
        controlChanges: input.materializedControlChanges,
        clip: storedClip,
        fromBeat: input.fragmentStartBeat,
        toBeat: input.fragmentEndBeat,
    });
    if (!controllersMatch(pre.controllers, postControllers)) {
        return null;
    }
    const postBends = projectClipPitchBendEvents({
        pitchBends: input.materializedPitchBends,
        clip: storedClip,
        fromBeat: Number.NEGATIVE_INFINITY,
        toBeat: input.fragmentEndBeat,
    }).map((bend) => ({
        beat: bend.beat,
        value: bend.value,
        channel: bend.channel,
        channelScoped: bend.channelScoped === true,
    }));
    if (!pitchBendsMatch(pre.bends, postBends)) {
        return null;
    }
    return pre.bends
        .map(({ beat, recordedBeat, channel, channelScoped, clipOrder }) => ({
            beat,
            recordedBeat,
            channel,
            channelScoped,
            clipOrder,
        }))
        .toSorted((left, right) => left.beat - right.beat || left.clipOrder - right.clipOrder);
}
