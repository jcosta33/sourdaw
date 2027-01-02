import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { captureAgentProjectInspectionState } from '#/app/captureCommandBatchPreflightState';
import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import { countPendingAutomergeStorageWrites } from '#/infra/store/storage/createAutomergeStorage';
import { trackStore } from '#/modules/Arrangement/stores';
import { undoStore } from '#/modules/Command/stores';
import { parseVersionedCommandBatchEnvelope, redo, undo } from '#/modules/Command/useCases';
import { agentProjectInspectionPort, captureProjectRevision, getCrdtDoc } from '#/modules/CrdtDocument/useCases';
import { sidechainStore } from '#/modules/Routing/stores';

import { generateWebLlmCompletion } from '../../repositories/webLlm/generateWebLlmCompletion';
import { chatStore } from '../../stores/chatStore';
import { getPendingActionConfirmation } from '../../stores/pendingActionConfirmationStore';
import { confirmationAdmission } from '../agentRequestOrchestration/resolveConfirmationAdmission';
import { confirmPendingChatActions } from '../confirmPendingChatActions';

import { AMBIGUOUS_SAME_OBJECT_DIVERGENCE_REASON } from './aiWorkflowCommandPreflightFixture';
import {
    MF06_PROMPT,
    EX06_ROUTING_CONTROL_PROMPT,
    flushFixtureStorageOwner,
    settleFixtureProjectWrites,
    holdAnimationFramesUntilTestFinishes,
    sendChatMessage,
    createTrack,
    getTrack,
    getHostedRequestBody,
    isRecord,
    getHostedUserMessage,
    getProviderContext,
    setMf06Project,
    renameMf06FirstBassCompressorInTrackStore,
    useMf06WebLlmFixture,
    useMf06HostedFixture,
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
 * The global `AudioContext` stub omits `createStereoPanner` (and `currentTime`).
 * These tests construct a real `TrackNode` through `ensureTrackStrip` → the engine
 * singleton, which binds to whatever `AudioContext` is global the moment the
 * AudioEngine use-case import first resolves. `vi.hoisted` runs before it, so
 * augmenting the global here is the only place this file can still reach: build on
 * the existing stub's object rather than replace it, so every other stubbed method
 * keeps its already-correct behaviour.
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

vi.mock('../../models/ModelInfo', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../models/ModelInfo')>();
    return {
        ...actual,
        DEFAULT_WEBLLM_MODEL_ID: 'Qwen3-8B-q4f16_1-MLC',
        WEBLLM_PLANNING_MODEL_IDS: new Set(['Qwen3-8B-q4f16_1-MLC', 'Llama-3.1-70B-Instruct-q3f16_1-MLC']),
    };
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
    // `ensureTrackStrip` and `applyRuntimeGraphDelta` stay real: the
    // routing-reached-the-engine tests exercise the actual non-pad-bound seam
    // (`finalizeRuntimeEffect`), which calls `applyRuntimeGraphDelta` against
    // strips `ensureTrackStrip` registers.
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
    afterEach(async () => {
        await teardownDrumBusPromptWorkflow();
    });

    it('grounds the exact complete per-device MF-06 sidechain plan before confirmation', async () => {
        setMf06Project();
        useMf06WebLlmFixture();

        await sendChatMessage(MF06_PROMPT);

        const confirmation = getPendingActionConfirmation(
            chatStore.value?.messages.find((message) => message.pendingActionConfirmationId)
                ?.pendingActionConfirmationId ?? ''
        );
        expect(confirmation?.actions).toEqual([
            {
                type: 'addSidechainRoute',
                payload: {
                    sourceTrackId: 'track-kick',
                    targetTrackId: 'track-bass-synth',
                    targetDeviceId: 'device-bass-comp-a',
                },
            },
            {
                type: 'addSidechainRoute',
                payload: {
                    sourceTrackId: 'track-kick',
                    targetTrackId: 'track-bass-synth',
                    targetDeviceId: 'device-bass-comp-b',
                },
            },
            {
                type: 'addSidechainRoute',
                payload: {
                    sourceTrackId: 'track-kick',
                    targetTrackId: 'track-bass-di',
                    targetDeviceId: 'device-bass-di-comp',
                },
            },
        ]);
        expect(confirmation?.affectedIds).not.toContain('device-guitar-comp');
        expect(confirmation?.affectedIds).not.toContain('device-bass-eq');
        expect(confirmation?.affectedIds).toEqual([
            'track-bass-synth',
            'track-kick',
            'device-bass-comp-a',
            'device-bass-comp-b',
            'track-bass-di',
            'device-bass-di-comp',
        ]);
        expect(confirmation?.protectedUnchanged).toEqual([
            { id: 'device-bass-eq', name: 'Bass Synth Bass EQ' },
            { id: 'track-guitar', name: 'Guitar' },
        ]);
        const proposal = chatStore.value?.messages.find(
            (message) => message.pendingActionConfirmationId === confirmation?.id
        );
        expect(proposal?.content).toContain('"Kick" → "Bass Synth" device "Bass Compressor A"');
        expect(proposal?.content).toContain('Risk: authority-sensitive');

        await expect(confirmPendingChatActions({ confirmationId: confirmation?.id ?? '' })).resolves.toEqual({
            status: 'executed',
        });
        expect(sidechainStore.value?.routes).toEqual([
            expect.objectContaining({
                sourceTrackId: 'track-kick',
                targetTrackId: 'track-bass-synth',
                targetDeviceId: 'device-bass-comp-a',
                targetParameterId: 'threshold',
                gain: 1,
            }),
            expect.objectContaining({
                sourceTrackId: 'track-kick',
                targetTrackId: 'track-bass-synth',
                targetDeviceId: 'device-bass-comp-b',
                targetParameterId: 'threshold',
                gain: 1,
            }),
            expect.objectContaining({
                sourceTrackId: 'track-kick',
                targetTrackId: 'track-bass-di',
                targetDeviceId: 'device-bass-di-comp',
                targetParameterId: 'threshold',
                gain: 1,
            }),
        ]);
        const routeIds = sidechainStore.value?.routes.map((route) => route.id) ?? [];
        expect(routeIds).toHaveLength(3);
        expect(runtimeMocks.wireSidechainRoute.mock.calls).toEqual([
            ['track-kick', 'track-bass-synth', 'device-bass-comp-a', 'pre-fader'],
            ['track-kick', 'track-bass-synth', 'device-bass-comp-b', 'pre-fader'],
            ['track-kick', 'track-bass-di', 'device-bass-di-comp', 'pre-fader'],
        ]);
        const receipt = chatStore.value?.messages.find(
            (message) => message.pendingActionConfirmationId === confirmation?.id
        );
        expect(receipt?.content).toContain('Outcome: committed');
        expect(receipt?.content).not.toContain('Affected IDs:');
        const executedActions = getPendingActionConfirmation(confirmation?.id ?? '')?.executedActions;
        expect(executedActions?.[0]?.affectedIds).toEqual(
            expect.arrayContaining(['track-bass-synth', 'track-kick', 'device-bass-comp-a'])
        );
        for (const [index, routeId] of routeIds.entries()) {
            expect(executedActions?.[index]?.affectedIds).toContain(routeId);
        }
        expect(undoStore.value?.past).toHaveLength(3);

        await undo();
        expect(sidechainStore.value?.routes).toEqual([]);
        expect(undoStore.value?.future).toHaveLength(3);

        await redo();
        expect(sidechainStore.value?.routes).toHaveLength(3);
        expect(undoStore.value?.past).toHaveLength(3);
    });

    it('invalidates a post-admission sidechain target-device identity drift through the fingerprint guard', async () => {
        setMf06Project();
        useMf06WebLlmFixture();
        settleFixtureProjectWrites();
        // Admission explicitly drains pending project writes before its revision
        // check, even when animation frames are held. Inject the collaborator's
        // projection-only rename after real admission returns ready, then hold
        // its deferred frame through the fingerprint check. The document stays
        // unchanged, so the detail below proves the fingerprint guard detected
        // the stale target. onTestFinished restores the frame functions.
        holdAnimationFramesUntilTestFinishes();
        const projectBeforePlanning = structuredClone(getCrdtDoc<Record<string, unknown>>('root'));
        const tracksBeforePlanning = structuredClone(trackStore.value);
        const routesBeforePlanning = structuredClone(sidechainStore.value);
        const undoBeforePlanning = structuredClone(undoStore.value);
        const runtimeCallsBeforePlanning = runtimeMocks.wireSidechainRoute.mock.calls.length;

        await sendChatMessage(MF06_PROMPT);
        const confirmation = getPendingActionConfirmation(
            chatStore.value?.messages.find((message) => message.pendingActionConfirmationId)
                ?.pendingActionConfirmationId ?? ''
        );
        const approvedRevision = captureProjectRevision();
        expect(confirmation?.approvalSnapshot.agentApproval?.targetFingerprints['device-bass-comp-a']).toBeDefined();
        expect(getCrdtDoc<Record<string, unknown>>('root')).toEqual(projectBeforePlanning);
        expect(trackStore.value).toEqual(tracksBeforePlanning);
        expect(sidechainStore.value).toEqual(routesBeforePlanning);
        expect(undoStore.value).toEqual(undoBeforePlanning);
        expect(runtimeMocks.wireSidechainRoute.mock.calls).toHaveLength(runtimeCallsBeforePlanning);

        let collaboratorState = structuredClone(trackStore.value);
        let injectedAfterAdmission = false;
        const resolveAdmission = confirmationAdmission.resolveConfirmationAdmission;
        const admissionSpy = vi
            .spyOn(confirmationAdmission, 'resolveConfirmationAdmission')
            .mockImplementation(async (input) => {
                const admission = await resolveAdmission(input);
                if (input.confirmationId !== confirmation?.id || admission.status !== 'ready') {
                    return admission;
                }
                renameMf06FirstBassCompressorInTrackStore();
                collaboratorState = structuredClone(trackStore.value);
                injectedAfterAdmission = true;
                expect(captureProjectRevision()).toBe(approvedRevision);
                expect(getCrdtDoc<Record<string, unknown>>('root')).toEqual(projectBeforePlanning);
                return admission;
            });
        onTestFinished(() => admissionSpy.mockRestore());
        expect(captureProjectRevision()).toBe(approvedRevision);

        const result = await confirmPendingChatActions({ confirmationId: confirmation?.id ?? '' });

        expect(injectedAfterAdmission).toBe(true);
        expect(result).toMatchObject({
            status: 'invalidated',
            detail: 'The approved target fingerprints no longer match.',
        });
        expect(getCrdtDoc<Record<string, unknown>>('root')).toEqual(projectBeforePlanning);
        expect(trackStore.value).toEqual(collaboratorState);
        expect(sidechainStore.value).toEqual(routesBeforePlanning);
        expect(runtimeMocks.wireSidechainRoute.mock.calls).toHaveLength(runtimeCallsBeforePlanning);
        expect(undoStore.value).toEqual(undoBeforePlanning);
        expect(getPendingActionConfirmation(confirmation?.id ?? '')).toMatchObject({
            status: 'invalidated',
            executedActions: [],
        });
        expect(
            chatStore.value?.messages.find((message) => message.pendingActionConfirmationId === confirmation?.id)
                ?.content
        ).toBe(
            'This proposal was not executed because the project changed after it was created. Review the current project and submit the command again.'
        );
    });

    it('invalidates a queued real device identity edit at the settled revision gate', async () => {
        setMf06Project();
        useMf06WebLlmFixture();
        settleFixtureProjectWrites();
        holdAnimationFramesUntilTestFinishes();
        await sendChatMessage(MF06_PROMPT);
        const confirmation = getPendingActionConfirmation(
            chatStore.value?.messages.find((message) => message.pendingActionConfirmationId)
                ?.pendingActionConfirmationId ?? ''
        );
        const approvedRevision = captureProjectRevision();
        const rootBeforeEdit = structuredClone(getCrdtDoc<Record<string, unknown>>('root'));
        const routesBeforeEdit = structuredClone(sidechainStore.value);
        const undoBeforeEdit = structuredClone(undoStore.value);
        const runtimeCallsBeforeEdit = runtimeMocks.wireSidechainRoute.mock.calls.length;
        const pendingBeforeEdit = countPendingAutomergeStorageWrites();

        renameMf06FirstBassCompressorInTrackStore();
        const collaboratorState = structuredClone(trackStore.value);
        expect(countPendingAutomergeStorageWrites()).toBe(pendingBeforeEdit + 1);
        expect(captureProjectRevision()).toBe(approvedRevision);
        expect(getCrdtDoc<Record<string, unknown>>('root')).toEqual(rootBeforeEdit);

        const result = await confirmPendingChatActions({ confirmationId: confirmation?.id ?? '' });

        expect(result).toEqual({
            status: 'invalidated',
            reason: AMBIGUOUS_SAME_OBJECT_DIVERGENCE_REASON,
            divergence: expect.objectContaining({ kind: 'ambiguous-same-object', mayReapply: false }),
        });
        expect(captureProjectRevision()).not.toBe(approvedRevision);
        expect(JSON.stringify(getCrdtDoc('root'))).toContain('device-bass-comp-a-collaborator');
        expect(trackStore.value).toEqual(collaboratorState);
        expect(sidechainStore.value).toEqual(routesBeforeEdit);
        expect(runtimeMocks.wireSidechainRoute.mock.calls).toHaveLength(runtimeCallsBeforeEdit);
        expect(undoStore.value).toEqual(undoBeforeEdit);
        expect(getPendingActionConfirmation(confirmation?.id ?? '')).toMatchObject({
            status: 'invalidated',
            executedActions: [],
        });
        expect(
            chatStore.value?.messages.find((message) => message.pendingActionConfirmationId === confirmation?.id)
                ?.content
        ).toContain(AMBIGUOUS_SAME_OBJECT_DIVERGENCE_REASON);
    });

    it('executes, receipts, undoes, and redoes a separate literal sidechain-routing control without replacing either sound', async () => {
        setMf06Project();
        const originalTracks = structuredClone(trackStore.value?.tracks);
        useMf06WebLlmFixture();

        await sendChatMessage(EX06_ROUTING_CONTROL_PROMPT);

        const providerRequest = vi.mocked(generateWebLlmCompletion).mock.calls[0]?.[1];
        expect(providerRequest).toContain(EX06_ROUTING_CONTROL_PROMPT);
        if (typeof providerRequest !== 'string') {
            throw new TypeError('Expected one EX-06 provider request message');
        }
        expect(isRecord(getProviderContext(providerRequest).sidechainRoutingCapability)).toBe(true);
        const confirmation = getPendingActionConfirmation(
            chatStore.value?.messages.find((message) => message.pendingActionConfirmationId)
                ?.pendingActionConfirmationId ?? ''
        );
        expect(
            confirmation?.actions.flatMap((action) => {
                if (action.type !== 'addSidechainRoute') {
                    return [];
                }
                return [[action.payload.sourceTrackId, action.payload.targetTrackId, action.payload.targetDeviceId]];
            })
        ).toEqual([
            ['track-kick', 'track-bass-synth', 'device-bass-comp-a'],
            ['track-kick', 'track-bass-synth', 'device-bass-comp-b'],
            ['track-kick', 'track-bass-di', 'device-bass-di-comp'],
        ]);
        expect(confirmation).toMatchObject({
            risk: { level: 'authority-sensitive' },
            protectedUnchanged: [
                { id: 'device-bass-eq', name: 'Bass Synth Bass EQ' },
                { id: 'track-guitar', name: 'Guitar' },
            ],
        });
        expect(trackStore.value?.tracks).toEqual(originalTracks);

        await expect(confirmPendingChatActions({ confirmationId: confirmation?.id ?? '' })).resolves.toEqual({
            status: 'executed',
        });

        expect(trackStore.value?.tracks).toEqual(originalTracks);
        expect(sidechainStore.value?.routes).toEqual([
            expect.objectContaining({
                sourceTrackId: 'track-kick',
                targetTrackId: 'track-bass-synth',
                targetDeviceId: 'device-bass-comp-a',
                targetParameterId: 'threshold',
                gain: 1,
            }),
            expect.objectContaining({
                sourceTrackId: 'track-kick',
                targetTrackId: 'track-bass-synth',
                targetDeviceId: 'device-bass-comp-b',
                targetParameterId: 'threshold',
                gain: 1,
            }),
            expect.objectContaining({
                sourceTrackId: 'track-kick',
                targetTrackId: 'track-bass-di',
                targetDeviceId: 'device-bass-di-comp',
                targetParameterId: 'threshold',
                gain: 1,
            }),
        ]);
        expect(runtimeMocks.wireSidechainRoute.mock.calls).toEqual([
            ['track-kick', 'track-bass-synth', 'device-bass-comp-a', 'pre-fader'],
            ['track-kick', 'track-bass-synth', 'device-bass-comp-b', 'pre-fader'],
            ['track-kick', 'track-bass-di', 'device-bass-di-comp', 'pre-fader'],
        ]);
        const receipt = chatStore.value?.messages.find(
            (message) => message.pendingActionConfirmationId === confirmation?.id
        );
        expect(receipt?.content).toContain('Outcome: committed');
        expect(receipt?.content).not.toContain('Affected IDs:');
        const routeIds = sidechainStore.value?.routes.map((route) => route.id) ?? [];
        const executedActions = getPendingActionConfirmation(confirmation?.id ?? '')?.executedActions;
        expect(routeIds).toHaveLength(3);
        expect(executedActions?.[0]?.affectedIds).toEqual(
            expect.arrayContaining(['track-bass-synth', 'track-kick', 'device-bass-comp-a'])
        );
        for (const [index, routeId] of routeIds.entries()) {
            expect(executedActions?.[index]?.affectedIds).toContain(routeId);
        }

        await undo();
        expect(sidechainStore.value?.routes).toEqual([]);
        expect(trackStore.value?.tracks).toEqual(originalTracks);
        expect(undoStore.value?.future).toHaveLength(3);

        await redo();
        expect(sidechainStore.value?.routes).toHaveLength(3);
        expect(trackStore.value?.tracks).toEqual(originalTracks);
        expect(undoStore.value?.past).toHaveLength(3);
    });

    it('normalizes the separate literal sidechain control to the WebLLM action order', async () => {
        setMf06Project();
        runtimeMocks.backend.value = 'cloud';
        useMf06HostedFixture({ reverse: true });

        await sendChatMessage(EX06_ROUTING_CONTROL_PROMPT);

        const userMessage = getHostedUserMessage(getHostedRequestBody());
        expect(userMessage).toContain(EX06_ROUTING_CONTROL_PROMPT);
        expect(isRecord(getProviderContext(userMessage).sidechainRoutingCapability)).toBe(true);
        const confirmation = getPendingActionConfirmation(
            chatStore.value?.messages.find((message) => message.pendingActionConfirmationId)
                ?.pendingActionConfirmationId ?? ''
        );
        expect(confirmation?.actions).toEqual([
            {
                type: 'addSidechainRoute',
                payload: {
                    sourceTrackId: 'track-kick',
                    targetTrackId: 'track-bass-synth',
                    targetDeviceId: 'device-bass-comp-a',
                },
            },
            {
                type: 'addSidechainRoute',
                payload: {
                    sourceTrackId: 'track-kick',
                    targetTrackId: 'track-bass-synth',
                    targetDeviceId: 'device-bass-comp-b',
                },
            },
            {
                type: 'addSidechainRoute',
                payload: {
                    sourceTrackId: 'track-kick',
                    targetTrackId: 'track-bass-di',
                    targetDeviceId: 'device-bass-di-comp',
                },
            },
        ]);
    });

    it.each(['omission', 'enlargement'] as const)(
        'rejects EX-06 provider %s without replacing sounds or leaving state residue',
        async (scenario) => {
            setMf06Project();
            const originalTracks = structuredClone(trackStore.value?.tracks);
            useMf06WebLlmFixture((plan) => {
                if (scenario === 'omission') {
                    plan.pop();
                    return;
                }
                plan.push({
                    name: 'addSidechainRoute',
                    arguments: {
                        sourceTrackId: 'track-kick',
                        targetTrackId: 'track-guitar',
                        targetDeviceId: 'device-guitar-comp',
                    },
                });
            });

            await sendChatMessage(EX06_ROUTING_CONTROL_PROMPT);

            expect(chatStore.value?.messages.every((message) => !message.pendingActionConfirmationId)).toBe(true);
            expect(trackStore.value?.tracks).toEqual(originalTracks);
            expect(sidechainStore.value?.routes).toEqual([]);
            expect(runtimeMocks.wireSidechainRoute).not.toHaveBeenCalled();
            expect(undoStore.value?.past).toEqual([]);
        }
    );

    /**
     * `commandProjectDivergencePort` is wired to `inspectAgentProjectDivergence`,
     * and `beforeEach` wires `agentProjectInspectionPort` to `failProjectInspection`.
     * Any settled post-proposal change (including this collaborator route) therefore
     * returns `ambiguous-same-object` (`AMBIGUOUS_SAME_OBJECT_DIVERGENCE_REASON`)
     * without revalidating individual commands or naming only changed targets.
     */
    it('refuses EX-06 routing atomically when the project changes after the proposal, leaving no receipt or runtime prefix', async () => {
        setMf06Project();
        const originalTracks = structuredClone(trackStore.value?.tracks);
        useMf06WebLlmFixture();
        await sendChatMessage(EX06_ROUTING_CONTROL_PROMPT);
        const confirmation = getPendingActionConfirmation(
            chatStore.value?.messages.find((message) => message.pendingActionConfirmationId)
                ?.pendingActionConfirmationId ?? ''
        );
        const collaboratorRoute = {
            id: 'route-collaborator',
            sourceTrackId: 'track-kick',
            targetTrackId: 'track-bass-synth',
            targetDeviceId: 'device-bass-comp-b',
            targetParameterId: 'threshold',
            gain: 0.5,
            tap: 'pre-fader' as const,
        };
        sidechainStore.set({ routes: [collaboratorRoute] });
        settleFixtureProjectWrites();

        const result = await confirmPendingChatActions({ confirmationId: confirmation?.id ?? '' });

        expect(result).toEqual({
            status: 'invalidated',
            reason: AMBIGUOUS_SAME_OBJECT_DIVERGENCE_REASON,
            divergence: expect.objectContaining({ kind: 'ambiguous-same-object', mayReapply: false }),
        });
        expect(trackStore.value?.tracks).toEqual(originalTracks);
        expect(sidechainStore.value?.routes).toEqual([collaboratorRoute]);
        expect(runtimeMocks.wireSidechainRoute).not.toHaveBeenCalled();
        expect(undoStore.value?.past).toEqual([]);
        expect(getPendingActionConfirmation(confirmation?.id ?? '')?.executedActions).toEqual([]);
        const terminalMessage = chatStore.value?.messages.find(
            (message) => message.pendingActionConfirmationId === confirmation?.id
        );
        expect(terminalMessage?.content).toContain(AMBIGUOUS_SAME_OBJECT_DIVERGENCE_REASON);
    });

    /**
     * `handleAddSidechainRoute`'s `canReapplyAfterDivergence` (`hasCompleteSnapshot`)
     * preserves conservative refusal for incomplete or invalid snapshots: blank `routeId`,
     * empty `targetDeviceId`, non-finite `gain`. `routeId` is not absent from the compiled
     * proposal envelope: `migrateLegacyAppActionToVersionedCommandEnvelope` runs
     * `materializeCommandHandlerArguments` -> `resolveRoute`, so `commandBatch.serialized`
     * carries a materialized `routeId`, `targetDeviceId`, `targetParameterId`, and `gain`
     * even though raw `confirmation.actions` still omits `routeId`. With
     * `captureAgentProjectInspectionState` configured, renaming `track-bass-synth` therefore
     * classifies as `compatible-same-object` (`mayReapply: true`) and requests reapproval
     * instead of failing closed.
     */
    it('requests reapproval as compatible-same-object for MF-06 when project inspection is configured because proposal compilation materializes routeId', async () => {
        setMf06Project();
        agentProjectInspectionPort.setProvider(captureAgentProjectInspectionState);
        useMf06WebLlmFixture();
        await sendChatMessage(MF06_PROMPT);
        const confirmation = getPendingActionConfirmation(
            chatStore.value?.messages.find((message) => message.pendingActionConfirmationId)
                ?.pendingActionConfirmationId ?? ''
        );
        if (!confirmation) {
            throw new Error('Expected MF-06 confirmation');
        }
        const sidechainActions = confirmation.actions.filter((action) => action.type === 'addSidechainRoute');
        expect(sidechainActions.length).toBeGreaterThan(0);
        expect(sidechainActions.every((action) => action.payload.routeId === undefined)).toBe(true);
        const commandBatch = confirmation.approvalSnapshot.commandBatch;
        if (!commandBatch) {
            throw new Error('Expected compiled MF-06 command batch');
        }
        const parsedBatch = parseVersionedCommandBatchEnvelope(commandBatch.serialized, commandBatch.authority);
        if (parsedBatch.status !== 'valid') {
            throw new Error(`Expected valid MF-06 command batch envelope: ${parsedBatch.reason}`);
        }
        const compiledSidechainCommands = parsedBatch.envelope.commands.filter(
            (command) => command.operation === 'addSidechainRoute'
        );
        expect(compiledSidechainCommands).toHaveLength(sidechainActions.length);
        expect(
            compiledSidechainCommands.every(
                (command) =>
                    typeof command.arguments.routeId === 'string' && command.arguments.routeId.startsWith('sidechain-')
            )
        ).toBe(true);
        trackStore.set({
            tracks: (trackStore.value?.tracks ?? []).map((track) =>
                track.id === 'track-bass-synth' ? { ...track, name: 'Bass Synth Renamed' } : track
            ),
            selectedTrackId: null,
            ghostClips: [],
        });
        flushFixtureStorageOwner('tracks');
        const collaboratorTracks = structuredClone(trackStore.value?.tracks ?? []);

        const result = await confirmPendingChatActions({ confirmationId: confirmation.id });

        expect(result).toEqual({
            status: 'reapproval_required',
            divergence: {
                kind: 'compatible-same-object',
                mayReapply: true,
                repairCandidates: [],
                targetIds: ['track-bass-synth'],
            },
        });
        expect(trackStore.value?.tracks).toEqual(collaboratorTracks);
        expect(sidechainStore.value?.routes).toEqual([]);
        expect(runtimeMocks.wireSidechainRoute).not.toHaveBeenCalled();
        expect(undoStore.value?.past).toEqual([]);
    });

    it('normalizes a reversed hosted MF-06 plan to the app-owned WebLLM action order', async () => {
        setMf06Project();
        runtimeMocks.backend.value = 'cloud';
        useMf06HostedFixture({ reverse: true });

        await sendChatMessage(MF06_PROMPT);

        const confirmation = getPendingActionConfirmation(
            chatStore.value?.messages.find((message) => message.pendingActionConfirmationId)
                ?.pendingActionConfirmationId ?? ''
        );
        expect(
            isRecord(getProviderContext(getHostedUserMessage(getHostedRequestBody())).sidechainRoutingCapability)
        ).toBe(true);
        expect(
            confirmation?.actions.flatMap((action) =>
                action.type === 'addSidechainRoute' ? [action.payload.targetDeviceId] : []
            )
        ).toEqual(['device-bass-comp-a', 'device-bass-comp-b', 'device-bass-di-comp']);
    });

    it.each(['omission', 'duplicate', 'enlargement'] as const)(
        'rejects MF-06 provider %s without project, runtime, receipt, or history residue',
        async (scenario) => {
            setMf06Project();
            useMf06WebLlmFixture((plan) => {
                if (scenario === 'omission') {
                    plan.pop();
                } else if (scenario === 'duplicate') {
                    plan[2] = plan[0]!;
                } else {
                    plan.push({
                        name: 'addSidechainRoute',
                        arguments: {
                            sourceTrackId: 'track-kick',
                            targetTrackId: 'track-guitar',
                            targetDeviceId: 'device-guitar-comp',
                        },
                    });
                }
            });

            await sendChatMessage(MF06_PROMPT);

            expect(chatStore.value?.messages.every((message) => !message.pendingActionConfirmationId)).toBe(true);
            expect(sidechainStore.value?.routes).toEqual([]);
            expect(runtimeMocks.wireSidechainRoute).not.toHaveBeenCalled();
            expect(undoStore.value?.past).toEqual([]);
        }
    );

    it.each(['ambiguous-kick', 'ambiguous-bass'] as const)(
        'fails closed for an MF-06 %s role before confirmation',
        async (scenario) => {
            setMf06Project();
            let extra = createTrack('track-bass-room', 'Bass Room');
            if (scenario === 'ambiguous-kick') {
                extra = createTrack('track-kick-two', 'BD');
            }
            trackStore.set({ ...trackStore.value!, tracks: [...trackStore.value!.tracks, extra] });
            runtimeMocks.generateWebLlmCompletion.mockResolvedValue('[]');

            await sendChatMessage(MF06_PROMPT);

            expect(chatStore.value?.messages.every((message) => !message.pendingActionConfirmationId)).toBe(true);
            expect(sidechainStore.value?.routes).toEqual([]);
        }
    );

    it('excludes frozen and locked bass tracks and exposes them as protected', async () => {
        setMf06Project();
        const bassDi = getTrack('track-bass-di');
        const bassSynth = getTrack('track-bass-synth');
        const bassGuitar = createTrack('track-bass-guitar', 'Bass Guitar');
        bassGuitar.devices = [
            {
                id: 'device-bass-guitar-comp',
                name: 'Bass Guitar Compressor',
                type: 'builtin-sidechain-compressor',
                bypassed: false,
                parameterValues: {},
            },
        ];
        trackStore.set({
            ...trackStore.value!,
            tracks: [
                ...trackStore.value!.tracks.map((track) => {
                    if (track.id === bassDi.id) {
                        return { ...track, frozen: true };
                    }
                    if (track.id === bassSynth.id) {
                        return {
                            ...track,
                            clips: [
                                {
                                    id: 'clip-bass',
                                    trackId: track.id,
                                    name: 'Bass clip',
                                    startBeat: 0,
                                    endBeat: 4,
                                    type: 'audio' as const,
                                    fadeInBeats: 0,
                                    fadeOutBeats: 0,
                                    gain: 1,
                                    color: '#ffffff',
                                    locked: true,
                                    muted: false,
                                },
                            ],
                        };
                    }
                    return track;
                }),
                bassGuitar,
            ],
        });
        useMf06WebLlmFixture();

        await sendChatMessage(MF06_PROMPT);

        const confirmation = getPendingActionConfirmation(
            chatStore.value?.messages.find((message) => message.pendingActionConfirmationId)
                ?.pendingActionConfirmationId ?? ''
        );
        expect(confirmation?.actions).toEqual([
            {
                type: 'addSidechainRoute',
                payload: {
                    sourceTrackId: 'track-kick',
                    targetTrackId: 'track-bass-guitar',
                    targetDeviceId: 'device-bass-guitar-comp',
                },
            },
        ]);
        expect(confirmation?.protectedUnchanged).toEqual(
            expect.arrayContaining([
                { id: 'track-bass-synth', name: 'Bass Synth' },
                { id: 'track-bass-di', name: 'Bass DI' },
            ])
        );
    });

    it('excludes an already-satisfied exact device route while planning every remaining target', async () => {
        setMf06Project();
        sidechainStore.set({
            routes: [
                {
                    id: 'route-existing',
                    sourceTrackId: 'track-kick',
                    targetTrackId: 'track-bass-synth',
                    targetDeviceId: 'device-bass-comp-a',
                    targetParameterId: 'threshold',
                    gain: 1,
                    tap: 'pre-fader',
                },
            ],
        });
        useMf06WebLlmFixture();

        await sendChatMessage(MF06_PROMPT);

        const confirmation = getPendingActionConfirmation(
            chatStore.value?.messages.find((message) => message.pendingActionConfirmationId)
                ?.pendingActionConfirmationId ?? ''
        );
        expect(
            confirmation?.actions.flatMap((action) =>
                action.type === 'addSidechainRoute' ? [action.payload.targetDeviceId] : []
            )
        ).toEqual(['device-bass-comp-b', 'device-bass-di-comp']);
        expect(confirmation?.protectedUnchanged).toContainEqual({
            id: 'device-bass-comp-a',
            name: 'Bass Synth Bass Compressor A',
        });
    });

    /** Same fail-closed inspection-failure divergence behavior as the routing case, over the sidechain batch. */
    it('refuses the whole MF-06 batch before runtime when the project changes after the proposal', async () => {
        setMf06Project();
        useMf06WebLlmFixture();
        await sendChatMessage(MF06_PROMPT);
        const confirmation = getPendingActionConfirmation(
            chatStore.value?.messages.find((message) => message.pendingActionConfirmationId)
                ?.pendingActionConfirmationId ?? ''
        );
        const collaboratorRoute = {
            id: 'route-collaborator',
            sourceTrackId: 'track-kick',
            targetTrackId: 'track-bass-synth',
            targetDeviceId: 'device-bass-comp-b',
            targetParameterId: 'threshold',
            gain: 0.5,
            tap: 'pre-fader' as const,
        };
        sidechainStore.set({ routes: [collaboratorRoute] });
        settleFixtureProjectWrites();

        const result = await confirmPendingChatActions({ confirmationId: confirmation?.id ?? '' });

        expect(result).toEqual({
            status: 'invalidated',
            reason: AMBIGUOUS_SAME_OBJECT_DIVERGENCE_REASON,
            divergence: expect.objectContaining({ kind: 'ambiguous-same-object', mayReapply: false }),
        });
        expect(sidechainStore.value?.routes).toEqual([collaboratorRoute]);
        expect(runtimeMocks.wireSidechainRoute).not.toHaveBeenCalled();
        expect(undoStore.value?.past).toEqual([]);
        expect(getPendingActionConfirmation(confirmation?.id ?? '')?.executedActions).toEqual([]);
        expect(
            chatStore.value?.messages.find((message) => message.pendingActionConfirmationId === confirmation?.id)
                ?.content
        ).toContain(AMBIGUOUS_SAME_OBJECT_DIVERGENCE_REASON);
    });

    it('reconciles a transient MF-06 runtime failure from committed durable routes', async () => {
        setMf06Project();
        useMf06WebLlmFixture();
        runtimeMocks.wireSidechainRoute
            .mockImplementationOnce(() => {
                throw new Error('injected sidechain wire failure');
            })
            .mockImplementation(() => undefined);
        await sendChatMessage(MF06_PROMPT);
        const confirmation = getPendingActionConfirmation(
            chatStore.value?.messages.find((message) => message.pendingActionConfirmationId)
                ?.pendingActionConfirmationId ?? ''
        );

        const result = await confirmPendingChatActions({ confirmationId: confirmation?.id ?? '' });

        expect(result).toEqual({ status: 'executed' });
        expect(sidechainStore.value?.routes).toHaveLength(3);
        expect(
            runtimeMocks.wireSidechainRoute.mock.calls.filter(
                ([sourceTrackId, _targetTrackId, targetDeviceId]) =>
                    sourceTrackId === 'track-kick' && targetDeviceId === 'device-bass-comp-a'
            )
        ).toHaveLength(2);
        expect(undoStore.value?.past).toHaveLength(3);
    });

    it('preserves collaborator-modified sidechain truth and keeps grouped undo retryable', async () => {
        setMf06Project();
        useMf06WebLlmFixture();
        await sendChatMessage(MF06_PROMPT);
        const confirmation = getPendingActionConfirmation(
            chatStore.value?.messages.find((message) => message.pendingActionConfirmationId)
                ?.pendingActionConfirmationId ?? ''
        );
        await confirmPendingChatActions({ confirmationId: confirmation?.id ?? '' });
        const routes = sidechainStore.value?.routes ?? [];
        const collaboratorRoutes = routes.map((route, index) => (index === 1 ? { ...route, gain: 0.5 } : route));
        sidechainStore.set({ routes: collaboratorRoutes });
        runtimeMocks.unwireSidechainRoute.mockClear();

        await undo();

        expect(sidechainStore.value?.routes).toEqual(collaboratorRoutes);
        expect(runtimeMocks.unwireSidechainRoute).not.toHaveBeenCalled();
        expect(undoStore.value?.past).toHaveLength(3);
        expect(undoStore.value?.future).toEqual([]);
    });
});
