import { prepareRecordedControllersCommit, getMidiStoreState } from '#/modules/MIDI/useCases';
import { createHandler } from '#/utils/createHandler';
import { type AppAction } from '#/utils/handlerContract';

import { type ClipStateSnapshot, type RetiredTakeLaneSnapshot } from '../../events/arrangementClipStateSnapshots';
import { type Clip } from '../../stores/trackStore';
import { captureRetiredTakeLanes } from '../../useCases/comping/captureRetiredTakeLanes';
import { getTrackStoreState } from '../../useCases/getTrackStoreState';
import { missingCommitRecordingTrackReason } from '../../useCases/recording/missingCommitRecordingTrackReason';
import { withMinimumRecordingLength } from '../../useCases/recording/withMinimumRecordingLength';
import { updateTrack } from '../../useCases/updateTrack';
import { toHandlerExecutionResult } from '../toHandlerExecutionResult';

import { isRecordingSessionEntry } from './recordingSessionEntry';

type CommitRecordingAction = Extract<AppAction, { type: 'commitRecording' }>;
type PreparedControllerCommit = ReturnType<typeof prepareRecordedControllersCommit>;
type PreparedControllerEntry = { prepared: PreparedControllerCommit | null; leases: number };
const preparedControllers = new WeakMap<CommitRecordingAction, PreparedControllerEntry>();

function preparedControllerEntry(action: CommitRecordingAction): PreparedControllerEntry {
    let entry = preparedControllers.get(action);
    if (!entry) {
        entry = { prepared: null, leases: 0 };
        preparedControllers.set(action, entry);
    }
    return entry;
}

function controllerCommit(action: CommitRecordingAction): PreparedControllerCommit {
    const entry = preparedControllerEntry(action);
    if (!entry.prepared) {
        entry.prepared = prepareRecordedControllersCommit({ clip: withMinimumRecordingLength(action.payload.clip) });
    }
    return entry.prepared;
}

function abandonPreparedControllers(
    action: CommitRecordingAction,
    entry: PreparedControllerEntry | undefined = preparedControllers.get(action)
): void {
    if (!entry || entry.leases > 0) {
        return;
    }
    if (preparedControllers.get(action) === entry) {
        preparedControllers.delete(action);
    }
    entry.prepared?.release();
}

function owningTrackExists(action: CommitRecordingAction): boolean {
    return getTrackStoreState()?.tracks.some((candidate) => candidate.id === action.payload.clip.trackId) === true;
}

function mutableRecordingClip(snapshot: ClipStateSnapshot): Clip {
    const { kneadState, overrides, ...fields } = structuredClone(snapshot);
    const clip: Clip = fields;
    if (Object.hasOwn(snapshot, 'overrides')) {
        clip.overrides = overrides;
    }
    if (Object.hasOwn(snapshot, 'kneadState')) {
        clip.kneadState = undefined;
        if (kneadState) {
            clip.kneadState = {
                ...kneadState,
                blobs: kneadState.blobs.map((blob) => ({ ...blob, pitchCurveCents: [...blob.pitchCurveCents] })),
            };
        }
    }
    return clip;
}

function composeRecordedClip(snapshot: ClipStateSnapshot, provisional?: Clip): Clip {
    return structuredClone({ ...provisional, ...withMinimumRecordingLength(mutableRecordingClip(snapshot)) });
}

/**
 * The clip's rows as the redo restores them: the rows the store holds now, then
 * the rows the commit is about to write after them, so the snapshot names what
 * the store will hold. `null` when the clip has no list at all.
 */
function snapshotRows<TRow>(stored: readonly TRow[] | undefined, planned: readonly TRow[]): TRow[] | null {
    if (stored === undefined && planned.length === 0) {
        return null;
    }
    const existing = stored ?? [];
    return structuredClone([...existing, ...planned]);
}

/**
 * Materialize one completed recording gesture into its track, updating the
 * provisional clip the recorder opened under the same id.
 *
 * The forward write is the clip alone: the take lane and the takes were staged
 * while capture ran, and `describe` — which runs before this write, against the
 * live staged state — captures them into the entry's explicit redo, together
 * with the clip's MIDI data, which the removal inverse deletes. That is what
 * makes one undo remove the recorded clip, its take-lane membership, and its
 * notes together, and one redo put the same clip id, placement, takes, and notes
 * back. The same mutable take capture is on both the inverse and the redo: the
 * undo leg refreshes it from the live lane before removal, so a take or comp
 * edit that lands on the recorded clip after the commit is restored by the
 * paired redo too. The forward write and its pre-write redo capture compose the same
 * completed clip from the live provisional clip, so payload-omitted fields
 * survive the forward write and the later restoration alike.
 */
export const handleCommitRecording = createHandler<'commitRecording'>({
    canReportConflict: true,
    previewExecution: 'unsupported-external',
    validateSessionEntry: isRecordingSessionEntry,
    // Runtime consumption is deferred; every execute write belongs to the CRDT transaction.
    requiresAbortCompensation: false,
    validate: owningTrackExists,
    leaseDescription: (action) => {
        const entry = preparedControllerEntry(action);
        entry.leases += 1;
        let released = false;
        return () => {
            if (released) {
                return;
            }
            released = true;
            entry.leases -= 1;
            if (entry.leases > 0) {
                return;
            }
            if (preparedControllers.get(action) === entry) {
                preparedControllers.delete(action);
            }
            entry.prepared?.release();
        };
    },
    prepareAbort: (action) => {
        const entry = preparedControllers.get(action);
        if (!entry) {
            return () => undefined;
        }
        return () => abandonPreparedControllers(action, entry);
    },
    validationRefusalReason: (action) =>
        owningTrackExists(action) ? null : missingCommitRecordingTrackReason(action.payload.clip.trackId),
    execute: (action) => {
        const { clip } = action.payload;
        if (!owningTrackExists(action)) {
            // Refusal publishes nothing and cannot consume runtime capture.
            // The captured terminal retires only its committed missing owner.
            abandonPreparedControllers(action);
            return { status: 'conflict', reason: missingCommitRecordingTrackReason(clip.trackId) };
        }
        updateTrack(clip.trackId, (time) => {
            const provisional = time.clips.find((existing) => existing.id === clip.id);
            const recorded = composeRecordedClip(clip, provisional);
            if (!provisional) {
                return { ...time, clips: [...time.clips, recorded] };
            }
            return {
                ...time,
                clips: time.clips.map((existing) => (existing.id === clip.id ? recorded : existing)),
            };
        });
        // The controllers a MIDI take recorded wait in memory until this write,
        // inside the commit's storage transaction, so a commit that does not
        // land leaves none of them in the store.
        if (clip.type === 'midi') {
            const prepared = controllerCommit(action);
            prepared.write();
            return { status: 'written', afterCommit: prepared.finish, afterAmbiguousCommit: prepared.finish };
        }
        return toHandlerExecutionResult(true);
    },
    describe: (action) => {
        const { clip } = action.payload;
        const provisional = getTrackStoreState()
            ?.tracks.find((track) => track.id === clip.trackId)
            ?.clips.find((existing) => existing.id === clip.id);
        const recorded = composeRecordedClip(clip, provisional);
        // The inverse removes the clip through the ordinary removal path, which
        // deletes the clip's MIDI data. Carry it on the redo exactly as the
        // clip-restore route does, so undoing and redoing a recorded MIDI take
        // does not hand back an empty clip. The take's buffered controllers
        // are not in the store yet; they are added from the buffer, which this
        // only reads, so the snapshot holds the rows `execute` then writes.
        const midiState = getMidiStoreState();
        const planned = clip.type === 'midi' ? controllerCommit(action).rows : null;
        const notes = midiState?.notesByClipId[clip.id];
        const cc = snapshotRows(midiState?.ccByClipId[clip.id], planned?.cc ?? []);
        const pitchBend = snapshotRows(midiState?.pitchBendByClipId[clip.id], planned?.pitchBend ?? []);
        // Filled in place by the inverse at undo time from the live lane, so the
        // paired redo also captures takes and comp edits that landed after commit.
        const retiredTakeLanes: RetiredTakeLaneSnapshot[] = [...captureRetiredTakeLanes([clip.id])];
        return {
            label: `Record clip "${clip.name}"`,
            inverseAction: { type: 'discardRecording', payload: { clipId: clip.id, retiredTakeLanes } },
            redoAction: {
                type: 'restoreRecording',
                payload: {
                    clip: recorded,
                    retiredTakeLanes,
                    midiNotesSnapshot: notes ? structuredClone(notes) : null,
                    midiCcSnapshot: cc,
                    midiPitchBendSnapshot: pitchBend,
                },
            },
        };
    },
    undoable: true,
});
