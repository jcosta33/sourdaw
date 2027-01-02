import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import { trackStore } from '#/modules/Arrangement/stores';

import { chatStore } from '../../stores/chatStore';
import { getPendingActionConfirmation } from '../../stores/pendingActionConfirmationStore';

import {
    MF01_PROMPT,
    sendChatMessage,
    mf01ProviderPlan,
    createTrack,
    setMf01Project,
    getHostedRequestBody,
    isRecord,
    getHostedUserMessage,
    getProviderContext,
    asCommandBatchProposal,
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

    it('projects standard Bass Drum, BD, and OH roles without routing bass instruments', async () => {
        trackStore.set({
            tracks: [
                createTrack('track-bass-drum', 'Bass Drum'),
                createTrack('track-bd', 'BD'),
                createTrack('track-oh', 'OH'),
                createTrack('track-bass', 'Bass DI'),
                createTrack('track-parallel', 'Parallel Compression Return'),
                createTrack('bus-drums', 'Drum Bus', 'bus'),
            ],
            selectedTrackId: null,
            ghostClips: [],
        });
        useMf01WebLlmFixture();

        await sendChatMessage(MF01_PROMPT);

        const confirmation = getPendingActionConfirmation(
            chatStore.value?.messages.find((message) => message.pendingActionConfirmationId)
                ?.pendingActionConfirmationId ?? ''
        );
        expect(
            confirmation?.actions.flatMap((action) =>
                action.type === 'setTrackOutput' ? [action.payload.trackId] : []
            )
        ).toEqual(['track-bass-drum', 'track-bd', 'track-oh']);
        expect(confirmation?.affectedIds).not.toContain('track-bass');
    });

    it('routes a kit with a "Drums (Room)" track instead of refusing it as ambiguous', async () => {
        trackStore.set({
            tracks: [
                createTrack('track-kick', 'Kick'),
                createTrack('track-drums-room', 'Drums (Room)'),
                createTrack('track-parallel', 'Parallel Compression Return'),
                createTrack('bus-drums', 'Drum Bus', 'bus'),
            ],
            selectedTrackId: null,
            ghostClips: [],
        });
        useMf01WebLlmFixture();

        await sendChatMessage(MF01_PROMPT);

        const confirmation = getPendingActionConfirmation(
            chatStore.value?.messages.find((message) => message.pendingActionConfirmationId)
                ?.pendingActionConfirmationId ?? ''
        );
        expect(
            confirmation?.actions.flatMap((action) =>
                action.type === 'setTrackOutput' ? [action.payload.trackId] : []
            )
        ).toEqual(['track-kick', 'track-drums-room']);
    });

    it('routes a kit with a "Bass Drum Room" track instead of refusing it as ambiguous', async () => {
        trackStore.set({
            tracks: [
                createTrack('track-kick', 'Kick'),
                createTrack('track-bass-drum-room', 'Bass Drum Room'),
                createTrack('track-parallel', 'Parallel Compression Return'),
                createTrack('bus-drums', 'Drum Bus', 'bus'),
            ],
            selectedTrackId: null,
            ghostClips: [],
        });
        useMf01WebLlmFixture();

        await sendChatMessage(MF01_PROMPT);

        const message = chatStore.value?.messages.find((candidate) => candidate.pendingActionConfirmationId);
        const confirmation = getPendingActionConfirmation(message?.pendingActionConfirmationId ?? '');
        expect(chatStore.value?.messages.at(-1)?.content).not.toContain('MF-01 track role is ambiguous');
        expect(
            confirmation?.actions.flatMap((action) =>
                action.type === 'setTrackOutput' ? [action.payload.trackId] : []
            )
        ).toEqual(['track-kick', 'track-bass-drum-room']);
    });

    it('routes the kit and protects a Bass Pad track, a keys-family part, instead of refusing', async () => {
        trackStore.set({
            tracks: [
                createTrack('track-kick', 'Kick'),
                createTrack('track-snare', 'Snare'),
                createTrack('track-bass-pad', 'Bass Pad'),
                createTrack('track-parallel', 'Parallel Compression Return'),
                createTrack('bus-drums', 'Drum Bus', 'bus'),
            ],
            selectedTrackId: null,
            ghostClips: [],
        });
        useMf01WebLlmFixture();

        await sendChatMessage(MF01_PROMPT);

        const confirmation = getPendingActionConfirmation(
            chatStore.value?.messages.find((message) => message.pendingActionConfirmationId)
                ?.pendingActionConfirmationId ?? ''
        );
        expect(
            confirmation?.actions.flatMap((action) =>
                action.type === 'setTrackOutput' ? [action.payload.trackId] : []
            )
        ).toEqual(['track-kick', 'track-snare']);
        expect(confirmation?.affectedIds).not.toContain('track-bass-pad');
    });

    it('routes Rim Click with the kit and protects Guide Vocal and String Bass instead of refusing', async () => {
        trackStore.set({
            tracks: [
                createTrack('track-kick', 'Kick'),
                createTrack('track-rim-click', 'Rim Click'),
                createTrack('track-guide-vocal', 'Guide Vocal'),
                createTrack('track-string-bass', 'String Bass'),
                createTrack('track-parallel', 'Parallel Compression Return'),
                createTrack('bus-drums', 'Drum Bus', 'bus'),
            ],
            selectedTrackId: null,
            ghostClips: [],
        });
        useMf01WebLlmFixture();

        await sendChatMessage(MF01_PROMPT);

        const confirmation = getPendingActionConfirmation(
            chatStore.value?.messages.find((message) => message.pendingActionConfirmationId)
                ?.pendingActionConfirmationId ?? ''
        );
        expect(
            confirmation?.actions.flatMap((action) =>
                action.type === 'setTrackOutput' ? [action.payload.trackId] : []
            )
        ).toEqual(['track-kick', 'track-rim-click']);
        expect(confirmation?.affectedIds).not.toContain('track-guide-vocal');
        expect(confirmation?.affectedIds).not.toContain('track-string-bass');
    });

    it('routes the kit and protects click, reference, strings and Hat Trick tracks instead of refusing', async () => {
        trackStore.set({
            tracks: [
                createTrack('track-kick', 'Kick'),
                createTrack('track-snare', 'Snare'),
                createTrack('track-click', 'Click'),
                createTrack('track-reference', 'Reference'),
                createTrack('track-strings', 'Strings'),
                createTrack('track-hat-trick', 'Hat Trick'),
                createTrack('track-parallel', 'Parallel Compression Return'),
                createTrack('bus-drums', 'Drum Bus', 'bus'),
            ],
            selectedTrackId: null,
            ghostClips: [],
        });
        useMf01WebLlmFixture();

        await sendChatMessage(MF01_PROMPT);

        const confirmation = getPendingActionConfirmation(
            chatStore.value?.messages.find((message) => message.pendingActionConfirmationId)
                ?.pendingActionConfirmationId ?? ''
        );
        expect(
            confirmation?.actions.flatMap((action) =>
                action.type === 'setTrackOutput' ? [action.payload.trackId] : []
            )
        ).toEqual(['track-kick', 'track-snare']);
        for (const protectedId of ['track-click', 'track-reference', 'track-strings', 'track-hat-trick']) {
            expect(confirmation?.affectedIds).not.toContain(protectedId);
        }
    });

    // Hosted: a local turn is offered only the workflows whose capability data its message kept, and
    // this project publishes no drum routing capability, so only a hosted provider can select it.
    it('fails closed when an editable audio track has no application-owned role evidence', async () => {
        setMf01Project({ 'track-room': (track) => ({ ...track, name: 'Audio 1' }) });
        runtimeMocks.backend.value = 'cloud';
        runtimeMocks.fetch.mockImplementation(
            createTurnTrackedHostedResponder(
                () =>
                    withWorkflowCapabilitySelection(
                        'drum-routing',
                        asCommandBatchProposal(mf01ProviderPlan.slice(0, 3))
                    ),
                // The rejection is correctable now, so the app gives the provider
                // one bounded repair round. Role evidence is application-owned:
                // the provider cannot manufacture it, so it re-proposes the same
                // routes and the app rejects the batch again — still failed shut,
                // with no proposal ever reaching confirmation.
                2
            )
        );

        await sendChatMessage(MF01_PROMPT);

        expect(chatStore.value?.messages.some((message) => message.pendingActionConfirmationId)).toBe(false);
        expect(chatStore.value?.messages.at(-1)?.content).toContain('MF-01 track role is ambiguous: track-room');
    });

    it.each(['webllm', 'cloud'] as const)(
        'sends %s the revision-bound app-owned MF-01 capability scope',
        async (backend) => {
            setMf01Project();
            runtimeMocks.backend.value = backend;
            if (backend === 'webllm') {
                useMf01WebLlmFixture();
            } else {
                useMf01HostedFixture();
            }

            await sendChatMessage(MF01_PROMPT);

            let providerMessage: string | undefined;
            if (backend === 'webllm') {
                providerMessage = runtimeMocks.generateWebLlmCompletion.mock.calls[0]?.[1];
            } else {
                providerMessage = getHostedUserMessage(getHostedRequestBody());
            }
            if (typeof providerMessage !== 'string') {
                throw new TypeError('Expected one MF-01 provider request message');
            }
            const context = getProviderContext(providerMessage);
            const capability = context.drumRoutingCapability;
            if (
                !isRecord(capability) ||
                !isRecord(capability.bus) ||
                !isRecord(capability.protectedReturn) ||
                !isRecord(capability.allowedAction) ||
                !Array.isArray(capability.candidateDrums) ||
                !Array.isArray(capability.protectedNonDrums)
            ) {
                throw new TypeError('Expected structured MF-01 capability');
            }
            expect(typeof context.projectRevision).toBe('string');
            expect(capability.baseRevision).toBe(context.projectRevision);
            expect(capability.bus).toMatchObject({ id: 'bus-drums', name: 'Drum Bus' });
            expect(capability.candidateDrums).toContainEqual(
                expect.objectContaining({
                    id: 'track-kick',
                    name: 'Kick',
                    kind: 'audio',
                    role: 'kick',
                    roleEvidence: 'canonical-role:kick:name-tags',
                    currentOutputId: 'master',
                    frozen: false,
                    locked: false,
                })
            );
            expect(capability.protectedReturn).toMatchObject({ id: 'track-parallel' });
            expect(capability.protectedNonDrums).toContainEqual(
                expect.objectContaining({ id: 'track-bass', name: 'Bass DI', kind: 'audio', role: 'bass' })
            );
            expect(capability.actionType).toBe('setTrackOutput');
            expect(capability.allowedAction).toMatchObject({
                exactTargetIds: ['track-kick', 'track-snare', 'track-hats', 'track-room'],
            });
        }
    );
});
