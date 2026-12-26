import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
    configureAutomergeStoragePort,
    createAutomergeStorage,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { type ActionHandler, type AppAction } from '#/utils/handlerContract';

import {
    fillCommandDeviceVersionsPort,
    fillCommandProjectRevisionPort,
    fillCommandTrackDefaultsPort,
    fillProductionBriefAdmissionPort,
    fillUndoReplayPreparationPort,
} from '../../__tests__/fillRegisteredPorts';
import { createEmptyTree } from '../../models/UndoTree';
import { clearHandlerRegistry, registerHandlerMap } from '../../stores/handlerRegistry';
import { undoStore } from '../../stores/undo-store-facade';
import { undoStore as undoHistoryStore } from '../../stores/undoStore';
import { undoTreeStore } from '../../stores/undoTree';
import { registerInMemoryCommandBatchIdempotency } from '../../testing/registerInMemoryCommandBatchIdempotency';
import { type ActionHistoryMetadata } from '../actionHistoryMetadataPort';
import { commandBatchPreflightPort } from '../commandBatchPreflightPort';
import { commandProjectRevisionPort } from '../commandProjectRevisionPort';
import { compileVersionedCommandBatchEnvelope } from '../compileVersionedCommandBatchEnvelope';
import { createExecutionCommandEnvelope } from '../createExecutionCommandEnvelope';
import { createVerifiedBatchReceipt } from '../createVerifiedBatchReceipt';
import { createVersionedCommandReceipt } from '../createVersionedCommandReceipt';
import { getCommandBatchContentHash } from '../getCommandBatchContentHash';
import { parseStoredVerifiedBatchReceipt } from '../parseStoredVerifiedBatchReceipt';
import { parseVersionedCommandBatchEnvelope } from '../parseVersionedCommandBatchEnvelope';

import { executeApprovedVersionedCommandBatchEnvelope as executeVersionedCommandBatchEnvelope } from './commandApprovalTestFixture';

type SetTrackGainAction = Extract<AppAction, { type: 'setTrackGain' }>;
type SetTrackPanAction = Extract<AppAction, { type: 'setTrackPan' }>;
type RenderProjectSectionsAction = Extract<AppAction, { type: 'renderProjectSections' }>;
type AddMarkerAction = Extract<AppAction, { type: 'addMarker' }>;
type RemoveMarkerAction = Extract<AppAction, { type: 'removeMarker' }>;
type RemoveRenderedProjectSectionsAction = Extract<AppAction, { type: 'removeRenderedProjectSections' }>;

const GAIN_COMMAND_ID = '11111111-1111-4111-8111-111111111111';
const PAN_COMMAND_ID = '22222222-2222-4222-8222-222222222222';
// A durable batch writes the project edit, then journals its receipt in project truth.
const PROJECT_COMMIT_AND_JOURNAL_MUTATIONS = 2;
const REVISION_PROVIDER_UNAVAILABLE = 'revision provider unavailable';

function unavailableRevisionProvider(): string {
    throw new Error(REVISION_PROVIDER_UNAVAILABLE);
}

const JOURNALED_RECEIPT_HEADS_WARNING =
    'Resulting project heads are omitted because the verified receipt is itself journaled in project truth.';

const mocks = vi.hoisted(() => ({
    recordAction: vi.fn(),
    recordActionHistoryMetadata: vi.fn<(entry: ActionHistoryMetadata) => string[]>(() => []),
}));

vi.mock('#/modules/CrdtDocument/stores', () => ({
    agentProjectRepairStateStore: { value: null },
}));
vi.mock('../actionHistoryMetadataPort', () => ({
    actionHistoryMetadataPort: {
        record: mocks.recordActionHistoryMetadata,
        recordBatch: (entries: readonly ActionHistoryMetadata[]) =>
            entries.flatMap((entry) => mocks.recordActionHistoryMetadata(entry)),
    },
}));
vi.mock('../macro/recording/recordAction', () => ({ recordAction: mocks.recordAction }));

function revision(head: number): string {
    return JSON.stringify({
        documentIdentityEpoch: 1,
        mutationEpoch: head,
        documents: [{ docId: 'root', heads: [`head-${String(head)}`] }],
    });
}

function createHandler<Action extends AppAction>(input: {
    execute: ActionHandler<Action>['execute'];
    describe: ActionHandler<Action>['describe'];
    isNoop?: ActionHandler<Action>['isNoop'];
    validate?: ActionHandler<Action>['validate'];
}): ActionHandler<Action> {
    return {
        canReapplyAfterDivergence: () => true,
        execute: input.execute,
        describe: input.describe,
        isNoop: input.isNoop,
        requiresAbortCompensation: false,
        validate: input.validate ?? (() => true),
        undoable: true,
    };
}

function command(input: { action: AppAction; commandId: string; expectedEffect: string }) {
    return {
        ...createExecutionCommandEnvelope({
            action: input.action,
            expectedEffect: input.expectedEffect,
            normalizedProjectRevision: revision(0),
        }).envelope,
        commandId: input.commandId,
    };
}

function compileBatch(
    input: {
        dynamicAffectedTrackIds?: readonly string[];
        dynamicAffectedTargetIds?: readonly string[];
        protectedTargetIds?: readonly string[];
    } = {}
) {
    const commands = [
        command({
            action: {
                type: 'setTrackGain',
                payload: { trackId: 'track-vocal', gain: 0.8, expectedGain: 1 },
            },
            commandId: GAIN_COMMAND_ID,
            expectedEffect: 'Set the vocal gain to 0.8.',
        }),
        command({
            action: {
                type: 'setTrackPan',
                payload: { trackId: 'track-guitar', pan: -0.2, expectedPan: 0 },
            },
            commandId: PAN_COMMAND_ID,
            expectedEffect: 'Pan the guitar left.',
        }),
    ];
    return compileVersionedCommandBatchEnvelope({
        baseRevision: revision(0),
        batchId: 'batch-receipt',
        commands: commands.map((entry) => JSON.stringify(entry)),
        intent: 'Balance vocal and guitar',
        mode: 'commit',
        projectId: 'project-receipt',
        dynamicEffects:
            input.dynamicAffectedTargetIds || input.dynamicAffectedTrackIds
                ? {
                      affectedTrackIds: [...(input.dynamicAffectedTrackIds ?? [])],
                      affectedTargetIds: [...(input.dynamicAffectedTargetIds ?? [])],
                      commandEffects: [
                          {
                              commandId: PAN_COMMAND_ID,
                              effects: {
                                  affectedTrackIds: [...(input.dynamicAffectedTrackIds ?? [])],
                                  affectedTargetIds: [...(input.dynamicAffectedTargetIds ?? [])],
                              },
                          },
                      ],
                  }
                : undefined,
        protectedTargetIds: input.protectedTargetIds,
        runId: 'run-receipt',
    });
}

// The committed batch writes its two track edits and the project's own idempotency ledger record, nothing else.
function expectCommittedProjectDocument(projectDocument: Record<string, unknown>): void {
    expect(projectDocument).toEqual({
        trackGain: { value: 0.8 },
        trackPan: { value: -0.2 },
        commandBatchIdempotency: {
            records: [expect.objectContaining({ projectId: 'project-receipt', serializedReceipt: expect.any(String) })],
        },
    });
}

function receiptFrom(result: Awaited<ReturnType<typeof executeVersionedCommandBatchEnvelope>>) {
    expect(result).toHaveProperty('receipt');
    if (!('receipt' in result)) {
        throw new Error('Expected a verified batch receipt');
    }
    return result.receipt;
}

describe('verified batch receipt', () => {
    let mutationCount: number;
    let projectDocument: Record<string, unknown>;
    let gainStorage: ReturnType<typeof createAutomergeStorage<{ value: number }>>;
    let panStorage: ReturnType<typeof createAutomergeStorage<{ value: number }>>;
    let rejectObservedRevisionCapture: boolean;
    let protectedFingerprintChanged: boolean;
    let rejectPostconditions: boolean;
    let rejectResultingRevisionCapture: boolean;
    let removeRevisionProviderAfterPublication: boolean;

    function compileArtifactBatch(input: { renderAfterCommit?: () => void } = {}) {
        projectDocument = { markers: { ids: [] }, rendered: { jobIds: [] } };
        const markerStorage = createAutomergeStorage<{ ids: string[] }>('root', 'markers');
        const renderedStorage = createAutomergeStorage<{ jobIds: string[] }>('root', 'rendered');
        expect(markerStorage.hydrate?.()).toBe(true);
        expect(renderedStorage.hydrate?.()).toBe(true);
        const jobs = [
            {
                jobId: 'render-verse',
                sectionId: 'section-verse',
                sectionName: 'Verse',
                startBeat: 0,
                endBeat: 16,
                sampleRate: 48_000,
                tailSeconds: 2,
            },
        ];
        const renderAction: RenderProjectSectionsAction = {
            type: 'renderProjectSections',
            payload: { sectionIds: ['section-verse'], jobs },
        };
        const markerAction: AddMarkerAction = {
            type: 'addMarker',
            payload: { beat: 0, markerId: 'marker-render-start', name: 'Render start' },
        };
        registerHandlerMap({
            addMarker: createHandler<AddMarkerAction>({
                execute: () => markerStorage.set({ ids: ['marker-render-start'] }),
                describe: () => ({
                    label: 'Add render marker',
                    inverseAction: { type: 'removeMarker', payload: { markerId: 'marker-render-start' } },
                }),
            }),
            renderProjectSections: createHandler<RenderProjectSectionsAction>({
                execute: () => {
                    renderedStorage.set({ jobIds: ['render-verse'] });
                    let executionResult;
                    if (input.renderAfterCommit) {
                        executionResult = {
                            status: 'written' as const,
                            afterCommit: input.renderAfterCommit,
                            afterAmbiguousCommit: input.renderAfterCommit,
                        };
                    }
                    return executionResult;
                },
                describe: () => ({
                    label: 'Render Verse',
                    inverseAction: {
                        type: 'removeRenderedProjectSections',
                        payload: { sectionIds: ['section-verse'], jobs },
                    },
                }),
            }),
            removeMarker: createHandler<RemoveMarkerAction>({
                execute: () => markerStorage.set({ ids: [] }),
                describe: () => ({ label: 'Remove render marker', inverseAction: markerAction }),
            }),
            removeRenderedProjectSections: createHandler<RemoveRenderedProjectSectionsAction>({
                execute: () => renderedStorage.set({ jobIds: [] }),
                describe: () => ({ label: 'Remove rendered Verse', inverseAction: renderAction }),
            }),
        });
        commandBatchPreflightPort.setProvider(() => ({
            audioGraphValid: true,
            availableAssetHashes: [],
            availableAudioBufferIds: [],
            lockedRanges: [],
            projectId: 'project-receipt',
            projectInvariantsValid: true,
            targetFingerprints: { 'section-verse': 'section:section-verse' },
        }));
        const markerCommand = {
            ...createExecutionCommandEnvelope({
                action: markerAction,
                expectedEffect: 'Add a render-start marker.',
                normalizedProjectRevision: revision(0),
            }).envelope,
            commandId: GAIN_COMMAND_ID,
        };
        const renderCommand = {
            ...createExecutionCommandEnvelope({
                action: renderAction,
                expectedEffect: 'Render the Verse section.',
                normalizedProjectRevision: revision(0),
            }).envelope,
            commandId: PAN_COMMAND_ID,
        };
        return compileVersionedCommandBatchEnvelope({
            baseRevision: revision(0),
            batchId: 'batch-render-receipt',
            commands: [JSON.stringify(markerCommand), JSON.stringify(renderCommand)],
            intent: 'Render Verse',
            mode: 'commit',
            projectId: 'project-receipt',
            runId: 'run-render-receipt',
        });
    }

    function registerTestHandlers(
        input: {
            gainIsNoop?: boolean;
            panAfterCommit?: () => void;
            panIsNoop?: boolean;
            panValid?: boolean;
        } = {}
    ): void {
        registerHandlerMap({
            setTrackGain: createHandler<SetTrackGainAction>({
                execute: () => gainStorage.set({ value: 0.8 }),
                describe: () => ({
                    label: 'Set vocal gain',
                    inverseAction: {
                        type: 'setTrackGain',
                        payload: { trackId: 'track-vocal', gain: 1, expectedGain: 0.8 },
                    },
                }),
                isNoop: () => input.gainIsNoop === true,
            }),
            setTrackPan: createHandler<SetTrackPanAction>({
                execute: () => {
                    panStorage.set({ value: -0.2 });
                    return input.panAfterCommit
                        ? {
                              status: 'written' as const,
                              afterCommit: input.panAfterCommit,
                              afterAmbiguousCommit: input.panAfterCommit,
                          }
                        : undefined;
                },
                describe: () => ({
                    label: 'Pan guitar left',
                    inverseAction: {
                        type: 'setTrackPan',
                        payload: { trackId: 'track-guitar', pan: 0, expectedPan: -0.2 },
                    },
                }),
                isNoop: () => input.panIsNoop === true,
                validate: () => input.panValid !== false,
            }),
        });
    }

    beforeEach(() => {
        vi.clearAllMocks();
        fillProductionBriefAdmissionPort();
        fillUndoReplayPreparationPort();
        clearHandlerRegistry();
        registerInMemoryCommandBatchIdempotency();
        mutationCount = 0;
        rejectObservedRevisionCapture = false;
        protectedFingerprintChanged = false;
        rejectPostconditions = false;
        rejectResultingRevisionCapture = false;
        removeRevisionProviderAfterPublication = false;
        projectDocument = { trackGain: { value: 1 }, trackPan: { value: 0 } };
        configureAutomergeStoragePort({
            getDoc: () => projectDocument,
            getSemanticMessage: () => undefined,
            hasDoc: () => true,
            mutateDoc: ({ changeFn }) => {
                const draft = structuredClone(projectDocument);
                changeFn(draft);
                projectDocument = draft;
                mutationCount += 1;
                if (removeRevisionProviderAfterPublication) {
                    removeRevisionProviderAfterPublication = false;
                    commandProjectRevisionPort.setProvider(unavailableRevisionProvider);
                }
            },
        });
        gainStorage = createAutomergeStorage<{ value: number }>('root', 'trackGain');
        panStorage = createAutomergeStorage<{ value: number }>('root', 'trackPan');
        expect(gainStorage.hydrate?.()).toBe(true);
        expect(panStorage.hydrate?.()).toBe(true);
        let revisionCaptureCount = 0;
        fillCommandProjectRevisionPort();
        fillCommandDeviceVersionsPort();
        fillCommandTrackDefaultsPort();
        commandProjectRevisionPort.setProvider(() => {
            revisionCaptureCount += 1;
            if (rejectObservedRevisionCapture && revisionCaptureCount === 1) {
                throw new Error('base revision observer unavailable');
            }
            if (rejectResultingRevisionCapture && mutationCount > 0) {
                throw new Error('revision observer unavailable');
            }
            return revision(mutationCount);
        });
        commandBatchPreflightPort.setProvider(({ projectDocument: stagedDocument }) => ({
            audioGraphValid: true,
            availableAssetHashes: [],
            availableAudioBufferIds: [],
            lockedRanges: [],
            projectId: 'project-receipt',
            projectInvariantsValid: !(rejectPostconditions && stagedDocument !== undefined),
            targetFingerprints: {
                'automation-lane-hidden': 'automation:automation-lane-hidden',
                'track-dynamic-noop': 'track:track-dynamic-noop',
                'track-guitar': 'track:track-guitar',
                'track-protected':
                    protectedFingerprintChanged && stagedDocument !== undefined
                        ? 'protected:after'
                        : 'protected:before',
                'track-vocal': 'track:track-vocal',
            },
        }));
        registerTestHandlers();
    });

    afterEach(() => {
        undoTreeStore.set({ tree: createEmptyTree(), enabled: false });
        flushAutomergeStorageWrites();
        configureAutomergeStoragePort(null);
        clearHandlerRegistry();
    });

    it('returns one machine-readable receipt for the exact atomic Automerge outcome', async () => {
        const batch = compileBatch();
        const parsedBatch = parseVersionedCommandBatchEnvelope(batch.serialized, batch.authority);
        if (parsedBatch.status === 'invalid') {
            throw new Error(parsedBatch.reason);
        }
        const contentHash = await getCommandBatchContentHash(parsedBatch.envelope);

        const result = await executeVersionedCommandBatchEnvelope({
            authority: batch.authority,
            confirmed: true,
            serialized: batch.serialized,
        });

        expect(result.status).toBe('committed');
        expect(mutationCount).toBe(PROJECT_COMMIT_AND_JOURNAL_MUTATIONS);
        expectCommittedProjectDocument(projectDocument);
        expect(receiptFrom(result)).toMatchObject({
            schemaVersion: 2,
            contentHash,
            runId: 'run-receipt',
            batchId: 'batch-receipt',
            outcome: 'committed',
            atomicity: 'atomic',
            base: {
                normalizedRevision: revision(0),
                documents: [{ docId: 'root', heads: ['head-0'] }],
            },
            resulting: null,
            commandOutcomes: [
                {
                    commandId: GAIN_COMMAND_ID,
                    operation: 'setTrackGain',
                    outcome: 'committed',
                    affectedIds: ['track-vocal'],
                    compensationAvailable: true,
                },
                {
                    commandId: PAN_COMMAND_ID,
                    operation: 'setTrackPan',
                    outcome: 'committed',
                    affectedIds: ['track-guitar'],
                    compensationAvailable: true,
                },
            ],
            affectedIds: ['track-guitar', 'track-vocal'],
            createdBindings: [],
            warnings: [JOURNALED_RECEIPT_HEADS_WARNING],
            errors: [],
            links: { render: [], analysis: [] },
            compensation: {
                available: true,
                commandIds: [GAIN_COMMAND_ID, PAN_COMMAND_ID],
            },
            semanticDiff: {
                batchId: 'batch-receipt',
                summary: 'Balance vocal and guitar',
            },
            modelSummary: 'Committed 2 commands atomically, but resulting project heads are unavailable.',
        });
    });

    it('reports a complete no-op without claiming a commit or semantic diff', async () => {
        clearHandlerRegistry();
        registerTestHandlers({ gainIsNoop: true, panIsNoop: true });
        const batch = compileBatch();

        const result = await executeVersionedCommandBatchEnvelope({
            authority: batch.authority,
            confirmed: true,
            serialized: batch.serialized,
        });

        expect(result.status).toBe('no-op');
        expect(mutationCount).toBe(0);
        expect(receiptFrom(result)).toMatchObject({
            outcome: 'no-op',
            resulting: { normalizedRevision: revision(0) },
            commandOutcomes: [{ outcome: 'no-op' }, { outcome: 'no-op' }],
            affectedIds: [],
            errors: [],
            semanticDiff: null,
            modelSummary: 'No commands changed project state.',
        });
    });

    it('reports a whole-batch conflict with every command not applied', async () => {
        clearHandlerRegistry();
        registerTestHandlers({ panValid: false });
        const batch = compileBatch();

        const result = await executeVersionedCommandBatchEnvelope({
            authority: batch.authority,
            confirmed: true,
            serialized: batch.serialized,
        });

        expect(result.status).toBe('conflicted');
        expect(mutationCount).toBe(0);
        expect(receiptFrom(result)).toMatchObject({
            outcome: 'conflicted',
            commandOutcomes: [{ outcome: 'not-applied' }, { outcome: 'not-applied' }],
            affectedIds: [],
            errors: ['Action conflicts with current project state: setTrackPan'],
            semanticDiff: null,
            modelSummary: 'Batch outcome: conflicted; no project change is reported as successful.',
        });
    });

    it('distinguishes failed postcondition verification from an ordinary conflict', async () => {
        protectedFingerprintChanged = true;
        const batch = compileBatch({ protectedTargetIds: ['track-protected'] });

        const result = await executeVersionedCommandBatchEnvelope({
            authority: batch.authority,
            confirmed: true,
            serialized: batch.serialized,
        });

        expect(result.status).toBe('conflicted');
        expect(mutationCount).toBe(0);
        expect(projectDocument).toEqual({ trackGain: { value: 1 }, trackPan: { value: 0 } });
        expect(receiptFrom(result)).toMatchObject({
            outcome: 'verification-failed',
            commandOutcomes: [{ outcome: 'not-applied' }, { outcome: 'not-applied' }],
            errors: ['Command batch changed protected target: track-protected'],
            resulting: { normalizedRevision: revision(0) },
            semanticDiff: null,
            modelSummary: 'Verification failed; the project batch was not committed.',
        });
    });

    it('reports cancellation without a hidden committed prefix', async () => {
        const batch = compileBatch();

        const result = await executeVersionedCommandBatchEnvelope({
            authority: batch.authority,
            confirmed: true,
            serialized: batch.serialized,
            options: { shouldExecute: () => false },
        });

        expect(result.status).toBe('cancelled');
        expect(mutationCount).toBe(0);
        expect(receiptFrom(result)).toMatchObject({
            outcome: 'cancelled',
            commandOutcomes: [{ outcome: 'not-applied' }, { outcome: 'not-applied' }],
            affectedIds: [],
            errors: ['Batch execution authority was revoked'],
            modelSummary: 'Batch outcome: cancelled; no project change is reported as successful.',
        });
    });

    it('reports a durable commit with a failed non-atomic effect as partial', async () => {
        clearHandlerRegistry();
        const runtimeFailure = Object.assign(new Error('audio graph update failed'), {
            pendingEffect: {
                kind: 'runtime-graph' as const,
                reason: 'runtime graph revision is stale',
                remediation: 'retry' as const,
                state: 'pending' as const,
            },
        });
        registerTestHandlers({
            panAfterCommit: () => {
                throw runtimeFailure;
            },
        });
        const batch = compileBatch();

        const result = await executeVersionedCommandBatchEnvelope({
            authority: batch.authority,
            confirmed: true,
            serialized: batch.serialized,
        });

        expect(result.status).toBe('committed-with-warning');
        expect(mutationCount).toBe(PROJECT_COMMIT_AND_JOURNAL_MUTATIONS);
        const receipt = receiptFrom(result);
        expect(receipt).toMatchObject({
            outcome: 'partially-committed',
            atomicity: 'durable-atomic-with-non-atomic-effects',
            commandOutcomes: [{ outcome: 'committed' }, { outcome: 'committed' }],
            warnings: [
                'setTrackPan post-commit effect failed: audio graph update failed; runtime reconciliation failed: audio graph update failed',
                JOURNALED_RECEIPT_HEADS_WARNING,
            ],
            errors: [],
            pendingEffects: [
                {
                    commandId: PAN_COMMAND_ID,
                    kind: 'runtime-graph',
                    operation: 'setTrackPan',
                    reason: 'runtime graph revision is stale',
                    remediation: 'retry',
                    state: 'pending',
                },
            ],
            resulting: null,
            modelSummary: 'Committed 2 commands atomically, but at least one non-atomic follow-up effect failed.',
        });

        const restartedReceipt = parseStoredVerifiedBatchReceipt({
            baseRevision: revision(0),
            batchId: 'batch-receipt',
            commands: [
                { commandId: GAIN_COMMAND_ID, operation: 'setTrackGain' },
                { commandId: PAN_COMMAND_ID, operation: 'setTrackPan' },
            ],
            contentHash: receipt.contentHash,
            runId: 'run-receipt',
            serializedReceipt: JSON.stringify(receipt),
        });
        expect(restartedReceipt?.pendingEffects).toEqual([
            {
                commandId: PAN_COMMAND_ID,
                kind: 'runtime-graph',
                operation: 'setTrackPan',
                reason: 'runtime graph revision is stale',
                remediation: 'retry',
                state: 'pending',
            },
        ]);
        const legacyPartialReceipt: Partial<typeof receipt> = { ...receipt };
        delete legacyPartialReceipt.pendingEffects;
        expect(
            parseStoredVerifiedBatchReceipt({
                baseRevision: revision(0),
                batchId: 'batch-receipt',
                commands: [
                    { commandId: GAIN_COMMAND_ID, operation: 'setTrackGain' },
                    { commandId: PAN_COMMAND_ID, operation: 'setTrackPan' },
                ],
                contentHash: receipt.contentHash,
                runId: 'run-receipt',
                serializedReceipt: JSON.stringify(legacyPartialReceipt),
            })
        ).toBeNull();
        expect(
            parseStoredVerifiedBatchReceipt({
                baseRevision: revision(0),
                batchId: 'batch-receipt',
                commands: [
                    { commandId: GAIN_COMMAND_ID, operation: 'setTrackGain' },
                    { commandId: PAN_COMMAND_ID, operation: 'setTrackPan' },
                ],
                contentHash: receipt.contentHash,
                runId: 'run-receipt',
                serializedReceipt: JSON.stringify({
                    ...receipt,
                    pendingEffects: [
                        {
                            commandId: PAN_COMMAND_ID,
                            kind: 'runtime-graph',
                            operation: 'setTrackPan',
                            reason: 'runtime graph revision is stale',
                            remediation: 'manual-repair',
                            state: 'pending',
                        },
                    ],
                }),
            })
        ).toBeNull();
    });

    it('round-trips every producer-supported receipt family through storage parsing', async () => {
        const batch = compileBatch();
        const parsedBatch = parseVersionedCommandBatchEnvelope(batch.serialized, batch.authority);
        if (parsedBatch.status === 'invalid') {
            throw new Error(parsedBatch.reason);
        }
        const contentHash = await getCommandBatchContentHash(parsedBatch.envelope);
        type ProducerResult = Parameters<typeof createVerifiedBatchReceipt>[0]['result'];
        const actions: ProducerResult['actions'] = [
            {
                action: {
                    type: 'setTrackGain' as const,
                    payload: { trackId: 'track-vocal', gain: 0.8, expectedGain: 1 },
                },
                receipt: createVersionedCommandReceipt({ envelope: parsedBatch.envelope.commands[0]! }),
            },
            {
                action: {
                    type: 'setTrackPan' as const,
                    payload: { trackId: 'track-guitar', pan: -0.2, expectedPan: 0 },
                },
                receipt: createVersionedCommandReceipt({ envelope: parsedBatch.envelope.commands[1]! }),
            },
        ];
        const pendingEffect = {
            commandId: PAN_COMMAND_ID,
            kind: 'runtime-graph' as const,
            operation: 'setTrackPan' as const,
            reason: 'runtime graph revision is stale',
            remediation: 'retry' as const,
            state: 'pending' as const,
        };
        const cases: ReadonlyArray<{
            name: string;
            result: ProducerResult;
            resultingRevision: string;
            outcome:
                | 'committed'
                | 'committed-with-warning'
                | 'partially-committed'
                | 'executed'
                | 'executed-with-warning'
                | 'no-op'
                | 'ambiguous'
                | 'rejected'
                | 'conflicted'
                | 'cancelled'
                | 'failed'
                | 'verification-failed';
            atomicity: 'atomic' | 'durable-atomic-with-non-atomic-effects';
            commandOutcomes: Array<'committed' | 'executed' | 'no-op' | 'unknown' | 'not-applied'>;
            pendingEffects: unknown[];
        }> = [
            {
                name: 'committed',
                result: { status: 'committed', actions },
                resultingRevision: revision(1),
                outcome: 'committed',
                atomicity: 'atomic',
                commandOutcomes: ['committed', 'committed'],
                pendingEffects: [],
            },
            {
                name: 'committed observer warning',
                result: {
                    status: 'committed-with-warning',
                    actions,
                    warning: 'history observer unavailable',
                    warningDetails: [{ kind: 'observer', message: 'history observer unavailable' }],
                },
                resultingRevision: revision(1),
                outcome: 'committed-with-warning',
                atomicity: 'atomic',
                commandOutcomes: ['committed', 'committed'],
                pendingEffects: [],
            },
            {
                name: 'partially committed',
                result: {
                    status: 'committed-with-warning',
                    actions,
                    warning: 'runtime graph update failed',
                    warningDetails: [
                        {
                            kind: 'external-effect',
                            commandId: PAN_COMMAND_ID,
                            message: 'runtime graph update failed',
                            pendingEffect,
                        },
                    ],
                },
                resultingRevision: revision(1),
                outcome: 'partially-committed',
                atomicity: 'durable-atomic-with-non-atomic-effects',
                commandOutcomes: ['committed', 'committed'],
                pendingEffects: [pendingEffect],
            },
            {
                name: 'executed',
                result: { status: 'executed', actions },
                resultingRevision: revision(0),
                outcome: 'executed',
                atomicity: 'atomic',
                commandOutcomes: ['executed', 'executed'],
                pendingEffects: [],
            },
            {
                name: 'executed warning',
                result: {
                    status: 'executed-with-warning',
                    actions,
                    warning: 'transport event unavailable',
                    warningDetails: [
                        {
                            kind: 'external-effect',
                            commandId: GAIN_COMMAND_ID,
                            message: 'transport event unavailable',
                        },
                    ],
                },
                resultingRevision: revision(0),
                outcome: 'executed-with-warning',
                atomicity: 'atomic',
                commandOutcomes: ['executed', 'executed'],
                pendingEffects: [],
            },
            {
                name: 'no-op',
                result: { status: 'no-op', actions: [] },
                resultingRevision: revision(0),
                outcome: 'no-op',
                atomicity: 'atomic',
                commandOutcomes: ['no-op', 'no-op'],
                pendingEffects: [],
            },
            {
                name: 'ambiguous',
                result: { status: 'ambiguous', actions: [], reason: 'commit state is unknown' },
                resultingRevision: revision(0),
                outcome: 'ambiguous',
                atomicity: 'atomic',
                commandOutcomes: ['unknown', 'unknown'],
                pendingEffects: [],
            },
            ...(
                [
                    ['rejected', 'request rejected'],
                    ['conflicted', 'project conflict'],
                    ['cancelled', 'execution cancelled'],
                    ['failed', 'execution failed'],
                ] as const
            ).map(([status, reason]) => ({
                name: status,
                result: { status, actions: [], reason },
                resultingRevision: revision(0),
                outcome: status,
                atomicity: 'atomic' as const,
                commandOutcomes: ['not-applied' as const, 'not-applied' as const],
                pendingEffects: [],
            })),
            {
                name: 'verification failed',
                result: {
                    status: 'conflicted',
                    actions: [],
                    reason: 'protected target changed',
                    failureKind: 'verification',
                },
                resultingRevision: revision(0),
                outcome: 'verification-failed',
                atomicity: 'atomic',
                commandOutcomes: ['not-applied', 'not-applied'],
                pendingEffects: [],
            },
        ];

        for (const expected of cases) {
            const receipt = createVerifiedBatchReceipt({
                contentHash,
                envelope: parsedBatch.envelope,
                observedBaseRevision: revision(0),
                resultingRevision: expected.resultingRevision,
                result: expected.result,
            });
            const stored = parseStoredVerifiedBatchReceipt({
                baseRevision: revision(0),
                batchId: parsedBatch.envelope.batchId,
                commands: parsedBatch.envelope.commands,
                contentHash,
                runId: parsedBatch.envelope.runId,
                serializedReceipt: JSON.stringify(receipt),
            });

            expect(stored, expected.name).not.toBeNull();
            expect(stored, expected.name).toMatchObject({
                outcome: expected.outcome,
                atomicity: expected.atomicity,
                commandOutcomes: parsedBatch.envelope.commands.map((command, index) => ({
                    commandId: command.commandId,
                    operation: command.operation,
                    outcome: expected.commandOutcomes[index],
                })),
                pendingEffects: expected.pendingEffects,
            });
        }
    });

    it('rejects incoherent stored command-outcome families', async () => {
        const batch = compileBatch();
        const result = await executeVersionedCommandBatchEnvelope({
            authority: batch.authority,
            confirmed: true,
            serialized: batch.serialized,
        });
        const receipt = receiptFrom(result);
        const commandOutcomes = receipt.commandOutcomes as Array<Record<string, unknown>>;
        const pendingExternalEffect = {
            commandId: GAIN_COMMAND_ID,
            kind: 'external-effect',
            operation: 'setTrackGain',
            reason: 'render completion is pending',
            remediation: 'reconcile',
            state: 'pending',
        };
        const serializeReceipt = (input: {
            atomicity: 'atomic' | 'durable-atomic-with-non-atomic-effects';
            commandOutcome: 'committed' | 'executed' | 'no-op' | 'unknown' | 'not-applied';
            outcome:
                | 'committed'
                | 'committed-with-warning'
                | 'partially-committed'
                | 'executed'
                | 'executed-with-warning'
                | 'no-op'
                | 'ambiguous'
                | 'rejected'
                | 'conflicted'
                | 'cancelled'
                | 'failed'
                | 'verification-failed';
            pendingEffects?: unknown[];
        }) =>
            JSON.stringify({
                ...receipt,
                atomicity: input.atomicity,
                commandOutcomes: commandOutcomes.map((command) => ({ ...command, outcome: input.commandOutcome })),
                outcome: input.outcome,
                pendingEffects: input.pendingEffects ?? [],
            });
        const parseReceipt = (serializedReceipt: string) =>
            parseStoredVerifiedBatchReceipt({
                baseRevision: revision(0),
                batchId: 'batch-receipt',
                commands: [
                    { commandId: GAIN_COMMAND_ID, operation: 'setTrackGain' },
                    { commandId: PAN_COMMAND_ID, operation: 'setTrackPan' },
                ],
                contentHash: receipt.contentHash,
                runId: 'run-receipt',
                serializedReceipt,
            });

        const malformedFamilies = [
            ['executed', 'committed'],
            ['executed-with-warning', 'committed'],
            ['no-op', 'committed'],
            ['ambiguous', 'committed'],
            ['rejected', 'committed'],
            ['conflicted', 'committed'],
            ['cancelled', 'committed'],
            ['failed', 'committed'],
            ['verification-failed', 'committed'],
        ] as const;
        for (const [outcome, commandOutcome] of malformedFamilies) {
            expect(parseReceipt(serializeReceipt({ outcome, commandOutcome, atomicity: 'atomic' }))).toBeNull();
        }
        expect(
            parseReceipt(
                serializeReceipt({
                    atomicity: 'durable-atomic-with-non-atomic-effects',
                    commandOutcome: 'committed',
                    outcome: 'committed',
                })
            )
        ).toBeNull();
        expect(
            parseReceipt(
                serializeReceipt({
                    atomicity: 'durable-atomic-with-non-atomic-effects',
                    commandOutcome: 'no-op',
                    outcome: 'partially-committed',
                    pendingEffects: [pendingExternalEffect],
                })
            )
        ).toBeNull();
    });

    it('reports observer warnings without claiming a partial project commit', async () => {
        // Macro recording observes the batch only after its commit published.
        mocks.recordAction.mockImplementationOnce(() => {
            throw new Error('history observer unavailable');
        });
        const batch = compileBatch();

        const result = await executeVersionedCommandBatchEnvelope({
            authority: batch.authority,
            confirmed: true,
            serialized: batch.serialized,
        });

        expect(result).toMatchObject({
            status: 'committed-with-warning',
            warningDetails: [
                {
                    kind: 'observer',
                    message: 'Macro recording failed: history observer unavailable',
                },
            ],
        });
        expect(mutationCount).toBe(PROJECT_COMMIT_AND_JOURNAL_MUTATIONS);
        expectCommittedProjectDocument(projectDocument);
        expect(receiptFrom(result)).toMatchObject({
            outcome: 'committed-with-warning',
            atomicity: 'atomic',
            warnings: ['Macro recording failed: history observer unavailable', JOURNALED_RECEIPT_HEADS_WARNING],
            compensation: { available: true, commandIds: [GAIN_COMMAND_ID, PAN_COMMAND_ID] },
            modelSummary: 'Committed 2 commands atomically; reporting completed with warnings.',
        });
    });

    it('reports a history staging failure as a failed batch with nothing committed', async () => {
        const history = createAutomergeStorage<{ entries: ActionHistoryMetadata[] }>('root', 'actionHistory');
        history.hydrate?.();
        // History is staged inside the batch's own transaction: the first entry
        // stages, the second refuses, and the whole transaction must abort.
        mocks.recordActionHistoryMetadata
            .mockImplementationOnce((entry) => {
                const stagedEntries = history.get()?.entries ?? [];
                history.set({ entries: [...stagedEntries, entry] });
                return [];
            })
            .mockImplementationOnce(() => {
                throw new Error('history staging refused');
            });
        undoHistoryStore.set({ past: [], future: [] });
        undoTreeStore.set({ tree: createEmptyTree(), enabled: true });
        const batch = compileBatch();

        const result = await executeVersionedCommandBatchEnvelope({
            authority: batch.authority,
            confirmed: true,
            serialized: batch.serialized,
        });
        flushAutomergeStorageWrites();

        expect(result.status).toBe('failed');
        expect(mocks.recordActionHistoryMetadata).toHaveBeenCalledTimes(2);
        expect(mutationCount).toBe(0);
        expect(projectDocument).toEqual({ trackGain: { value: 1 }, trackPan: { value: 0 } });
        expect(history.get()?.entries ?? []).toEqual([]);
        expect(undoStore.value?.past).toEqual([]);
        expect(undoTreeStore.value?.tree).toEqual(createEmptyTree());
        expect(mocks.recordAction).not.toHaveBeenCalled();
        expect(receiptFrom(result)).toMatchObject({
            outcome: 'failed',
            commandOutcomes: [{ outcome: 'not-applied' }, { outcome: 'not-applied' }],
            affectedIds: [],
            errors: ['history staging refused'],
            resulting: { normalizedRevision: revision(0) },
            semanticDiff: null,
        });
    });

    it('does not fabricate resulting heads when post-commit revision capture fails', async () => {
        rejectResultingRevisionCapture = true;
        const batch = compileBatch();

        const result = await executeVersionedCommandBatchEnvelope({
            authority: batch.authority,
            confirmed: true,
            serialized: batch.serialized,
        });

        expect(result.status).toBe('committed');
        expect(receiptFrom(result)).toMatchObject({
            resulting: null,
            warnings: [
                'Resulting project revision could not be captured: revision observer unavailable',
                JOURNALED_RECEIPT_HEADS_WARNING,
            ],
            modelSummary: 'Committed 2 commands atomically, but resulting project heads are unavailable.',
        });
    });

    it('does not fabricate observed heads when pre-execution revision capture fails', async () => {
        rejectObservedRevisionCapture = true;
        const batch = compileBatch();

        const result = await executeVersionedCommandBatchEnvelope({
            authority: batch.authority,
            confirmed: true,
            serialized: batch.serialized,
        });

        expect(result.status).toBe('committed');
        expect(receiptFrom(result)).toMatchObject({
            observedBase: null,
            resulting: null,
            warnings: [
                'Observed base revision could not be captured: base revision observer unavailable',
                JOURNALED_RECEIPT_HEADS_WARNING,
            ],
        });
    });

    it('refuses without writes or fabricated heads when the revision provider cannot answer before execution', async () => {
        const batch = compileBatch();
        const documentBefore = structuredClone(projectDocument);
        const historyBefore = undoHistoryStore.value;
        const treeBefore = undoTreeStore.value;
        commandProjectRevisionPort.setProvider(unavailableRevisionProvider);

        const result = await executeVersionedCommandBatchEnvelope({
            authority: batch.authority,
            confirmed: true,
            serialized: batch.serialized,
        });

        expect(result).toMatchObject({
            status: 'rejected',
            reason: `Command batch validation failed: ${REVISION_PROVIDER_UNAVAILABLE}`,
            actions: [],
        });
        expect(mutationCount).toBe(0);
        expect(projectDocument).toEqual(documentBefore);
        expect(gainStorage.get()).toEqual({ value: 1 });
        expect(panStorage.get()).toEqual({ value: 0 });
        expect(undoHistoryStore.value).toEqual(historyBefore);
        expect(undoTreeStore.value).toEqual(treeBefore);
        expect(mocks.recordActionHistoryMetadata).not.toHaveBeenCalled();
        expect(mocks.recordAction).not.toHaveBeenCalled();
        expect(receiptFrom(result)).toMatchObject({
            outcome: 'rejected',
            commandOutcomes: [{ outcome: 'not-applied' }, { outcome: 'not-applied' }],
            affectedIds: [],
            observedBase: null,
            resulting: null,
        });
    });

    it('retains committed effects without fabricating heads when the provider fails after publication', async () => {
        const batch = compileBatch();
        const historyCountBefore = undoHistoryStore.value?.past.length ?? 0;
        removeRevisionProviderAfterPublication = true;

        const result = await executeVersionedCommandBatchEnvelope({
            authority: batch.authority,
            confirmed: true,
            serialized: batch.serialized,
        });

        expect(result.status).toBe('committed');
        expect(mutationCount).toBe(PROJECT_COMMIT_AND_JOURNAL_MUTATIONS);
        expectCommittedProjectDocument(projectDocument);
        expect(gainStorage.get()).toEqual({ value: 0.8 });
        expect(panStorage.get()).toEqual({ value: -0.2 });
        expect(undoHistoryStore.value?.past.slice(historyCountBefore)).toMatchObject([
            { action: { type: 'setTrackGain', payload: { gain: 0.8 } }, groupId: 'batch-receipt' },
            { action: { type: 'setTrackPan', payload: { pan: -0.2 } }, groupId: 'batch-receipt' },
        ]);
        expect(receiptFrom(result)).toMatchObject({
            outcome: 'committed',
            observedBase: { normalizedRevision: revision(0) },
            resulting: null,
            commandOutcomes: [{ outcome: 'committed' }, { outcome: 'committed' }],
            warnings: [
                `Resulting project revision could not be captured: ${REVISION_PROVIDER_UNAVAILABLE}`,
                JOURNALED_RECEIPT_HEADS_WARNING,
            ],
            modelSummary: 'Committed 2 commands atomically, but resulting project heads are unavailable.',
        });
    });

    it('includes application-owned dynamic targets in the committed affected IDs', async () => {
        const batch = compileBatch({ dynamicAffectedTargetIds: ['automation-lane-hidden'] });

        const result = await executeVersionedCommandBatchEnvelope({
            authority: batch.authority,
            confirmed: true,
            serialized: batch.serialized,
        });

        expect(result.status).toBe('committed');
        expect(receiptFrom(result)).toMatchObject({
            affectedIds: ['automation-lane-hidden', 'track-guitar', 'track-vocal'],
        });
    });

    it('does not report aggregate dynamic targets owned only by a no-op command', async () => {
        clearHandlerRegistry();
        registerTestHandlers({ panIsNoop: true });
        const batch = compileBatch({
            dynamicAffectedTrackIds: ['track-dynamic-noop'],
            dynamicAffectedTargetIds: ['automation-lane-hidden'],
        });

        const result = await executeVersionedCommandBatchEnvelope({
            authority: batch.authority,
            confirmed: true,
            serialized: batch.serialized,
        });

        expect(result.status).toBe('committed');
        expect(receiptFrom(result)).toMatchObject({
            affectedIds: ['track-vocal'],
            commandOutcomes: [{ outcome: 'committed' }, { outcome: 'no-op' }],
            semanticDiff: { affectedTrackIds: ['track-vocal'] },
        });
    });

    it('returns created bindings and render links only for committed commands', async () => {
        clearHandlerRegistry();
        const batch = compileArtifactBatch();

        const result = await executeVersionedCommandBatchEnvelope({
            authority: batch.authority,
            confirmed: true,
            serialized: batch.serialized,
        });

        expect(result.status).toBe('committed');
        expect(receiptFrom(result)).toMatchObject({
            createdBindings: [
                {
                    commandId: GAIN_COMMAND_ID,
                    argument: 'markerId',
                    value: 'marker-render-start',
                },
            ],
            links: {
                render: [{ commandId: PAN_COMMAND_ID, jobId: 'render-verse' }],
                analysis: [],
            },
        });
    });

    it('omits planned render links when the render effect fails persistently', async () => {
        clearHandlerRegistry();
        const batch = compileArtifactBatch({
            renderAfterCommit: () => {
                throw new Error('renderer unavailable');
            },
        });

        const result = await executeVersionedCommandBatchEnvelope({
            authority: batch.authority,
            confirmed: true,
            serialized: batch.serialized,
        });

        expect(result.status).toBe('committed-with-warning');
        expect(receiptFrom(result)).toMatchObject({
            outcome: 'partially-committed',
            links: { render: [], analysis: [] },
        });
    });
});
