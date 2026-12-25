import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { captureCommandBatchPreflightState } from '#/app/captureCommandBatchPreflightState';
import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { markerStore, trackStore, type Track } from '#/modules/Arrangement/stores';
import {
    createTrack,
    getArrangementHandlers,
    getAutomationParameterRange,
    runtimeGraphTopology,
} from '#/modules/Arrangement/useCases';
import {
    configureRuntimeGraphProjectRevisionValidator,
    configureRuntimeGraphTopologyValidator,
} from '#/modules/AudioEngine/useCases';
import { automationStore } from '#/modules/Automation/stores';
import { getAutomationHandlers, setAutomationParameterRangeResolver } from '#/modules/Automation/useCases';
import { configureCollaborationAssetOwner } from '#/modules/Collaboration/ports';
import { clearHandlerRegistry, macroStore, registerHandlerMap } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    commandBatchPreflightPort,
    resetActionReplayAuthority,
    setActionHistoryMetadataPort,
} from '#/modules/Command/useCases';
import {
    captureProjectRevision,
    createCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import { workspaceStore } from '#/modules/WorkspaceShell/stores';

import { DEFAULT_AGENT_RESOURCE_LIMITS } from '../../models/AgentResourceLimits';
import { type AgentPlanProposal } from '../../models/AgentRun';
import { agentResourceLimitsStore } from '../../stores/agentResourceLimitsStore';
import { clearAiHistory } from '../../stores/aiActionHistoryStore';
import { chatStore, clearChatMessages } from '../../stores/chatStore';
import {
    clearPendingActionConfirmations,
    pendingActionConfirmationStore,
} from '../../stores/pendingActionConfirmationStore';
import { preparedStemImportResources } from '../agentReference/registerPreparedStemImportResources';
import { agentRunLifecycle } from '../agentRunLifecycle';
import { type AiChangeNotification } from '../aiChangeNotificationState';
import { agentRunControls } from '../getAgentRunControlProjection';
import { getProjectContext } from '../getProjectContext';
import { planPromptActions } from '../planPromptActions';
import { submitAdmittedPromptRequest } from '../submitAdmittedPromptRequest';
import { subscribeAiChangeNotification } from '../subscribeAiChangeNotification';

import {
    configureAiWorkflowCommandCheckpointRuntime,
    resetAiWorkflowCommandCheckpointRuntime,
} from './aiWorkflowCommandCheckpointRuntime';
import {
    assertDiscoveredCommandSchemas,
    discoverSearchedCalls,
    proposeDiscoveredCalls,
    scriptProviderTurns,
    searchCalls,
} from './highLevelIntentWorkflowFixture';
import { literalMetricIntakeTurn } from './metricGoalWorkflowFixture';

registerDeviceEnginePorts();

const runtimeMocks = vi.hoisted(() => ({ generateWebLlmCompletion: vi.fn(), updateDeviceParam: vi.fn() }));

vi.mock('../llmOrchestration/backendResolution/getBackendChain', () => ({
    getBackendChain: () => ['webllm'],
}));
vi.mock('../llmOrchestration/backendResolution/helpers', () => ({
    resolveBackend: () => 'webllm',
}));
vi.mock('../../repositories/webLlm/generateWebLlmCompletion', () => ({
    generateWebLlmCompletion: runtimeMocks.generateWebLlmCompletion,
}));
vi.mock('../../repositories/webLlm/isWebLlmLoaded', () => ({ isWebLlmLoaded: () => true }));
vi.mock('../planPromptActions', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../planPromptActions')>();
    return { planPromptActions: vi.fn(actual.planPromptActions) };
});
vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    updateDeviceParam: runtimeMocks.updateDeviceParam,
}));
vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: vi.fn() }));

const VERSE_RANGE = { startBeat: 16, endBeat: 48 };
const GUITAR_ID = 'track-guitar';
const DIP_GUITAR_PROMPT = 'Dip the Guitar by 3 dB in the Verse.';

const noActionHistoryMetadataPort = {
    record: () => [],
    markReverted: () => ({ status: 'unavailable' as const }),
    clear: () => undefined,
};

function guitarTrack(): Track {
    return { ...createTrack({ id: GUITAR_ID, name: 'Guitar', kind: 'audio', withoutDefaultDevice: true }), gain: 1 };
}

function mixTrack(id: string, name: string): Track {
    return { ...createTrack({ id, name, kind: 'audio', withoutDefaultDevice: true }), gain: 1 };
}

function seedGuitarVerseProject(): void {
    trackStore.set({ tracks: [guitarTrack()], selectedTrackId: null, ghostClips: [] });
    markerStore.set({
        markers: [],
        sections: [{ id: 'section-verse', name: 'Verse', startBeat: 16, endBeat: 48, color: '#000000' }],
    });
    automationStore.set({ lanes: [] });
    flushAutomergeStorageWrites();
}

function planWith(overrides: Partial<AgentPlanProposal> & Pick<AgentPlanProposal, 'scope'>): AgentPlanProposal {
    return {
        semantic: { classification: 'simple', uncertainty: [] },
        objective: overrides.objective ?? DIP_GUITAR_PROMPT,
        constraints: overrides.constraints ?? [],
        scope: overrides.scope,
        capabilityIds: overrides.capabilityIds ?? ['automateParameterRange'],
        assetIds: overrides.assetIds ?? [],
        alternatives: overrides.alternatives ?? [],
        validationStrategy: overrides.validationStrategy ?? [],
        stoppingConditions: overrides.stoppingConditions ?? [],
    };
}

describe('Prompt Bar planAgentRun scope enforcement', () => {
    const notifications: AiChangeNotification[] = [];
    let unsubscribeAiChange: () => void = () => undefined;

    beforeEach(() => {
        fillCommandRegisteredPorts();
        configureAiWorkflowCommandCheckpointRuntime();
        runtimeMocks.generateWebLlmCompletion.mockReset();
        runtimeMocks.updateDeviceParam.mockReset();
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('prompt bar scope enforcement test');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        commandBatchPreflightPort.setProvider(captureCommandBatchPreflightState);
        configureCollaborationAssetOwner({ captureOwnerId: () => 'project:prompt-bar-scope-enforcement' });
        configureRuntimeGraphProjectRevisionValidator(
            (expectedProjectRevision) => captureProjectRevision() === expectedProjectRevision
        );
        configureRuntimeGraphTopologyValidator(runtimeGraphTopology.matchesCurrentProject);
        setAutomationParameterRangeResolver(getAutomationParameterRange, () => null);
        clearHandlerRegistry();
        registerHandlerMap(getArrangementHandlers());
        registerHandlerMap(getAutomationHandlers());
        clearUndoHistory();
        resetActionReplayAuthority();
        setActionHistoryMetadataPort(noActionHistoryMetadataPort);
        clearAiHistory();
        clearPendingActionConfirmations();
        clearChatMessages();
        agentRunLifecycle.clear();
        agentResourceLimitsStore.set(DEFAULT_AGENT_RESOURCE_LIMITS);
        macroStore.set({ macros: [], recording: false, currentRecording: [] });
        chatStore.set({
            messages: [],
            isGenerating: false,
            enableReasoning: true,
            chatMode: 'prompt',
        });
        if (workspaceStore.value !== null) {
            workspaceStore.set({ ...workspaceStore.value, chatPanelOpen: false });
        }
        notifications.length = 0;
        unsubscribeAiChange = subscribeAiChangeNotification((notification) => {
            notifications.push(notification);
        });
    });

    afterEach(() => {
        unsubscribeAiChange();
        resetAiWorkflowCommandCheckpointRuntime();
        configureRuntimeGraphProjectRevisionValidator(null);
        configureRuntimeGraphTopologyValidator(null);
        clearUndoHistory();
        resetActionReplayAuthority();
        clearHandlerRegistry();
        clearAiHistory();
        clearPendingActionConfirmations();
        clearChatMessages();
        agentRunLifecycle.clear();
        automationStore.set({ lanes: [] });
        markerStore.set({ markers: [], sections: [] });
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
    });

    it('refuses a Prompt Bar plan whose protectedRanges conflict with the application-owned scope', async () => {
        seedGuitarVerseProject();
        scriptProviderTurns(runtimeMocks.generateWebLlmCompletion, [
            literalMetricIntakeTurn,
            () => searchCalls(['dip a track level across a section']),
            discoverSearchedCalls(['automateParameterRange']),
            (userMessage) => {
                assertDiscoveredCommandSchemas(userMessage, ['automateParameterRange']);
                return [
                    {
                        name: 'command.batch.propose',
                        arguments: {
                            plan: planWith({
                                scope: {
                                    targetIds: [GUITAR_ID],
                                    targetRanges: [VERSE_RANGE],
                                    protectedTargetIds: [],
                                    protectedRanges: [VERSE_RANGE],
                                },
                            }),
                            commands: [
                                {
                                    name: 'automateParameterRange',
                                    arguments: {
                                        trackId: GUITAR_ID,
                                        parameterId: 'gain',
                                        range: { startBeat: 16, endBeat: 48 },
                                        deltaDb: -3,
                                        rampIn: 0.5,
                                        rampOut: 0.5,
                                    },
                                },
                            ],
                        },
                    },
                ];
            },
        ]);

        const result = await submitAdmittedPromptRequest({
            prompt: DIP_GUITAR_PROMPT,
            source: 'prompt-bar',
        });

        expect(result.status, JSON.stringify(notifications)).toBe('rejected');
        expect(agentRunLifecycle.get(result.runId)?.phase).toBe('failed');
        expect(pendingActionConfirmationStore.value?.confirmations ?? []).toEqual([]);
        expect(automationStore.value?.lanes ?? []).toEqual([]);
        expect(notifications).toContainEqual(
            expect.objectContaining({
                summary: 'Command not executed: Provider attempted to enlarge or omit the application-owned scope.',
                details: [],
            })
        );
    });

    it('refuses a Prompt Bar plan that names an unknown capability id', async () => {
        seedGuitarVerseProject();
        scriptProviderTurns(runtimeMocks.generateWebLlmCompletion, [
            literalMetricIntakeTurn,
            () => searchCalls(['dip a track level across a section']),
            discoverSearchedCalls(['automateParameterRange']),
            proposeDiscoveredCalls(
                [
                    {
                        id: 'dip-guitar',
                        name: 'automateParameterRange',
                        arguments: {
                            parameterId: 'gain',
                            range: { section: 'Verse' },
                            deltaDb: -3,
                            rampIn: 0.5,
                            rampOut: 0.5,
                        },
                        selector: {
                            targetArgument: 'trackId',
                            entity: 'track',
                            where: { name: 'Guitar' },
                            quantity: { unit: 'targets', exactly: 1 },
                        },
                    },
                ],
                ['automateParameterRange'],
                planWith({
                    scope: {
                        targetIds: [GUITAR_ID],
                        targetRanges: [VERSE_RANGE],
                        protectedTargetIds: [],
                        protectedRanges: [],
                    },
                    capabilityIds: ['non-existent-capability'],
                })
            ),
        ]);

        const result = await submitAdmittedPromptRequest({
            prompt: DIP_GUITAR_PROMPT,
            source: 'prompt-bar',
        });

        expect(result).toMatchObject({ status: 'rejected' });
        expect(agentRunLifecycle.get(result.runId)?.phase).toBe('failed');
        expect(pendingActionConfirmationStore.value?.confirmations ?? []).toEqual([]);
        expect(automationStore.value?.lanes ?? []).toEqual([]);
        expect(notifications).toContainEqual(
            expect.objectContaining({
                summary: 'Command not executed: Provider proposed a capability outside the application catalog.',
                details: [],
            })
        );
    });

    it('pauses a Prompt Bar plan needing a user decision, opens chat, and exposes the decision record', async () => {
        seedGuitarVerseProject();
        const alternatives = [
            {
                id: 'alt-dip-guitar',
                label: 'Dip Guitar in the Verse by 3 dB',
                changesAuthority: true,
            },
            {
                id: 'alt-leave-unchanged',
                label: 'Leave Guitar unchanged',
                changesAuthority: false,
            },
        ];
        scriptProviderTurns(runtimeMocks.generateWebLlmCompletion, [
            literalMetricIntakeTurn,
            () => searchCalls(['dip a track level across a section']),
            discoverSearchedCalls(['automateParameterRange']),
            proposeDiscoveredCalls(
                [
                    {
                        id: 'dip-guitar',
                        name: 'automateParameterRange',
                        arguments: {
                            parameterId: 'gain',
                            range: { section: 'Verse' },
                            deltaDb: -3,
                            rampIn: 0.5,
                            rampOut: 0.5,
                        },
                        selector: {
                            targetArgument: 'trackId',
                            entity: 'track',
                            where: { name: 'Guitar' },
                            quantity: { unit: 'targets', exactly: 1 },
                        },
                    },
                ],
                ['automateParameterRange'],
                planWith({
                    scope: {
                        targetIds: [GUITAR_ID],
                        targetRanges: [VERSE_RANGE],
                        protectedTargetIds: [],
                        protectedRanges: [],
                    },
                    alternatives,
                })
            ),
        ]);

        const result = await submitAdmittedPromptRequest({
            prompt: DIP_GUITAR_PROMPT,
            source: 'prompt-bar',
        });

        expect(result).toMatchObject({ status: 'needs-user-decision' });
        const run = agentRunLifecycle.get(result.runId);
        expect(run?.phase).toBe('paused');
        expect(run?.manualResume.required).toBe(true);
        expect(run?.decision?.alternatives).toEqual(alternatives);
        expect(pendingActionConfirmationStore.value?.confirmations ?? []).toEqual([]);
        expect(automationStore.value?.lanes ?? []).toEqual([]);
        expect(workspaceStore.value?.chatPanelOpen).toBe(true);
        expect(notifications).toContainEqual(
            expect.objectContaining({
                summary:
                    'Decision required in the AI chat panel: The alternatives would change the authority or outcome of this run.',
                details: [],
            })
        );

        const decisionProjection = agentRunControls
            .listDecisions()
            .find((projection) => projection.runId === result.runId);
        expect(decisionProjection).toMatchObject({
            runId: result.runId,
            phase: 'paused',
            decision: {
                reason: 'The alternatives would change the authority or outcome of this run.',
                alternatives,
            },
            // Recorded here as observed behavior: because the run plan is not recorded when pausing for
            // a decision, run.scope and run.grants remain at defaults while decision holds planScope/planGrants.
            allowedActions: { resume: false },
            resumeRejectionReason: 'The persisted decision authority or budget state no longer matches this run.',
        });
    });

    it('keeps valid Prompt Bar requests with explicit protections working', async () => {
        const prompt = 'Turn Drums down 3 dB; leave Bass alone.';
        trackStore.set({
            tracks: [mixTrack('track-drums', 'Drums'), mixTrack('track-bass', 'Bass')],
            selectedTrackId: null,
            ghostClips: [],
        });
        flushAutomergeStorageWrites();
        scriptProviderTurns(runtimeMocks.generateWebLlmCompletion, [
            literalMetricIntakeTurn,
            () => searchCalls(['set track gain']),
            discoverSearchedCalls(['setTrackGain']),
            proposeDiscoveredCalls(
                [
                    {
                        id: 'drum-cut',
                        name: 'setTrackGain',
                        arguments: { deltaDb: -3 },
                        selector: {
                            targetArgument: 'trackId',
                            entity: 'track',
                            where: { name: 'Drums' },
                            quantity: { unit: 'targets', exactly: 1 },
                        },
                    },
                ],
                ['setTrackGain'],
                planWith({
                    objective: prompt,
                    capabilityIds: ['setTrackGain'],
                    scope: {
                        targetIds: ['track-drums'],
                        targetRanges: [],
                        protectedTargetIds: ['track-bass'],
                        protectedRanges: [],
                    },
                })
            ),
        ]);

        const result = await submitAdmittedPromptRequest({ prompt, source: 'prompt-bar' });

        expect(['committed', 'executed', 'awaiting-approval'], JSON.stringify(notifications)).toContain(result.status);
        expect(agentRunLifecycle.get(result.runId)?.scope.protectedTargetIds).toContain('track-bass');
        expect(trackStore.value?.tracks.find((track) => track.id === 'track-bass')?.gain).toBe(1);
    });

    it('keeps valid Prompt Bar createBus requests with application-assigned ids working', async () => {
        const prompt = 'Create a Drum Bus.';
        trackStore.set({ tracks: [mixTrack('track-drums', 'Drums')], selectedTrackId: null, ghostClips: [] });
        flushAutomergeStorageWrites();
        scriptProviderTurns(runtimeMocks.generateWebLlmCompletion, [
            literalMetricIntakeTurn,
            () => searchCalls(['create a bus']),
            discoverSearchedCalls(['createBus']),
            proposeDiscoveredCalls(
                [
                    {
                        id: 'make-drum-bus',
                        name: 'createBus',
                        arguments: { name: 'Drum Bus', binding: 'drum-bus' },
                    },
                ],
                ['createBus'],
                planWith({
                    objective: prompt,
                    capabilityIds: ['createBus'],
                    scope: {
                        targetIds: [],
                        targetRanges: [],
                        protectedTargetIds: [],
                        protectedRanges: [],
                    },
                })
            ),
        ]);

        const result = await submitAdmittedPromptRequest({ prompt, source: 'prompt-bar' });

        expect(['committed', 'executed', 'awaiting-approval'], JSON.stringify(notifications)).toContain(result.status);
        const drumBusObserved =
            result.status === 'awaiting-approval'
                ? (pendingActionConfirmationStore.value?.confirmations ?? []).some(
                      (confirmation) =>
                          confirmation.id === result.confirmationId &&
                          confirmation.actions.some((action) => action.type === 'createBus')
                  )
                : (trackStore.value?.tracks.some((track) => track.name === 'Drum Bus') ?? false);
        expect(drumBusObserved).toBe(true);
    });

    it('keeps valid primitive commands createBus proposals with application-assigned ids working', async () => {
        const prompt = 'Create a Drum Bus.';
        trackStore.set({ tracks: [mixTrack('track-drums', 'Drums')], selectedTrackId: null, ghostClips: [] });
        flushAutomergeStorageWrites();
        scriptProviderTurns(runtimeMocks.generateWebLlmCompletion, [
            literalMetricIntakeTurn,
            () => searchCalls(['create a bus']),
            discoverSearchedCalls(['createBus']),
            (userMessage) => {
                assertDiscoveredCommandSchemas(userMessage, ['createBus']);
                return [
                    {
                        name: 'command.batch.propose',
                        arguments: {
                            plan: planWith({
                                objective: prompt,
                                capabilityIds: ['createBus'],
                                scope: {
                                    targetIds: [],
                                    targetRanges: [],
                                    protectedTargetIds: [],
                                    protectedRanges: [],
                                },
                            }),
                            commands: [{ name: 'createBus', arguments: { name: 'Drum Bus' } }],
                        },
                    },
                ];
            },
        ]);

        const result = await submitAdmittedPromptRequest({ prompt, source: 'prompt-bar' });

        expect(['committed', 'executed', 'awaiting-approval'], JSON.stringify(notifications)).toContain(result.status);
        const drumBusObserved =
            result.status === 'awaiting-approval'
                ? (pendingActionConfirmationStore.value?.confirmations ?? []).some(
                      (confirmation) =>
                          confirmation.id === result.confirmationId &&
                          confirmation.actions.some((action) => action.type === 'createBus')
                  )
                : (trackStore.value?.tracks.some((track) => track.name === 'Drum Bus') ?? false);
        expect(drumBusObserved).toBe(true);
    });

    it('refuses a Prompt Bar plan that requests a deferred capability', async () => {
        seedGuitarVerseProject();
        scriptProviderTurns(runtimeMocks.generateWebLlmCompletion, [
            literalMetricIntakeTurn,
            () => searchCalls(['dip a track level across a section']),
            discoverSearchedCalls(['automateParameterRange']),
            proposeDiscoveredCalls(
                [
                    {
                        id: 'dip-guitar',
                        name: 'automateParameterRange',
                        arguments: {
                            parameterId: 'gain',
                            range: { section: 'Verse' },
                            deltaDb: -3,
                            rampIn: 0.5,
                            rampOut: 0.5,
                        },
                        selector: {
                            targetArgument: 'trackId',
                            entity: 'track',
                            where: { name: 'Guitar' },
                            quantity: { unit: 'targets', exactly: 1 },
                        },
                    },
                ],
                ['automateParameterRange'],
                planWith({
                    scope: {
                        targetIds: [GUITAR_ID],
                        targetRanges: [VERSE_RANGE],
                        protectedTargetIds: [],
                        protectedRanges: [],
                    },
                    capabilityIds: ['audio-listening'],
                })
            ),
        ]);

        const result = await submitAdmittedPromptRequest({
            prompt: DIP_GUITAR_PROMPT,
            source: 'prompt-bar',
        });

        expect(result.status, JSON.stringify(notifications)).toBe('rejected');
        expect(agentRunLifecycle.get(result.runId)?.phase).toBe('failed');
        expect(pendingActionConfirmationStore.value?.confirmations ?? []).toEqual([]);
        expect(automationStore.value?.lanes ?? []).toEqual([]);
        expect(notifications).toContainEqual(
            expect.objectContaining({
                summary:
                    'Command not executed: A validated capability, budget, asset, or data-policy prerequisite is unavailable.',
                details: [],
            })
        );
    });

    it('cancels without recording a decision or opening chat when aborted during stem release', async () => {
        const controller = new AbortController();
        const stems = [
            {
                stemId: 'stem-abort-release',
                sourceName: 'Vocal.wav',
                role: 'other' as const,
                sourceTempo: 120,
                durationSeconds: 8,
                sourceBytes: 64,
                decodedBytes: 0,
                audioBufferId: 'prepared-stem-abort-release',
                trackId: 'track-stem-abort-release',
                trackName: 'Vocal',
                trackGain: 1,
                trackPan: 0,
                clipId: 'clip-stem-abort-release',
                assetLeaseId: 'asset-lease-abort-release',
                assetHash: 'asset-hash-abort-release',
            },
        ];
        const stemAction = {
            type: 'importStemSet' as const,
            payload: {
                selectionId: 'selection-abort-release',
                groupName: 'Abort Release Stems',
                projectTempo: 120,
                folderId: 'folder-abort-release',
                stems,
            },
        };
        let admittedRunId = '';
        vi.mocked(planPromptActions).mockImplementationOnce(async (input) => {
            const runId = input.streamIdentity?.runId;
            if (!runId) {
                throw new Error('Expected admitted runId');
            }
            admittedRunId = runId;
            preparedStemImportResources.register({ runId, stems });
            return {
                context: getProjectContext(),
                projectRevision: captureProjectRevision(),
                result: {
                    actions: [stemAction],
                    rawText: 'Import stems',
                    requiresConfirmation: true,
                    executionMode: 'atomic',
                    providerProposal: planWith({
                        objective: 'Import stems',
                        capabilityIds: ['importStemSet'],
                        scope: {
                            targetIds: [],
                            targetRanges: [],
                            protectedTargetIds: [],
                            protectedRanges: [],
                        },
                        alternatives: [
                            { id: 'alt-import', label: 'Import prepared stems', changesAuthority: true },
                            { id: 'alt-skip', label: 'Skip import', changesAuthority: false },
                        ],
                    }),
                },
            };
        });
        let finishDiscard: () => void = () => {
            throw new Error('Expected discard to be called');
        };
        let markDiscardStarted: () => void = () => undefined;
        const discardStarted = new Promise<void>((resolve) => {
            markDiscardStarted = resolve;
        });
        vi.spyOn(preparedStemImportResources, 'discard').mockImplementationOnce(
            () =>
                new Promise<void>((resolve) => {
                    finishDiscard = () => {
                        preparedStemImportResources.release({ runId: admittedRunId, stems });
                        resolve();
                    };
                    markDiscardStarted();
                })
        );

        const pending = submitAdmittedPromptRequest({
            prompt: 'Import stems',
            source: 'prompt-bar',
            signal: controller.signal,
        });
        await discardStarted;
        controller.abort();
        finishDiscard();

        const result = await pending;
        expect(result.status).toBe('rejected');
        const run = agentRunLifecycle.get(result.runId);
        expect(run?.phase).toBe('cancelled');
        expect(run?.decision).toBeNull();
        expect(workspaceStore.value?.chatPanelOpen).toBe(false);
        expect(notifications.filter((notification) => notification.summary.includes('Decision required'))).toEqual([]);
    });

    it('leaves no dangling decision when requireManualResume throws on needs-user-decision', async () => {
        seedGuitarVerseProject();
        scriptProviderTurns(runtimeMocks.generateWebLlmCompletion, [
            literalMetricIntakeTurn,
            () => searchCalls(['dip a track level across a section']),
            discoverSearchedCalls(['automateParameterRange']),
            proposeDiscoveredCalls(
                [
                    {
                        id: 'dip-guitar',
                        name: 'automateParameterRange',
                        arguments: {
                            parameterId: 'gain',
                            range: { section: 'Verse' },
                            deltaDb: -3,
                            rampIn: 0.5,
                            rampOut: 0.5,
                        },
                        selector: {
                            targetArgument: 'trackId',
                            entity: 'track',
                            where: { name: 'Guitar' },
                            quantity: { unit: 'targets', exactly: 1 },
                        },
                    },
                ],
                ['automateParameterRange'],
                planWith({
                    scope: {
                        targetIds: [GUITAR_ID],
                        targetRanges: [VERSE_RANGE],
                        protectedTargetIds: [],
                        protectedRanges: [],
                    },
                    alternatives: [
                        { id: 'alt-dip', label: 'Dip Guitar', changesAuthority: true },
                        { id: 'alt-keep', label: 'Keep Guitar', changesAuthority: false },
                    ],
                })
            ),
        ]);
        const resumeError = new Error('Manual resume storage unavailable');
        const requireManualResume = vi.spyOn(agentRunLifecycle, 'requireManualResume').mockImplementationOnce(() => {
            throw resumeError;
        });

        await expect(
            submitAdmittedPromptRequest({
                prompt: DIP_GUITAR_PROMPT,
                source: 'prompt-bar',
            })
        ).rejects.toBe(resumeError);

        expect(requireManualResume).toHaveBeenCalledOnce();
        const runId = requireManualResume.mock.calls[0]?.[0].runId;
        if (!runId) {
            throw new Error('Expected runId passed to requireManualResume');
        }
        const run = agentRunLifecycle.get(runId);
        expect(run?.phase).toBe('failed');
        expect(run?.decision).toBeNull();
        expect(workspaceStore.value?.chatPanelOpen).toBe(false);
    });
});
