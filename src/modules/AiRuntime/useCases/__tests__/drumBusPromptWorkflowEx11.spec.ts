import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { captureAgentProjectInspectionState } from '#/app/captureCommandBatchPreflightState';
import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import { trackStore } from '#/modules/Arrangement/stores';
import { audioBufferCache } from '#/modules/AudioEngine/stores';
import { getAgentSectionRenderArtifacts } from '#/modules/AudioRendering/useCases';
import * as collaborationUseCases from '#/modules/Collaboration/useCases';
import { undoStore } from '#/modules/Command/stores';
import { redo, undo } from '#/modules/Command/useCases';
import * as crdtDocumentUseCases from '#/modules/CrdtDocument/useCases';
import {
    agentProjectInspectionPort,
    captureUnownedProjectMutations,
    getCrdtDoc,
} from '#/modules/CrdtDocument/useCases';
import { generateWebLlmCompletion } from '../../repositories/webLlm/generateWebLlmCompletion';
import { clearAiHistory } from '../../stores/aiActionHistoryStore';
import { chatStore } from '../../stores/chatStore';
import {
    clearPendingActionConfirmations,
    getPendingActionConfirmation,
} from '../../stores/pendingActionConfirmationStore';
import { confirmPendingChatActions } from '../confirmPendingChatActions';
import * as getProjectContextModule from '../getProjectContext';
import { getProjectContext } from '../getProjectContext';
import { getDrumRenderComparisonPromptScope } from '../workflowScopes/getDrumRenderComparisonPromptScope';
import { AMBIGUOUS_SAME_OBJECT_DIVERGENCE_REASON } from './aiWorkflowCommandPreflightFixture';
import {
    EX11_PROMPT,
    flushFixtureStorageOwner,
    settleFixtureProjectWrites,
    sendChatMessage,
    createTrack,
    getTrack,
    ensureRealTrackStrips,
    getHostedRequestBody,
    isRecord,
    getHostedUserMessage,
    useEx11WebLlmFixture,
    useEx11HostedFixture,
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

    it('settles the EX-11 marker fixture write before proposal capture', () => {
        setEx11Project();
        const unownedMutationBaseline = captureUnownedProjectMutations();
        const documentBeforeFlush = getCrdtDoc<Record<string, unknown>>('root');

        expect(documentBeforeFlush).toMatchObject({ markers: { markers: [], sections: [] } });

        settleFixtureProjectWrites();

        expect(getCrdtDoc<Record<string, unknown>>('root')).toMatchObject({
            markers: {
                sections: [{ id: 'section-verse-one' }, { id: 'section-chorus-one' }],
            },
        });
        expect(captureUnownedProjectMutations()).toBe(unownedMutationBaseline + 1);
    });

    it('captures the production master target fingerprint while reaching confirmation', async () => {
        setEx11Project();
        useEx11WebLlmFixture();

        await sendChatMessage(EX11_PROMPT);

        const confirmation = getPendingActionConfirmation(
            chatStore.value?.messages.find((message) => message.pendingActionConfirmationId)
                ?.pendingActionConfirmationId ?? ''
        );
        expect(confirmation).not.toBeNull();
        expect(confirmation?.approvalSnapshot.agentApproval?.targetFingerprints.master).toBe('system-output:master');
    });

    it('accepts a drum room named "Drums (Room)" as the EX-11 room routed to master', async () => {
        setEx11Project();
        const tracks = (trackStore.value?.tracks ?? []).map((track) =>
            track.id === 'track-room' ? { ...track, name: 'Drums (Room)' } : track
        );
        trackStore.set({ tracks, selectedTrackId: null, ghostClips: [] });
        flushFixtureStorageOwner('tracks');
        ensureRealTrackStrips(tracks.map((track) => track.id));
        useEx11WebLlmFixture();

        await sendChatMessage(EX11_PROMPT);

        const confirmation = getPendingActionConfirmation(
            chatStore.value?.messages.find((message) => message.pendingActionConfirmationId)
                ?.pendingActionConfirmationId ?? ''
        );
        expect(confirmation).not.toBeNull();
        expect(confirmation?.actions[0]).toMatchObject({
            type: 'createBus',
            payload: { expectedTrackOutputs: [{ trackId: 'track-room', outputId: 'master' }] },
        });
    });

    it('refuses the EX-11 scope for a routable track whose role no classifier could name', () => {
        setEx11Project();
        const currentTracks = trackStore.value?.tracks ?? [];
        const tracks = [...currentTracks, createTrack('track-audio-7', 'Audio 7')];
        trackStore.set({ tracks, selectedTrackId: null, ghostClips: [] });
        flushFixtureStorageOwner('tracks');

        expect(getDrumRenderComparisonPromptScope(getProjectContext(), 'revision-test')).toEqual({
            status: 'invalid',
            reason: 'EX-11 track role is ambiguous: track-audio-7',
        });
    });

    it('protects Ref Mix and Guide tracks in EX-11 instead of refusing the scope as ambiguous', async () => {
        setEx11Project();
        const currentTracks = trackStore.value?.tracks ?? [];
        const tracks = [...currentTracks, createTrack('track-ref-mix', 'Ref Mix'), createTrack('track-guide', 'Guide')];
        trackStore.set({ tracks, selectedTrackId: null, ghostClips: [] });
        flushFixtureStorageOwner('tracks');
        ensureRealTrackStrips(tracks.map((track) => track.id));
        useEx11WebLlmFixture();

        await sendChatMessage(EX11_PROMPT);

        const confirmation = getPendingActionConfirmation(
            chatStore.value?.messages.find((message) => message.pendingActionConfirmationId)
                ?.pendingActionConfirmationId ?? ''
        );
        expect(confirmation).not.toBeNull();
        expect(confirmation?.protectedUnchanged).toEqual(
            expect.arrayContaining([
                expect.objectContaining({ id: 'track-ref-mix' }),
                expect.objectContaining({ id: 'track-guide' }),
            ])
        );
        expect(confirmation?.affectedIds).not.toContain('track-ref-mix');
        expect(confirmation?.affectedIds).not.toContain('track-guide');
    });

    it('inspects only the supplied project document and preserves a real master-track fingerprint', () => {
        setEx11Project();
        const rawDocument = getCrdtDoc<Record<string, unknown>>('root');
        if (!rawDocument) {
            throw new TypeError('Expected root project document');
        }
        const rawTracks = rawDocument.tracks;
        if (!isRecord(rawTracks) || !Array.isArray(rawTracks.tracks)) {
            throw new TypeError('Expected raw project tracks');
        }
        const historicalMaster = {
            ...createTrack('master', 'Historical Master', 'master'),
            gain: 0.73,
            outputId: 'hw_out',
        };
        const suppliedDocument: Record<string, unknown> = {
            ...structuredClone(rawDocument),
            tracks: {
                ...structuredClone(rawTracks),
                tracks: [...structuredClone(rawTracks.tracks), historicalMaster],
            },
        };
        const ambientFailure = () => {
            throw new Error('document inspection touched ambient preflight state');
        };
        const ambientSpies = [
            vi.spyOn(getProjectContextModule, 'getProjectContext').mockImplementation(ambientFailure),
            vi.spyOn(audioBufferCache, 'has').mockImplementation(ambientFailure),
            vi.spyOn(collaborationUseCases, 'getAssetTransfer').mockImplementation(ambientFailure),
            vi.spyOn(crdtDocumentUseCases, 'captureProjectRevision').mockImplementation(ambientFailure),
        ];
        let historicalInspection: ReturnType<typeof captureAgentProjectInspectionState>;
        let repeatedInspection: ReturnType<typeof captureAgentProjectInspectionState>;
        try {
            historicalInspection = captureAgentProjectInspectionState({
                projectDocument: suppliedDocument,
                targetIds: ['master'],
            });

            const liveMaster = { ...createTrack('master', 'Ambient Live Master', 'master'), gain: 0.19 };
            trackStore.set({ tracks: [liveMaster], selectedTrackId: null, ghostClips: [] });
            repeatedInspection = captureAgentProjectInspectionState({
                projectDocument: suppliedDocument,
                targetIds: ['master'],
            });
        } finally {
            for (const spy of ambientSpies) {
                spy.mockRestore();
            }
        }

        expect(repeatedInspection).toEqual(historicalInspection);
        expect(historicalInspection.audioGraphValid).toBe(true);
        expect(historicalInspection.projectInvariantsValid).toBe(true);
        expect(historicalInspection.targetFingerprints.master).toContain('Historical Master');
        expect(historicalInspection.targetFingerprints.master).not.toBe('system-output:master');
    });

    it('grounds EX-11 into the dependency-ordered drum, parallel, gain, and render batch', async () => {
        setEx11Project();
        useEx11WebLlmFixture();
        const roomBefore = structuredClone(getTrack('track-room'));
        const bassBefore = structuredClone(getTrack('track-bass'));

        await sendChatMessage(EX11_PROMPT);

        expect(runtimeMocks.generateWebLlmCompletion).toHaveBeenCalledTimes(2);
        const confirmation = getPendingActionConfirmation(
            chatStore.value?.messages.find((message) => message.pendingActionConfirmationId)
                ?.pendingActionConfirmationId ?? ''
        );
        expect(confirmation?.actions.map((action) => action.type)).toEqual([
            'createBus',
            'setTrackOutput',
            'setTrackOutput',
            'setTrackOutput',
            'createBus',
            'addDevice',
            'setDeviceParameter',
            'addSend',
            'setTrackGain',
            'renderProjectSections',
        ]);
        const drumBusAction = confirmation?.actions[0];
        const parallelBusAction = confirmation?.actions[4];
        const compressorAction = confirmation?.actions[5];
        if (
            drumBusAction?.type !== 'createBus' ||
            !drumBusAction.payload.busId ||
            parallelBusAction?.type !== 'createBus' ||
            !parallelBusAction.payload.busId ||
            compressorAction?.type !== 'addDevice' ||
            !compressorAction.payload.deviceId
        ) {
            throw new Error('Expected application-owned EX-11 bus and device identities');
        }
        const drumBusId = drumBusAction.payload.busId;
        const parallelBusId = parallelBusAction.payload.busId;
        const compressorDeviceId = compressorAction.payload.deviceId;
        const targetGain = 10 ** (-1.5 / 20);
        const sendLevel = 10 ** (-12 / 20);
        expect(confirmation?.actions).toEqual([
            {
                type: 'createBus',
                payload: {
                    name: 'Drum Bus',
                    busId: drumBusId,
                    initialGain: 1,
                    expectedAbsentTrackNames: ['Drum Bus', 'Parallel Compression'],
                    expectedTrackOutputs: [{ trackId: 'track-room', outputId: 'master' }],
                },
            },
            {
                type: 'setTrackOutput',
                payload: { trackId: 'track-kick', outputId: drumBusId, expectedOutputId: 'master' },
            },
            {
                type: 'setTrackOutput',
                payload: { trackId: 'track-snare', outputId: drumBusId, expectedOutputId: 'master' },
            },
            {
                type: 'setTrackOutput',
                payload: { trackId: 'track-hats', outputId: drumBusId, expectedOutputId: 'master' },
            },
            {
                type: 'createBus',
                payload: { name: 'Parallel Compression', busId: parallelBusId, initialGain: 1 },
            },
            {
                type: 'addDevice',
                payload: {
                    trackId: parallelBusId,
                    deviceType: 'builtin-compressor',
                    deviceId: compressorDeviceId,
                    expectedDeviceIds: [],
                    expectedFrozen: false,
                },
            },
            // The placed compressor starts with Auto Makeup off; the workflow's parallel gain
            // was voiced with it on (ADR 0064).
            {
                type: 'setDeviceParameter',
                payload: {
                    deviceId: compressorDeviceId,
                    paramId: 'comp-auto-makeup',
                    value: 1,
                    expectedTrackId: parallelBusId,
                    expectedDeviceType: 'builtin-compressor',
                    expectedDeviceIds: [compressorDeviceId],
                    expectedValue: 0,
                    expectedTrackFrozen: false,
                    automationRecordingPolicy: 'suppressed',
                },
            },
            {
                type: 'addSend',
                payload: {
                    trackId: drumBusId,
                    busId: parallelBusId,
                    level: sendLevel,
                    preFader: false,
                    expectedAbsent: true,
                },
            },
            {
                type: 'setTrackGain',
                payload: {
                    trackId: parallelBusId,
                    gain: targetGain,
                    expectedGain: 1,
                    automationRecordingPolicy: 'suppressed',
                },
            },
            {
                type: 'renderProjectSections',
                payload: {
                    sectionIds: ['section-verse-one', 'section-chorus-one'],
                    jobs: [
                        expect.objectContaining({
                            sectionId: 'section-verse-one',
                            sectionName: 'Verse One',
                            startBeat: 0,
                            endBeat: 16,
                            sampleRate: 44_100,
                            tailSeconds: 0,
                        }),
                        expect.objectContaining({
                            sectionId: 'section-chorus-one',
                            sectionName: 'Chorus One',
                            startBeat: 16,
                            endBeat: 48,
                            sampleRate: 44_100,
                            tailSeconds: 0,
                        }),
                    ],
                },
            },
        ]);
        expect(confirmation?.protectedUnchanged).toContainEqual({
            id: 'track-room',
            name: 'Drum Room direct-to-Master route',
        });
        const proposal = chatStore.value?.messages.find(
            (message) => message.pendingActionConfirmationId === confirmation?.id
        );
        expect(proposal?.content).toContain(`Create bus "Drum Bus" (${drumBusId}) at unity gain`);
        expect(proposal?.content).toContain(`Create post-fader send from "Drum Bus" (${drumBusId})`);
        expect(proposal?.content).toContain(`Set "Parallel Compression" (${parallelBusId}) fader from 0 dB to -1.5 dB`);
        expect(proposal?.content).toContain('Render "Verse One" (section-verse-one)');

        await expect(confirmPendingChatActions({ confirmationId: confirmation?.id ?? '' })).resolves.toEqual({
            status: 'executed',
        });

        expect(['track-kick', 'track-snare', 'track-hats'].map((id) => getTrack(id).outputId)).toEqual([
            drumBusId,
            drumBusId,
            drumBusId,
        ]);
        expect(getTrack(drumBusId).sends).toEqual([{ busId: parallelBusId, level: sendLevel, preFader: false }]);
        expect(getTrack(parallelBusId)).toMatchObject({
            gain: targetGain,
            devices: [{ id: compressorDeviceId, type: 'builtin-compressor' }],
        });
        expect(getTrack('track-room')).toEqual(roomBefore);
        expect(getTrack('track-bass')).toEqual(bassBefore);
        expect(getAgentSectionRenderArtifacts().map((artifact) => artifact.sectionId)).toEqual([
            'section-verse-one',
            'section-chorus-one',
        ]);
        expect(runtimeMocks.renderOffline).toHaveBeenCalledTimes(2);

        const receipt = chatStore.value?.messages.find(
            (message) => message.pendingActionConfirmationId === confirmation?.id
        );
        expect(receipt?.content).toContain(`Create post-fader send from "Drum Bus" (${drumBusId})`);
        expect(receipt?.content).toContain('Render "Verse One" (section-verse-one)');
        expect(receipt?.content).toContain('Protected unchanged: "Drum Room direct-to-Master route" (track-room)');
        expect(receipt?.content).toContain('Outcome: committed');

        await undo();
        expect(trackStore.value?.tracks.some((track) => track.id === drumBusId || track.id === parallelBusId)).toBe(
            false
        );
        expect(['track-kick', 'track-snare', 'track-hats'].map((id) => getTrack(id).outputId)).toEqual([
            'master',
            'master',
            'master',
        ]);
        expect(getAgentSectionRenderArtifacts()).toEqual([]);
        expect(getTrack('track-room')).toEqual(roomBefore);

        await redo();
        expect(['track-kick', 'track-snare', 'track-hats'].map((id) => getTrack(id).outputId)).toEqual([
            drumBusId,
            drumBusId,
            drumBusId,
        ]);
        expect(getTrack(parallelBusId).gain).toBe(targetGain);
        expect(getAgentSectionRenderArtifacts().map((artifact) => artifact.sectionId)).toEqual([
            'section-verse-one',
            'section-chorus-one',
        ]);
        expect(getTrack('track-room')).toEqual(roomBefore);
    });

    it('normalizes the hosted provider to the same semantic EX-11 batch', async () => {
        setEx11Project();
        useEx11HostedFixture();

        await sendChatMessage(
            'Build the close-drum and parallel buses, keep the room direct, trim the parallel return 1.5 dB, then render the first verse and chorus as a comparison.'
        );

        expect(runtimeMocks.fetch).toHaveBeenCalledTimes(2);
        const hostedMessage = getHostedUserMessage(getHostedRequestBody());
        expect(hostedMessage).toContain('drumRenderComparisonCapability');
        expect(hostedMessage).toContain('track-room');
        const confirmation = getPendingActionConfirmation(
            chatStore.value?.messages.find((message) => message.pendingActionConfirmationId)
                ?.pendingActionConfirmationId ?? ''
        );
        expect(confirmation?.actions.map((action) => action.type)).toEqual([
            'createBus',
            'setTrackOutput',
            'setTrackOutput',
            'setTrackOutput',
            'createBus',
            'addDevice',
            'setDeviceParameter',
            'addSend',
            'setTrackGain',
            'renderProjectSections',
        ]);

        await expect(confirmPendingChatActions({ confirmationId: confirmation?.id ?? '' })).resolves.toEqual({
            status: 'executed',
        });
        expect(getAgentSectionRenderArtifacts().map((artifact) => artifact.sectionId)).toEqual([
            'section-verse-one',
            'section-chorus-one',
        ]);
        expect(getTrack('track-room').outputId).toBe('master');
    });

    it('keeps grouped redo retryable when the protected room route changes after undo', async () => {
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
        await confirmPendingChatActions({ confirmationId: confirmation.id });
        await undo();
        trackStore.set({
            tracks: (trackStore.value?.tracks ?? []).map((track) =>
                track.id === 'track-room' ? { ...track, outputId: 'track-bass' } : track
            ),
            selectedTrackId: null,
            ghostClips: [],
        });
        const collaboratorState = structuredClone(trackStore.value?.tracks ?? []);
        const futureBefore = structuredClone(undoStore.value?.future ?? []);

        await redo();

        expect(trackStore.value?.tracks).toEqual(collaboratorState);
        expect(getAgentSectionRenderArtifacts()).toEqual([]);
        expect(runtimeMocks.renderOffline).toHaveBeenCalledTimes(2);
        expect(undoStore.value?.future).toEqual(futureBefore);
    });

    it('keeps grouped redo retryable when a collaborator claims a reserved bus name after undo', async () => {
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
        await confirmPendingChatActions({ confirmationId: confirmation.id });
        await undo();
        const collaboratorBus = createTrack('track-collaborator-drum-bus', 'Drum Bus');
        const collaboratorTracks = trackStore.value?.tracks ?? [];
        trackStore.set({
            tracks: [...collaboratorTracks, collaboratorBus],
            selectedTrackId: null,
            ghostClips: [],
        });
        const collaboratorState = structuredClone(trackStore.value?.tracks ?? []);
        const futureBefore = structuredClone(undoStore.value?.future ?? []);

        await redo();

        expect(trackStore.value?.tracks).toEqual(collaboratorState);
        expect(getAgentSectionRenderArtifacts()).toEqual([]);
        expect(runtimeMocks.renderOffline).toHaveBeenCalledTimes(2);
        expect(undoStore.value?.future).toEqual(futureBefore);
    });

    it('rejects provider omission and target enlargement before confirmation', async () => {
        setEx11Project();
        useEx11HostedFixture((plan) => plan.filter((call) => call.name !== 'setTrackGain'));

        await sendChatMessage(EX11_PROMPT);

        expect(chatStore.value?.messages.some((message) => message.pendingActionConfirmationId)).toBe(false);
        expect(trackStore.value?.tracks.some((track) => track.name === 'Drum Bus')).toBe(false);
        expect(getAgentSectionRenderArtifacts()).toEqual([]);

        clearAiHistory();
        clearPendingActionConfirmations();
        chatStore.set({ messages: [], isGenerating: false, enableReasoning: true, chatMode: 'prompt' });
        useEx11HostedFixture((plan) => [
            ...plan,
            { name: 'setTrackOutput', arguments: { trackId: 'track-bass', outputId: '$drum-bus' } },
        ]);

        await sendChatMessage(EX11_PROMPT);

        expect(chatStore.value?.messages.some((message) => message.pendingActionConfirmationId)).toBe(false);
        expect(getTrack('track-bass').outputId).toBe('master');
    });

    it('rejects unavailable room and section scope before the provider can propose a write', async () => {
        setEx11Project();
        const room = getTrack('track-room');
        trackStore.set({
            tracks: (trackStore.value?.tracks ?? []).map((track) =>
                track.id === room.id ? { ...track, outputId: 'track-bass' } : track
            ),
            selectedTrackId: null,
            ghostClips: [],
        });
        useEx11WebLlmFixture();

        await sendChatMessage(EX11_PROMPT);

        expect(chatStore.value?.messages.some((message) => message.pendingActionConfirmationId)).toBe(false);
        expect(getTrack('track-room').outputId).toBe('track-bass');
        expect(getAgentSectionRenderArtifacts()).toEqual([]);
    });

    /**
     * `beforeEach` wires `failProjectInspection` on `agentProjectInspectionPort`,
     * so `inspectAgentProjectDivergence` answers `ambiguous-same-object` for any
     * settled post-proposal revision change (including an edit to an unrelated
     * track such as `Bass DI`).
     */
    it('aborts the whole EX-11 batch with ambiguous-same-object divergence when project inspection fails after a post-proposal change', async () => {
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
        trackStore.set({
            tracks: (trackStore.value?.tracks ?? []).map((track) =>
                track.id === 'track-snare' ? { ...track, outputId: 'track-bass' } : track
            ),
            selectedTrackId: null,
            ghostClips: [],
        });
        flushFixtureStorageOwner('tracks');
        const collaboratorState = structuredClone(trackStore.value?.tracks ?? []);

        const result = await confirmPendingChatActions({ confirmationId: confirmation.id });

        expect(result).toMatchObject({ status: 'invalidated' });
        if (result.status !== 'invalidated') {
            throw new Error(`Expected invalidated confirmation, received ${result.status}`);
        }
        expect(result.reason).toBe(AMBIGUOUS_SAME_OBJECT_DIVERGENCE_REASON);
        expect(trackStore.value?.tracks).toEqual(collaboratorState);
        expect(trackStore.value?.tracks.some((track) => track.name === 'Drum Bus')).toBe(false);
        expect(getAgentSectionRenderArtifacts()).toEqual([]);
        expect(runtimeMocks.renderOffline).not.toHaveBeenCalled();
        expect(undoStore.value?.past).toEqual([]);
    });

    it('revalidates and requests reapproval for EX-11 when an unrelated track is renamed with project inspection configured', async () => {
        setEx11Project();
        agentProjectInspectionPort.setProvider(captureAgentProjectInspectionState);
        useEx11WebLlmFixture();
        await sendChatMessage(EX11_PROMPT);
        const confirmation = getPendingActionConfirmation(
            chatStore.value?.messages.find((message) => message.pendingActionConfirmationId)
                ?.pendingActionConfirmationId ?? ''
        );
        if (!confirmation) {
            throw new Error('Expected EX-11 confirmation');
        }
        trackStore.set({
            tracks: (trackStore.value?.tracks ?? []).map((track) =>
                track.id === 'track-bass' ? { ...track, name: 'Bass DI Renamed' } : track
            ),
            selectedTrackId: null,
            ghostClips: [],
        });
        flushFixtureStorageOwner('tracks');
        const collaboratorState = structuredClone(trackStore.value?.tracks ?? []);

        const result = await confirmPendingChatActions({ confirmationId: confirmation.id });

        expect(result).toEqual({
            status: 'reapproval_required',
            divergence: {
                kind: 'non-overlapping',
                mayReapply: true,
                repairCandidates: [],
                targetIds: [],
            },
        });
        expect(trackStore.value?.tracks).toEqual(collaboratorState);
        expect(trackStore.value?.tracks.some((track) => track.name === 'Drum Bus')).toBe(false);
        expect(getAgentSectionRenderArtifacts()).toEqual([]);
        expect(runtimeMocks.renderOffline).not.toHaveBeenCalled();
        expect(undoStore.value?.past).toEqual([]);
    });

    it('invalidates EX-11 naming only the changed routed target when project inspection is configured', async () => {
        setEx11Project();
        agentProjectInspectionPort.setProvider(captureAgentProjectInspectionState);
        useEx11WebLlmFixture();
        await sendChatMessage(EX11_PROMPT);
        const confirmation = getPendingActionConfirmation(
            chatStore.value?.messages.find((message) => message.pendingActionConfirmationId)
                ?.pendingActionConfirmationId ?? ''
        );
        if (!confirmation) {
            throw new Error('Expected EX-11 confirmation');
        }
        trackStore.set({
            tracks: (trackStore.value?.tracks ?? []).map((track) =>
                track.id === 'track-snare' ? { ...track, outputId: 'track-bass' } : track
            ),
            selectedTrackId: null,
            ghostClips: [],
        });
        flushFixtureStorageOwner('tracks');
        const collaboratorState = structuredClone(trackStore.value?.tracks ?? []);

        const result = await confirmPendingChatActions({ confirmationId: confirmation.id });

        expect(result).toEqual({
            status: 'invalidated',
            reason: AMBIGUOUS_SAME_OBJECT_DIVERGENCE_REASON,
            divergence: {
                kind: 'ambiguous-same-object',
                mayReapply: false,
                repairCandidates: [{ kind: 'review-ambiguous-target', targetIds: ['track-snare'] }],
                targetIds: ['track-snare'],
            },
        });
        expect(trackStore.value?.tracks).toEqual(collaboratorState);
        expect(trackStore.value?.tracks.some((track) => track.name === 'Drum Bus')).toBe(false);
        expect(getAgentSectionRenderArtifacts()).toEqual([]);
        expect(runtimeMocks.renderOffline).not.toHaveBeenCalled();
        expect(undoStore.value?.past).toEqual([]);
    });

    it('keeps grouped undo retryable when a collaborator changes the parallel fader', async () => {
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
        await confirmPendingChatActions({ confirmationId: confirmation.id });
        const parallelAction = confirmation.actions.find(
            (action) => action.type === 'createBus' && action.payload.name === 'Parallel Compression'
        );
        if (parallelAction?.type !== 'createBus' || !parallelAction.payload.busId) {
            throw new Error('Expected EX-11 Parallel Compression identity');
        }
        const parallelBusId = parallelAction.payload.busId;
        trackStore.set({
            tracks: (trackStore.value?.tracks ?? []).map((track) =>
                track.id === parallelBusId ? { ...track, gain: 0.42 } : track
            ),
            selectedTrackId: null,
            ghostClips: [],
        });
        const collaboratorState = structuredClone(trackStore.value?.tracks ?? []);
        const artifactIds = getAgentSectionRenderArtifacts().map((artifact) => artifact.jobId);

        await undo();

        expect(trackStore.value?.tracks).toEqual(collaboratorState);
        expect(getAgentSectionRenderArtifacts().map((artifact) => artifact.jobId)).toEqual(artifactIds);
        expect(undoStore.value?.past).toHaveLength(10);
        expect(undoStore.value?.future).toEqual([]);

        trackStore.set({
            tracks: (trackStore.value?.tracks ?? []).map((track) =>
                track.id === parallelBusId ? { ...track, gain: 10 ** (-1.5 / 20) } : track
            ),
            selectedTrackId: null,
            ghostClips: [],
        });
        await undo();
        expect(trackStore.value?.tracks.some((track) => track.id === parallelBusId)).toBe(false);
        expect(getAgentSectionRenderArtifacts()).toEqual([]);
    });
});
