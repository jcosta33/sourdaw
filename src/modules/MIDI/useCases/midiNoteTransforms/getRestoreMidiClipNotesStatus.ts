import { getHeldClips, trackStore } from '#/modules/Arrangement/stores';
import { transportStore } from '#/modules/Transport/stores';

import { type MidiAppAction } from '../../events/midiAppActions';
import { type MidiClipNoteSnapshot } from '../../events/midiClipDataSnapshots';
import { midiStore } from '../../stores/midiStore';
import { isRestoreMidiClipNotesReplayArguments } from '../../transformers/isRestoreMidiClipNotesReplayArguments';
import { midiNotesEqual } from '../../transformers/midiNotesEqual';
import { findEditableBaseMidiClip } from '../midiNoteCrud/findEditableBaseMidiClip';

export type GetRestoreMidiClipNotesStatusInput = {
    clipId: string;
    notes: readonly MidiClipNoteSnapshot[];
    expectedNotes: readonly MidiClipNoteSnapshot[];
    notesBucketPresent?: boolean;
    expectedNotesBucketPresent?: boolean;
    allowMissingExpectedEmpty?: boolean;
    articulationReplayGuard?: {
        trackId: string;
        sourceClipId: string;
        expectedSourceNotes: readonly MidiClipNoteSnapshot[];
        expectedTrackFrozen: boolean;
        expectedSourceClipLocked: boolean;
        expectedTargetClipLocked: boolean;
    };
    noteTransformReplayGuard?: Extract<
        MidiAppAction,
        { type: 'restoreMidiClipNotes' }
    >['payload']['noteTransformReplayGuard'];
    projectedNotes?: readonly MidiClipNoteSnapshot[];
    projectedNotesBucketPresent?: boolean;
    projectedArticulationSourceNotes?: readonly MidiClipNoteSnapshot[];
    projectedArticulationSourceNotesPresent?: boolean;
    projectedNoteTransformReplayTarget?: {
        trackId: string;
        trackFrozen: boolean;
        clipLocked: boolean;
    };
};

type NoteTransformReplayTarget = NonNullable<GetRestoreMidiClipNotesStatusInput['projectedNoteTransformReplayTarget']>;

/** The clip may sit in an inactive track alternative; a second held match names no target. */
function readLiveNoteTransformReplayTarget(trackId: string, clipId: string): NoteTransformReplayTarget | undefined {
    let target: NoteTransformReplayTarget | undefined;
    for (const track of trackStore.value?.tracks ?? []) {
        for (const clip of getHeldClips(track)) {
            if (clip.id !== clipId) {
                continue;
            }
            if (target) {
                return undefined;
            }
            if (track.id !== trackId || track.kind !== 'midi' || clip.type !== 'midi') {
                return undefined;
            }
            target = {
                trackId: track.id,
                trackFrozen: track.frozen === true,
                clipLocked: clip.locked === true,
            };
        }
    }
    return target;
}

function noteTransformReplayMatches({
    clipId,
    noteTransformReplayGuard: guard,
    projectedNoteTransformReplayTarget,
}: Pick<
    GetRestoreMidiClipNotesStatusInput,
    'clipId' | 'noteTransformReplayGuard' | 'projectedNoteTransformReplayTarget'
>): boolean {
    if (!guard) {
        return true;
    }
    if (guard.requiresEditableBaseClip && !findEditableBaseMidiClip(clipId, guard.trackId)) {
        return false;
    }
    const target = projectedNoteTransformReplayTarget ?? readLiveNoteTransformReplayTarget(guard.trackId, clipId);
    return (
        target !== undefined &&
        target.trackId === guard.trackId &&
        target.trackFrozen === guard.expectedTrackFrozen &&
        target.clipLocked === guard.expectedClipLocked &&
        (guard.expectedTempo === undefined || transportStore.value?.tempo === guard.expectedTempo)
    );
}

function articulationClipsMatch(
    clipId: string,
    articulationReplayGuard: NonNullable<GetRestoreMidiClipNotesStatusInput['articulationReplayGuard']>
): boolean {
    const track = trackStore.value?.tracks.find((candidate) => candidate.id === articulationReplayGuard.trackId);
    const sourceClip = track?.clips.find((clip) => clip.id === articulationReplayGuard.sourceClipId);
    const targetClip = track?.clips.find((clip) => clip.id === clipId);
    if (!track || !sourceClip || !targetClip || sourceClip.type !== 'midi' || targetClip.type !== 'midi') {
        return false;
    }
    return (
        (track.frozen === true) === articulationReplayGuard.expectedTrackFrozen &&
        (sourceClip.locked === true) === articulationReplayGuard.expectedSourceClipLocked &&
        (targetClip.locked === true) === articulationReplayGuard.expectedTargetClipLocked
    );
}

function articulationReplayMatches({
    clipId,
    articulationReplayGuard,
    notesByClipId,
    projectedArticulationSourceNotes,
    projectedArticulationSourceNotesPresent,
}: {
    clipId: string;
    articulationReplayGuard: NonNullable<GetRestoreMidiClipNotesStatusInput['articulationReplayGuard']>;
    notesByClipId: Record<string, readonly MidiClipNoteSnapshot[]>;
    projectedArticulationSourceNotes?: readonly MidiClipNoteSnapshot[];
    projectedArticulationSourceNotesPresent?: boolean;
}): boolean {
    if (!articulationClipsMatch(clipId, articulationReplayGuard)) {
        return false;
    }
    const sourceNotes =
        projectedArticulationSourceNotesPresent === undefined
            ? notesByClipId[articulationReplayGuard.sourceClipId]
            : projectedArticulationSourceNotes;
    return sourceNotes !== undefined && midiNotesEqual(sourceNotes, articulationReplayGuard.expectedSourceNotes);
}

function isRestoreBucketPresenceValid({
    storedNotes,
    storedNotesPresent,
    expectedNotes,
    notesBucketPresent,
    expectedNotesBucketPresent,
    allowMissingExpectedEmpty,
}: {
    storedNotes: readonly MidiClipNoteSnapshot[] | undefined;
    storedNotesPresent: boolean;
    expectedNotes: readonly MidiClipNoteSnapshot[];
    notesBucketPresent?: boolean;
    expectedNotesBucketPresent?: boolean;
    allowMissingExpectedEmpty: boolean;
}): boolean {
    if (expectedNotesBucketPresent !== undefined) {
        return notesBucketPresent !== undefined && storedNotesPresent === expectedNotesBucketPresent;
    }
    if (storedNotes !== undefined) {
        return true;
    }
    return allowMissingExpectedEmpty && expectedNotes.length === 0;
}

function resolveRestoreBucketStatus({
    storedNotes,
    storedNotesPresent,
    notes,
    expectedNotes,
    notesBucketPresent,
    expectedNotesBucketPresent,
    allowMissingExpectedEmpty,
}: {
    storedNotes: readonly MidiClipNoteSnapshot[] | undefined;
    storedNotesPresent: boolean;
    notes: readonly MidiClipNoteSnapshot[];
    expectedNotes: readonly MidiClipNoteSnapshot[];
    notesBucketPresent?: boolean;
    expectedNotesBucketPresent?: boolean;
    allowMissingExpectedEmpty: boolean;
}): 'written' | 'no-write' | 'conflict' {
    if (
        !isRestoreBucketPresenceValid({
            storedNotes,
            storedNotesPresent,
            expectedNotes,
            notesBucketPresent,
            expectedNotesBucketPresent,
            allowMissingExpectedEmpty,
        })
    ) {
        return 'conflict';
    }
    const currentNotes = storedNotes ?? [];
    if (
        midiNotesEqual(currentNotes, notes) &&
        (notesBucketPresent === undefined || storedNotesPresent === notesBucketPresent)
    ) {
        return 'no-write';
    }
    return midiNotesEqual(currentNotes, expectedNotes) ? 'written' : 'conflict';
}

export function getRestoreMidiClipNotesStatus({
    clipId,
    notes,
    expectedNotes,
    notesBucketPresent,
    expectedNotesBucketPresent,
    allowMissingExpectedEmpty = false,
    articulationReplayGuard,
    noteTransformReplayGuard,
    projectedNotes,
    projectedNotesBucketPresent,
    projectedArticulationSourceNotes,
    projectedArticulationSourceNotesPresent,
    projectedNoteTransformReplayTarget,
}: GetRestoreMidiClipNotesStatusInput): 'written' | 'no-write' | 'conflict' {
    if (
        !isRestoreMidiClipNotesReplayArguments({
            notes,
            expectedNotes,
            notesBucketPresent,
            expectedNotesBucketPresent,
            noteTransformReplayGuard,
        })
    ) {
        return 'conflict';
    }
    const state = midiStore.value;
    if (!state) {
        return 'conflict';
    }
    if (
        articulationReplayGuard &&
        !articulationReplayMatches({
            clipId,
            articulationReplayGuard,
            notesByClipId: state.notesByClipId,
            projectedArticulationSourceNotes,
            projectedArticulationSourceNotesPresent,
        })
    ) {
        return 'conflict';
    }
    if (!noteTransformReplayMatches({ clipId, noteTransformReplayGuard, projectedNoteTransformReplayTarget })) {
        return 'conflict';
    }
    return resolveRestoreBucketStatus({
        storedNotes: projectedNotes ?? state.notesByClipId[clipId],
        storedNotesPresent: projectedNotesBucketPresent ?? Object.hasOwn(state.notesByClipId, clipId),
        notes,
        expectedNotes,
        notesBucketPresent,
        expectedNotesBucketPresent,
        allowMissingExpectedEmpty,
    });
}
