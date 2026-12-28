import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import { trackStore, type Track } from '#/modules/Arrangement/stores';
import * as audioEngineUseCases from '#/modules/AudioEngine/useCases';
import { undoStore } from '#/modules/Command/stores';
import { redo, undo } from '#/modules/Command/useCases';
import { getCrdtDoc } from '#/modules/CrdtDocument/useCases';

import { generateWebLlmCompletion } from '../../repositories/webLlm/generateWebLlmCompletion';
import { chatStore } from '../../stores/chatStore';
import { getPendingActionConfirmation } from '../../stores/pendingActionConfirmationStore';
import { confirmPendingChatActions } from '../confirmPendingChatActions';

import {
    PROMPT,
    MF01_PROMPT,
    MF01_PARAPHRASE,
    settleFixtureProjectWrites,
    sendChatMessage,
    mf01ProviderPlan,
    createTrack,
    getTrack,
    ensureRealTrackStrips,
    type RuntimeGraphDeltaSpy,
    getSetTrackOutputEngineCalls,
    setMf01Project,
    getHostedRequestBody,
    isRecord,
    getHostedUserMessage,
    getProviderContext,
    asCommandBatchProposal,
    createTurnTrackedWebLlmResponder,
    createTurnTrackedHostedResponder,
    useMf01WebLlmFixture,
    useMf01HostedFixture,
    configureDrumBusPromptWorkflowRuntime,
    setupDrumBusPromptWorkflow,
    teardownDrumBusPromptWorkflow,
} from './drumBusPromptWorkflowFixture';
import { withWorkflowCapabilitySelection } from './workflowCapabilitySelectionFixture';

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

    it('grounds, confirms, commits, receipts, undoes, and redoes the exact protected routing request', async () => {
        const unchangedBefore = structuredClone([getTrack('track-parallel'), getTrack('track-room')]);

        await sendChatMessage(PROMPT);

        const providerRequest = vi.mocked(generateWebLlmCompletion).mock.calls[0]?.[1];
        expect(providerRequest).toContain(PROMPT);
        expect(providerRequest).toContain('track-kick');
        expect(providerRequest).toContain('track-snare');
        expect(providerRequest).toContain('track-hats');
        expect(providerRequest).toContain('Parallel Compression');

        const confirmation = getPendingActionConfirmation(
            chatStore.value?.messages.find((message) => message.pendingActionConfirmationId)
                ?.pendingActionConfirmationId ?? ''
        );
        expect(confirmation?.actions).toHaveLength(4);
        const busAction = confirmation?.actions[0];
        if (busAction?.type !== 'createBus' || !busAction.payload.busId) {
            throw new Error('Expected one app-owned Drum Bus identity');
        }
        const busId = busAction.payload.busId;
        expect(busId).toMatch(/^bus-ai-/u);
        expect(confirmation?.actions).toEqual([
            { type: 'createBus', payload: { name: 'Drum Bus', busId } },
            {
                type: 'setTrackOutput',
                payload: { trackId: 'track-kick', outputId: busId, expectedOutputId: 'master' },
            },
            {
                type: 'setTrackOutput',
                payload: { trackId: 'track-snare', outputId: busId, expectedOutputId: 'master' },
            },
            {
                type: 'setTrackOutput',
                payload: { trackId: 'track-hats', outputId: busId, expectedOutputId: 'master' },
            },
        ]);
        expect(confirmation).toMatchObject({
            risk: { level: 'authority-sensitive' },
            protectedUnchanged: [{ id: 'track-parallel', name: 'Parallel Compression' }],
        });
        const proposal = chatStore.value?.messages.find(
            (message) => message.pendingActionConfirmationId === confirmation?.id
        );
        expect(proposal?.content).toContain(`Create bus "Drum Bus" (${busId})`);
        expect(proposal?.content).toContain(`Route "Kick" (track-kick) from master to "Drum Bus" (${busId})`);
        expect(proposal?.content).toContain('Risk: authority-sensitive');
        expect(proposal?.content).toContain('Protected unchanged: "Parallel Compression" (track-parallel)');

        await expect(confirmPendingChatActions({ confirmationId: confirmation?.id ?? '' })).resolves.toEqual({
            status: 'executed',
        });

        const receipt = chatStore.value?.messages.find(
            (message) => message.pendingActionConfirmationId === confirmation?.id
        );
        expect(receipt?.content).toContain(`Route "Kick" (track-kick) from master to "Drum Bus" (${busId})`);
        expect(receipt?.content).toContain(`Route "Snare" (track-snare) from master to "Drum Bus" (${busId})`);
        expect(receipt?.content).toContain(`Route "Hats" (track-hats) from master to "Drum Bus" (${busId})`);
        expect(receipt?.content).toContain(`Affected IDs: ${busId}, track-kick`);
        expect(receipt?.content).toContain('Outcome: committed');
        expect(receipt?.content).toContain('Protected unchanged: "Parallel Compression" (track-parallel)');

        expect(getTrack('track-kick').outputId).toBe(busId);
        expect(getTrack('track-snare').outputId).toBe(busId);
        expect(getTrack('track-hats').outputId).toBe(busId);
        expect([getTrack('track-parallel'), getTrack('track-room')]).toEqual(unchangedBefore);
        expect(getPendingActionConfirmation(confirmation?.id ?? '')?.executedActions).toEqual([
            expect.objectContaining({ actionType: 'createBus', affectedIds: [busId], outcome: 'committed' }),
            expect.objectContaining({
                actionType: 'setTrackOutput',
                affectedIds: [busId, 'track-kick'],
                outcome: 'committed',
            }),
            expect.objectContaining({
                actionType: 'setTrackOutput',
                affectedIds: [busId, 'track-snare'],
                outcome: 'committed',
            }),
            expect.objectContaining({
                actionType: 'setTrackOutput',
                affectedIds: [busId, 'track-hats'],
                outcome: 'committed',
            }),
        ]);
        expect(undoStore.value?.past).toHaveLength(4);

        await undo();

        expect(trackStore.value?.tracks.some((track) => track.id === busId)).toBe(false);
        expect(['track-kick', 'track-snare', 'track-hats'].map((id) => getTrack(id).outputId)).toEqual([
            'master',
            'master',
            'master',
        ]);
        expect([getTrack('track-parallel'), getTrack('track-room')]).toEqual(unchangedBefore);

        await redo();

        expect(trackStore.value?.tracks.filter((track) => track.id === busId)).toHaveLength(1);
        expect(['track-kick', 'track-snare', 'track-hats'].map((id) => getTrack(id).outputId)).toEqual([
            busId,
            busId,
            busId,
        ]);
        expect([getTrack('track-parallel'), getTrack('track-room')]).toEqual(unchangedBefore);
    });

    it('grounds the hosted-provider fixture to the same actions and terminal receipt', async () => {
        runtimeMocks.backend.value = 'cloud';

        await sendChatMessage(PROMPT);

        const providerRequest = getHostedRequestBody();
        expect(providerRequest).toContain(PROMPT);
        expect(providerRequest).toContain('track-kick');
        expect(providerRequest).toContain('track-snare');
        expect(providerRequest).toContain('track-hats');
        expect(providerRequest).toContain('Parallel Compression');
        const confirmation = getPendingActionConfirmation(
            chatStore.value?.messages.find((message) => message.pendingActionConfirmationId)
                ?.pendingActionConfirmationId ?? ''
        );
        const busAction = confirmation?.actions[0];
        if (busAction?.type !== 'createBus' || !busAction.payload.busId) {
            throw new Error('Expected one app-owned hosted-provider Drum Bus identity');
        }
        const busId = busAction.payload.busId;
        expect(confirmation?.actions).toEqual([
            { type: 'createBus', payload: { name: 'Drum Bus', busId } },
            {
                type: 'setTrackOutput',
                payload: { trackId: 'track-kick', outputId: busId, expectedOutputId: 'master' },
            },
            {
                type: 'setTrackOutput',
                payload: { trackId: 'track-snare', outputId: busId, expectedOutputId: 'master' },
            },
            {
                type: 'setTrackOutput',
                payload: { trackId: 'track-hats', outputId: busId, expectedOutputId: 'master' },
            },
        ]);

        await expect(confirmPendingChatActions({ confirmationId: confirmation?.id ?? '' })).resolves.toEqual({
            status: 'executed',
        });

        const receipt = chatStore.value?.messages.find(
            (message) => message.pendingActionConfirmationId === confirmation?.id
        );
        expect(receipt?.content).toContain(`Route "Kick" (track-kick) from master to "Drum Bus" (${busId})`);
        expect(receipt?.content).toContain(`Affected IDs: ${busId}, track-kick`);
        expect(receipt?.content).toContain('Outcome: committed');
        expect(receipt?.content).toContain('Protected unchanged: "Parallel Compression" (track-parallel)');
        expect(['track-kick', 'track-snare', 'track-hats'].map((id) => getTrack(id).outputId)).toEqual([
            busId,
            busId,
            busId,
        ]);
    });

    it('routes a semantic paraphrase to the complete drum-routing capability', async () => {
        setMf01Project();
        useMf01WebLlmFixture();
        await sendChatMessage(MF01_PARAPHRASE);
        expect(chatStore.value?.messages.some((message) => message.pendingActionConfirmationId)).toBe(true);
    });

    it('grounds the complete dynamic drum scope into an existing Drum Bus for MF-01', async () => {
        setMf01Project();
        useMf01WebLlmFixture();
        const unchangedBefore = structuredClone([getTrack('track-parallel'), getTrack('track-bass')]);
        ensureRealTrackStrips(['track-kick', 'track-snare', 'track-hats', 'track-room', 'bus-drums']);
        engineDeltaSpy = vi.spyOn(audioEngineUseCases, 'applyRuntimeGraphDelta');

        await sendChatMessage(MF01_PROMPT);

        const confirmation = getPendingActionConfirmation(
            chatStore.value?.messages.find((message) => message.pendingActionConfirmationId)
                ?.pendingActionConfirmationId ?? ''
        );
        expect(confirmation?.actions).toEqual([
            {
                type: 'setTrackOutput',
                payload: { trackId: 'track-kick', outputId: 'bus-drums', expectedOutputId: 'master' },
            },
            {
                type: 'setTrackOutput',
                payload: { trackId: 'track-snare', outputId: 'bus-drums', expectedOutputId: 'master' },
            },
            {
                type: 'setTrackOutput',
                payload: { trackId: 'track-hats', outputId: 'bus-drums', expectedOutputId: 'master' },
            },
            {
                type: 'setTrackOutput',
                payload: { trackId: 'track-room', outputId: 'bus-drums', expectedOutputId: 'master' },
            },
        ]);
        expect(confirmation?.protectedUnchanged).toEqual([
            { id: 'track-parallel', name: 'Parallel Compression Return' },
        ]);
        expect(confirmation?.risk).toMatchObject({ level: 'authority-sensitive' });
        const proposal = chatStore.value?.messages.find(
            (message) => message.pendingActionConfirmationId === confirmation?.id
        );
        expect(proposal?.content).toContain('Route "Kick" (track-kick) from master to "Drum Bus" (bus-drums)');
        expect(proposal?.content).toContain('Route "Drum Room" (track-room) from master to "Drum Bus" (bus-drums)');
        expect(proposal?.content).toContain('Protected unchanged: "Parallel Compression Return" (track-parallel)');

        await expect(confirmPendingChatActions({ confirmationId: confirmation?.id ?? '' })).resolves.toEqual({
            status: 'executed',
        });

        expect(['track-kick', 'track-snare', 'track-hats', 'track-room'].map((id) => getTrack(id).outputId)).toEqual([
            'bus-drums',
            'bus-drums',
            'bus-drums',
            'bus-drums',
        ]);
        expect([getTrack('track-parallel'), getTrack('track-bass')]).toEqual(unchangedBefore);
        // Proves the routing reached the engine: `finalizeRuntimeEffect` only calls
        // the mocked `engineSetTrackOutput` for a toaster-pad-bound track (never
        // true here — `resolveToasterPadBinding` is always mocked to `null`), so
        // ordinary routing's real, observable engine seam is `applyRuntimeGraphDelta`.
        if (!engineDeltaSpy) {
            throw new Error('Expected the applyRuntimeGraphDelta spy');
        }
        const engineCalls = getSetTrackOutputEngineCalls(engineDeltaSpy);
        expect(engineCalls.map((call) => [call.sourceId, call.targetId])).toEqual([
            ['track-kick', 'bus-drums'],
            ['track-snare', 'bus-drums'],
            ['track-hats', 'bus-drums'],
            ['track-room', 'bus-drums'],
        ]);
        expect(engineCalls.every((call) => isRecord(call.result) && call.result.acceptance === 'accepted')).toBe(true);
        const receipt = chatStore.value?.messages.find(
            (message) => message.pendingActionConfirmationId === confirmation?.id
        );
        expect(receipt?.content).toContain('Route "Snare" (track-snare) from master to "Drum Bus" (bus-drums)');
        expect(receipt?.content).toContain('Route "Hats" (track-hats) from master to "Drum Bus" (bus-drums)');
        expect(receipt?.content).toContain('Affected IDs: bus-drums, track-kick');
        expect(receipt?.content).toContain('Affected IDs: bus-drums, track-snare');
        expect(receipt?.content).toContain('Affected IDs: bus-drums, track-hats');
        expect(receipt?.content).toContain('Affected IDs: bus-drums, track-room');
        expect(receipt?.content).toContain('Outcome: committed');
        expect(receipt?.content).toContain('Protected unchanged: "Parallel Compression Return" (track-parallel)');
        expect(getPendingActionConfirmation(confirmation?.id ?? '')?.executedActions).toHaveLength(4);
        expect(undoStore.value?.past).toHaveLength(4);

        await undo();
        expect(['track-kick', 'track-snare', 'track-hats', 'track-room'].map((id) => getTrack(id).outputId)).toEqual([
            'master',
            'master',
            'master',
            'master',
        ]);
        expect([getTrack('track-parallel'), getTrack('track-bass')]).toEqual(unchangedBefore);

        await redo();
        expect(['track-kick', 'track-snare', 'track-hats', 'track-room'].map((id) => getTrack(id).outputId)).toEqual([
            'bus-drums',
            'bus-drums',
            'bus-drums',
            'bus-drums',
        ]);
        expect([getTrack('track-parallel'), getTrack('track-bass')]).toEqual(unchangedBefore);
    });

    it('MF-02 Create a parallel-compression bus fed post-fader from the Drum Bus at -12 dB', async () => {
        const drums = createTrack('bus-drums', 'Drum Bus', 'bus');
        const kick = { ...createTrack('track-kick', 'Kick'), outputId: drums.id };
        const room = createTrack('track-room', 'Drum Room');
        trackStore.set({ tracks: [drums, kick, room], selectedTrackId: null, ghostClips: [] });
        settleFixtureProjectWrites();
        const projectBefore = structuredClone(getCrdtDoc('root'));
        runtimeMocks.generateWebLlmCompletion.mockImplementation(
            createTurnTrackedWebLlmResponder(() =>
                asCommandBatchProposal([
                    { name: 'createBus', arguments: { name: 'Parallel Compression', binding: 'parallel' } },
                    {
                        name: 'addDevice',
                        arguments: { trackId: '$parallel', deviceType: 'builtin-compressor' },
                    },
                    {
                        name: 'addSend',
                        arguments: { trackId: drums.id, busId: '$parallel', levelDb: -12, preFader: false },
                    },
                ])
            )
        );

        await sendChatMessage('Create a parallel-compression bus fed post-fader from the Drum Bus at -12 dB');

        const confirmationId = chatStore.value?.messages.at(-1)?.pendingActionConfirmationId ?? '';
        const confirmation = getPendingActionConfirmation(confirmationId);
        expect(confirmation?.risk).toMatchObject({ level: 'authority-sensitive' });
        expect(confirmation?.actions.map((action) => action.type)).toEqual(['createBus', 'addDevice', 'addSend']);
        expect(getCrdtDoc('root')).toEqual(projectBefore);
        expect(trackStore.value?.tracks).toEqual([drums, kick, room]);
        expect(undoStore.value?.past).toHaveLength(0);
        expect(runtimeMocks.setSend).not.toHaveBeenCalled();

        await expect(confirmPendingChatActions({ confirmationId })).resolves.toEqual({ status: 'executed' });

        const parallel = trackStore.value?.tracks.find((track) => track.name === 'Parallel Compression');
        if (!parallel) {
            throw new Error('Expected a committed Parallel Compression bus');
        }
        expect(parallel).toMatchObject({
            kind: 'bus',
            outputId: 'master',
            gain: 0.8,
            devices: [{ type: 'builtin-compressor' }],
            sends: [],
        });
        const send = { busId: parallel.id, level: 10 ** (-12 / 20), preFader: false };
        const expectedTracks = [{ ...drums, sends: [send] }, kick, room, parallel];
        expect(trackStore.value?.tracks).toEqual(expectedTracks);
        expect(getCrdtDoc<{ tracks: { tracks: Track[] } }>('root')?.tracks.tracks).toEqual(expectedTracks);
        expect(runtimeMocks.setSend.mock.calls).toEqual([[drums.id, parallel.id, send.level, false]]);
        expect(runtimeMocks.renderOffline).not.toHaveBeenCalled();
        expect(getPendingActionConfirmation(confirmationId)?.executedActions).toHaveLength(3);
    });

    it('MF-04 Lower the parallel-compression bus by 1.5 dB', async () => {
        const parallel = { ...createTrack('bus-parallel', 'Parallel Compression', 'bus'), gain: 0.6 };
        const drums = {
            ...createTrack('bus-drums', 'Drum Bus', 'bus'),
            sends: [{ busId: parallel.id, level: 10 ** (-12 / 20), preFader: false }],
        };
        const room = createTrack('track-room', 'Drum Room');
        trackStore.set({ tracks: [drums, parallel, room], selectedTrackId: null, ghostClips: [] });
        runtimeMocks.generateWebLlmCompletion.mockImplementation(
            createTurnTrackedWebLlmResponder(() =>
                asCommandBatchProposal([{ name: 'setTrackGain', arguments: { trackId: parallel.id, deltaDb: -1.5 } }])
            )
        );

        const receipt = await sendChatMessage('Lower the parallel-compression bus by 1.5 dB');

        const gain = parallel.gain * 10 ** (-1.5 / 20);
        expect(getTrack(parallel.id).gain).toBeCloseTo(gain, 12);
        const expectedTracks = [drums, { ...parallel, gain: getTrack(parallel.id).gain }, room];
        expect(trackStore.value?.tracks).toEqual(expectedTracks);
        expect(getCrdtDoc('root')).toMatchObject({ tracks: { tracks: expectedTracks } });
        expect(chatStore.value?.messages.some((message) => message.pendingActionConfirmationId)).toBe(false);
        expect(receipt).toMatchObject({
            outcome: 'committed',
            commandOutcomes: [{ operation: 'setTrackGain', affectedIds: [parallel.id], outcome: 'committed' }],
        });
        expect(runtimeMocks.setTrackGain.mock.calls).toEqual([[parallel.id, getTrack(parallel.id).gain]]);
        expect(runtimeMocks.setSend).not.toHaveBeenCalled();
        expect(runtimeMocks.renderOffline).not.toHaveBeenCalled();
        expect(undoStore.value?.past).toHaveLength(1);
    });
});
