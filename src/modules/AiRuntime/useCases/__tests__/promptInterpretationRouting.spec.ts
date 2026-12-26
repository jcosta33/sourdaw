import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import { clearHandlerRegistry } from '#/modules/Command/stores';

import { type ProjectContext } from '../../models/ProjectContext';
import { generateToolPlanningOutcome } from '../llmOrchestration/inference';
import { parsePromptToActions } from '../parsePromptToActions';

registerDeviceEnginePorts();

vi.mock('../llmOrchestration/inference', async (importOriginal) => {
    const original = await importOriginal<typeof import('../llmOrchestration/inference')>();
    return {
        ...original,
        generateToolPlanningOutcome: vi.fn(original.generateToolPlanningOutcome),
    };
});

function createContext(): ProjectContext {
    return {
        tempo: 120,
        timeSignature: [4, 4],
        isPlaying: false,
        isRecording: false,
        isLooping: false,
        loopStart: 0,
        loopEnd: 16,
        punchInEnabled: false,
        punchInBeat: 0,
        punchOutBeat: 16,
        metronomeEnabled: false,
        metronomeVolume: 0.5,
        masterGain: 1,
        activeView: 'arrange',
        playheadPosition: 0,
        selectedTrackId: 'track-bass',
        selectedClipId: 'clip-bass',
        selectedClipIds: ['clip-bass'],
        tracks: [
            {
                id: 'track-bass',
                name: 'Bass',
                kind: 'audio',
                muted: false,
                soloed: false,
                soloSafe: false,
                armed: false,
                frozen: false,
                gain: 0.8,
                pan: 0,
                automationMode: 'read',
                outputId: 'master',
                clipCount: 1,
                deviceCount: 0,
                clips: [
                    {
                        id: 'clip-bass',
                        name: 'Bass Verse',
                        type: 'audio',
                        startBeat: 0,
                        endBeat: 8,
                        noteCount: 0,
                    },
                ],
                devices: [],
                sends: [],
            },
        ],
    };
}

function createDuplicateBassContext(): ProjectContext {
    const context = createContext();
    return {
        ...context,
        tracks: [context.tracks[0]!, { ...context.tracks[0]!, id: 'track-bass-copy', clips: [], clipCount: 0 }],
    };
}

function createReservedSelectorCollisionContext(): ProjectContext {
    const context = createContext();
    return {
        ...context,
        tracks: [
            context.tracks[0]!,
            ...[
                ['track-selected-name', 'Selected'],
                ['track-this-name', 'This'],
                ['track-tagged-name', 'Tagged'],
                ['track-track-name', 'Track'],
            ].map(([id, name]) => ({
                ...context.tracks[0]!,
                id: id!,
                name: name!,
                clips: [],
                clipCount: 0,
            })),
        ],
    };
}

function createMultiClipSelectionContext(): ProjectContext {
    const context = createContext();
    const track = context.tracks[0]!;
    return {
        ...context,
        selectedClipIds: ['clip-bass', 'clip-lead'],
        tracks: [
            {
                ...track,
                clipCount: 2,
                clips: [
                    ...track.clips,
                    {
                        ...track.clips[0]!,
                        id: 'clip-lead',
                        name: 'Lead',
                        startBeat: 8,
                        endBeat: 16,
                    },
                ],
            },
        ],
    };
}

function providerClarification() {
    return {
        status: 'complete' as const,
        toolCalls: [
            {
                name: 'command.batch.decline',
                arguments: {
                    kind: 'clarify',
                    reason: 'The whole request needs semantic planning.',
                    questions: ['How should the complete request be carried out?'],
                },
            },
        ],
        proposal: null,
    };
}

describe('whole-request prompt interpretation routing', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        fillCommandRegisteredPorts();
        vi.mocked(generateToolPlanningOutcome).mockResolvedValue(providerClarification());
    });

    afterEach(() => {
        clearHandlerRegistry();
        vi.restoreAllMocks();
    });

    it.each([
        ['play', 'setPlayback'],
        ['start playback', 'setPlayback'],
        ['stop', 'stopPlayback'],
        ['add filter', 'addDevice'],
    ])('keeps the complete explicit command %s on the deterministic route', async (prompt, actionType) => {
        const context = createContext();
        const snapshot = structuredClone(context);

        const result = await parsePromptToActions({ prompt, context });

        expect(result.actions[0]?.type).toBe(actionType);
        expect(result.planningOutcome).toEqual({ kind: 'proposal' });
        expect(generateToolPlanningOutcome).not.toHaveBeenCalled();
        expect(context).toEqual(snapshot);
    });

    it.each(['rename clip Opening', 'rename clip to "Bridge Solo"'])(
        'sends ambiguous bare rename %s whole to clarification',
        async (prompt) => {
            const result = await parsePromptToActions({ prompt, context: createMultiClipSelectionContext() });

            expect(result.actions).toEqual([]);
            expect(result.planningOutcome.kind).toBe('clarify');
            expect(generateToolPlanningOutcome).toHaveBeenCalledTimes(1);
            expect(vi.mocked(generateToolPlanningOutcome).mock.calls[0]?.[4]).toBe(prompt);
        }
    );

    it('does not make a valid selection unique by dropping a stale union member', async () => {
        const context = createContext();
        context.selectedClipIds = ['clip-bass', 'missing-clip'];

        const result = await parsePromptToActions({ prompt: 'rename clip Opening', context });

        expect(result.actions).toEqual([]);
        expect(result.planningOutcome.kind).toBe('clarify');
        expect(generateToolPlanningOutcome).toHaveBeenCalledTimes(1);
    });

    it.each(['mute', 'solo', 'delete'])(
        'clarifies %s selected track when the selection does not resolve',
        async (verb) => {
            const context = { ...createReservedSelectorCollisionContext(), selectedTrackId: null };
            const prompt = `${verb} selected track`;

            const result = await parsePromptToActions({ prompt, context });

            expect(result.actions).toEqual([]);
            expect(result.planningOutcome?.kind).toBe('clarify');
            expect(generateToolPlanningOutcome).toHaveBeenCalledTimes(1);
            expect(vi.mocked(generateToolPlanningOutcome).mock.calls[0]?.[4]).toBe(prompt);
        }
    );

    it.each(['selected track', 'this track', 'tagged track', 'track'])(
        'clarifies the reserved selector %s when no track is selected',
        async (selector) => {
            const context = { ...createReservedSelectorCollisionContext(), selectedTrackId: null };
            const prompt = `add eq to ${selector}`;

            const result = await parsePromptToActions({ prompt, context });

            expect(result.actions).toEqual([]);
            expect(result.planningOutcome?.kind).toBe('clarify');
            expect(generateToolPlanningOutcome).toHaveBeenCalledTimes(1);
            expect(vi.mocked(generateToolPlanningOutcome).mock.calls[0]?.[4]).toBe(prompt);
        }
    );

    it('clarifies a reserved selector when selectedTrackId does not resolve', async () => {
        const context = { ...createReservedSelectorCollisionContext(), selectedTrackId: 'missing-track' };
        const prompt = 'add eq and compressor to selected track';

        const result = await parsePromptToActions({ prompt, context });

        expect(result.actions).toEqual([]);
        expect(result.planningOutcome?.kind).toBe('clarify');
        expect(generateToolPlanningOutcome).toHaveBeenCalledTimes(1);
        expect(vi.mocked(generateToolPlanningOutcome).mock.calls[0]?.[4]).toBe(prompt);
    });

    it.each([
        ['make it warmer', createContext],
        ['make it warm then mute Bass', createContext],
        ['make it warm without adding devices', createContext],
        ['add a bluesy sounding piano and melody', createContext],
        ['create 2 tracks named Bass, Keys then mute Bass', createContext],
        ['create 2 tracks named Bass and brighten guitar', createContext],
        ['create 2 tracks named Bass and play', createContext],
        ['create 2 audio tracks named Lead Vocals, Backing Vocals', createContext],
        ['rename clip to Bridge Solo', createContext],
        ['rename clip to match the track name', createContext],
        ['rename clip to something warmer', createContext],
        ['join session using the invitation in the chat', createContext],
        ['rename clip to', createContext],
        ['RENAME THE CLIP TO   ', createContext],
        ['rename clip to Verse. Mute Bass', createContext],
        ['rename clip to Verse: mute Bass', createContext],
        ['join session invite-ABC. Mute Bass', createContext],
        ['create 2 tracks named Bass, Keys. Mute Bass', createContext],
        ['create 3 tracks named Bass, Keys and mute Drums', createContext],
        ['create 0 audio tracks', createContext],
        ['create 33 audio tracks', createContext],
        ['copy clip', createContext],
        ['mute Bass', createDuplicateBassContext],
    ])(
        'sends the complete unresolved request %s to one provider turn without returning a prefix',
        async (prompt, makeContext) => {
            const result = await parsePromptToActions({ prompt, context: makeContext() });

            expect(result.actions).toEqual([]);
            expect(result.planningOutcome).toEqual({
                kind: 'clarify',
                reason: 'The whole request needs semantic planning.',
                questions: ['How should the complete request be carried out?'],
            });
            expect(generateToolPlanningOutcome).toHaveBeenCalledTimes(1);
            expect(vi.mocked(generateToolPlanningOutcome).mock.calls[0]?.[4]).toBe(prompt);
        }
    );
});
