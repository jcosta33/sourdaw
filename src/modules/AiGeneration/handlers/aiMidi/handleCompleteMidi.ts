import { logger } from '#/infra/logger/appLogger';
import { captureAutomergeStorageTransactionScope } from '#/infra/store/storage/createAutomergeStorage';
import { generateToolCalls } from '#/modules/AiRuntime/useCases';
import { addClip, getTrackStoreState } from '#/modules/Arrangement/useCases';
import { type MidiClipNoteSnapshot } from '#/modules/MIDI/events';
import { addMidiNote, setNotesForClip } from '#/modules/MIDI/useCases';
import { createHandler } from '#/utils/createHandler';
import { type AppAction } from '#/utils/handlerContract';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { createMidiGenerationSourceGuard } from './createMidiGenerationSourceGuard';
import { hasDurableMidiGenerationResult } from './hasDurableMidiGenerationResult';
import { llmGenerateNotes } from './llmNoteHelpers';
import { populateGeneratedMidiStateGuard } from './populateGeneratedMidiStateGuard';

type CompleteMidiAction = Extract<AppAction, { type: 'completeMidi' }>;
type ReplayGeneratedMidiAction = Extract<AppAction, { type: 'replayGeneratedMidi' }>;
type MidiGenerationSource = NonNullable<ReturnType<typeof createMidiGenerationSourceGuard>>;

type CompleteMidiState = {
    sourceTrackId: string;
    sourceClip: MidiGenerationSource['clip'];
    sourceNotes: MidiClipNoteSnapshot[];
    isOriginalSourceCurrent: () => boolean;
    resultNotes: MidiClipNoteSnapshot[];
    materialized: boolean;
    generatedClipId: string;
    generatedClipInverse: {
        clipId: string;
        generatedMidiStateGuard: { entityJson: string; midiByClipIdJson: string };
    };
    generatedClip: {
        id: string;
        name: string;
        startBeat: number;
        endBeat: number;
        type: string;
    } | null;
    redoAction: ReplayGeneratedMidiAction;
};

const completeMidiStates = new WeakMap<CompleteMidiAction, CompleteMidiState>();

function createCompleteMidiRedoAction(input: {
    action: CompleteMidiAction;
    source: MidiGenerationSource;
    sourceNotes: MidiClipNoteSnapshot[];
    resultNotes: MidiClipNoteSnapshot[];
    generatedClipId: string;
}): ReplayGeneratedMidiAction {
    const sourceClip = {
        id: input.source.clip.id,
        name: input.source.clip.name,
        startBeat: input.source.clip.startBeat,
        endBeat: input.source.clip.endBeat,
        trackId: input.source.trackId,
        type: 'midi' as const,
    };
    const direction = input.action.payload.direction ?? 'forward';
    const bars = input.action.payload.bars ?? 4;
    // Both directions materialize as one created clip — backward prepends an
    // intro, forward continues into a clip whose extent covers the generated
    // notes (#3763) — so redo replays the same create-clip geometry for both.
    // The placeholder extent is replaced with the committed geometry on write.
    return {
        type: 'replayGeneratedMidi',
        payload: {
            operation: {
                kind: 'create-clip',
                source: { trackId: input.source.trackId, clip: sourceClip, notes: input.sourceNotes },
                targetTrackId: input.source.trackId,
                clip: continuationClip(input, direction, bars),
                notes: input.resultNotes,
            },
        },
    };
}

// Where the continuation clip sits: backward completion extends before the
// source (clamped at the project origin), forward completion extends after it.
function continuationClip(
    input: Parameters<typeof createCompleteMidiRedoAction>[0],
    direction: 'backward' | 'forward',
    bars: number
): { id: string; trackId: string; name: string; startBeat: number; endBeat: number; type: 'midi' } {
    const backward = direction === 'backward';
    const name = backward ? `${input.source.clip.name} (intro)` : `${input.source.clip.name} (continuation)`;
    const startBeat = backward ? Math.max(0, input.source.clip.startBeat - bars * 4) : input.source.clip.endBeat;
    const endBeat = backward ? input.source.clip.startBeat : input.source.clip.endBeat + bars * 4;
    return {
        id: input.generatedClipId,
        trackId: input.source.trackId,
        name,
        startBeat,
        endBeat,
        type: 'midi',
    };
}

function ensureCompleteMidiState(action: CompleteMidiAction, source: MidiGenerationSource): CompleteMidiState {
    const existing = completeMidiStates.get(action);
    if (existing) {
        return existing;
    }
    const generatedClipId = `clip-ai-${crypto.randomUUID()}`;
    const sourceNotes = source.notes.map((note) => ({ ...note }));
    const resultNotes: MidiClipNoteSnapshot[] = [];
    const redoAction = createCompleteMidiRedoAction({
        action,
        source,
        sourceNotes,
        resultNotes,
        generatedClipId,
    });
    const state: CompleteMidiState = {
        sourceTrackId: source.trackId,
        sourceClip: { ...source.clip },
        sourceNotes,
        isOriginalSourceCurrent: source.isCurrent,
        resultNotes,
        materialized: false,
        generatedClipId,
        generatedClipInverse: {
            clipId: generatedClipId,
            generatedMidiStateGuard: { entityJson: '', midiByClipIdJson: '' },
        },
        generatedClip: null,
        redoAction,
    };
    completeMidiStates.set(action, state);
    return state;
}

function createWrittenResult(input: {
    direction: 'forward' | 'backward';
    noteCount: number;
    isDurable: () => boolean;
}) {
    const logSuccess = (): void => {
        logger.info(`[AI MIDI] Completed ${String(input.noteCount)} notes (${input.direction})`);
    };
    return {
        status: 'written' as const,
        afterCommit: logSuccess,
        afterAmbiguousCommit: () => {
            if (input.isDurable()) {
                logSuccess();
            }
        },
    };
}

export const handleCompleteMidi = createHandler<'completeMidi'>({
    previewExecution: 'unsupported-external',
    execute: async (alpha) => {
        const existingState = completeMidiStates.get(alpha);
        const source = createMidiGenerationSourceGuard(alpha.payload.clipId);
        if (!source) {
            if (existingState?.materialized) {
                return { status: 'conflict' };
            }
            notifyUser('Complete MIDI failed: source clip not found', 'error');
            return { status: 'no-write' };
        }

        const bars = alpha.payload.bars ?? 4;
        const direction = alpha.payload.direction ?? 'forward';
        if (direction === 'backward' && source.clip.startBeat <= 0) {
            if (existingState?.materialized) {
                return { status: 'conflict' };
            }
            notifyUser('Complete MIDI failed: no room before the source clip', 'error');
            return { status: 'no-write' };
        }

        const state = ensureCompleteMidiState(alpha, source);
        const transactionScope = captureAutomergeStorageTransactionScope();

        if (state.materialized) {
            // Both directions materialize as one created clip, so replay is
            // direction-agnostic: recreate the clip with its committed extent
            // and notes, without invoking the model again.
            const generatedClip = state.generatedClip;
            if (!generatedClip || !state.isOriginalSourceCurrent()) {
                return { status: 'conflict' };
            }
            if (
                hasDurableMidiGenerationResult({
                    trackId: state.sourceTrackId,
                    clip: generatedClip,
                    notes: state.resultNotes,
                    noteMatch: 'exact',
                })
            ) {
                return { status: 'no-write' };
            }
            const clipIdCollision =
                getTrackStoreState()?.tracks.some((track) =>
                    track.clips.some((clip) => clip.id === state.generatedClipId)
                ) ?? true;
            if (clipIdCollision) {
                return { status: 'conflict' };
            }
            const replayedClip = transactionScope(() => {
                const createdClip = addClip({
                    id: state.generatedClipId,
                    trackId: state.sourceTrackId,
                    startBeat: generatedClip.startBeat,
                    endBeat: generatedClip.endBeat,
                    name: generatedClip.name,
                    type: 'midi',
                });
                if (!createdClip || createdClip.id !== state.generatedClipId) {
                    return null;
                }
                setNotesForClip(
                    createdClip.id,
                    state.resultNotes.map((note) => ({ ...note }))
                );
                return createdClip;
            });
            if (!replayedClip) {
                return { status: 'conflict' };
            }
            return createWrittenResult({
                direction,
                noteCount: state.resultNotes.length,
                isDurable: () =>
                    hasDurableMidiGenerationResult({
                        trackId: state.sourceTrackId,
                        clip: generatedClip,
                        notes: state.resultNotes,
                        noteMatch: 'exact',
                    }),
            });
        }

        let maxBeat = 0;
        for (const node of source.notes) {
            const value = node.startBeat + node.duration;
            if (value > maxBeat) {
                maxBeat = value;
            }
        }

        const instruction =
            direction === 'forward'
                ? `Continue this melody/pattern for ${String(bars)} more bars (${String(bars * 4)} beats), starting from beat ${String(maxBeat)}. Match the style, rhythm, and key of the existing notes.`
                : `Write ${String(bars)} bars of content BEFORE beat 0 as a lead-in/intro, matching the style.`;

        const notes = await llmGenerateNotes(generateToolCalls, instruction, source.notes, alpha.payload.clipId, {
            allowNegativeStartBeat: direction === 'backward',
        });
        if (!source.isCurrent({ matchMidiOffset: direction === 'forward' })) {
            return { status: 'conflict' };
        }

        if (direction === 'backward') {
            const durationBeats = bars * 4;
            const newStartBeat = Math.max(0, source.clip.startBeat - durationBeats);
            const clipLength = source.clip.startBeat - newStartBeat;
            const minBeat = notes.reduce((acc, n) => Math.min(acc, n.startBeat), 0);
            const placedNotes: Array<{ pitch: number; startBeat: number; duration: number; velocity: number }> = [];
            for (const note of notes) {
                const shiftedStart = note.startBeat - minBeat;
                if (shiftedStart >= clipLength) {
                    continue;
                }
                const clampedStart = Math.max(0, shiftedStart);
                const clampedDuration = Math.min(note.duration, clipLength - clampedStart);
                if (clampedDuration <= 0) {
                    continue;
                }
                placedNotes.push({
                    pitch: note.pitch,
                    startBeat: clampedStart,
                    duration: clampedDuration,
                    velocity: note.velocity ?? 100,
                });
            }
            if (placedNotes.length === 0) {
                notifyUser('Complete MIDI failed: generated notes do not fit before the source clip', 'error');
                return { status: 'no-write' };
            }

            const writeResult = transactionScope(() => {
                const createdClip = addClip({
                    id: state.generatedClipId,
                    trackId: source.trackId,
                    startBeat: newStartBeat,
                    endBeat: source.clip.startBeat,
                    name: `${source.clip.name} (intro)`,
                    type: 'midi',
                });
                if (!createdClip) {
                    return null;
                }

                const writtenNotes: Array<ReturnType<typeof addMidiNote>> = [];
                for (const note of placedNotes) {
                    writtenNotes.push(
                        addMidiNote(createdClip.id, note.pitch, note.startBeat, note.duration, note.velocity)
                    );
                }
                return { clip: createdClip, notes: writtenNotes };
            });
            if (!writeResult) {
                notifyUser('Complete MIDI failed: could not create intro clip', 'error');
                return { status: 'no-write' };
            }

            const completedClip = writeResult.clip;
            const writtenNotes = writeResult.notes;
            state.generatedClipId = completedClip.id;
            state.generatedClipInverse.clipId = completedClip.id;
            state.generatedClip = {
                id: completedClip.id,
                name: completedClip.name,
                startBeat: completedClip.startBeat,
                endBeat: completedClip.endBeat,
                type: completedClip.type,
            };
            const committedGeneratedClip = state.generatedClip;
            state.resultNotes.splice(0, state.resultNotes.length, ...writtenNotes.map((note) => ({ ...note })));
            const replayOperation = state.redoAction.payload.operation;
            if (replayOperation.kind === 'create-clip') {
                replayOperation.targetTrackId = state.sourceTrackId;
                replayOperation.clip = {
                    id: completedClip.id,
                    trackId: state.sourceTrackId,
                    name: completedClip.name,
                    startBeat: completedClip.startBeat,
                    endBeat: completedClip.endBeat,
                    type: 'midi',
                };
            }
            populateGeneratedMidiStateGuard({
                guard: state.generatedClipInverse.generatedMidiStateGuard,
                entity: completedClip,
                clipIds: [completedClip.id],
            });
            state.materialized = true;

            return createWrittenResult({
                direction,
                noteCount: writtenNotes.length,
                isDurable: () =>
                    hasDurableMidiGenerationResult({
                        trackId: state.sourceTrackId,
                        clip: committedGeneratedClip,
                        notes: state.resultNotes,
                        noteMatch: 'exact',
                    }),
            });
        }

        // Forward completion: the generated notes continue the phrase in the
        // source's material coordinate space, where playback position is
        // clip.startBeat + note.startBeat - clip.midiOffsetBeats. Appending
        // them to the source clip left anything past the clip's playable
        // extent inaudible (#3763), and the completion's notes-only inverse
        // could not restore extent changes — so the continuation lands in its
        // own clip whose extent covers exactly the written notes, placed at
        // the timeline position the material coordinates map to. When the
        // phrase resumes inside the source's silent tail the rectangles
        // overlap silently, which keeps every generated onset where it was
        // generated. Undo removes that clip whole (notes and geometry
        // together) and redo replays it without an inference rerun.
        const sourceOffsetBeats = source.clip.midiOffsetBeats ?? 0;
        const placeableNotes = notes.filter(
            (note) =>
                Number.isFinite(note.startBeat) &&
                note.startBeat >= 0 &&
                Number.isFinite(note.duration) &&
                note.duration > 0
        );
        if (placeableNotes.length === 0) {
            notifyUser('Complete MIDI failed: the model returned no notes to append', 'error');
            return { status: 'no-write' };
        }
        const continuationOriginBeat = Math.min(...placeableNotes.map((note) => note.startBeat));
        const continuationStartBeat = source.clip.startBeat + continuationOriginBeat - sourceOffsetBeats;
        const continuationNotes = placeableNotes
            .map((note) => ({
                pitch: note.pitch,
                startBeat: note.startBeat - continuationOriginBeat,
                duration: note.duration,
                velocity: note.velocity ?? 100,
            }))
            .filter((note) => continuationStartBeat + note.startBeat >= 0);
        if (continuationNotes.length === 0) {
            notifyUser('Complete MIDI failed: generated notes land before the project start', 'error');
            return { status: 'no-write' };
        }
        const continuationEndBeat =
            continuationStartBeat + Math.max(...continuationNotes.map((note) => note.startBeat + note.duration));

        const writeResult = transactionScope(() => {
            const createdClip = addClip({
                id: state.generatedClipId,
                trackId: source.trackId,
                startBeat: continuationStartBeat,
                endBeat: continuationEndBeat,
                name: `${source.clip.name} (continuation)`,
                type: 'midi',
            });
            if (!createdClip) {
                return null;
            }
            const writtenNotes: Array<ReturnType<typeof addMidiNote>> = [];
            for (const note of continuationNotes) {
                writtenNotes.push(
                    addMidiNote(createdClip.id, note.pitch, note.startBeat, note.duration, note.velocity)
                );
            }
            return { clip: createdClip, notes: writtenNotes };
        });
        if (!writeResult) {
            notifyUser('Complete MIDI failed: could not create continuation clip', 'error');
            return { status: 'no-write' };
        }

        const completedClip = writeResult.clip;
        const writtenNotes = writeResult.notes;
        state.generatedClipId = completedClip.id;
        state.generatedClipInverse.clipId = completedClip.id;
        state.generatedClip = {
            id: completedClip.id,
            name: completedClip.name,
            startBeat: completedClip.startBeat,
            endBeat: completedClip.endBeat,
            type: completedClip.type,
        };
        const committedContinuationClip = state.generatedClip;
        state.resultNotes.splice(0, state.resultNotes.length, ...writtenNotes.map((note) => ({ ...note })));
        const replayOperation = state.redoAction.payload.operation;
        if (replayOperation.kind === 'create-clip') {
            replayOperation.targetTrackId = state.sourceTrackId;
            replayOperation.clip = {
                id: completedClip.id,
                trackId: state.sourceTrackId,
                name: completedClip.name,
                startBeat: completedClip.startBeat,
                endBeat: completedClip.endBeat,
                type: 'midi',
            };
        }
        populateGeneratedMidiStateGuard({
            guard: state.generatedClipInverse.generatedMidiStateGuard,
            entity: completedClip,
            clipIds: [completedClip.id],
        });
        state.materialized = true;

        return createWrittenResult({
            direction,
            noteCount: writtenNotes.length,
            isDurable: () =>
                hasDurableMidiGenerationResult({
                    trackId: state.sourceTrackId,
                    clip: committedContinuationClip,
                    notes: state.resultNotes,
                    noteMatch: 'exact',
                }),
        });
    },
    describe: (action) => {
        const source = createMidiGenerationSourceGuard(action.payload.clipId);
        if (!source) {
            return { label: 'AI: complete MIDI phrase', inverseAction: null };
        }
        const state = ensureCompleteMidiState(action, source);
        // Both directions materialize as one created clip, so the inverse
        // discards it whole — notes and geometry together — and redo replays
        // the committed clip without an inference rerun. The guard object is
        // populated by execute through the shared reference.
        return {
            label: 'AI: complete MIDI phrase',
            inverseAction: { type: 'discardDuplicatedClip', payload: state.generatedClipInverse },
            redoAction: state.redoAction,
        };
    },
    requiresAbortCompensation: false,
    historyNavigationWait: 'none',
    undoable: true,
});
