import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import { getArrangementHandlers } from '#/modules/Arrangement/useCases';
import { clearHandlerRegistry, registerHandlerMap } from '#/modules/Command/stores';
import { commandTrackDefaultsPort, parseVersionedCommandEnvelope } from '#/modules/Command/useCases';

import { type ProjectContext } from '../../models/ProjectContext';
import { compilePlannedActionCommandBatch } from '../compilePlannedActionCommandBatch';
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

function createBulkNameCollisionContext(): ProjectContext {
    const context = createContext();
    return {
        ...context,
        tracks: [
            {
                ...context.tracks[0]!,
                id: 'all-track',
                name: 'All Tracks',
                clips: [],
                clipCount: 0,
            },
            context.tracks[0]!,
        ],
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
        ['set tempo to 128', 'setTempo'],
        ['volume 1%', 'setTrackGain'],
        ['set volume to 1', 'setTrackGain'],
        ['set pan to -25', 'setTrackPan'],
        ['add filter', 'addDevice'],
        ['add compressor to Bass track', 'addDevice'],
        ['add eq and compressor to selected track', 'addDevice'],
        ['create 2 midi tracks named "Bass, DI", "Keys and Pads"', 'addTrack'],
        ['create 2 tracks named Bass, "Keys. Mute Bass"', 'addTrack'],
        ['create 3 tracks named Bass, Keys and "mute Drums"', 'addTrack'],
        ['create 2 tracks named Bass and "Play"', 'addTrack'],
        ['rename clip to "Bridge Solo"', 'renameClip'],
        ['rename clip to "match the track name"', 'renameClip'],
        ['rename clip to "Bridge And Solo"', 'renameClip'],
        ['rename clip to "Verse. Mute Bass"', 'renameClip'],
        ['rename clip to "Verse: mute Bass"', 'renameClip'],
        ['rename clip to "to"', 'renameClip'],
        ['rename clip "to"', 'renameClip'],
        ['rename clip to to', 'renameClip'],
        ['join session invite-ABC', 'joinCollabSession'],
        ['join session "using the invitation in the chat"', 'joinCollabSession'],
        ['join session "invite-ABC. Mute Bass"', 'joinCollabSession'],
    ])('keeps the complete explicit command %s on the deterministic route', async (prompt, actionType) => {
        const context = createContext();
        const snapshot = structuredClone(context);

        const result = await parsePromptToActions({ prompt, context });

        expect(result.actions[0]?.type).toBe(actionType);
        expect(result.planningOutcome).toEqual({ kind: 'proposal' });
        expect(generateToolPlanningOutcome).not.toHaveBeenCalled();
        expect(context).toEqual(snapshot);
    });

    it('validates and compiles a deterministic proposal without mutating project context', async () => {
        const context = createContext();
        const snapshot = structuredClone(context);
        const prompt = 'create 2 audio tracks named "Lead Vocals", "Backing Vocals"';

        const result = await parsePromptToActions({ prompt, context, projectRevision: 'revision-routing' });

        commandTrackDefaultsPort.setTrackColorProvider(() => 'oklch(0.40 0.08 250)');
        registerHandlerMap(getArrangementHandlers());
        const compiled = compilePlannedActionCommandBatch({
            actions: result.actions,
            actionLabels: result.actions.map((action) => action.type),
            autoCommit: false,
            context,
            group: { groupId: 'routing-proof', groupLabel: 'Routing proof' },
            intent: prompt,
            projectRevision: 'revision-routing',
            runId: 'run-routing-proof',
        });
        const parsed = compiled.commandEnvelopes.map((serialized) => parseVersionedCommandEnvelope(serialized));
        for (const command of parsed) {
            if (command.status === 'invalid') {
                throw new Error(command.reason);
            }
        }

        expect(result.actions).toMatchObject([
            { type: 'addTrack', payload: { name: 'Lead Vocals', kind: 'audio' } },
            { type: 'addTrack', payload: { name: 'Backing Vocals', kind: 'audio' } },
        ]);
        expect(parsed).toHaveLength(2);
        expect(parsed).toEqual([
            expect.objectContaining({
                status: 'valid',
                envelope: expect.objectContaining({
                    normalizedProjectRevision: 'revision-routing',
                    operation: 'addTrack',
                    arguments: expect.objectContaining({ name: 'Lead Vocals' }),
                    applicationAssignedIds: expect.arrayContaining([
                        expect.objectContaining({ argument: 'id', value: expect.any(String) }),
                    ]),
                }),
            }),
            expect.objectContaining({
                status: 'valid',
                envelope: expect.objectContaining({
                    normalizedProjectRevision: 'revision-routing',
                    operation: 'addTrack',
                    arguments: expect.objectContaining({ name: 'Backing Vocals' }),
                    applicationAssignedIds: expect.arrayContaining([
                        expect.objectContaining({ argument: 'id', value: expect.any(String) }),
                    ]),
                }),
            }),
        ]);
        expect(generateToolPlanningOutcome).not.toHaveBeenCalled();
        expect(context).toEqual(snapshot);
    });

    it('keeps the full deterministic creation ceiling outside the provider batch limit', async () => {
        const result = await parsePromptToActions({ prompt: 'create 32 audio tracks', context: createContext() });

        expect(result.actions).toHaveLength(32);
        // Nameless: the track owner numbers them after the project's own audio tracks.
        expect(result.actions[0]).toEqual({ type: 'addTrack', payload: { kind: 'audio' } });
        expect(result.actions[31]).toEqual({ type: 'addTrack', payload: { kind: 'audio' } });
        expect(generateToolPlanningOutcome).not.toHaveBeenCalled();
    });

    it('preserves prior numeric and quoted-value semantics with every interpreter active', async () => {
        const context = createContext();

        const onePercent = await parsePromptToActions({ prompt: 'volume 1%', context });
        const bareOne = await parsePromptToActions({ prompt: 'set volume to 1', context });
        const quotedBridgeRename = await parsePromptToActions({ prompt: 'rename clip to "Bridge Solo"', context });
        const quotedRename = await parsePromptToActions({ prompt: 'rename clip to "Bridge And Solo"', context });

        expect(onePercent.actions[0]?.payload).toMatchObject({ trackId: 'track-bass', gain: 0.01 });
        expect(bareOne.actions[0]?.payload).toMatchObject({ trackId: 'track-bass', gain: 1 });
        expect(quotedBridgeRename.actions[0]?.payload).toMatchObject({ clipId: 'clip-bass', name: 'Bridge Solo' });
        expect(quotedRename.actions[0]?.payload).toMatchObject({
            clipId: 'clip-bass',
            name: 'Bridge And Solo',
        });
        expect(generateToolPlanningOutcome).not.toHaveBeenCalled();
    });

    it('uses the complete clip selection union for deterministic rename routing', async () => {
        const arrayOnly = createContext();
        arrayOnly.selectedClipId = null;
        const unique = await parsePromptToActions({ prompt: 'rename clip Opening', context: arrayOnly });

        expect(unique.actions).toEqual([{ type: 'renameClip', payload: { clipId: 'clip-bass', name: 'Opening' } }]);
        expect(generateToolPlanningOutcome).not.toHaveBeenCalled();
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

    it('preserves quoted clause-looking values through every real interpreter', async () => {
        const context = createContext();

        const periodRename = await parsePromptToActions({ prompt: 'rename clip to "Verse. Mute Bass"', context });
        const colonRename = await parsePromptToActions({ prompt: 'rename clip to "Verse: mute Bass"', context });
        const invite = await parsePromptToActions({ prompt: 'join session "invite-ABC. Mute Bass"', context });
        const periodTrackName = await parsePromptToActions({
            prompt: 'create 2 tracks named Bass, "Keys. Mute Bass"',
            context,
        });
        const imperativeTrackName = await parsePromptToActions({
            prompt: 'create 3 tracks named Bass, Keys and "mute Drums"',
            context,
        });

        expect(periodRename.actions[0]?.payload).toMatchObject({ name: 'Verse. Mute Bass' });
        expect(colonRename.actions[0]?.payload).toMatchObject({ name: 'Verse: mute Bass' });
        expect(invite.actions[0]?.payload).toMatchObject({ inviteString: 'invite-ABC. Mute Bass' });
        expect(periodTrackName.actions).toMatchObject([
            { type: 'addTrack', payload: { name: 'Bass' } },
            { type: 'addTrack', payload: { name: 'Keys. Mute Bass' } },
        ]);
        expect(imperativeTrackName.actions).toMatchObject([
            { type: 'addTrack', payload: { name: 'Bass' } },
            { type: 'addTrack', payload: { name: 'Keys' } },
            { type: 'addTrack', payload: { name: 'mute Drums' } },
        ]);
        expect(generateToolPlanningOutcome).not.toHaveBeenCalled();
    });

    it.each([
        ['selected track', 'Selected', 'track-selected-name'],
        ['this track', 'This', 'track-this-name'],
        ['tagged track', 'Tagged', 'track-tagged-name'],
        ['track', 'Track', 'track-track-name'],
    ])(
        'reserves %s for the selected track across single and multi-device forms',
        async (selector, displayName, namedTrackId) => {
            const context = createReservedSelectorCollisionContext();

            const single = await parsePromptToActions({ prompt: `add eq to ${selector}`, context });
            const multi = await parsePromptToActions({ prompt: `add eq and compressor to ${selector}`, context });
            const quoted = await parsePromptToActions({ prompt: `add eq to "${displayName}"`, context });
            const quotedMulti = await parsePromptToActions({
                prompt: `add eq and compressor to "${displayName}"`,
                context,
            });

            expect(single.actions).toMatchObject([
                { type: 'addDevice', payload: { trackId: 'track-bass', deviceType: 'EQ' } },
            ]);
            expect(multi.actions).toMatchObject([
                { type: 'addDevice', payload: { trackId: 'track-bass', deviceType: 'EQ' } },
                { type: 'addDevice', payload: { trackId: 'track-bass', deviceType: 'Compressor' } },
            ]);
            expect(quoted.actions).toMatchObject([
                { type: 'addDevice', payload: { trackId: namedTrackId, deviceType: 'EQ' } },
            ]);
            expect(quotedMulti.actions).toMatchObject([
                { type: 'addDevice', payload: { trackId: namedTrackId, deviceType: 'EQ' } },
                { type: 'addDevice', payload: { trackId: namedTrackId, deviceType: 'Compressor' } },
            ]);
            expect(generateToolPlanningOutcome).not.toHaveBeenCalled();
        }
    );

    it.each([
        ['mute', 'muteTrack', 'selected track', 'Selected', 'track-selected-name'],
        ['mute', 'muteTrack', 'this track', 'This', 'track-this-name'],
        ['mute', 'muteTrack', 'tagged track', 'Tagged', 'track-tagged-name'],
        ['solo', 'soloTrack', 'selected track', 'Selected', 'track-selected-name'],
        ['solo', 'soloTrack', 'this track', 'This', 'track-this-name'],
        ['solo', 'soloTrack', 'tagged track', 'Tagged', 'track-tagged-name'],
        ['delete', 'removeTrack', 'selected track', 'Selected', 'track-selected-name'],
        ['delete', 'removeTrack', 'this track', 'This', 'track-this-name'],
        ['delete', 'removeTrack', 'tagged track', 'Tagged', 'track-tagged-name'],
    ])(
        'reserves %s %s before a colliding display name',
        async (verb, actionType, selector, displayName, namedTrackId) => {
            const context = createReservedSelectorCollisionContext();

            const selected = await parsePromptToActions({ prompt: `${verb} ${selector}`, context });
            const quoted = await parsePromptToActions({ prompt: `${verb} "${displayName}"`, context });

            expect(selected.actions).toMatchObject([{ type: actionType, payload: { trackId: 'track-bass' } }]);
            expect(quoted.actions).toMatchObject([{ type: actionType, payload: { trackId: namedTrackId } }]);
            expect(generateToolPlanningOutcome).not.toHaveBeenCalled();
        }
    );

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

    it('rejects an invalid explicit numeric value truthfully without changing or semantically rerouting it', async () => {
        const context = createContext();

        const result = await parsePromptToActions({ prompt: 'set pan to 100', context });

        expect(result.actions).toEqual([]);
        expect(result.rejectionReason).toBe('Recognized command failed runtime validation: setTrackPan');
        expect(generateToolPlanningOutcome).not.toHaveBeenCalled();
    });

    it('keeps reserved bulk syntax ahead of a colliding track name while quoted text targets the name', async () => {
        const context = createBulkNameCollisionContext();

        const bulk = await parsePromptToActions({ prompt: 'mute all tracks', context });
        const quoted = await parsePromptToActions({ prompt: 'mute "All Tracks"', context });

        expect(bulk.actions).toMatchObject([
            { type: 'muteTrack', payload: { trackId: 'all-track', muted: true } },
            { type: 'muteTrack', payload: { trackId: 'track-bass', muted: true } },
        ]);
        expect(quoted.actions).toMatchObject([{ type: 'muteTrack', payload: { trackId: 'all-track', muted: true } }]);
        expect(generateToolPlanningOutcome).not.toHaveBeenCalled();
    });

    it('preserves exact literal-ID authority over a colliding display name through real routing', async () => {
        const context = createContext();
        const literalTarget = { ...context.tracks[0]!, id: 'literal-target', name: 'Actual ID Target' };
        const nameCollision = {
            ...context.tracks[0]!,
            id: 'name-target',
            name: 'literal-target',
            clips: [],
            clipCount: 0,
        };

        const result = await parsePromptToActions({
            prompt: 'mute literal-target',
            context: {
                ...context,
                tracks: [literalTarget, nameCollision],
            },
        });

        expect(result.actions).toMatchObject([
            { type: 'muteTrack', payload: { trackId: 'literal-target', muted: true } },
        ]);
        expect(generateToolPlanningOutcome).not.toHaveBeenCalled();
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
