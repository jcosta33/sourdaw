import {
    getMidiClipNotesSnapshot,
    projectArpeggio,
    readArpeggioSettings,
    restoreMidiClipNotes,
} from '#/modules/MIDI/useCases';
import { createHandler } from '#/utils/createHandler';
import { type AppAction, type HandlerExecutionResult } from '#/utils/handlerContract';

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

export const handleArpeggiate = createHandler<'arpeggiate'>({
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
    describe: (alpha) => {
        const guarded = getGuardedArpeggio(alpha);
        if (guarded.status !== 'guarded') {
            const result: MutableDescribeResult = { label: `Arpeggiate (${alpha.payload.pattern ?? 'up'})` };
            if (guarded.status === 'direct') {
                pendingDescribeResults.set(alpha, result);
            }
            return result;
        }
        const label = `Track "${guarded.trackName}" (${guarded.replayGuard.trackId}), clip "${guarded.clipName}" (${alpha.payload.clipId}): add ${String(guarded.addedNotes.length)} syncopated offbeat eighth-note arpeggio notes; preserve ${String(guarded.expectedNotes.length)} source notes, absolute voicing, velocities, expression, and harmonic boundaries`;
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
