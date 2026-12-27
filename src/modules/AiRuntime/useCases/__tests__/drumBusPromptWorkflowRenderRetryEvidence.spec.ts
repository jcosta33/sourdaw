import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import { trackStore } from '#/modules/Arrangement/stores';
import { getAgentSectionRenderArtifacts, retryAgentProjectSectionRenders } from '#/modules/AudioRendering/useCases';
import { undoStore } from '#/modules/Command/stores';
import { getVersionedCommandBatchIdempotentReplay } from '#/modules/Command/useCases';
import { captureProjectRevision } from '#/modules/CrdtDocument/useCases';
import { generateWebLlmCompletion } from '../../repositories/webLlm/generateWebLlmCompletion';
import { replacePendingActionConfirmationForTest } from '../../stores/__tests__/pendingActionConfirmationStoreTestSupport';
import { readAgentRunState } from '../../stores/agentRunStore';
import { chatStore } from '../../stores/chatStore';
import {
    clearPendingActionConfirmations,
    getPendingActionConfirmation,
    type PendingAppActionConfirmation,
} from '../../stores/pendingActionConfirmationStore';
import { agentRunLifecycle } from '../agentRunLifecycle';
import { confirmPendingChatActions } from '../confirmPendingChatActions';
import {
    EX11_PROMPT,
    flushFixtureStorageOwner,
    sendChatMessage,
    deferNextIdempotencyLookup,
    createTestAudioBuffer,
    isRecord,
    useEx11WebLlmFixture,
    setEx11Project,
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
    afterEach(async () => {
        await teardownDrumBusPromptWorkflow();
    });

    it('keeps the render retry available when the durable commit evidence cannot be read', async () => {
        setEx11Project();
        useEx11WebLlmFixture();
        await sendChatMessage(EX11_PROMPT);
        const confirmation = getPendingActionConfirmation(
            chatStore.value?.messages.find((message) => message.pendingActionConfirmationId)
                ?.pendingActionConfirmationId ?? ''
        );
        if (!confirmation) {
            throw new Error('Expected EX-11 confirmation');
        }
        runtimeMocks.renderOffline.mockImplementation((options: { startBeat?: number }) => {
            if (options.startBeat === 16) {
                return Promise.reject(new Error('comparison renderer unavailable'));
            }
            return Promise.resolve(createTestAudioBuffer());
        });
        await expect(confirmPendingChatActions({ confirmationId: confirmation.id })).resolves.toMatchObject({
            status: 'failed',
            durableCommit: true,
        });
        const committedConfirmation = getPendingActionConfirmation(confirmation.id);
        const approvedBatch = committedConfirmation?.approvalSnapshot.commandBatch;
        if (!committedConfirmation || !approvedBatch) {
            throw new Error('Expected committed retry confirmation');
        }
        expect(committedConfirmation).toMatchObject({ status: 'failed', followUpStatus: 'retryable' });
        // Route the replay probe past the project checkpoint into the durable
        // port lookup, the same indirection the durable-receipt fixtures use.
        const serializedBatch: unknown = JSON.parse(approvedBatch.serialized);
        if (!isRecord(serializedBatch) || typeof serializedBatch.idempotencyKey !== 'string') {
            throw new Error('Expected valid approved batch identity');
        }
        const lookupCandidate: PendingAppActionConfirmation = {
            ...committedConfirmation,
            approvalSnapshot: {
                ...committedConfirmation.approvalSnapshot,
                commandBatch: {
                    ...approvedBatch,
                    serialized: JSON.stringify({
                        ...serializedBatch,
                        idempotencyKey: `${serializedBatch.idempotencyKey}:unreadable-evidence`,
                    }),
                },
            },
        };
        replacePendingActionConfirmationForTest(lookupCandidate);
        const renderCallCount = runtimeMocks.renderOffline.mock.calls.length;
        vi.stubGlobal('navigator', {
            ...navigator,
            locks: {
                request: () => Promise.reject(new Error('idempotency store unavailable')),
            },
        });

        const unreadableEvidence = await confirmPendingChatActions({ confirmationId: confirmation.id });

        expect(unreadableEvidence).toMatchObject({
            status: 'failed',
            reason: expect.stringContaining(
                'durable commit evidence for the retained render retry could not be read: idempotency store unavailable'
            ),
        });
        if (unreadableEvidence.status !== 'failed') {
            throw new Error(`Expected an unreadable-evidence failure, received ${unreadableEvidence.status}`);
        }
        expect(unreadableEvidence.reason).toContain('render retry remains available');
        expect(unreadableEvidence.reason).not.toContain('no longer matches');
        expect(runtimeMocks.renderOffline).toHaveBeenCalledTimes(renderCallCount);
        expect(getPendingActionConfirmation(confirmation.id)).toMatchObject({
            status: 'failed',
            followUpStatus: 'retryable',
        });
        expect(
            chatStore.value?.messages.find((message) => message.pendingActionConfirmationId === confirmation.id)
        ).toMatchObject({
            pendingActionConfirmationStatus: 'failed',
            pendingActionFollowUpStatus: 'retryable',
            error: expect.stringContaining('could not be read'),
            content: expect.stringContaining('render retry remains available'),
        });

        vi.stubGlobal('navigator', {
            ...navigator,
            locks: {
                request: (_name: string, _options: LockOptions, task: () => unknown) => Promise.resolve(task()),
            },
        });
        replacePendingActionConfirmationForTest(committedConfirmation);
        runtimeMocks.renderOffline.mockResolvedValue(createTestAudioBuffer());

        await expect(confirmPendingChatActions({ confirmationId: confirmation.id })).resolves.toEqual({
            status: 'executed',
        });

        expect(getPendingActionConfirmation(confirmation.id)).toMatchObject({
            status: 'executed',
            followUpStatus: 'complete',
        });
    });

    it('arms no render retry when the durable receipt holds more than the exact render recovery effect', async () => {
        setEx11Project();
        useEx11WebLlmFixture();
        await sendChatMessage(EX11_PROMPT);
        const confirmation = getPendingActionConfirmation(
            chatStore.value?.messages.find((message) => message.pendingActionConfirmationId)
                ?.pendingActionConfirmationId ?? ''
        );
        if (!confirmation) {
            throw new Error('Expected EX-11 confirmation');
        }
        runtimeMocks.renderOffline.mockImplementation((options: { startBeat?: number }) => {
            if (options.startBeat === 16) {
                return Promise.reject(new Error('comparison renderer unavailable'));
            }
            return Promise.resolve(createTestAudioBuffer());
        });
        runtimeMocks.setSend.mockImplementation(() => {
            throw new Error('send engine unavailable');
        });
        try {
            const result = await confirmPendingChatActions({ confirmationId: confirmation.id });

            if (result.status !== 'failed' || !('effects' in result)) {
                throw new Error(`Expected a durable partial commit, received ${result.status}`);
            }
            expect(result.durableCommit).toBe(true);
            expect(result.effects).toHaveLength(2);
            expect(result.effects).toEqual(
                expect.arrayContaining([
                    expect.objectContaining({ operation: 'addSend', state: 'pending' }),
                    expect.objectContaining({
                        kind: 'external-effect',
                        operation: 'renderProjectSections',
                        remediation: 'reconcile',
                        state: 'pending',
                    }),
                ])
            );
            expect(getPendingActionConfirmation(confirmation.id)).toMatchObject({
                status: 'failed',
                followUpStatus: null,
                followUpProjectRevision: null,
            });
            const message = chatStore.value?.messages.find(
                (entry) => entry.pendingActionConfirmationId === confirmation.id
            );
            expect(message?.pendingActionFollowUpStatus).not.toBe('retryable');
            expect(message?.content ?? '').not.toContain('Retry missing renders below');
            const renderCallCount = runtimeMocks.renderOffline.mock.calls.length;

            await expect(confirmPendingChatActions({ confirmationId: confirmation.id })).resolves.toEqual({
                status: 'not_pending',
                currentStatus: 'failed',
            });
            expect(runtimeMocks.renderOffline).toHaveBeenCalledTimes(renderCallCount);
        } finally {
            runtimeMocks.setSend.mockReset();
        }
    });

    it('does not treat matching section render artifacts from a stale project revision as complete', async () => {
        setEx11Project();
        useEx11WebLlmFixture();
        await sendChatMessage(EX11_PROMPT);
        const confirmation = getPendingActionConfirmation(
            chatStore.value?.messages.find((message) => message.pendingActionConfirmationId)
                ?.pendingActionConfirmationId ?? ''
        );
        const renderAction = confirmation?.approvalSnapshot.actions.find(
            (action) => action.type === 'renderProjectSections'
        );
        const jobs = renderAction?.type === 'renderProjectSections' ? renderAction.payload.jobs : undefined;
        if (!confirmation || !jobs) {
            throw new Error('Expected materialized EX-11 render jobs');
        }
        const sourceRevision = confirmation.projectRevision;
        if (sourceRevision === null) {
            throw new Error('Expected project revision for materialized EX-11 render jobs');
        }
        await retryAgentProjectSectionRenders({
            approvedJobs: jobs,
            jobs,
            sourceRevision,
        });
        expect(getAgentSectionRenderArtifacts()).toEqual(
            jobs.map((job) =>
                expect.objectContaining({
                    endBeat: job.endBeat,
                    jobId: job.jobId,
                    sampleRate: job.sampleRate,
                    sectionId: job.sectionId,
                    sectionName: job.sectionName,
                    sourceRevision: confirmation.projectRevision,
                    startBeat: job.startBeat,
                    tailSeconds: job.tailSeconds,
                })
            )
        );
        const renderCallCount = runtimeMocks.renderOffline.mock.calls.length;

        await expect(confirmPendingChatActions({ confirmationId: confirmation.id })).resolves.toMatchObject({
            status: 'failed',
            durableCommit: true,
        });

        expect(runtimeMocks.renderOffline).toHaveBeenCalledTimes(renderCallCount);
        expect(getPendingActionConfirmation(confirmation.id)).toMatchObject({
            status: 'failed',
            followUpStatus: 'retryable',
            followUpProjectRevision: expect.any(String),
        });
        expect(getPendingActionConfirmation(confirmation.id)?.followUpProjectRevision).not.toBe(
            confirmation.projectRevision
        );
    });

    it('rejects a current-revision graft that is not bound to the durable agent run', async () => {
        setEx11Project();
        useEx11WebLlmFixture();
        await sendChatMessage(EX11_PROMPT);
        const confirmation = getPendingActionConfirmation(
            chatStore.value?.messages.find((message) => message.pendingActionConfirmationId)
                ?.pendingActionConfirmationId ?? ''
        );
        if (!confirmation) {
            throw new Error('Expected EX-11 confirmation');
        }
        runtimeMocks.renderOffline.mockImplementation((options: { startBeat?: number }) => {
            if (options.startBeat === 16) {
                return Promise.reject(new Error('comparison renderer unavailable'));
            }
            return Promise.resolve(createTestAudioBuffer());
        });
        await expect(confirmPendingChatActions({ confirmationId: confirmation.id })).resolves.toMatchObject({
            status: 'failed',
            durableCommit: true,
        });
        const committedConfirmation = getPendingActionConfirmation(confirmation.id);
        if (!committedConfirmation?.followUpProjectRevision || !trackStore.value) {
            throw new Error('Expected retryable committed confirmation');
        }
        const durableCommittedRevision = agentRunLifecycle.get(confirmation.runId)?.revisions.committed;
        expect(durableCommittedRevision).toBe(committedConfirmation.followUpProjectRevision);
        trackStore.set({
            ...trackStore.value,
            tracks: trackStore.value.tracks.map((track) =>
                track.id === 'track-bass' ? { ...track, name: `${track.name} changed` } : track
            ),
        });
        flushFixtureStorageOwner('tracks');
        const currentRevision = captureProjectRevision();
        expect(currentRevision).not.toBe(durableCommittedRevision);
        replacePendingActionConfirmationForTest({
            ...committedConfirmation,
            followUpProjectRevision: currentRevision,
        });
        const renderCallCount = runtimeMocks.renderOffline.mock.calls.length;

        await expect(confirmPendingChatActions({ confirmationId: confirmation.id })).resolves.toEqual({
            status: 'failed',
            reason: 'The retained render retry proof no longer matches the committed project batch.',
        });

        expect(runtimeMocks.renderOffline).toHaveBeenCalledTimes(renderCallCount);
        expect(agentRunLifecycle.get(confirmation.runId)?.revisions.committed).toBe(durableCommittedRevision);
    });

    it('fails closed when retry eligibility changes during durable receipt lookup', async () => {
        setEx11Project();
        useEx11WebLlmFixture();
        await sendChatMessage(EX11_PROMPT);
        const confirmation = getPendingActionConfirmation(
            chatStore.value?.messages.find((message) => message.pendingActionConfirmationId)
                ?.pendingActionConfirmationId ?? ''
        );
        if (!confirmation) {
            throw new Error('Expected EX-11 confirmation');
        }
        runtimeMocks.renderOffline.mockImplementation((options: { startBeat?: number }) => {
            if (options.startBeat === 16) {
                return Promise.reject(new Error('comparison renderer unavailable'));
            }
            return Promise.resolve(createTestAudioBuffer());
        });
        await expect(confirmPendingChatActions({ confirmationId: confirmation.id })).resolves.toMatchObject({
            status: 'failed',
            durableCommit: true,
        });
        const committedConfirmation = getPendingActionConfirmation(confirmation.id);
        const approvedBatch = committedConfirmation?.approvalSnapshot.commandBatch;
        if (!committedConfirmation || !approvedBatch) {
            throw new Error('Expected committed retry confirmation');
        }
        const durableReceipt = await getVersionedCommandBatchIdempotentReplay({
            authority: approvedBatch.authority,
            serialized: approvedBatch.serialized,
        });
        const serializedBatch: unknown = JSON.parse(approvedBatch.serialized);
        const records: unknown = JSON.parse(localStorage.getItem('sourdaw:command-batch-idempotency:v1') ?? '[]');
        if (
            !durableReceipt ||
            !isRecord(serializedBatch) ||
            typeof serializedBatch.idempotencyKey !== 'string' ||
            typeof serializedBatch.projectId !== 'string' ||
            !Array.isArray(records)
        ) {
            throw new Error('Expected configurable durable idempotency fixture');
        }
        const idempotencyKey = `${serializedBatch.idempotencyKey}:deferred-lookup`;
        localStorage.setItem(
            'sourdaw:command-batch-idempotency:v1',
            JSON.stringify([
                ...records,
                {
                    schemaVersion: 1,
                    projectId: serializedBatch.projectId,
                    idempotencyKey,
                    contentHash: durableReceipt.contentHash,
                    state: 'complete',
                    serializedReceipt: JSON.stringify(durableReceipt),
                    updatedAt: Date.now(),
                },
            ])
        );
        const retryCandidate: PendingAppActionConfirmation = {
            ...committedConfirmation,
            approvalSnapshot: {
                ...committedConfirmation.approvalSnapshot,
                commandBatch: {
                    ...approvedBatch,
                    serialized: JSON.stringify({ ...serializedBatch, idempotencyKey }),
                },
            },
        };
        replacePendingActionConfirmationForTest(retryCandidate);
        const renderCallCount = runtimeMocks.renderOffline.mock.calls.length;
        const invalidatedLookup = deferNextIdempotencyLookup();

        const pendingRetry = confirmPendingChatActions({ confirmationId: confirmation.id });
        await invalidatedLookup.lookupStarted;
        replacePendingActionConfirmationForTest({ ...retryCandidate, status: 'invalidated' });
        invalidatedLookup.releaseLookup();

        await expect(pendingRetry).resolves.toEqual({ status: 'not_pending', currentStatus: 'invalidated' });
        expect(runtimeMocks.renderOffline).toHaveBeenCalledTimes(renderCallCount);

        replacePendingActionConfirmationForTest(retryCandidate);
        const missingLookup = deferNextIdempotencyLookup();
        const pendingMissingRetry = confirmPendingChatActions({ confirmationId: confirmation.id });
        await missingLookup.lookupStarted;
        clearPendingActionConfirmations();
        missingLookup.releaseLookup();

        await expect(pendingMissingRetry).resolves.toEqual({ status: 'missing' });
        expect(runtimeMocks.renderOffline).toHaveBeenCalledTimes(renderCallCount);
    });

    it('does not execute a proposal that stops being proposed during durable receipt lookup', async () => {
        setEx11Project();
        useEx11WebLlmFixture();
        await sendChatMessage(EX11_PROMPT);
        const confirmation = getPendingActionConfirmation(
            chatStore.value?.messages.find((message) => message.pendingActionConfirmationId)
                ?.pendingActionConfirmationId ?? ''
        );
        if (!confirmation) {
            throw new Error('Expected proposed EX-11 confirmation');
        }
        const tracksBeforeConfirmation = structuredClone(trackStore.value?.tracks ?? []);
        const undoCount = undoStore.value?.past.length ?? 0;
        const renderCallCount = runtimeMocks.renderOffline.mock.calls.length;
        const proposedLookup = deferNextIdempotencyLookup();

        const pendingConfirmation = confirmPendingChatActions({ confirmationId: confirmation.id });
        await proposedLookup.lookupStarted;
        replacePendingActionConfirmationForTest({ ...confirmation, status: 'cancelled' });
        proposedLookup.releaseLookup();

        await expect(pendingConfirmation).resolves.toEqual({ status: 'not_pending', currentStatus: 'cancelled' });
        expect(trackStore.value?.tracks).toEqual(tracksBeforeConfirmation);
        expect(undoStore.value?.past).toHaveLength(undoCount);
        expect(runtimeMocks.renderOffline).toHaveBeenCalledTimes(renderCallCount);
        expect(getAgentSectionRenderArtifacts()).toEqual([]);
    });

    it('synchronizes completed retry state when every render artifact already exists', async () => {
        setEx11Project();
        useEx11WebLlmFixture();
        await sendChatMessage(EX11_PROMPT);
        const confirmation = getPendingActionConfirmation(
            chatStore.value?.messages.find((message) => message.pendingActionConfirmationId)
                ?.pendingActionConfirmationId ?? ''
        );
        if (!confirmation) {
            throw new Error('Expected EX-11 confirmation');
        }
        runtimeMocks.renderOffline.mockImplementation((options: { startBeat?: number }) => {
            if (options.startBeat === 16) {
                return Promise.reject(new Error('comparison renderer unavailable'));
            }
            return Promise.resolve(createTestAudioBuffer());
        });
        await expect(confirmPendingChatActions({ confirmationId: confirmation.id })).resolves.toMatchObject({
            status: 'failed',
            durableCommit: true,
        });
        const committedConfirmation = getPendingActionConfirmation(confirmation.id);
        const renderAction = committedConfirmation?.approvalSnapshot.actions.find(
            (action) => action.type === 'renderProjectSections'
        );
        const missingJob = renderAction?.type === 'renderProjectSections' ? renderAction.payload.jobs?.[1] : undefined;
        if (!committedConfirmation?.followUpProjectRevision || !missingJob) {
            throw new Error('Expected retryable missing render evidence');
        }
        expect(
            chatStore.value?.messages.find((message) => message.pendingActionConfirmationId === confirmation.id)
        ).toMatchObject({
            pendingActionConfirmationStatus: 'failed',
            pendingActionFollowUpStatus: 'retryable',
        });
        runtimeMocks.renderOffline.mockResolvedValue(createTestAudioBuffer());
        const sourceRevision = committedConfirmation.followUpProjectRevision;
        if (sourceRevision === null) {
            throw new Error('Expected retryable follow-up project revision');
        }
        await retryAgentProjectSectionRenders({
            approvedJobs: [missingJob],
            jobs: [missingJob],
            sourceRevision,
        });
        const renderCallCount = runtimeMocks.renderOffline.mock.calls.length;

        await expect(confirmPendingChatActions({ confirmationId: confirmation.id })).resolves.toEqual({
            status: 'executed',
        });

        expect(runtimeMocks.renderOffline).toHaveBeenCalledTimes(renderCallCount);
        expect(getPendingActionConfirmation(confirmation.id)).toMatchObject({
            status: 'executed',
            followUpStatus: 'complete',
            error: null,
        });
        const message = chatStore.value?.messages.find(
            (candidate) => candidate.pendingActionConfirmationId === confirmation.id
        );
        expect(message).toMatchObject({
            pendingActionConfirmationStatus: 'executed',
            pendingActionFollowUpStatus: 'complete',
            content: expect.stringContaining('All section render artifacts are complete'),
        });
        expect(message?.error).toBeUndefined();
        expect(
            agentRunLifecycle
                .get(committedConfirmation.runId)
                ?.pendingEffectContinuations.filter(({ batchId }) => batchId === committedConfirmation.groupId)
        ).toEqual([]);
        expect(
            (readAgentRunState().pendingEffectRecoveryLedger ?? []).filter(
                ({ runId, batchId }) =>
                    runId === committedConfirmation.runId && batchId === committedConfirmation.groupId
            )
        ).toEqual([]);
    });

    it('keeps persistent chat retry state synchronized when render retry exceeds budget', async () => {
        setEx11Project();
        useEx11WebLlmFixture();
        await sendChatMessage(EX11_PROMPT);
        const confirmation = getPendingActionConfirmation(
            chatStore.value?.messages.find((message) => message.pendingActionConfirmationId)
                ?.pendingActionConfirmationId ?? ''
        );
        if (!confirmation) {
            throw new Error('Expected EX-11 confirmation');
        }
        runtimeMocks.renderOffline.mockImplementation((options: { startBeat?: number }) => {
            if (options.startBeat === 16) {
                return Promise.reject(new Error('comparison renderer unavailable'));
            }
            return Promise.resolve(createTestAudioBuffer());
        });
        await expect(confirmPendingChatActions({ confirmationId: confirmation.id })).resolves.toMatchObject({
            status: 'failed',
            durableCommit: true,
        });
        const durableRun = agentRunLifecycle.get(confirmation.runId);
        const durableReceiptEntry = durableRun?.receipts.find((receipt) => receipt.workId === confirmation.groupId);
        const durableContinuation = durableRun?.pendingEffectContinuations.find(
            (continuation) => continuation.batchId === confirmation.groupId
        );
        if (!durableRun?.revisions.committed || !durableReceiptEntry || !durableContinuation) {
            throw new Error('Expected durable retry evidence before replacing the run budget');
        }
        agentRunLifecycle.clear();
        agentRunLifecycle.create({
            runId: confirmation.runId,
            request: EX11_PROMPT,
            mode: 'macro',
            createdRevision: confirmation.projectRevision,
            budgets: { limits: { maxRenderJobs: 0 }, consumed: {} },
        });
        agentRunLifecycle.recordCommittedWork({
            runId: confirmation.runId,
            workId: durableReceiptEntry.workId,
            receiptIdentity: durableReceiptEntry.receiptIdentity,
            committedRevision: durableRun.revisions.committed,
            completesRun: false,
        });
        agentRunLifecycle.recordPendingEffectContinuation({
            runId: confirmation.runId,
            continuation: durableContinuation,
        });
        const renderCallCount = runtimeMocks.renderOffline.mock.calls.length;

        const deniedRetry = await confirmPendingChatActions({ confirmationId: confirmation.id });

        expect(deniedRetry).toEqual({
            status: 'failed',
            reason: 'The missing section render retry exceeds the user budget for maxRenderJobs.',
        });
        expect(runtimeMocks.renderOffline).toHaveBeenCalledTimes(renderCallCount);
        expect(getPendingActionConfirmation(confirmation.id)).toMatchObject({
            status: 'executed',
            followUpStatus: 'retryable',
            error: 'The missing section render retry exceeds the user budget for maxRenderJobs.',
        });
        expect(
            chatStore.value?.messages.find((message) => message.pendingActionConfirmationId === confirmation.id)
        ).toMatchObject({
            pendingActionConfirmationStatus: 'executed',
            pendingActionFollowUpStatus: 'retryable',
            error: 'The missing section render retry exceeds the user budget for maxRenderJobs.',
            content: expect.stringMatching(/project changes remain committed.*renders were not retried.*budget/iu),
        });
    });
});
