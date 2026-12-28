import { beforeEach, describe, expect, it, vi } from 'vitest';

import { handleGenerateMidiPrompt } from '../handleGenerateMidiPrompt';

type TaskPatch = {
    status: string;
    error?: string;
    data?: {
        noteCount?: number;
        warning?: string;
        clipId?: string;
        trackId?: string;
        fallbackPatternId?: string;
        fallbackPatternName?: string;
    };
    durationMs?: number;
};

type BatchAction = { type: string; payload: Record<string, unknown> };
type BatchOptions = { source?: string; groupLabel?: string };

function readCommittedBatch(): [BatchAction[], BatchOptions] {
    const call = mocks.executeAppActionBatch.mock.calls[0] as [BatchAction[], BatchOptions] | undefined;
    return call ?? [[], {}];
}

function findActionPayload(actions: BatchAction[], type: string): Record<string, unknown> {
    return actions.find((action) => action.type === type)?.payload ?? {};
}

const mocks = vi.hoisted(() => ({
    captureProjectRevision: vi.fn(() => 'revision-1'),
    executeAppActionBatch: vi.fn(),
    generateMidiViaLlm: vi.fn(),
    getAiSnapshot: vi.fn(),
    getNotesForClip: vi.fn<
        () => Array<{ id: string; pitch: number; startBeat: number; duration: number; velocity: number }>
    >(() => []),
    getTrackStoreState: vi.fn(),
    getTransportState: vi.fn(() => ({ playheadPosition: 8 })),
    notifyUser: vi.fn(),
    selectClip: vi.fn(),
    updateTask: vi.fn<(taskId: string, patch: TaskPatch) => void>(),
}));

vi.mock('#/modules/Arrangement/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Arrangement/useCases')>()),
    getTrackStoreState: mocks.getTrackStoreState,
    selectClip: mocks.selectClip,
}));

vi.mock('#/modules/Command/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Command/useCases')>()),
    executeAppActionBatch: mocks.executeAppActionBatch,
    executeUserAppAction: vi.fn(),
}));

vi.mock('#/modules/CrdtDocument/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/CrdtDocument/useCases')>()),
    captureProjectRevision: mocks.captureProjectRevision,
}));

vi.mock('#/modules/MIDI/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/MIDI/useCases')>()),
    getNotesForClip: mocks.getNotesForClip,
}));

vi.mock('#/modules/Transport/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Transport/useCases')>()),
    getTransportState: mocks.getTransportState,
}));

vi.mock('#/utils/Notification/notifyUser', () => ({
    notifyUser: mocks.notifyUser,
}));

vi.mock('../../../stores/aiStore', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../../../stores/aiStore')>()),
    getAiSnapshot: mocks.getAiSnapshot,
}));

vi.mock('../../llmMidiGeneration', () => ({
    generateMidiViaLlm: mocks.generateMidiViaLlm,
}));

vi.mock('../addTask', () => ({
    addTask: vi.fn(() => 'task-1'),
}));

vi.mock('../updateTask', () => ({
    updateTask: mocks.updateTask,
}));

const generatedNotes = [{ pitch: 60, start_beat: 0, duration_beats: 1, velocity: 100 }];
const generatedResult = { notes: generatedNotes, fallbackPattern: null };
const ISSUE_PROMPT =
    '[Genre: EDM / House, Instrument: Analog Synth] Four bars of original syncopated house keys in D minor, with short offbeat chord stabs.';

describe('handleGenerateMidiPrompt', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.captureProjectRevision.mockReturnValue('revision-1');
        mocks.getAiSnapshot.mockReturnValue({
            tasks: [{ id: 'task-1', type: 'midi-generation', status: 'processing', timestamp: 1 }],
            isPanelOpen: true,
        });
        mocks.getTrackStoreState.mockReturnValue({ tracks: [], selectedTrackId: null });
        mocks.generateMidiViaLlm.mockResolvedValue(generatedResult);
        mocks.executeAppActionBatch.mockResolvedValue({ status: 'committed', actions: [] });
    });

    it('writes provider-neutral output as one compensable AppAction batch', async () => {
        await handleGenerateMidiPrompt('a melody');

        expect(mocks.generateMidiViaLlm).toHaveBeenCalledWith('a melody', 32, 0.65);
        const [actions, options] = mocks.executeAppActionBatch.mock.calls[0] as [
            Array<{ type: string; payload: Record<string, unknown> }>,
            { source: string; requireCompensation: boolean; shouldExecute: () => boolean },
        ];
        expect(actions.map((action) => action.type)).toEqual(['addTrack', 'addClip', 'addNotes']);
        const addTrack = actions[0];
        const addClip = actions[1];
        const addNotes = actions[2];
        expect(addTrack?.payload.id).toBe(addClip?.payload.trackId);
        expect(addClip?.payload.id).toBe(addNotes?.payload.clipId);
        expect(addClip?.payload).toMatchObject({ startBeat: 8, endBeat: 9, type: 'midi' });
        expect(addNotes?.payload.notes).toEqual([{ pitch: 60, startBeat: 0, duration: 1, velocity: 100 }]);
        expect(options).toMatchObject({ source: 'ai', requireCompensation: true, skipMacroRecording: true });
        expect(options.shouldExecute()).toBe(true);
        expect(mocks.selectClip).toHaveBeenCalledWith(addClip?.payload.id);
        expect(mocks.updateTask).toHaveBeenCalledWith('task-1', expect.objectContaining({ status: 'success' }));
        const successUpdate = mocks.updateTask.mock.calls
            .map(([, patch]) => patch)
            .find((patch) => patch.status === 'success');
        expect(successUpdate?.data).toMatchObject({
            noteCount: 1,
            clipId: addClip?.payload.id,
            trackId: addTrack?.payload.id,
        });
    });

    it('uses the selected MIDI track without creating another track', async () => {
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [{ id: 'midi-1', kind: 'midi', clips: [] }],
            selectedTrackId: 'midi-1',
        });

        await handleGenerateMidiPrompt('bass');

        const actions = mocks.executeAppActionBatch.mock.calls[0]?.[0] as Array<{
            type: string;
            payload: Record<string, unknown>;
        }>;
        expect(actions.map((action) => action.type)).toEqual(['addClip', 'addNotes']);
        expect(actions[0]?.payload.trackId).toBe('midi-1');
    });

    it('does not write or overwrite the stopped status when cancellation wins inference', async () => {
        mocks.generateMidiViaLlm.mockImplementation(() => {
            mocks.getAiSnapshot.mockReturnValue({
                tasks: [{ id: 'task-1', type: 'midi-generation', status: 'error', timestamp: 1 }],
                isPanelOpen: true,
            });
            return Promise.resolve(generatedResult);
        });

        await handleGenerateMidiPrompt('cancel me');

        expect(mocks.executeAppActionBatch).not.toHaveBeenCalled();
        expect(mocks.updateTask).not.toHaveBeenCalled();
    });

    it('reports a durable commit truthfully when stop arrives while committed effects settle', async () => {
        mocks.executeAppActionBatch.mockImplementation(() => {
            mocks.getAiSnapshot.mockReturnValue({
                tasks: [{ id: 'task-1', type: 'midi-generation', status: 'error', timestamp: 1 }],
                isPanelOpen: true,
            });
            return Promise.resolve({ status: 'committed' as const, actions: [] });
        });

        await handleGenerateMidiPrompt('late stop');

        expect(mocks.selectClip).toHaveBeenCalledOnce();
        expect(mocks.updateTask).toHaveBeenCalledWith('task-1', expect.objectContaining({ status: 'success' }));
    });

    it('surfaces a durable ambiguous commit as success with a runtime warning', async () => {
        mocks.executeAppActionBatch.mockImplementation((actions: Array<{ payload?: Record<string, unknown> }>) => {
            const clipId = actions[1]?.payload?.id;
            if (typeof clipId !== 'string') {
                throw new TypeError('Expected generated clip identity');
            }
            mocks.getTrackStoreState.mockReturnValue({
                tracks: [{ id: 'track-ai', clips: [{ id: clipId }] }],
                selectedTrackId: null,
            });
            mocks.getNotesForClip.mockReturnValue([
                { id: 'note-1', pitch: 60, startBeat: 0, duration: 1, velocity: 100 },
            ]);
            return Promise.resolve({
                status: 'ambiguous' as const,
                reason: 'runtime reconciliation failed: live strip projection unavailable',
                actions: [],
            });
        });

        await handleGenerateMidiPrompt('ambiguous melody');

        expect(mocks.notifyUser).toHaveBeenCalledWith(
            'MIDI generation committed with a warning: runtime reconciliation failed: live strip projection unavailable',
            'warning'
        );
        const taskUpdate = mocks.updateTask.mock.calls.find(([taskId]) => taskId === 'task-1')?.[1];
        expect(taskUpdate?.status).toBe('success');
        expect(taskUpdate?.data?.warning).toBe('runtime reconciliation failed: live strip projection unavailable');
    });

    it('reports stale project authority without applying any actions', async () => {
        mocks.executeAppActionBatch.mockImplementation((_actions, options: { shouldExecute?: () => boolean }) => {
            mocks.captureProjectRevision.mockReturnValue('revision-2');
            return Promise.resolve(
                options.shouldExecute?.()
                    ? { status: 'committed' as const, actions: [] }
                    : { status: 'cancelled' as const, reason: 'revoked', actions: [] }
            );
        });

        await handleGenerateMidiPrompt('stale melody');

        expect(mocks.selectClip).not.toHaveBeenCalled();
        expect(mocks.updateTask).toHaveBeenCalledWith(
            'task-1',
            expect.objectContaining({
                status: 'error',
                error: 'MIDI generation was cancelled because the project changed while AI was working.',
            })
        );
    });

    it('records an error without dispatch when generation yields no notes', async () => {
        mocks.generateMidiViaLlm.mockResolvedValue({ notes: [], fallbackPattern: null });

        await handleGenerateMidiPrompt('empty');

        expect(mocks.executeAppActionBatch).not.toHaveBeenCalled();
        expect(mocks.updateTask).toHaveBeenCalledWith(
            'task-1',
            expect.objectContaining({ status: 'error', error: 'No notes generated — try rephrasing the prompt' })
        );
    });

    it('routes an accepted Drum Kit choice on a new track to a playable drum kit in the same batch', async () => {
        await handleGenerateMidiPrompt('[Instrument: Drum Kit] one bar of kick, snare, and hats');

        const [actions] = mocks.executeAppActionBatch.mock.calls[0] as [
            Array<{ type: string; payload: Record<string, unknown> }>,
            unknown,
        ];
        expect(actions.map((action) => action.type)).toEqual(['addTrack', 'addDevice', 'addClip', 'addNotes']);
        const addTrack = actions[0]!;
        const addDevice = actions[1]!;
        // The default synth would leave GM drum pitches playing as pitched
        // notes, so the new track is created without it.
        expect(addTrack.payload.withoutDefaultDevice).toBe(true);
        expect(addDevice.payload).toMatchObject({
            trackId: addTrack.payload.id,
            deviceType: 'builtin-drum-kit',
        });
        expect(actions[2]?.payload.trackId).toBe(addTrack.payload.id);
    });

    it('adds the drum kit to an instrument-less selected MIDI track', async () => {
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [{ id: 'midi-1', kind: 'midi', clips: [], devices: [] }],
            selectedTrackId: 'midi-1',
        });

        await handleGenerateMidiPrompt('[Instrument: Drum Kit] four on the floor');

        const [actions] = mocks.executeAppActionBatch.mock.calls[0] as [
            Array<{ type: string; payload: Record<string, unknown> }>,
            unknown,
        ];
        expect(actions.map((action) => action.type)).toEqual(['addDevice', 'addClip', 'addNotes']);
        expect(actions[0]?.payload).toMatchObject({ trackId: 'midi-1', deviceType: 'builtin-drum-kit' });
    });

    it('asks for clarification instead of replacing an existing instrument before any mutation', async () => {
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [
                {
                    id: 'midi-1',
                    kind: 'midi',
                    clips: [],
                    devices: [
                        { id: 'dev-1', name: 'Synth', type: 'builtin-synth', bypassed: false, parameterValues: {} },
                    ],
                },
            ],
            selectedTrackId: 'midi-1',
        });

        await handleGenerateMidiPrompt('[Instrument: Drum Kit] beat please');

        expect(mocks.executeAppActionBatch).not.toHaveBeenCalled();
        expect(mocks.updateTask).toHaveBeenCalledWith(
            'task-1',
            expect.objectContaining({
                status: 'error',
                error: expect.stringContaining('needs clarification'),
            })
        );
        const errorUpdate = mocks.updateTask.mock.calls.find(([, patch]) => patch.status === 'error')?.[1];
        expect(errorUpdate?.error).toContain('"Synth"');
    });

    // `drum-kit` is the bare legacy id factory presets carry; it is a drum device too, so no second kit is added.
    it.each(['builtin-drum-kit', 'drum-kit', 'builtin-drum-machine-808', 'builtin-drum-machine-custom'])(
        'generates on a selected track that already owns a %s device without touching its instruments',
        async (deviceType) => {
            mocks.getTrackStoreState.mockReturnValue({
                tracks: [
                    {
                        id: 'midi-1',
                        kind: 'midi',
                        clips: [],
                        devices: [
                            { id: 'dev-kit', name: 'Kit', type: deviceType, bypassed: false, parameterValues: {} },
                        ],
                    },
                ],
                selectedTrackId: 'midi-1',
            });

            await handleGenerateMidiPrompt('[Instrument: Drum Kit] beat please');

            const [actions] = mocks.executeAppActionBatch.mock.calls[0] as [
                Array<{ type: string; payload: Record<string, unknown> }>,
                unknown,
            ];
            expect(actions.map((action) => action.type)).toEqual(['addClip', 'addNotes']);
            expect(mocks.updateTask).toHaveBeenCalledWith('task-1', expect.objectContaining({ status: 'success' }));
        }
    );

    it('leaves non-drum instrument choices on the default instrument path', async () => {
        await handleGenerateMidiPrompt('[Instrument: Acoustic Piano] a melody');

        const [actions] = mocks.executeAppActionBatch.mock.calls[0] as [
            Array<{ type: string; payload: Record<string, unknown> }>,
            unknown,
        ];
        expect(actions.map((action) => action.type)).toEqual(['addTrack', 'addClip', 'addNotes']);
        expect(actions[0]?.payload.withoutDefaultDevice).toBeUndefined();
        expect(actions.some((action) => action.type === 'addDevice')).toBe(false);
    });

    it('labels built-in fallback tracks, clips, undo groups, and task data after the pattern on a new track', async () => {
        mocks.generateMidiViaLlm.mockResolvedValue({
            notes: generatedNotes,
            fallbackPattern: { id: 'ch-reggae', name: 'Reggae Skank' },
        });

        await handleGenerateMidiPrompt(ISSUE_PROMPT);

        const [actions, options] = readCommittedBatch();
        const trackName = findActionPayload(actions, 'addTrack').name;
        const clipName = findActionPayload(actions, 'addClip').name;
        expect(trackName).toBe('Built-in: Reggae Skank');
        expect(clipName).toBe('Reggae Skank · Built-in');
        expect(trackName).toContain('Reggae Skank');
        expect(clipName).toContain('Reggae Skank');
        expect(trackName).not.toContain('[Genre');
        expect(clipName).not.toContain('[Genre');
        expect(trackName).not.toContain('AI:');
        expect(clipName).not.toContain('AI:');
        expect(options.groupLabel).toBe('Built-in pattern: Reggae Skank');
        expect(options.groupLabel).toContain('Reggae Skank');
        expect(options.groupLabel).not.toContain('[Genre');
        const successUpdate = mocks.updateTask.mock.calls.find(([, patch]) => patch.status === 'success')?.[1];
        expect(successUpdate?.data).toMatchObject({
            fallbackPatternId: 'ch-reggae',
            fallbackPatternName: 'Reggae Skank',
        });
    });

    it('labels the built-in fallback clip descriptively when reusing a selected MIDI track', async () => {
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [{ id: 'midi-1', kind: 'midi', clips: [] }],
            selectedTrackId: 'midi-1',
        });
        mocks.generateMidiViaLlm.mockResolvedValue({
            notes: generatedNotes,
            fallbackPattern: { id: 'ch-reggae', name: 'Reggae Skank' },
        });

        await handleGenerateMidiPrompt(ISSUE_PROMPT);

        const [actions, options] = readCommittedBatch();
        expect(actions.map((action) => action.type)).toEqual(['addClip', 'addNotes']);
        const clipName = findActionPayload(actions, 'addClip').name;
        expect(findActionPayload(actions, 'addClip').trackId).toBe('midi-1');
        expect(clipName).toBe('Reggae Skank · Built-in');
        expect(clipName).toContain('Reggae Skank');
        expect(clipName).not.toContain('[Genre');
        expect(clipName).not.toContain('AI:');
        expect(options.groupLabel).toBe('Built-in pattern: Reggae Skank');
        expect(options.groupLabel).not.toContain('[Genre');
    });

    it('strips leading bracket metadata from LLM track and clip names and keeps AI provenance', async () => {
        await handleGenerateMidiPrompt(ISSUE_PROMPT);

        const [actions, options] = readCommittedBatch();
        const trackName = findActionPayload(actions, 'addTrack').name;
        const clipName = findActionPayload(actions, 'addClip').name;
        expect(trackName).toBe('AI: Four bars of origina');
        expect(clipName).toBe('✨ AI: Four bars of or');
        expect(trackName).not.toContain('[Genre');
        expect(clipName).not.toContain('[Genre');
        expect(options.groupLabel).toBe('AI MIDI: Four bars of original syncopat');
        expect(options.groupLabel).not.toContain('[Genre');
        const successUpdate = mocks.updateTask.mock.calls.find(([, patch]) => patch.status === 'success')?.[1];
        expect(successUpdate?.data?.fallbackPatternId).toBeUndefined();
        expect(successUpdate?.data?.fallbackPatternName).toBeUndefined();
    });

    it('uses the default AI labels when bracket metadata strips to an empty description', async () => {
        await handleGenerateMidiPrompt('[Instrument: Analog Synth]');

        const [actions, options] = readCommittedBatch();
        expect(findActionPayload(actions, 'addTrack').name).toBe('AI MIDI');
        expect(findActionPayload(actions, 'addClip').name).toBe('✨ AI Generation');
        expect(options.groupLabel).toBe('AI MIDI: Generation');
    });
});
