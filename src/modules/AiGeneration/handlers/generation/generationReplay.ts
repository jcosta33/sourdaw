import { type GeneratedMidiStateGuard } from '#/modules/Arrangement/events';
import { addClip, getTrackStoreState, restoreTrackAtIndex, selectClipWithFocus } from '#/modules/Arrangement/useCases';
import { type MidiClipNoteSnapshot } from '#/modules/MIDI/events';
import { getNotesForClip, setNotesForClip } from '#/modules/MIDI/useCases';
import { type HandlerExecutionResult } from '#/utils/handlerContract';

import { hasDurableMidiGenerationResult } from '../aiMidi/hasDurableMidiGenerationResult';
import { populateGeneratedMidiStateGuard } from '../aiMidi/populateGeneratedMidiStateGuard';

export type GeneratedReplayClipSnapshot = {
    id: string;
    trackId: string;
    name: string;
    startBeat: number;
    endBeat: number;
    type: 'midi';
};

/**
 * #4615 — `executeAppAction` calls `describe()` BEFORE `execute()` to capture
 * the undo entry, so the inverse payloads are minted up front in a per-action
 * WeakMap and filled in place by the write — the same pattern `fillPlacement`
 * and `handleGenerateBassline` use. The recorded entry holds the payload by
 * reference, which is what makes its `discardCreatedTrack` /
 * `discardDuplicatedClip` inverse carry the real ids and the generated-MIDI
 * state guard once the write lands.
 */
export type GenerationUndoState = {
    trackInverse: { trackId: string; generatedMidiStateGuard: GeneratedMidiStateGuard };
    clipInverse: { clipId: string; generatedMidiStateGuard: GeneratedMidiStateGuard };
    materialized: boolean;
    planKind: 'existing' | 'create';
    targetTrackId: string;
    createdTrackJson: string | null;
    createdTrackIndex: number;
    generatedClip: GeneratedReplayClipSnapshot | null;
    resultNotes: MidiClipNoteSnapshot[];
};

const generationUndoStates = new WeakMap<object, GenerationUndoState>();

export function ensureGenerationUndoState(action: object): GenerationUndoState {
    const existing = generationUndoStates.get(action);
    if (existing) {
        return existing;
    }
    const state: GenerationUndoState = {
        trackInverse: { trackId: '', generatedMidiStateGuard: { entityJson: '', midiByClipIdJson: '' } },
        clipInverse: { clipId: '', generatedMidiStateGuard: { entityJson: '', midiByClipIdJson: '' } },
        materialized: false,
        planKind: 'existing',
        targetTrackId: '',
        createdTrackJson: null,
        createdTrackIndex: -1,
        generatedClip: null,
        resultNotes: [],
    };
    generationUndoStates.set(action, state);
    return state;
}

export function captureGenerationReplaySnapshot(input: {
    state: GenerationUndoState;
    planKind: 'existing' | 'create';
    trackId: string;
    clip: { id: string; trackId: string; name: string; startBeat: number; endBeat: number };
    guardedTrack: object | undefined;
    createdTrackIndex: number;
}): void {
    const { state, planKind, trackId, clip, guardedTrack, createdTrackIndex } = input;
    state.planKind = planKind;
    state.targetTrackId = trackId;
    state.generatedClip = {
        id: clip.id,
        trackId: clip.trackId,
        name: clip.name,
        startBeat: clip.startBeat,
        endBeat: clip.endBeat,
        type: 'midi',
    };
    state.resultNotes = structuredClone(getNotesForClip(clip.id));
    if (planKind === 'create' && guardedTrack) {
        state.createdTrackJson = JSON.stringify(guardedTrack);
        state.createdTrackIndex = createdTrackIndex;
    } else {
        state.createdTrackJson = null;
        state.createdTrackIndex = -1;
    }
    state.materialized = true;
}

function replayCreatedTrack(
    state: GenerationUndoState,
    generatedClip: GeneratedReplayClipSnapshot,
    trackCount: number
): HandlerExecutionResult {
    if (!state.createdTrackJson || state.createdTrackIndex < 0) {
        return { status: 'conflict' };
    }
    const restoredTrack = restoreTrackAtIndex({
        trackJson: state.createdTrackJson,
        trackIndex: Math.min(state.createdTrackIndex, trackCount),
    });
    if (!restoredTrack || restoredTrack.id !== state.targetTrackId) {
        return { status: 'conflict' };
    }
    setNotesForClip(generatedClip.id, structuredClone(state.resultNotes));
    populateGeneratedMidiStateGuard({
        guard: state.trackInverse.generatedMidiStateGuard,
        entity: restoredTrack,
        clipIds: [generatedClip.id],
    });
    selectClipWithFocus(generatedClip.id);
    return { status: 'written' };
}

function replayExistingTrackClip(
    state: GenerationUndoState,
    generatedClip: GeneratedReplayClipSnapshot
): HandlerExecutionResult {
    const recreatedClip = addClip({
        id: generatedClip.id,
        trackId: state.targetTrackId,
        startBeat: generatedClip.startBeat,
        endBeat: generatedClip.endBeat,
        name: generatedClip.name,
        type: 'midi',
    });
    if (!recreatedClip || recreatedClip.id !== generatedClip.id) {
        return { status: 'conflict' };
    }
    setNotesForClip(recreatedClip.id, structuredClone(state.resultNotes));
    populateGeneratedMidiStateGuard({
        guard: state.clipInverse.generatedMidiStateGuard,
        entity: recreatedClip,
        clipIds: [recreatedClip.id],
    });
    selectClipWithFocus(recreatedClip.id);
    return { status: 'written' };
}

export function replayMaterializedGeneration(state: GenerationUndoState): HandlerExecutionResult {
    const generatedClip = state.generatedClip;
    if (!generatedClip) {
        return { status: 'conflict' };
    }
    if (
        hasDurableMidiGenerationResult({
            trackId: state.targetTrackId,
            clip: generatedClip,
            notes: state.resultNotes,
            noteMatch: 'exact',
        })
    ) {
        return { status: 'no-write' };
    }
    const trackState = getTrackStoreState();
    if (!trackState || trackState.tracks.some((track) => track.clips.some((clip) => clip.id === generatedClip.id))) {
        return { status: 'conflict' };
    }

    if (state.planKind === 'create') {
        if (trackState.tracks.some((track) => track.id === state.targetTrackId)) {
            return { status: 'conflict' };
        }
        return replayCreatedTrack(state, generatedClip, trackState.tracks.length);
    }

    const targetTrack = trackState.tracks.find((track) => track.id === state.targetTrackId);
    if (!targetTrack || targetTrack.kind !== 'midi') {
        return { status: 'conflict' };
    }
    return replayExistingTrackClip(state, generatedClip);
}
