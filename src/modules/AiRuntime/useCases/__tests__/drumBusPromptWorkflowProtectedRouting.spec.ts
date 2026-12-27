import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import { trackStore, type Track } from '#/modules/Arrangement/stores';
import * as audioEngineUseCases from '#/modules/AudioEngine/useCases';
import { undoStore } from '#/modules/Command/stores';
import { undo } from '#/modules/Command/useCases';
import { captureProjectRevision } from '#/modules/CrdtDocument/useCases';
import { generateWebLlmCompletion } from '../../repositories/webLlm/generateWebLlmCompletion';
import { replacePendingActionConfirmationForTest } from '../../stores/__tests__/pendingActionConfirmationStoreTestSupport';
import { chatStore } from '../../stores/chatStore';
import {
    clearPendingActionConfirmations,
    getPendingActionConfirmation,
    proposePendingActionConfirmation,
} from '../../stores/pendingActionConfirmationStore';
import { confirmPendingChatActions } from '../confirmPendingChatActions';
import { withWorkflowCapabilitySelection } from './workflowCapabilitySelectionFixture';
import {
    PROMPT,
    MF01_PROMPT,
    sendChatMessage,
    providerPlan,
    mf01ProviderPlan,
    createTrack,
    getTrack,
    ensureRealTrackStrips,
    type RuntimeGraphDeltaSpy,
    getSetTrackOutputEngineCalls,
    setMf01Project,
    getHostedRequestBody,
    isRecord,
    asCommandBatchProposal,
    createTurnTrackedWebLlmResponder,
    useMf01HostedFixture,
    configureDrumBusPromptWorkflowRuntime,
    setupDrumBusPromptWorkflow,
    teardownDrumBusPromptWorkflow,
} from './drumBusPromptWorkflowFixture';

const fixtureStorageOwners = vi.hoisted(() => new Map<string, { flushPendingUnscopedWrite(): void }>());

vi.mock('#/infra/store/storage/createAutomergeStorage', async (importOriginal) => {
    const original = await importOriginal<typeof import('#/infra/store/storage/createAutomergeStorage')>();
    return {
        ...original,
        createAutomergeStorage: (...args: Parameters<typeof original.createAutomergeStorage>) => {
            const storage = original.createAutomergeStorage(...args);
            fixtureStorageOwners.set(`${args[0]}:${args[1]}`, storage);
            return storage;
        },
    };
});

const runtimeMocks = vi.hoisted(() => {
    const backend: { value: 'cloud' | 'webllm' } = { value: 'webllm' };
    return {
        backend,
        addDeviceToStrip: vi.fn(),
        clearReportedLatency: vi.fn(),
        fetch: vi.fn<typeof fetch>(),
        generateWebLlmCompletion: vi.fn<(systemPrompt: string, userMessage: string) => Promise<string>>(),
        getAllSidechainRoutes: vi.fn(() => []),
        removeDeviceFromStrip: vi.fn(),
        removeSend: vi.fn(),
        renderOffline: vi.fn(),
        resolveToasterPadBinding: vi.fn(() => null),
        setSend: vi.fn(),
        setTrackGain: vi.fn(),
        setTrackOutput: vi.fn(),
        unwireSidechainRoute: vi.fn(),
        wireSidechainRoute: vi.fn(),
    };
});

/**
 * `src/setupTests.ts`'s global `AudioContext` stub omits `createStereoPanner`
 * (and `currentTime`) because no other suite constructs a real `TrackNode`.
 * The MF-01 tests that prove routing reached the engine do, via `ensureTrackStrip`
 * → `createWebAudioEngine`'s `audioEngine` singleton, which binds to whatever
 * `AudioContext` is global the moment this file's `#/modules/AudioEngine/useCases`
 * import first resolves. `vi.hoisted` runs before that import, so augmenting the
 * global here (never touching `src/setupTests.ts`) is the only place this file
 * can still reach: build on the existing stub's object rather than replace it,
 * so every other stubbed method keeps its already-correct behaviour.
 */
vi.hoisted(() => {
    const OriginalAudioContext = globalThis.AudioContext;
    const createAudioParam = (value: number) => ({
        value,
        setValueAtTime: () => undefined,
        linearRampToValueAtTime: () => undefined,
        exponentialRampToValueAtTime: () => undefined,
        setTargetAtTime: () => undefined,
        cancelScheduledValues: () => undefined,
    });
    function AudioContextWithStereoPanner(this: unknown, options?: AudioContextOptions) {
        const base = new (
            OriginalAudioContext as unknown as new (opts?: AudioContextOptions) => Record<string, unknown>
        )(options);
        const context: Record<string, unknown> = Object.assign(base, {
            currentTime: 0,
            createStereoPanner: () => ({
                pan: createAudioParam(0),
                connect: (dest: unknown) => dest,
                disconnect: () => undefined,
            }),
            // Every real AudioNode carries `context`: the compressor's Auto Makeup
            // canceller builds its probe, scale and shaper from it.
            createDynamicsCompressor: () => ({
                context,
                threshold: createAudioParam(-24),
                knee: createAudioParam(30),
                ratio: createAudioParam(12),
                attack: createAudioParam(0.003),
                release: createAudioParam(0.25),
                reduction: 0,
                connect: (dest: unknown) => dest,
                disconnect: () => undefined,
            }),
            createConstantSource: () => ({
                offset: createAudioParam(1),
                start: () => undefined,
                stop: () => undefined,
                connect: (dest: unknown) => dest,
                disconnect: () => undefined,
            }),
            createWaveShaper: () => ({
                curve: null,
                connect: (dest: unknown) => dest,
                disconnect: () => undefined,
            }),
        });
        return context;
    }
    globalThis.AudioContext = AudioContextWithStereoPanner as unknown as typeof AudioContext;
});

vi.mock('../llmOrchestration/backendResolution/getBackendChain', () => ({
    getBackendChain: () => [runtimeMocks.backend.value],
}));

vi.mock('../llmOrchestration/backendResolution/helpers', () => ({
    resolveBackend: () => runtimeMocks.backend.value,
}));

vi.mock('../../repositories/webLlm/generateWebLlmCompletion', () => ({
    generateWebLlmCompletion: runtimeMocks.generateWebLlmCompletion,
}));

vi.mock('../../repositories/webLlm/isWebLlmLoaded', () => ({
    isWebLlmLoaded: () => true,
}));

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    addDeviceToStrip: runtimeMocks.addDeviceToStrip,
    clearReportedLatency: runtimeMocks.clearReportedLatency,
    // `ensureTrackStrip` and `applyRuntimeGraphDelta` stay real: the MF-01
    // routing-reached-the-engine tests exercise setTrackOutput's actual
    // non-pad-bound seam (see `finalizeRuntimeEffect` in
    // `Arrangement/useCases/toggleTrackState/setTrackOutput.ts`), which calls
    // `applyRuntimeGraphDelta` against strips `ensureTrackStrip` registers.
    removeDeviceFromStrip: runtimeMocks.removeDeviceFromStrip,
    renderOffline: runtimeMocks.renderOffline,
    resolveToasterPadBinding: runtimeMocks.resolveToasterPadBinding,
    setTrackGain: runtimeMocks.setTrackGain,
    setTrackOutput: runtimeMocks.setTrackOutput,
    unwireSidechainRoute: runtimeMocks.unwireSidechainRoute,
    wireSidechainRoute: runtimeMocks.wireSidechainRoute,
}));

vi.mock('#/modules/Routing/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Routing/useCases')>()),
    getAllSidechainRoutes: runtimeMocks.getAllSidechainRoutes,
    removeSend: runtimeMocks.removeSend,
    setSend: runtimeMocks.setSend,
}));

configureDrumBusPromptWorkflowRuntime(runtimeMocks, fixtureStorageOwners);

registerDeviceEnginePorts();

beforeEach(async () => {
    fillCommandRegisteredPorts();
    await setupDrumBusPromptWorkflow();
});

describe('drum bus prompt workflow', () => {
    // Set only by the two tests that spy on the real `applyRuntimeGraphDelta` to
    // prove routing reached the engine; `vi.clearAllMocks()` resets call history
    // but does not restore a spy's original implementation, so an un-restored
    // spy from one test would still be wrapping (and inflating call counts for)
    // the next test's use of the same real, module-scoped function.
    let engineDeltaSpy: RuntimeGraphDeltaSpy | undefined;

    afterEach(async () => {
        await teardownDrumBusPromptWorkflow();
        engineDeltaSpy?.mockRestore();
        engineDeltaSpy = undefined;
    });

    it('normalizes a reordered hosted MF-01 plan to the same exact action order and receipt', async () => {
        setMf01Project();
        runtimeMocks.backend.value = 'cloud';
        useMf01HostedFixture({ reverse: true });

        await sendChatMessage(MF01_PROMPT);

        expect(getHostedRequestBody()).toContain(MF01_PROMPT);
        const confirmation = getPendingActionConfirmation(
            chatStore.value?.messages.find((message) => message.pendingActionConfirmationId)
                ?.pendingActionConfirmationId ?? ''
        );
        expect(
            confirmation?.actions.map((action) => action.type === 'setTrackOutput' && action.payload.trackId)
        ).toEqual(['track-kick', 'track-snare', 'track-hats', 'track-room']);
        expect(confirmation?.protectedUnchanged).toEqual([
            { id: 'track-parallel', name: 'Parallel Compression Return' },
        ]);

        await expect(confirmPendingChatActions({ confirmationId: confirmation?.id ?? '' })).resolves.toEqual({
            status: 'executed',
        });
        expect(['track-kick', 'track-snare', 'track-hats', 'track-room'].map((id) => getTrack(id).outputId)).toEqual([
            'bus-drums',
            'bus-drums',
            'bus-drums',
            'bus-drums',
        ]);
        const receipt = chatStore.value?.messages.find(
            (message) => message.pendingActionConfirmationId === confirmation?.id
        );
        expect(receipt?.content).toContain('Outcome: committed');
        expect(receipt?.content).toContain('Protected unchanged: "Parallel Compression Return" (track-parallel)');
    });

    it.each([
        ['omission', mf01ProviderPlan.slice(0, 3)],
        [
            'enlargement',
            [
                ...mf01ProviderPlan,
                { name: 'setTrackOutput', arguments: { trackId: 'track-parallel', outputId: 'bus-drums' } },
            ],
        ],
        ['duplicate', [...mf01ProviderPlan.slice(0, 3), mf01ProviderPlan[0]]],
    ])('rejects MF-01 provider %s without project, runtime, receipt, or history residue', async (_label, plan) => {
        setMf01Project();
        runtimeMocks.generateWebLlmCompletion.mockImplementation(
            createTurnTrackedWebLlmResponder(() =>
                withWorkflowCapabilitySelection('drum-routing', asCommandBatchProposal(plan))
            )
        );
        const before = structuredClone(trackStore.value?.tracks);

        await sendChatMessage(MF01_PROMPT);

        expect(chatStore.value?.messages.every((message) => !message.pendingActionConfirmationId)).toBe(true);
        expect(trackStore.value?.tracks).toEqual(before);
        expect(runtimeMocks.setTrackOutput).not.toHaveBeenCalled();
        expect(undoStore.value?.past).toEqual([]);
    });

    it.each(['missing-bus', 'duplicate-bus', 'ambiguous-role', 'frozen-target', 'locked-target'] as const)(
        'rejects an MF-01 %s scope before confirmation or mutation',
        async (scenario) => {
            const overrides: Partial<Record<string, (track: Track) => Track>> = {};
            if (scenario === 'ambiguous-role') {
                overrides['track-room'] = (track) => ({ ...track, name: 'Drum Bass Room' });
            }
            if (scenario === 'frozen-target') {
                overrides['track-snare'] = (track) => ({ ...track, frozen: true });
            }
            if (scenario === 'locked-target') {
                overrides['track-hats'] = (track) => ({
                    ...track,
                    clips: [
                        {
                            id: 'clip-hats',
                            trackId: track.id,
                            name: 'Hats clip',
                            startBeat: 0,
                            endBeat: 4,
                            type: 'audio',
                            fadeInBeats: 0,
                            fadeOutBeats: 0,
                            gain: 1,
                            color: '#ffffff',
                            locked: true,
                            muted: false,
                        },
                    ],
                });
            }
            setMf01Project(overrides);
            if (scenario === 'missing-bus') {
                trackStore.set({
                    ...trackStore.value!,
                    tracks: trackStore.value!.tracks.filter((track) => track.id !== 'bus-drums'),
                });
            }
            if (scenario === 'duplicate-bus') {
                trackStore.set({
                    ...trackStore.value!,
                    tracks: [...trackStore.value!.tracks, createTrack('bus-drums-2', 'Drum Bus', 'bus')],
                });
            }
            runtimeMocks.generateWebLlmCompletion.mockImplementation(
                createTurnTrackedWebLlmResponder(() =>
                    withWorkflowCapabilitySelection('drum-routing', asCommandBatchProposal(mf01ProviderPlan))
                )
            );
            const before = structuredClone(trackStore.value?.tracks);

            await sendChatMessage(MF01_PROMPT);

            expect(chatStore.value?.messages.every((message) => !message.pendingActionConfirmationId)).toBe(true);
            expect(trackStore.value?.tracks).toEqual(before);
            expect(runtimeMocks.setTrackOutput).not.toHaveBeenCalled();
            expect(undoStore.value?.past).toEqual([]);
        }
    );

    it('rejects MF-01 post-proposal enlargement against the immutable protected return snapshot', async () => {
        setMf01Project();
        runtimeMocks.generateWebLlmCompletion.mockImplementation(
            createTurnTrackedWebLlmResponder(() =>
                withWorkflowCapabilitySelection(
                    'drum-routing',
                    asCommandBatchProposal(mf01ProviderPlan, ['track-parallel'])
                )
            )
        );
        await sendChatMessage(MF01_PROMPT);
        const confirmation = getPendingActionConfirmation(
            chatStore.value?.messages.find((message) => message.pendingActionConfirmationId)
                ?.pendingActionConfirmationId ?? ''
        );
        if (!confirmation) {
            throw new Error('Expected MF-01 confirmation');
        }
        const replacement = confirmation.actions.map((action, index) => {
            if (index !== 0 || action.type !== 'setTrackOutput') {
                return action;
            }
            return { ...action, payload: { ...action.payload, trackId: 'track-parallel' } };
        });
        replacePendingActionConfirmationForTest({ ...confirmation, actions: replacement });

        const result = await confirmPendingChatActions({ confirmationId: confirmation.id });

        expect(result).toEqual({
            status: 'failed',
            reason: 'The executable action batch targets protected IDs: track-parallel.',
        });
        expect(
            ['track-kick', 'track-snare', 'track-hats', 'track-room', 'track-parallel'].map(
                (id) => getTrack(id).outputId
            )
        ).toEqual(['master', 'master', 'master', 'master', 'master']);
        expect(runtimeMocks.setTrackOutput).not.toHaveBeenCalled();
        expect(getPendingActionConfirmation(confirmation.id)?.executedActions).toEqual([]);
        expect(undoStore.value?.past).toEqual([]);
    });

    it('aborts the whole MF-01 group before runtime when a later route guard conflicts', async () => {
        setMf01Project();
        runtimeMocks.generateWebLlmCompletion.mockImplementation(
            createTurnTrackedWebLlmResponder(() =>
                withWorkflowCapabilitySelection(
                    'drum-routing',
                    asCommandBatchProposal(mf01ProviderPlan, ['track-parallel'])
                )
            )
        );
        await sendChatMessage(MF01_PROMPT);
        const confirmation = getPendingActionConfirmation(
            chatStore.value?.messages.find((message) => message.pendingActionConfirmationId)
                ?.pendingActionConfirmationId ?? ''
        );
        if (!confirmation) {
            throw new Error('Expected MF-01 confirmation');
        }
        const conflictingActions = confirmation.actions.map((action) => {
            if (action.type !== 'setTrackOutput' || action.payload.trackId !== 'track-room') {
                return action;
            }
            return { ...action, payload: { ...action.payload, expectedOutputId: 'other-output' } };
        });
        clearPendingActionConfirmations();
        proposePendingActionConfirmation({
            id: confirmation.id,
            prompt: confirmation.prompt,
            assistantMessageId: confirmation.assistantMessageId,
            actions: conflictingActions,
            actionLabels: confirmation.actionLabels,
            affectedIds: confirmation.affectedIds,
            protectedUnchanged: confirmation.protectedUnchanged,
            risk: confirmation.risk ?? undefined,
            executionMode: confirmation.executionMode,
            projectRevision: confirmation.projectRevision,
        });

        const result = await confirmPendingChatActions({ confirmationId: confirmation.id });

        expect(result.status).toBe('failed');
        expect(['track-kick', 'track-snare', 'track-hats', 'track-room'].map((id) => getTrack(id).outputId)).toEqual([
            'master',
            'master',
            'master',
            'master',
        ]);
        expect(runtimeMocks.setTrackOutput).not.toHaveBeenCalled();
        expect(getPendingActionConfirmation(confirmation.id)?.executedActions).toEqual([]);
        expect(undoStore.value?.past).toEqual([]);
    });

    it('reconciles a transient MF-01 runtime failure to the committed whole-group route', async () => {
        setMf01Project();
        runtimeMocks.generateWebLlmCompletion.mockImplementation(
            createTurnTrackedWebLlmResponder(() =>
                withWorkflowCapabilitySelection(
                    'drum-routing',
                    asCommandBatchProposal(mf01ProviderPlan, ['track-parallel'])
                )
            )
        );
        ensureRealTrackStrips(['track-kick', 'track-snare', 'track-hats', 'track-room', 'bus-drums']);
        // Proves the routing reached the engine, and that a transient failure on
        // that same real seam is what `finalizeRuntimeEffect`'s `afterAmbiguousCommit`
        // retry (see `setTrackOutput.ts`) actually recovers from: the mocked
        // `engineSetTrackOutput` is never reachable here (`resolveToasterPadBinding`
        // is always `null`), so the injected failure targets `applyRuntimeGraphDelta`
        // — the real, ordinary-routing seam — and falls through to the real
        // implementation on every other call, including the retry.
        const originalApplyRuntimeGraphDelta = audioEngineUseCases.applyRuntimeGraphDelta;
        let snareFailureInjected = false;
        engineDeltaSpy = vi.spyOn(audioEngineUseCases, 'applyRuntimeGraphDelta').mockImplementation((delta) => {
            const edge = isRecord(delta) && Array.isArray(delta.edges) ? delta.edges[0] : undefined;
            if (!snareFailureInjected && isRecord(edge) && edge.sourceId === 'track-snare') {
                snareFailureInjected = true;
                throw new Error('injected Snare route runtime failure');
            }
            return originalApplyRuntimeGraphDelta(delta);
        });
        await sendChatMessage(MF01_PROMPT);
        const confirmation = getPendingActionConfirmation(
            chatStore.value?.messages.find((message) => message.pendingActionConfirmationId)
                ?.pendingActionConfirmationId ?? ''
        );

        const result = await confirmPendingChatActions({ confirmationId: confirmation?.id ?? '' });

        expect(result).toEqual({ status: 'executed' });
        expect(['track-kick', 'track-snare', 'track-hats', 'track-room'].map((id) => getTrack(id).outputId)).toEqual([
            'bus-drums',
            'bus-drums',
            'bus-drums',
            'bus-drums',
        ]);
        const snareEngineCalls = getSetTrackOutputEngineCalls(engineDeltaSpy).filter(
            (call) => call.sourceId === 'track-snare' && call.targetId === 'bus-drums'
        );
        expect(snareEngineCalls).toHaveLength(2);
        expect(isRecord(snareEngineCalls[1]?.result) && snareEngineCalls[1].result.acceptance).toBe('accepted');
        expect(getPendingActionConfirmation(confirmation?.id ?? '')?.executedActions).toHaveLength(4);
        expect(undoStore.value?.past).toHaveLength(4);
        const terminalMessage = chatStore.value?.messages.find(
            (message) => message.pendingActionConfirmationId === confirmation?.id
        );
        expect(terminalMessage?.content).toContain('Outcome: committed');
    });

    it('preserves a collaborator route and keeps the whole MF-01 group retryable on undo conflict', async () => {
        setMf01Project();
        runtimeMocks.generateWebLlmCompletion.mockImplementation(
            createTurnTrackedWebLlmResponder(() =>
                withWorkflowCapabilitySelection(
                    'drum-routing',
                    asCommandBatchProposal(mf01ProviderPlan, ['track-parallel'])
                )
            )
        );
        await sendChatMessage(MF01_PROMPT);
        const confirmation = getPendingActionConfirmation(
            chatStore.value?.messages.find((message) => message.pendingActionConfirmationId)
                ?.pendingActionConfirmationId ?? ''
        );
        await confirmPendingChatActions({ confirmationId: confirmation?.id ?? '' });
        trackStore.set({
            ...trackStore.value!,
            tracks: trackStore.value!.tracks.map((track) =>
                track.id === 'track-snare' ? { ...track, outputId: 'collaborator-bus' } : track
            ),
        });
        runtimeMocks.setTrackOutput.mockClear();

        await undo();

        expect(getTrack('track-snare').outputId).toBe('collaborator-bus');
        expect(['track-kick', 'track-hats', 'track-room'].map((id) => getTrack(id).outputId)).toEqual([
            'bus-drums',
            'bus-drums',
            'bus-drums',
        ]);
        expect(runtimeMocks.setTrackOutput).not.toHaveBeenCalled();
        expect(undoStore.value?.past).toHaveLength(4);
        expect(undoStore.value?.future).toEqual([]);
    });

    it('rejects provider enlargement that would route the protected Parallel Compression track', async () => {
        runtimeMocks.generateWebLlmCompletion.mockImplementation(
            createTurnTrackedWebLlmResponder(() =>
                asCommandBatchProposal(
                    [
                        ...providerPlan.map((call) => ({ name: call.name, arguments: call.arguments })),
                        {
                            name: 'setTrackOutput',
                            arguments: { trackId: 'track-parallel', outputId: '$drum-bus' },
                        },
                    ],
                    ['track-parallel']
                )
            )
        );
        const before = structuredClone(trackStore.value?.tracks);

        await sendChatMessage(PROMPT);

        expect(chatStore.value?.messages.every((message) => !message.pendingActionConfirmationId)).toBe(true);
        expect(trackStore.value?.tracks).toEqual(before);
        expect(runtimeMocks.setTrackOutput).not.toHaveBeenCalled();
        expect(undoStore.value?.past).toEqual([]);
    });

    it('rejects a post-proposal batch replacement that targets the protected track', async () => {
        await sendChatMessage(PROMPT);
        const confirmation = getPendingActionConfirmation(
            chatStore.value?.messages.find((message) => message.pendingActionConfirmationId)
                ?.pendingActionConfirmationId ?? ''
        );
        const busAction = confirmation?.actions[0];
        if (!confirmation || busAction?.type !== 'createBus' || !busAction.payload.busId) {
            throw new Error('Expected the proposed Drum Bus batch');
        }
        const revision = captureProjectRevision();
        const replacedActions = confirmation.actions.map((action) => {
            if (action.type !== 'setTrackOutput' || action.payload.trackId !== 'track-kick') {
                return action;
            }
            return { ...action, payload: { ...action.payload, trackId: 'track-parallel' } };
        });
        replacePendingActionConfirmationForTest({ ...confirmation, actions: replacedActions });
        expect(captureProjectRevision()).toBe(revision);

        const result = await confirmPendingChatActions({ confirmationId: confirmation.id });

        expect(result).toEqual({
            status: 'failed',
            reason: 'The executable action batch targets protected IDs: track-parallel.',
        });
        expect(trackStore.value?.tracks.some((track) => track.id === busAction.payload.busId)).toBe(false);
        expect(
            ['track-kick', 'track-snare', 'track-hats', 'track-parallel'].map((id) => getTrack(id).outputId)
        ).toEqual(['master', 'master', 'master', 'master']);
        expect(runtimeMocks.setTrackOutput).not.toHaveBeenCalled();
        expect(getPendingActionConfirmation(confirmation.id)?.executedActions).toEqual([]);
        expect(undoStore.value?.past).toEqual([]);
        const terminalMessage = chatStore.value?.messages.find(
            (message) => message.pendingActionConfirmationId === confirmation.id
        );
        expect(terminalMessage?.content).not.toContain('Affected IDs:');
        expect(terminalMessage?.content).not.toContain('Protected unchanged:');
    });

    it('aborts the whole batch before runtime, receipt, or undo publication when a later route conflicts', async () => {
        await sendChatMessage(PROMPT);
        const confirmation = getPendingActionConfirmation(
            chatStore.value?.messages.find((message) => message.pendingActionConfirmationId)
                ?.pendingActionConfirmationId ?? ''
        );
        const busAction = confirmation?.actions[0];
        if (!confirmation || busAction?.type !== 'createBus' || !busAction.payload.busId) {
            throw new Error('Expected the proposed Drum Bus batch');
        }
        const conflictingActions = confirmation.actions.map((action) => {
            if (action.type !== 'setTrackOutput' || action.payload.trackId !== 'track-hats') {
                return action;
            }
            return { ...action, payload: { ...action.payload, expectedOutputId: 'other-output' } };
        });
        clearPendingActionConfirmations();
        proposePendingActionConfirmation({
            id: confirmation.id,
            prompt: confirmation.prompt,
            assistantMessageId: confirmation.assistantMessageId,
            actions: conflictingActions,
            actionLabels: confirmation.actionLabels,
            affectedIds: confirmation.affectedIds,
            protectedUnchanged: confirmation.protectedUnchanged,
            risk: confirmation.risk ?? undefined,
            executionMode: confirmation.executionMode,
            projectRevision: confirmation.projectRevision,
        });

        const result = await confirmPendingChatActions({ confirmationId: confirmation.id });

        expect(result.status).toBe('failed');
        expect(trackStore.value?.tracks.some((track) => track.id === busAction.payload.busId)).toBe(false);
        expect(['track-kick', 'track-snare', 'track-hats'].map((id) => getTrack(id).outputId)).toEqual([
            'master',
            'master',
            'master',
        ]);
        expect(runtimeMocks.setTrackOutput).not.toHaveBeenCalled();
        expect(getPendingActionConfirmation(confirmation.id)?.executedActions).toEqual([]);
        expect(undoStore.value?.past).toEqual([]);
    });
});
