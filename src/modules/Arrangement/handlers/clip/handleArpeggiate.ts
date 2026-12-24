import {
    getMidiClipNotesSnapshot,
    projectArpeggio,
    projectMidiNotesByClipIdThroughRestores,
    readArpeggioSettings,
    restoreMidiClipNotes,
} from '#/modules/MIDI/useCases';
import { createHandler } from '#/utils/createHandler';
import { type AppAction, type HandlerExecutionResult, type HandlerValidationContext } from '#/utils/handlerContract';
import { valuesEqual } from '#/utils/structuralEquality';

import { getHeldClips } from '../../models/TrackAlternativeClips';
import { trackStore } from '../../stores/trackStore';

import { isArpeggiateSessionEntry } from './isArpeggiateSessionEntry';

type ArpeggiateAction = Extract<AppAction, { type: 'arpeggiate' }>;
type RestoreAction = Extract<AppAction, { type: 'restoreMidiClipNotes' }>;

type MutableDescribeResult = {
    label: string;
    inverseAction?: AppAction | null;
    redoAction?: AppAction;
};

// Keyed by action so execute can finalize the described entry from the notes it replaces: a
// batch describes every action before it executes any, so describe cannot read them.
const pendingDescribeResults = new WeakMap<object, MutableDescribeResult>();

function getGuardedArpeggio(action: ArpeggiateAction) {
    const { addedNotes, clipName, expectedClipLocked, expectedNotes, expectedTrackFrozen, expectedTrackId, trackName } =
        action.payload;
    const hasAnyGuardField =
        addedNotes !== undefined ||
        clipName !== undefined ||
        expectedClipLocked !== undefined ||
        expectedNotes !== undefined ||
        expectedTrackFrozen !== undefined ||
        expectedTrackId !== undefined ||
        trackName !== undefined;
    if (!hasAnyGuardField) {
        return { status: 'direct' } as const;
    }
    if (
        addedNotes === undefined ||
        clipName === undefined ||
        expectedClipLocked === undefined ||
        expectedNotes === undefined ||
        expectedTrackFrozen === undefined ||
        expectedTrackId === undefined ||
        trackName === undefined
    ) {
        return { status: 'invalid' } as const;
    }
    const replacementNotes = [...expectedNotes, ...addedNotes];
    const replayGuard = {
        trackId: expectedTrackId,
        expectedTrackFrozen,
        expectedClipLocked,
    };
    return {
        status: 'guarded',
        addedNotes,
        clipName,
        expectedNotes,
        replacementNotes,
        replayGuard,
        trackName,
    } as const;
}

function restoreNotesAction(
    clipId: string,
    notes: RestoreAction['payload']['notes'],
    expectedNotes: RestoreAction['payload']['expectedNotes'],
    noteTransformReplayGuard: RestoreAction['payload']['noteTransformReplayGuard']
): RestoreAction {
    return { type: 'restoreMidiClipNotes', payload: { clipId, notes, expectedNotes, noteTransformReplayGuard } };
}

function findOwningTrackId(clipId: string): string | null {
    const owners = (trackStore.value?.tracks ?? []).filter((track) =>
        getHeldClips(track).some((clip) => clip.id === clipId)
    );
    const [owner] = owners;
    if (owner === undefined || owners.length !== 1) {
        return null;
    }
    return owner.id;
}

function executeDirectArpeggio(action: ArpeggiateAction): HandlerExecutionResult {
    const settings = readArpeggioSettings(action.payload);
    if (settings === null) {
        return { status: 'conflict' };
    }
    const { clipId } = action.payload;
    const sourceNotes = getMidiClipNotesSnapshot(clipId);
    if (sourceNotes === null) {
        return { status: 'no-write' };
    }
    const arpeggio = projectArpeggio({ notes: sourceNotes, ...settings });
    if (arpeggio.length === 0) {
        return { status: 'no-write' };
    }
    const trackId = findOwningTrackId(clipId);
    if (trackId === null) {
        return { status: 'conflict' };
    }
    const replayGuard = { trackId, expectedTrackFrozen: false, expectedClipLocked: false };
    const status = restoreMidiClipNotes({
        clipId,
        notes: arpeggio,
        expectedNotes: sourceNotes,
        noteTransformReplayGuard: replayGuard,
    });
    const pending = pendingDescribeResults.get(action);
    if (status === 'written' && pending) {
        pending.inverseAction = restoreNotesAction(clipId, sourceNotes, arpeggio, replayGuard);
        pending.redoAction = restoreNotesAction(clipId, arpeggio, sourceNotes, replayGuard);
    }
    return { status };
}

type ComparableMidiNote = {
    id: string;
    pitch: number;
    startBeat: number;
    duration: number;
    velocity: number;
    probability?: number;
    pressure?: number;
    slide?: number;
    pitchBend?: number;
    pitchBendRangeSemitones?: number;
    channel?: number;
    articulation?: string;
    recordingPassIndex?: number;
    expression?: unknown;
};

function midiNoteBaseEqual(left: ComparableMidiNote, right: ComparableMidiNote): boolean {
    return (
        left.id === right.id &&
        left.pitch === right.pitch &&
        left.startBeat === right.startBeat &&
        left.duration === right.duration &&
        left.velocity === right.velocity &&
        left.channel === right.channel
    );
}

function midiNoteDetailsEqual(left: ComparableMidiNote, right: ComparableMidiNote): boolean {
    return (
        left.probability === right.probability &&
        left.pressure === right.pressure &&
        left.slide === right.slide &&
        left.pitchBend === right.pitchBend &&
        left.pitchBendRangeSemitones === right.pitchBendRangeSemitones &&
        left.articulation === right.articulation &&
        left.recordingPassIndex === right.recordingPassIndex &&
        Object.hasOwn(left, 'recordingPassIndex') === Object.hasOwn(right, 'recordingPassIndex') &&
        valuesEqual(left.expression, right.expression)
    );
}

function midiNoteSnapshotsEqual(left: readonly ComparableMidiNote[], right: readonly ComparableMidiNote[]): boolean {
    return (
        left.length === right.length &&
        left.every((leftNote, index) => {
            const rightNote = right[index];
            return (
                rightNote !== undefined &&
                midiNoteBaseEqual(leftNote, rightNote) &&
                midiNoteDetailsEqual(leftNote, rightNote)
            );
        })
    );
}

function readExpectedClipNotes(clipId: string, context?: HandlerValidationContext) {
    if (context && context.actionIndex > 0) {
        const projected = projectMidiNotesByClipIdThroughRestores(context.actions.slice(0, context.actionIndex));
        return projected[clipId] ?? null;
    }
    return getMidiClipNotesSnapshot(clipId);
}

function findGuardedArpeggiateRefusal(
    clipId: string,
    guarded: Extract<ReturnType<typeof getGuardedArpeggio>, { status: 'guarded' }>,
    context?: HandlerValidationContext
): string | null {
    const track = (trackStore.value?.tracks ?? []).find((candidate) => candidate.id === guarded.replayGuard.trackId);
    if (!track) {
        return `Track "${guarded.replayGuard.trackId}" does not exist`;
    }
    if ((track.frozen === true) !== guarded.replayGuard.expectedTrackFrozen) {
        return `Track "${track.id}" frozen state has changed`;
    }
    const clip = getHeldClips(track).find((candidate) => candidate.id === clipId);
    if (!clip) {
        return `Clip "${clipId}" does not exist on track "${track.id}"`;
    }
    if ((clip.locked === true) !== guarded.replayGuard.expectedClipLocked) {
        return `Clip "${clip.id}" locked state has changed`;
    }
    const targetNotes = readExpectedClipNotes(clipId, context);
    if (targetNotes === null || !midiNoteSnapshotsEqual(targetNotes, guarded.expectedNotes)) {
        return `Clip "${clip.id}" notes have changed`;
    }
    return null;
}

function findDirectArpeggiateRefusal(action: ArpeggiateAction): string | null {
    if (readArpeggioSettings(action.payload) === null) {
        return 'Invalid arpeggio settings';
    }
    const trackId = findOwningTrackId(action.payload.clipId);
    if (trackId === null) {
        return `Clip "${action.payload.clipId}" does not have a single owning track`;
    }
    const track = (trackStore.value?.tracks ?? []).find((candidate) => candidate.id === trackId);
    const clip = track ? getHeldClips(track).find((candidate) => candidate.id === action.payload.clipId) : undefined;
    if (!track || !clip) {
        return `Clip "${action.payload.clipId}" does not exist`;
    }
    if (track.frozen === true) {
        return `Track "${track.id}" is frozen`;
    }
    if (clip.locked === true) {
        return `Clip "${clip.id}" is locked`;
    }
    return null;
}

function findArpeggiateRefusal(action: ArpeggiateAction, context?: HandlerValidationContext): string | null {
    const guarded = getGuardedArpeggio(action);
    if (guarded.status === 'invalid') {
        return 'Incomplete arpeggiate guard payload';
    }
    if (guarded.status === 'guarded') {
        return findGuardedArpeggiateRefusal(action.payload.clipId, guarded, context);
    }
    return findDirectArpeggiateRefusal(action);
}

export const handleArpeggiate = createHandler<'arpeggiate'>({
    canReportConflict: true,
    validate: (action, context) => findArpeggiateRefusal(action, context) === null,
    validationRefusalReason: findArpeggiateRefusal,
    compensationRefusalReason: findArpeggiateRefusal,
    execute: (alpha) => {
        const guarded = getGuardedArpeggio(alpha);
        if (guarded.status === 'invalid') {
            return { status: 'conflict' };
        }
        if (guarded.status === 'guarded') {
            return {
                status: restoreMidiClipNotes({
                    clipId: alpha.payload.clipId,
                    notes: guarded.replacementNotes,
                    expectedNotes: guarded.expectedNotes,
                    noteTransformReplayGuard: guarded.replayGuard,
                }),
            };
        }
        return executeDirectArpeggio(alpha);
    },
    describe: (alpha, context) => {
        const guarded = getGuardedArpeggio(alpha);
        if (guarded.status !== 'guarded') {
            const result: MutableDescribeResult = { label: `Arpeggiate (${alpha.payload.pattern ?? 'up'})` };
            if (guarded.status === 'direct') {
                pendingDescribeResults.set(alpha, result);
            }
            return result;
        }
        const label = `Track "${guarded.trackName}" (${guarded.replayGuard.trackId}), clip "${guarded.clipName}" (${alpha.payload.clipId}): add ${String(guarded.addedNotes.length)} syncopated offbeat eighth-note arpeggio notes; preserve ${String(guarded.expectedNotes.length)} source notes, absolute voicing, velocities, expression, and harmonic boundaries`;
        if (context !== undefined && findArpeggiateRefusal(alpha, context) !== null) {
            return { label, inverseAction: null };
        }
        const { clipId } = alpha.payload;
        return {
            label,
            inverseAction: restoreNotesAction(
                clipId,
                guarded.expectedNotes,
                guarded.replacementNotes,
                guarded.replayGuard
            ),
            redoAction: restoreNotesAction(
                clipId,
                guarded.replacementNotes,
                guarded.expectedNotes,
                guarded.replayGuard
            ),
        };
    },
    validateSessionEntry: isArpeggiateSessionEntry,
    previewExecution: 'isolated-project',
    requiresAbortCompensation: false,
    undoable: true,
});
