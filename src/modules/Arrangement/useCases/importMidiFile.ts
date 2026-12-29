import { batchStoreUpdates } from '#/infra/store/createStore';
import { pushUndoEntry, REDO_NOT_APPLIED } from '#/modules/Command/useCases';
import { mergeImportedMidiClipNotes, readMidiFile } from '#/modules/MIDI/useCases';
import { readNextPhysicalBarBoundary } from '#/modules/Transport/stores';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { collectTrackClipIds } from '../services/collectTrackClipIds';
import { type Clip, type Track, type TrackStoreState } from '../stores/trackStore';

import { isClipDropCompatible } from './clip/isClipDropCompatible';
import { createTrack } from './createTrack';
import { getNextClipId } from './getNextClipId';
import { getTrackStoreState } from './getTrackStoreState';
import { setTrackState } from './setTrackState';

const MAX_TARGET_CLIP_ID_ATTEMPTS = 8;

type ApplyImportedTracksInput = {
    tracks: Track[];
    identities: ImportedTrackIdentities;
};

type ImportedTrackIdentities = {
    trackIds: ReadonlySet<string>;
    clipIds: ReadonlySet<string>;
};

type ImportMidiFileOptions = {
    shouldContinue: () => boolean;
    targetTrackId?: string;
};

type ImportMidiFileOutput = 'completed' | 'superseded';

function getImportedTrackIdentities(tracks: readonly Track[]): ImportedTrackIdentities | null {
    const trackIds = new Set<string>();
    const clipIds = new Set<string>();

    for (const track of tracks) {
        if (trackIds.has(track.id)) {
            return null;
        }
        trackIds.add(track.id);

        for (const clip of track.clips) {
            if (clip.trackId !== track.id || clipIds.has(clip.id)) {
                return null;
            }
            clipIds.add(clip.id);
        }
    }

    return { trackIds, clipIds };
}

function hasImportedIdentityCollision(state: TrackStoreState, identities: ImportedTrackIdentities): boolean {
    return (
        state.ghostClips?.some((clip) => identities.clipIds.has(clip.id)) === true ||
        state.tracks.some(
            (track) =>
                identities.trackIds.has(track.id) ||
                collectTrackClipIds(track).some((clipId) => identities.clipIds.has(clipId))
        )
    );
}

function canApplyImportedTracks(identities: ImportedTrackIdentities): boolean {
    const state = getTrackStoreState();
    return state !== null && !hasImportedIdentityCollision(state, identities);
}

function applyImportedTracks({ tracks, identities }: ApplyImportedTracksInput): boolean {
    const state = getTrackStoreState();
    if (!state || hasImportedIdentityCollision(state, identities)) {
        return false;
    }

    setTrackState({ ...state, tracks: [...state.tracks, ...tracks] });
    return true;
}

function removeImportedTracks(identities: ImportedTrackIdentities): void {
    const state = getTrackStoreState();
    if (!state) {
        return;
    }

    setTrackState({
        ...state,
        tracks: state.tracks.filter((track) => !identities.trackIds.has(track.id)),
        selectedTrackId:
            state.selectedTrackId && identities.trackIds.has(state.selectedTrackId) ? null : state.selectedTrackId,
    });
}

type ImportedMidiTrack = Awaited<ReturnType<typeof readMidiFile>>['tracks'][number];

type TargetTrackCandidate = {
    targetTrackId: string;
    parsedTrack: ImportedMidiTrack;
    endBeat: number;
};

type TargetTrackMidiImportInput = TargetTrackCandidate & {
    file: File;
    shouldContinue: () => boolean;
};

type TargetTrackImportUndoInput = {
    fileName: string;
    targetTrackId: string;
    clip: Clip;
    midiChange: ReturnType<typeof mergeImportedMidiClipNotes>;
};

type TargetTrackMidiClipInput = {
    targetTrackId: string;
    clipId: string;
    name: string;
    endBeat: number;
};

function findCompatibleMidiTargetTrack(state: TrackStoreState | null, targetTrackId: string | undefined): Track | null {
    if (!state || !targetTrackId) {
        return null;
    }

    const target = state.tracks.find((track) => track.id === targetTrackId);
    if (!target || !isClipDropCompatible('midi', target.kind)) {
        return null;
    }

    return target;
}

function isProjectClipIdAvailable(state: TrackStoreState, clipId: string): boolean {
    if (state.ghostClips?.some((clip) => clip.id === clipId) === true) {
        return false;
    }

    return !state.tracks.some((track) => collectTrackClipIds(track).includes(clipId));
}

function allocateTargetTrackClipId(state: TrackStoreState): string | null {
    for (let attempt = 0; attempt < MAX_TARGET_CLIP_ID_ATTEMPTS; attempt += 1) {
        const candidate = getNextClipId();
        if (isProjectClipIdAvailable(state, candidate)) {
            return candidate;
        }
    }

    return null;
}

function createTargetTrackMidiClip({ targetTrackId, clipId, name, endBeat }: TargetTrackMidiClipInput): Clip {
    return {
        id: clipId,
        trackId: targetTrackId,
        name,
        startBeat: 0,
        endBeat,
        type: 'midi',
        fadeInBeats: 0,
        fadeOutBeats: 0,
        gain: 1,
        color: '',
        locked: false,
        muted: false,
    };
}

function canInsertClipOnTargetTrack(state: TrackStoreState | null, targetTrackId: string, clipId: string): boolean {
    if (!state || !findCompatibleMidiTargetTrack(state, targetTrackId)) {
        return false;
    }

    return isProjectClipIdAvailable(state, clipId);
}

function withClipAppendedToTargetTrack(state: TrackStoreState, targetTrackId: string, clip: Clip): TrackStoreState {
    return {
        ...state,
        tracks: state.tracks.map((track) => {
            if (track.id !== targetTrackId) {
                return track;
            }
            return { ...track, clips: [...track.clips, clip] };
        }),
    };
}

function withClipRemovedFromTargetTrack(
    state: TrackStoreState,
    targetTrackId: string,
    clipId: string
): TrackStoreState {
    return {
        ...state,
        tracks: state.tracks.map((track) => {
            if (track.id !== targetTrackId) {
                return track;
            }
            return { ...track, clips: track.clips.filter((clip) => clip.id !== clipId) };
        }),
    };
}

type TargetTrackAttemptInput = {
    file: File;
    parsedTracks: readonly ImportedMidiTrack[];
    clipEnds: readonly (number | null)[];
    targetTrackId: string | undefined;
    shouldContinue: () => boolean;
};

function formatImportedTracksLabel(parsedTracks: readonly ImportedMidiTrack[]): string {
    return parsedTracks.length === 1 ? (parsedTracks[0]?.name ?? 'MIDI file') : `${parsedTracks.length} MIDI tracks`;
}

async function tryImportTargetTrack(input: TargetTrackAttemptInput): Promise<ImportMidiFileOutput | null> {
    const { file, parsedTracks, clipEnds, targetTrackId, shouldContinue } = input;
    const candidate = getTargetTrackCandidate(parsedTracks, clipEnds, targetTrackId);
    if (!candidate) {
        return null;
    }
    return importSingleTrackToTarget({ file, ...candidate, shouldContinue });
}

function getTargetTrackCandidate(
    parsedTracks: readonly ImportedMidiTrack[],
    clipEnds: readonly (number | null)[],
    targetTrackId: string | undefined
): TargetTrackCandidate | null {
    if (!targetTrackId || parsedTracks.length !== 1) {
        return null;
    }

    const parsedTrack = parsedTracks[0];
    const endBeat = clipEnds[0];
    if (!parsedTrack || endBeat === null || endBeat === undefined) {
        return null;
    }

    return { targetTrackId, parsedTrack, endBeat };
}

function applyTargetTrackClip(targetTrackId: string, clip: Clip): void {
    const state = getTrackStoreState();
    if (state) {
        setTrackState(withClipAppendedToTargetTrack(state, targetTrackId, clip));
    }
}

function removeTargetTrackClip(targetTrackId: string, clipId: string): void {
    const state = getTrackStoreState();
    if (state) {
        setTrackState(withClipRemovedFromTargetTrack(state, targetTrackId, clipId));
    }
}

function registerTargetTrackImportUndo({
    fileName,
    targetTrackId,
    clip,
    midiChange,
}: TargetTrackImportUndoInput): void {
    pushUndoEntry(
        `Import MIDI: ${clip.name}`,
        () => {
            batchStoreUpdates(() => {
                removeTargetTrackClip(targetTrackId, clip.id);
                try {
                    midiChange.undo();
                } catch (error) {
                    applyTargetTrackClip(targetTrackId, clip);
                    throw error;
                }
            });
        },
        () => {
            return batchStoreUpdates(() => {
                if (!canInsertClipOnTargetTrack(getTrackStoreState(), targetTrackId, clip.id)) {
                    notifyUser(
                        `Failed to redo MIDI import for "${fileName}" - track or clip IDs now conflict`,
                        'error'
                    );
                    return REDO_NOT_APPLIED;
                }

                midiChange.redo();
                try {
                    applyTargetTrackClip(targetTrackId, clip);
                } catch {
                    midiChange.undo();
                    notifyUser(`Failed to redo MIDI import for "${fileName}"`, 'error');
                    return REDO_NOT_APPLIED;
                }
                return undefined;
            });
        }
    );
}

async function importSingleTrackToTarget(input: TargetTrackMidiImportInput): Promise<ImportMidiFileOutput | null> {
    const { file, targetTrackId, parsedTrack, endBeat, shouldContinue } = input;
    const initialState = getTrackStoreState();
    if (!initialState) {
        return null;
    }

    const target = findCompatibleMidiTargetTrack(initialState, targetTrackId);
    if (!target) {
        return null;
    }

    const clipId = allocateTargetTrackClipId(initialState);
    if (!clipId) {
        return null;
    }

    const clip = createTargetTrackMidiClip({ targetTrackId: target.id, clipId, name: parsedTrack.name, endBeat });
    if (!shouldContinue()) {
        return 'superseded';
    }

    let midiChange: ReturnType<typeof mergeImportedMidiClipNotes>;
    try {
        midiChange = batchStoreUpdates(() => {
            const change = mergeImportedMidiClipNotes({
                notesByClipId: { [clip.id]: parsedTrack.notes },
                ccByClipId: { [clip.id]: parsedTrack.ccs },
            });
            try {
                if (!canInsertClipOnTargetTrack(getTrackStoreState(), target.id, clip.id)) {
                    throw new Error('Target track is no longer available for the imported MIDI clip');
                }
                applyTargetTrackClip(target.id, clip);
            } catch (error) {
                change.undo();
                throw error;
            }
            return change;
        });
    } catch {
        notifyUser(`Failed to import "${file.name}" - project state could not be updated`, 'error');
        return 'completed';
    }

    if (!shouldContinue()) {
        batchStoreUpdates(() => {
            removeTargetTrackClip(target.id, clip.id);
            midiChange.undo();
        });
        return 'superseded';
    }

    registerTargetTrackImportUndo({ fileName: file.name, targetTrackId: target.id, clip, midiChange });
    return 'completed';
}

export async function importMidiFile(
    file: File,
    { shouldContinue, targetTrackId }: ImportMidiFileOptions
): Promise<ImportMidiFileOutput> {
    let parsed: Awaited<ReturnType<typeof readMidiFile>>;
    try {
        parsed = await readMidiFile(file);
    } catch {
        if (!shouldContinue()) {
            return 'superseded';
        }
        notifyUser(`Failed to import "${file.name}" - invalid or corrupt MIDI file`, 'error');
        return 'completed';
    }
    if (!shouldContinue()) {
        return 'superseded';
    }
    const { declaredTrackCount, tracks: parsedTracks, truncated } = parsed;
    if (parsedTracks.length === 0) {
        return 'completed';
    }

    const state = getTrackStoreState();
    if (!state) {
        return 'completed';
    }

    if (truncated) {
        notifyUser(
            `Imported ${parsedTracks.length} of ${declaredTrackCount} tracks from "${file.name}"` +
                ' - the file is damaged or incomplete, so the remaining tracks were skipped',
            'warning'
        );
    }

    const newMidiData: Record<string, (typeof parsedTracks)[number]['notes']> = {};
    const newCCData: Record<string, (typeof parsedTracks)[number]['ccs']> = {};

    const firstBarEnd = readNextPhysicalBarBoundary({ beat: 0, includeCurrent: false });
    const clipEnds = parsedTracks.map((parsedTrack) => {
        let latestNoteEnd = 0;
        let latestCcBeat = 0;
        for (const note of parsedTrack.notes) {
            if (
                !Number.isFinite(note.startBeat) ||
                note.startBeat < 0 ||
                !Number.isFinite(note.duration) ||
                note.duration < 0
            ) {
                return null;
            }
            latestNoteEnd = Math.max(latestNoteEnd, note.startBeat + note.duration);
        }
        for (const cc of parsedTrack.ccs) {
            if (!Number.isFinite(cc.beat) || cc.beat < 0) {
                return null;
            }
            latestCcBeat = Math.max(latestCcBeat, cc.beat);
        }
        let noteBoundary = firstBarEnd;
        if (parsedTrack.notes.length > 0) {
            noteBoundary = readNextPhysicalBarBoundary({ beat: latestNoteEnd, includeCurrent: true });
        }
        let ccBoundary = firstBarEnd;
        if (parsedTrack.ccs.length > 0) {
            ccBoundary = readNextPhysicalBarBoundary({ beat: latestCcBeat, includeCurrent: false });
        }
        if (firstBarEnd === null || noteBoundary === null || ccBoundary === null) {
            return null;
        }
        return Math.max(firstBarEnd, noteBoundary, ccBoundary);
    });
    if (clipEnds.some((endBeat) => endBeat === null)) {
        notifyUser(`Failed to import "${file.name}" - project meter or MIDI position is invalid`, 'error');
        return 'completed';
    }

    const targetResult = await tryImportTargetTrack({ file, parsedTracks, clipEnds, targetTrackId, shouldContinue });
    if (targetResult !== null) {
        return targetResult;
    }

    const tracksWithClips = parsedTracks.map((parsedTrack, index) => {
        const track = createTrack({ name: parsedTrack.name, kind: 'midi' });
        const endBeat = clipEnds[index]!;
        const clip: Clip = {
            id: getNextClipId(),
            trackId: track.id,
            name: parsedTrack.name,
            startBeat: 0,
            endBeat,
            type: 'midi',
            fadeInBeats: 0,
            fadeOutBeats: 0,
            gain: 1,
            color: '',
            locked: false,
            muted: false,
        };
        newMidiData[clip.id] = parsedTrack.notes;
        newCCData[clip.id] = parsedTrack.ccs;
        return { ...track, clips: [clip] };
    });

    const identities = getImportedTrackIdentities(tracksWithClips);
    if (!identities || !canApplyImportedTracks(identities)) {
        notifyUser(`Failed to import "${file.name}" - generated track or clip IDs conflict with the project`, 'error');
        return 'completed';
    }
    if (!shouldContinue()) {
        return 'superseded';
    }

    let midiChange: ReturnType<typeof mergeImportedMidiClipNotes>;
    try {
        midiChange = batchStoreUpdates(() => {
            const change = mergeImportedMidiClipNotes({
                notesByClipId: newMidiData,
                ccByClipId: newCCData,
            });
            try {
                if (!applyImportedTracks({ tracks: tracksWithClips, identities })) {
                    throw new Error('Imported track or clip IDs conflict with the project');
                }
            } catch (error) {
                try {
                    change.undo();
                } catch {
                    // The MIDI owner already attempted to restore its previous state.
                }
                throw error;
            }

            return change;
        });
    } catch {
        notifyUser(`Failed to import "${file.name}" - project state could not be updated`, 'error');
        return 'completed';
    }

    if (!shouldContinue()) {
        batchStoreUpdates(() => {
            removeImportedTracks(identities);
            midiChange.undo();
        });
        return 'superseded';
    }

    const importedName = formatImportedTracksLabel(parsedTracks);

    pushUndoEntry(
        `Import MIDI: ${importedName}`,
        () => {
            batchStoreUpdates(() => {
                removeImportedTracks(identities);
                try {
                    midiChange.undo();
                } catch (error) {
                    applyImportedTracks({ tracks: tracksWithClips, identities });
                    throw error;
                }
            });
        },
        () => {
            return batchStoreUpdates(() => {
                if (!canApplyImportedTracks(identities)) {
                    notifyUser(
                        `Failed to redo MIDI import for "${file.name}" - track or clip IDs now conflict`,
                        'error'
                    );
                    return REDO_NOT_APPLIED;
                }

                midiChange.redo();
                try {
                    if (!applyImportedTracks({ tracks: tracksWithClips, identities })) {
                        throw new Error('Cannot redo MIDI import because its track or clip IDs now conflict');
                    }
                } catch {
                    try {
                        midiChange.undo();
                    } catch {
                        // The MIDI owner already attempted to restore its previous state.
                    }
                    notifyUser(`Failed to redo MIDI import for "${file.name}"`, 'error');
                    return REDO_NOT_APPLIED;
                }
                return undefined;
            });
        }
    );

    return 'completed';
}
