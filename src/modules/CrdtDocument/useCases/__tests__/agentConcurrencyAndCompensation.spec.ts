import { change, clone, save } from '@automerge/automerge';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import {
    configureAutomergeStoragePort,
    createAutomergeStorage,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import * as automergeStorage from '#/infra/store/storage/createAutomergeStorage';
import { clearHandlerRegistry, registerHandlerMap } from '#/modules/Command/stores';
import {
    commandBatchPreflightPort,
    commandBatchPreviewPort,
    commandProjectDivergencePort,
    commandProjectRevisionPort,
    captureCommandTargetFingerprints,
    clearUndoHistory,
    compileVersionedCommandBatchEnvelope,
    configureCommandBatchIdempotency,
    createVersionedCommandEnvelope,
    executeAppAction,
    executeVersionedCommandBatch,
    executeVersionedCommandBatchEnvelope,
    getCommandDivergenceTargetIds,
    issueCommandApprovalBinding,
    serializeVersionedCommandEnvelope,
    undo,
} from '#/modules/Command/useCases';
import { midiStore } from '#/modules/MIDI/stores';
import { type AppAction } from '#/utils/handlerContract';

import { automergeRepository } from '../../repositories/automergeRepository';
import { agentProjectRepairStateStore } from '../../stores/agentProjectRepairStateStore';
import { agentProjectInspectionPort } from '../agentProjectInspectionPort';
import { captureProjectRevision } from '../captureProjectRevision';
import { classifyAgentProjectDivergence } from '../classifyAgentProjectDivergence';
import { createCommandPreviewWorkspace } from '../createCommandPreviewWorkspace';
import { findAutomergeProjectConflicts } from '../findAutomergeProjectConflicts';
import { inspectAgentProjectDivergence } from '../inspectAgentProjectDivergence';
import { projectCrdtToStores } from '../projection/projectProjection';
import { registerCrdtStorageRuntime } from '../registerCrdtStorageRuntime';

/**
 * The linear amplitude a fixture action states. Level commands accept decibel
 * forms too, so the field is optional on the payload; these fixtures always
 * state an amplitude, and a missing one is a broken fixture rather than a
 * silent zero.
 */
function statedLinearGain(payload: { gain?: number }): number {
    if (payload.gain === undefined) {
        throw new Error('Expected the action to state a linear amplitude');
    }
    return payload.gain;
}

type CreateEnvelopeInput = Parameters<typeof createVersionedCommandEnvelope>[0];

const projectionMocks = vi.hoisted(() => ({ hydrate: vi.fn() }));

vi.mock('../projection/projectSlotProjections', () => ({
    projectSlotProjectionRegistry: {
        read: () => [
            {
                hydrate: projectionMocks.hydrate,
                slot: 'targets',
                triggerSlots: ['targets'],
            },
        ],
    },
}));

type TargetState = {
    color?: string;
    gain: number;
    id: string;
    name: string;
};

type TestProjectDocument = {
    audioGraphValid: boolean;
    binary: Uint8Array;
    projectInvariantsValid: boolean;
    midi?: unknown;
    targets: Record<string, TargetState>;
    transport: {
        isLooping: boolean;
        loopEnd: number;
        loopStart: number;
        masterGain: number;
        tempo: number;
    };
};

function inspectTestProject(input: {
    projectDocument: Readonly<Record<string, unknown>>;
    targetIds: readonly string[];
}) {
    const document = input.projectDocument as Readonly<TestProjectDocument>;
    return {
        audioGraphValid: document.audioGraphValid,
        projectInvariantsValid: document.projectInvariantsValid,
        targetFingerprints: Object.fromEntries(
            input.targetIds.flatMap((targetId) => {
                if (targetId === '@project/transport/tempo') {
                    return [[targetId, JSON.stringify(document.transport.tempo)]];
                }
                if (targetId === '@project/transport/master-gain') {
                    return [[targetId, JSON.stringify(document.transport.masterGain)]];
                }
                if (targetId === '@project/transport/loop') {
                    return [
                        [
                            targetId,
                            JSON.stringify({
                                enabled: document.transport.isLooping,
                                endBeat: document.transport.loopEnd,
                                startBeat: document.transport.loopStart,
                            }),
                        ],
                    ];
                }
                const target = document.targets[targetId];
                return target ? [[targetId, JSON.stringify(target)]] : [];
            })
        ),
    };
}

type StoredArrangementDocument = {
    arrangements: {
        activeArrangementId: string;
        arrangements: { id: string; tracks: { tracks: { devices: { id: string }[]; id: string }[] } }[];
    };
    tracks: { tracks: { devices: { id: string; parameterValues: Record<string, number> }[]; id: string }[] };
};

/**
 * A saved project: the live `tracks` slot and the arrangement snapshot
 * `syncCurrentArrangementToStore` wrote of it, both carrying the track `trk`
 * and its device `dev1`.
 */
function seedSavedProjectWithStoredArrangement(): void {
    automergeRepository.changeDoc<StoredArrangementDocument>('root', (draft) => {
        draft.tracks = { tracks: [{ devices: [{ id: 'dev1', parameterValues: { drive: 0.4 } }], id: 'trk' }] };
        draft.arrangements = {
            activeArrangementId: 'arrangement-1',
            arrangements: [{ id: 'arrangement-1', tracks: { tracks: [{ devices: [{ id: 'dev1' }], id: 'trk' }] } }],
        };
    });
}

/** Inspects the project the way production does: through the real fingerprint capture. */
function inspectProjectWithCapturedFingerprints(input: {
    projectDocument: Readonly<Record<string, unknown>>;
    targetIds: readonly string[];
}) {
    return {
        audioGraphValid: true,
        projectInvariantsValid: true,
        targetFingerprints: captureCommandTargetFingerprints({
            document: input.projectDocument,
            targetIds: input.targetIds,
        }),
    };
}

function seedProject(): void {
    automergeRepository.createProject('Agent concurrency');
    automergeRepository.changeDoc<TestProjectDocument>('root', (draft) => {
        draft.audioGraphValid = true;
        draft.binary = new Uint8Array([1, 2, 3]);
        draft.projectInvariantsValid = true;
        draft.targets = {
            'track-bass': { gain: 0.8, id: 'track-bass', name: 'Bass' },
            'track-drums': { gain: 0.8, id: 'track-drums', name: 'Drums' },
            'marker-verse': { color: '#0088ff', gain: 0, id: 'marker-verse', name: 'Verse' },
        };
        draft.transport = { isLooping: false, loopEnd: 16, loopStart: 0, masterGain: 80, tempo: 120 };
    });
}

function registerTargetGainHandler(
    targetStorage: ReturnType<typeof createAutomergeStorage<Record<string, TargetState>>>
): void {
    registerHandlerMap({
        setTrackGain: {
            describe: (action: Extract<AppAction, { type: 'setTrackGain' }>) => ({
                inverseAction: {
                    type: 'setTrackGain',
                    payload: {
                        expectedGain: statedLinearGain(action.payload),
                        gain: action.payload.expectedGain,
                        trackId: action.payload.trackId,
                    },
                },
                label: 'Set Bass gain',
            }),
            execute: (action: Extract<AppAction, { type: 'setTrackGain' }>) => {
                const targets = targetStorage.get();
                const target = targets?.[action.payload.trackId];
                if (!targets || !target) {
                    return { status: 'conflict' };
                }
                targetStorage.set({
                    ...targets,
                    [action.payload.trackId]: { ...target, gain: statedLinearGain(action.payload) },
                });
                return { status: 'written' };
            },
            previewExecution: 'isolated-project',
            requiresAbortCompensation: false,
            undoable: true,
            canReapplyAfterDivergence: () => true,
            validate: (action: Extract<AppAction, { type: 'setTrackGain' }>) =>
                targetStorage.get()?.[action.payload.trackId]?.gain === action.payload.expectedGain,
        },
    });
}

function createTargetGainCommand(baseRevision: string) {
    return createVersionedCommandEnvelope({
        action: {
            type: 'setTrackGain',
            payload: { expectedGain: 0.8, gain: 0.6, trackId: 'track-bass' },
        },
        availableDeviceVersions: {},
        expectedEffect: 'Set Bass gain to 0.6.',
        normalizedProjectRevision: baseRevision,
        objectReferences: [{ argument: 'trackId', id: 'track-bass', scope: 'stable' }],
        parameterUnits: [
            { argument: 'expectedGain', unit: 'linear-gain' },
            { argument: 'gain', unit: 'linear-gain' },
        ],
        reason: 'Rebalance Bass.',
        time: [],
    });
}

function prepareTargetCommand() {
    seedProject();
    registerCrdtStorageRuntime();
    const targetStorage = createAutomergeStorage<Record<string, TargetState>>('root', 'targets');
    targetStorage.hydrate?.();
    registerTargetGainHandler(targetStorage);
    return {
        command: createTargetGainCommand(captureProjectRevision()),
        targetStorage,
    };
}

describe('agent concurrency and compensation', () => {
    beforeEach(() => {
        fillCommandRegisteredPorts();
        vi.stubGlobal('navigator', {
            ...navigator,
            locks: {
                request: (_name: string, _options: LockOptions, task: () => unknown) => Promise.resolve(task()),
            },
        });
        configureCommandBatchIdempotency({ canExecute: () => true });
        clearHandlerRegistry();
        clearUndoHistory();
        automergeRepository.reset();
        configureAutomergeStoragePort(null);
        agentProjectInspectionPort.setProvider(inspectTestProject);
        commandProjectDivergencePort.setProvider(inspectAgentProjectDivergence);
        commandBatchPreviewPort.setProvider(createCommandPreviewWorkspace);
        commandProjectRevisionPort.setProvider(captureProjectRevision);
        commandBatchPreflightPort.setProvider(({ projectDocument, targetIds }) => {
            const document = projectDocument ?? automergeRepository.getDoc<Record<string, unknown>>('root');
            if (!document) {
                throw new Error('Expected project document for command preflight');
            }
            return {
                ...inspectTestProject({ projectDocument: document, targetIds }),
                availableAssetHashes: [],
                availableAudioBufferIds: [],
                lockedRanges: [],
                projectId: 'project-test',
            };
        });
        agentProjectRepairStateStore.set(null);
        projectionMocks.hydrate.mockClear();
    });

    afterEach(() => {
        flushAutomergeStorageWrites();
        configureAutomergeStoragePort(null);
        clearHandlerRegistry();
        clearUndoHistory();
        agentProjectRepairStateStore.set(null);
        automergeRepository.reset();
        localStorage.removeItem('sourdaw:command-batch-idempotency:v1');
        vi.unstubAllGlobals();
    });

    it('classifies every AC-016 divergence shape without treating every new head as a conflict', () => {
        const base = {
            'track-bass': 'track:{"gain":0.8,"id":"track-bass","name":"Bass"}',
            'track-drums': 'track:{"gain":0.8,"id":"track-drums","name":"Drums"}',
        };

        expect(
            classifyAgentProjectDivergence({
                audioGraphValid: true,
                baseRevision: 'revision-1',
                baseTargetFingerprints: base,
                commandsCompatible: true,
                currentRevision: 'revision-2',
                currentTargetFingerprints: base,
                projectInvariantsValid: true,
                targetIds: ['track-bass'],
            })
        ).toMatchObject({ kind: 'non-overlapping', mayReapply: true });

        expect(
            classifyAgentProjectDivergence({
                audioGraphValid: true,
                baseRevision: 'revision-1',
                baseTargetFingerprints: base,
                commandsCompatible: true,
                currentRevision: 'revision-2',
                currentTargetFingerprints: {
                    ...base,
                    'track-bass': 'track:{"gain":0.8,"id":"track-bass","name":"Bass Guitar"}',
                },
                projectInvariantsValid: true,
                targetIds: ['track-bass'],
            })
        ).toMatchObject({ kind: 'compatible-same-object', mayReapply: true, targetIds: ['track-bass'] });

        expect(
            classifyAgentProjectDivergence({
                audioGraphValid: true,
                baseRevision: 'revision-1',
                baseTargetFingerprints: base,
                commandsCompatible: false,
                currentRevision: 'revision-2',
                currentTargetFingerprints: {
                    ...base,
                    'track-bass': 'track:{"gain":0.6,"id":"track-bass","name":"Bass"}',
                },
                projectInvariantsValid: true,
                targetIds: ['track-bass'],
            })
        ).toMatchObject({ kind: 'ambiguous-same-object', mayReapply: false, targetIds: ['track-bass'] });

        expect(
            classifyAgentProjectDivergence({
                audioGraphValid: true,
                baseRevision: 'revision-1',
                baseTargetFingerprints: base,
                commandsCompatible: false,
                currentRevision: 'revision-2',
                currentTargetFingerprints: { 'track-drums': base['track-drums'] },
                projectInvariantsValid: true,
                targetIds: ['track-bass'],
            })
        ).toMatchObject({ kind: 'deleted-target', mayReapply: false, targetIds: ['track-bass'] });

        expect(
            classifyAgentProjectDivergence({
                audioGraphValid: false,
                baseRevision: 'revision-1',
                baseTargetFingerprints: base,
                commandsCompatible: false,
                currentRevision: 'revision-2',
                currentTargetFingerprints: base,
                projectInvariantsValid: false,
                targetIds: ['track-bass'],
            })
        ).toMatchObject({ kind: 'invariant-breaking', mayReapply: false });
    });

    it.each([
        [
            'addAutomationLane',
            {
                type: 'addAutomationLane',
                payload: { parameterId: 'dev1:drive', parameterName: 'Drive', trackId: 'trk' },
            },
        ],
        [
            'automateParameterRange',
            {
                type: 'automateParameterRange',
                payload: { parameterId: 'dev1:drive', range: { endBeat: 8, startBeat: 0 }, trackId: 'trk', value: 0.5 },
            },
        ],
    ] satisfies [string, AppAction][])(
        'classifies a removed device as the deleted target of a %s on its parameter',
        (_name, action) => {
            const withDevice = {
                tracks: [{ devices: [{ id: 'dev1', parameterValues: { drive: 0.4 } }], id: 'trk', name: 'Track' }],
            };
            const withoutDevice = { tracks: [{ devices: [], id: 'trk', name: 'Track' }] };
            const targetIds = getCommandDivergenceTargetIds({ actions: [action], targetIds: [] });

            expect(targetIds.toSorted()).toEqual(['dev1', 'trk']);
            expect(
                classifyAgentProjectDivergence({
                    audioGraphValid: true,
                    baseRevision: 'revision-1',
                    baseTargetFingerprints: captureCommandTargetFingerprints({ document: withDevice, targetIds }),
                    commandsCompatible: true,
                    currentRevision: 'revision-2',
                    currentTargetFingerprints: captureCommandTargetFingerprints({ document: withoutDevice, targetIds }),
                    projectInvariantsValid: true,
                    targetIds,
                })
            ).toMatchObject({
                kind: 'deleted-target',
                mayReapply: false,
                repairCandidates: [{ kind: 'replan-without-deleted-target', targetIds: ['dev1'] }],
                targetIds: ['dev1'],
            });
        }
    );

    it('classifies a device removed from the live arrangement as deleted although a stored copy keeps it', () => {
        const live = (devices: { id: string; parameterValues: Record<string, number> }[]) => ({
            arrangements: {
                arrangements: [{ id: 'arrangement-1', tracks: { tracks: [{ devices: [{ id: 'dev1' }], id: 'trk' }] } }],
            },
            tracks: { tracks: [{ devices, id: 'trk' }] },
        });
        const targetIds = getCommandDivergenceTargetIds({
            actions: [
                {
                    type: 'automateParameterRange',
                    payload: {
                        parameterId: 'dev1:drive',
                        range: { endBeat: 8, startBeat: 0 },
                        trackId: 'trk',
                        value: 0.5,
                    },
                },
            ],
            targetIds: [],
        });

        expect(
            classifyAgentProjectDivergence({
                audioGraphValid: true,
                baseRevision: 'revision-1',
                baseTargetFingerprints: captureCommandTargetFingerprints({
                    document: live([{ id: 'dev1', parameterValues: { drive: 0.4 } }]),
                    targetIds,
                }),
                commandsCompatible: true,
                currentRevision: 'revision-2',
                currentTargetFingerprints: captureCommandTargetFingerprints({ document: live([]), targetIds }),
                projectInvariantsValid: true,
                targetIds,
            })
        ).toMatchObject({
            kind: 'deleted-target',
            mayReapply: false,
            repairCandidates: [{ kind: 'replan-without-deleted-target', targetIds: ['dev1'] }],
            targetIds: ['dev1'],
        });
    });

    it('classifies a track removed from the live arrangement as deleted although a stored copy keeps it', () => {
        const stored = { arrangements: [{ id: 'arrangement-1', tracks: { tracks: [{ devices: [], id: 'trk' }] } }] };
        const targetIds = ['trk'];

        expect(
            classifyAgentProjectDivergence({
                audioGraphValid: true,
                baseRevision: 'revision-1',
                baseTargetFingerprints: captureCommandTargetFingerprints({
                    document: { arrangements: stored, tracks: { tracks: [{ devices: [], id: 'trk' }] } },
                    targetIds,
                }),
                commandsCompatible: true,
                currentRevision: 'revision-2',
                currentTargetFingerprints: captureCommandTargetFingerprints({
                    document: { arrangements: stored, tracks: { tracks: [] } },
                    targetIds,
                }),
                projectInvariantsValid: true,
                targetIds,
            })
        ).toMatchObject({
            kind: 'deleted-target',
            mayReapply: false,
            repairCandidates: [{ kind: 'replan-without-deleted-target', targetIds: ['trk'] }],
            targetIds: ['trk'],
        });
    });

    it('does not read an edit to only a stored arrangement copy as divergence of its target', () => {
        const targetIds = ['trk', 'dev1'];
        const document = (storedDrive: number) => ({
            arrangements: {
                arrangements: [
                    {
                        id: 'arrangement-1',
                        tracks: {
                            tracks: [{ devices: [{ id: 'dev1', parameterValues: { drive: storedDrive } }], id: 'trk' }],
                        },
                    },
                ],
            },
            tracks: { tracks: [{ devices: [{ id: 'dev1', parameterValues: { drive: 0.4 } }], id: 'trk' }] },
        });

        expect(
            classifyAgentProjectDivergence({
                audioGraphValid: true,
                baseRevision: 'revision-1',
                baseTargetFingerprints: captureCommandTargetFingerprints({ document: document(0.4), targetIds }),
                commandsCompatible: true,
                currentRevision: 'revision-2',
                currentTargetFingerprints: captureCommandTargetFingerprints({ document: document(0.9), targetIds }),
                projectInvariantsValid: true,
                targetIds,
            })
        ).toMatchObject({ kind: 'non-overlapping', mayReapply: true });
    });

    it.each([
        [
            'device',
            {
                type: 'automateParameterRange',
                payload: {
                    parameterId: 'dev1:drive',
                    range: { endBeat: 8, startBeat: 0 },
                    trackId: 'trk',
                    value: 0.5,
                    writeId: 'automation-range-command-1',
                },
            },
            [{ argument: 'writeId', value: 'automation-range-command-1' }],
            [
                { argument: 'trackId', id: 'trk', scope: 'stable' },
                { argument: 'writeId', id: 'automation-range-command-1', scope: 'stable' },
            ],
            [
                { argument: 'range.endBeat', unit: 'beats' },
                { argument: 'range.startBeat', unit: 'beats' },
                { argument: 'value', unit: 'unitless' },
            ],
            [
                { argument: 'range.endBeat', domain: 'musical', unit: 'beats', value: 8 },
                { argument: 'range.startBeat', domain: 'musical', unit: 'beats', value: 0 },
            ],
            (draft: StoredArrangementDocument) => {
                draft.tracks.tracks[0]!.devices.splice(0, 1);
            },
            ['dev1'],
        ],
        [
            'track',
            { type: 'setTrackGain', payload: { expectedGain: 0.8, gain: 0.6, trackId: 'trk' } },
            [],
            [{ argument: 'trackId', id: 'trk', scope: 'stable' }],
            [
                { argument: 'expectedGain', unit: 'linear-gain' },
                { argument: 'gain', unit: 'linear-gain' },
            ],
            [],
            (draft: StoredArrangementDocument) => {
                draft.tracks.tracks.splice(0, 1);
            },
            ['trk'],
        ],
    ] satisfies [
        string,
        AppAction,
        NonNullable<CreateEnvelopeInput['applicationAssignedIds']>,
        CreateEnvelopeInput['objectReferences'],
        CreateEnvelopeInput['parameterUnits'],
        CreateEnvelopeInput['time'],
        (draft: StoredArrangementDocument) => void,
        string[],
    ][])(
        'names a %s removed from the live arrangement as the deleted target when a stored copy keeps it',
        async (
            kind,
            action,
            applicationAssignedIds,
            objectReferences,
            parameterUnits,
            time,
            removeFromLive,
            deletedTargetIds
        ) => {
            seedProject();
            registerCrdtStorageRuntime();
            agentProjectInspectionPort.setProvider(inspectProjectWithCapturedFingerprints);
            commandBatchPreflightPort.setProvider(({ projectDocument, targetIds }) => {
                const document = projectDocument ?? automergeRepository.getDoc<Record<string, unknown>>('root');
                if (!document) {
                    throw new Error('Expected project document for command preflight');
                }
                return {
                    ...inspectProjectWithCapturedFingerprints({ projectDocument: document, targetIds }),
                    availableAssetHashes: [],
                    availableAudioBufferIds: [],
                    lockedRanges: [],
                    projectId: 'project-test',
                };
            });
            seedSavedProjectWithStoredArrangement();
            const execute = vi.fn();
            const handler = {
                describe: () => ({ inverseAction: null, label: 'Edit the saved project' }),
                execute,
                undoable: false,
                validate: () => true,
            };
            registerHandlerMap({ automateParameterRange: handler, setTrackGain: handler });
            const command = createVersionedCommandEnvelope({
                action,
                applicationAssignedIds,
                availableDeviceVersions: {},
                expectedEffect: `Edit the ${kind}.`,
                normalizedProjectRevision: captureProjectRevision(),
                objectReferences,
                parameterUnits,
                reason: `Edit the ${kind}.`,
                time,
            });
            automergeRepository.changeDoc<StoredArrangementDocument>('root', removeFromLive);

            const result = await executeVersionedCommandBatch({
                commands: [serializeVersionedCommandEnvelope(command)],
            });

            expect(result).toMatchObject({
                divergence: {
                    kind: 'deleted-target',
                    mayReapply: false,
                    repairCandidates: [{ kind: 'replan-without-deleted-target', targetIds: deletedTargetIds }],
                    targetIds: deletedTargetIds,
                },
                status: 'conflicted',
            });
            expect(execute).not.toHaveBeenCalled();
        }
    );

    it('uses historical Automerge heads to distinguish unrelated and compatible target edits', () => {
        seedProject();
        const baseRevision = captureProjectRevision();

        automergeRepository.changeDoc<TestProjectDocument>('root', (draft) => {
            draft.targets['track-drums']!.name = 'Live Drums';
        });
        expect(
            inspectAgentProjectDivergence({
                baseRevision,
                commandsCompatible: true,
                targetIds: ['track-bass'],
            })
        ).toMatchObject({ kind: 'non-overlapping', mayReapply: true });

        automergeRepository.changeDoc<TestProjectDocument>('root', (draft) => {
            draft.targets['track-bass']!.name = 'Bass Guitar';
        });
        expect(
            inspectAgentProjectDivergence({
                baseRevision,
                commandsCompatible: true,
                targetIds: ['track-bass'],
            })
        ).toMatchObject({ kind: 'compatible-same-object', mayReapply: true });

        expect(
            inspectAgentProjectDivergence({
                baseRevision,
                commandsCompatible: false,
                targetIds: ['track-bass'],
            })
        ).toMatchObject({ kind: 'ambiguous-same-object', mayReapply: false });

        automergeRepository.changeDoc<TestProjectDocument>('root', (draft) => {
            delete draft.targets['track-bass'];
        });
        expect(
            inspectAgentProjectDivergence({
                baseRevision,
                commandsCompatible: false,
                targetIds: ['track-bass'],
            })
        ).toMatchObject({ kind: 'deleted-target', mayReapply: false });
    });

    it('never reapplies a command across project identity replacement', () => {
        seedProject();
        const baseRevision = captureProjectRevision();
        automergeRepository.createProject('Replacement project');
        automergeRepository.changeDoc<TestProjectDocument>('root', (draft) => {
            draft.audioGraphValid = true;
            draft.binary = new Uint8Array([1, 2, 3]);
            draft.projectInvariantsValid = true;
            draft.targets = {
                'track-bass': { gain: 0.8, id: 'track-bass', name: 'Bass' },
            };
        });

        expect(
            inspectAgentProjectDivergence({
                baseRevision,
                commandsCompatible: true,
                targetIds: ['track-bass'],
            })
        ).toMatchObject({ kind: 'ambiguous-same-object', mayReapply: false });
    });

    it('revalidates and reapplies compatible stale commands while preserving collaborator fields', async () => {
        const { command, targetStorage } = prepareTargetCommand();

        automergeRepository.changeDoc<TestProjectDocument>('root', (draft) => {
            draft.targets['track-bass']!.name = 'Bass Guitar';
        });
        targetStorage.hydrate?.();
        expect(targetStorage.get()?.['track-bass']).toEqual({
            gain: 0.8,
            id: 'track-bass',
            name: 'Bass Guitar',
        });

        const compiled = compileVersionedCommandBatchEnvelope({
            baseRevision: command.normalizedProjectRevision,
            batchId: 'batch-compatible-reapply',
            commands: [serializeVersionedCommandEnvelope(command)],
            intent: 'Rebalance Bass.',
            projectId: 'project-test',
            runId: 'run-compatible-reapply',
        });
        const result = await executeVersionedCommandBatchEnvelope({
            approvalBinding: issueCommandApprovalBinding({
                ...compiled,
                validate: () => ({ status: 'valid' }),
            }),
            authority: compiled.authority,
            serialized: compiled.serialized,
        });

        expect(result).toMatchObject({
            divergence: { kind: 'compatible-same-object', mayReapply: true },
            status: 'committed',
        });
        expect(targetStorage.get()?.['track-bass']).toEqual({
            gain: 0.6,
            id: 'track-bass',
            name: 'Bass Guitar',
        });

        automergeRepository.changeDoc<TestProjectDocument>('root', (draft) => {
            draft.targets['track-bass']!.name = 'Bass DI';
        });
        targetStorage.hydrate?.();
        await undo();
        expect(targetStorage.get()?.['track-bass']).toEqual({
            gain: 0.8,
            id: 'track-bass',
            name: 'Bass DI',
        });
    });

    it('previews a compatible stale command against current truth without touching the live project', async () => {
        const { command, targetStorage } = prepareTargetCommand();
        automergeRepository.changeDoc<TestProjectDocument>('root', (draft) => {
            draft.targets['track-bass']!.name = 'Bass Guitar';
        });
        targetStorage.hydrate?.();
        const compiled = compileVersionedCommandBatchEnvelope({
            baseRevision: command.normalizedProjectRevision,
            batchId: 'batch-compatible-preview',
            commands: [serializeVersionedCommandEnvelope(command)],
            intent: 'Preview Bass rebalance.',
            mode: 'preview',
            projectId: 'project-test',
            runId: 'run-compatible-preview',
        });

        const result = await executeVersionedCommandBatchEnvelope({
            authority: compiled.authority,
            serialized: compiled.serialized,
        });

        expect(result).toMatchObject({
            divergence: { kind: 'compatible-same-object', mayReapply: true },
            projectDocument: {
                targets: {
                    'track-bass': { gain: 0.6, id: 'track-bass', name: 'Bass Guitar' },
                },
            },
            status: 'previewed',
        });
        expect(targetStorage.get()?.['track-bass']).toMatchObject({ gain: 0.8, name: 'Bass Guitar' });
        if (result.status === 'previewed') {
            result.resource.release();
        }
    });

    it('reclassifies a certified stale preview when current-head validation conflicts', async () => {
        const { command, targetStorage } = prepareTargetCommand();
        automergeRepository.changeDoc<TestProjectDocument>('root', (draft) => {
            draft.targets['track-bass']!.gain = 0.7;
        });
        targetStorage.hydrate?.();
        const compiled = compileVersionedCommandBatchEnvelope({
            baseRevision: command.normalizedProjectRevision,
            batchId: 'batch-conflicted-preview',
            commands: [serializeVersionedCommandEnvelope(command)],
            intent: 'Preview stale Bass rebalance.',
            mode: 'preview',
            projectId: 'project-test',
            runId: 'run-conflicted-preview',
        });

        const result = await executeVersionedCommandBatchEnvelope({
            authority: compiled.authority,
            serialized: compiled.serialized,
        });

        expect(result).toMatchObject({
            divergence: {
                kind: 'ambiguous-same-object',
                mayReapply: false,
                repairCandidates: [{ kind: 'review-ambiguous-target', targetIds: ['track-bass'] }],
                targetIds: ['track-bass'],
            },
            status: 'conflicted',
        });
        expect(targetStorage.get()?.['track-bass']).toMatchObject({ gain: 0.7 });
    });

    it('refuses same-object stale reapply without an explicit per-action compatibility proof', async () => {
        const { command, targetStorage } = prepareTargetCommand();
        clearHandlerRegistry();
        registerHandlerMap({
            setTrackGain: {
                describe: () => ({ inverseAction: null, label: 'Unsafe gain write' }),
                execute: vi.fn(() => {
                    throw new Error('must not execute');
                }),
                undoable: false,
                validate: () => true,
            },
        });
        automergeRepository.changeDoc<TestProjectDocument>('root', (draft) => {
            draft.targets['track-bass']!.name = 'Bass Guitar';
        });
        targetStorage.hydrate?.();

        const result = await executeVersionedCommandBatch({
            commands: [serializeVersionedCommandEnvelope(command)],
        });

        expect(result).toMatchObject({
            divergence: { kind: 'ambiguous-same-object', mayReapply: false },
            status: 'conflicted',
        });
        expect(targetStorage.get()?.['track-bass']).toMatchObject({ gain: 0.8, name: 'Bass Guitar' });
    });

    it('treats global tempo as a project-slot target instead of non-overlapping state', async () => {
        seedProject();
        registerCrdtStorageRuntime();
        const execute = vi.fn();
        registerHandlerMap({
            setTempo: {
                describe: () => ({ inverseAction: null, label: 'Set tempo' }),
                execute,
                undoable: false,
                validate: () => true,
            },
        });
        const baseRevision = captureProjectRevision();
        const command = createVersionedCommandEnvelope({
            action: { type: 'setTempo', payload: { bpm: 100 } },
            availableDeviceVersions: {},
            expectedEffect: 'Set tempo.',
            normalizedProjectRevision: baseRevision,
            objectReferences: [],
            parameterUnits: [{ argument: 'bpm', unit: 'beats-per-minute' }],
            reason: 'Change tempo.',
            time: [],
        });
        automergeRepository.changeDoc<TestProjectDocument>('root', (draft) => {
            draft.transport.tempo = 90;
        });

        const result = await executeVersionedCommandBatch({
            commands: [serializeVersionedCommandEnvelope(command)],
        });

        expect(result).toMatchObject({
            divergence: { kind: 'ambiguous-same-object', mayReapply: false },
            status: 'conflicted',
        });
        expect(execute).not.toHaveBeenCalled();
    });

    it('treats master gain as a project-slot target instead of non-overlapping state', async () => {
        seedProject();
        registerCrdtStorageRuntime();
        const execute = vi.fn();
        registerHandlerMap({
            setMasterGain: {
                describe: () => ({ inverseAction: null, label: 'Set master gain' }),
                execute,
                undoable: false,
                validate: () => true,
            },
        });
        const baseRevision = captureProjectRevision();
        const command = createVersionedCommandEnvelope({
            action: { type: 'setMasterGain', payload: { gain: 0.7 } },
            availableDeviceVersions: {},
            expectedEffect: 'Set master gain.',
            normalizedProjectRevision: baseRevision,
            objectReferences: [],
            parameterUnits: [{ argument: 'gain', unit: 'linear-gain' }],
            reason: 'Change master gain.',
            time: [],
        });
        automergeRepository.changeDoc<TestProjectDocument>('root', (draft) => {
            draft.transport.masterGain = 75;
        });

        const result = await executeVersionedCommandBatch({
            commands: [serializeVersionedCommandEnvelope(command)],
        });

        expect(result).toMatchObject({
            divergence: { kind: 'ambiguous-same-object', mayReapply: false },
            status: 'conflicted',
        });
        expect(execute).not.toHaveBeenCalled();
    });

    it('does not reapply a stale marker mutation whose target rules are provider-empty', async () => {
        seedProject();
        registerCrdtStorageRuntime();
        const execute = vi.fn();
        registerHandlerMap({
            setMarkerColor: {
                describe: () => ({ inverseAction: null, label: 'Set marker color' }),
                execute,
                undoable: false,
                validate: () => true,
            },
        });
        const baseRevision = captureProjectRevision();
        const command = createVersionedCommandEnvelope({
            action: { type: 'setMarkerColor', payload: { markerId: 'marker-verse', color: '#ff8800' } },
            availableDeviceVersions: {},
            expectedEffect: 'Set Verse marker color.',
            normalizedProjectRevision: baseRevision,
            objectReferences: [{ argument: 'markerId', id: 'marker-verse', scope: 'stable' }],
            parameterUnits: [],
            reason: 'Recolor Verse marker.',
            time: [],
        });
        automergeRepository.changeDoc<TestProjectDocument>('root', (draft) => {
            draft.targets['marker-verse']!.color = '#44cc88';
        });

        const result = await executeVersionedCommandBatch({
            commands: [serializeVersionedCommandEnvelope(command)],
            divergenceTargetIds: [],
        });

        expect(result).toMatchObject({
            divergence: { kind: 'ambiguous-same-object', mayReapply: false, targetIds: ['marker-verse'] },
            status: 'conflicted',
        });
        expect(execute).not.toHaveBeenCalled();
    });

    it('distinguishes unrelated edits from stale writes to a targetless durable transport slot', async () => {
        seedProject();
        registerCrdtStorageRuntime();
        const execute = vi.fn();
        registerHandlerMap({
            setLoopEnabled: {
                describe: () => ({ inverseAction: null, label: 'Enable loop' }),
                execute,
                undoable: false,
                validate: () => true,
            },
        });
        const createCommand = () =>
            createVersionedCommandEnvelope({
                action: { type: 'setLoopEnabled', payload: { enabled: true } },
                availableDeviceVersions: {},
                expectedEffect: 'Enable the loop region.',
                normalizedProjectRevision: captureProjectRevision(),
                objectReferences: [],
                parameterUnits: [],
                reason: 'Enable looping.',
                time: [],
            });
        const unrelatedCommand = createCommand();
        automergeRepository.changeDoc<TestProjectDocument>('root', (draft) => {
            draft.targets['track-drums']!.name = 'Live Drums';
        });

        await expect(
            executeVersionedCommandBatch({
                commands: [serializeVersionedCommandEnvelope(unrelatedCommand)],
                divergenceTargetIds: [],
            })
        ).resolves.toMatchObject({
            divergence: { kind: 'non-overlapping', mayReapply: true },
            status: 'committed',
        });
        expect(execute).toHaveBeenCalledOnce();

        execute.mockClear();
        const staleLoopCommand = createCommand();
        automergeRepository.changeDoc<TestProjectDocument>('root', (draft) => {
            draft.transport.isLooping = true;
        });
        await expect(
            executeVersionedCommandBatch({
                commands: [serializeVersionedCommandEnvelope(staleLoopCommand)],
                divergenceTargetIds: [],
            })
        ).resolves.toMatchObject({
            divergence: {
                kind: 'ambiguous-same-object',
                mayReapply: false,
                targetIds: ['@project/transport/loop'],
            },
            status: 'conflicted',
        });
        expect(execute).not.toHaveBeenCalled();
    });

    it('rejects ambiguous stale commands before any project write', async () => {
        const { command, targetStorage } = prepareTargetCommand();

        automergeRepository.changeDoc<TestProjectDocument>('root', (draft) => {
            draft.targets['track-bass']!.gain = 0.7;
        });
        targetStorage.hydrate?.();

        const result = await executeVersionedCommandBatch({
            commands: [serializeVersionedCommandEnvelope(command)],
        });

        expect(result).toMatchObject({
            divergence: { kind: 'ambiguous-same-object', mayReapply: false },
            status: 'conflicted',
        });
        expect(targetStorage.get()?.['track-bass']).toMatchObject({ gain: 0.7 });
    });

    it('rejects a command whose target was deleted without recreating it', async () => {
        const { command, targetStorage } = prepareTargetCommand();
        automergeRepository.changeDoc<TestProjectDocument>('root', (draft) => {
            delete draft.targets['track-bass'];
        });
        targetStorage.hydrate?.();

        const result = await executeVersionedCommandBatch({
            commands: [serializeVersionedCommandEnvelope(command)],
        });

        expect(result).toMatchObject({
            divergence: { kind: 'deleted-target', mayReapply: false },
            status: 'conflicted',
        });
        expect(targetStorage.get()?.['track-bass']).toBeUndefined();
    });

    it.each([
        [
            'addAutomationLane',
            {
                type: 'addAutomationLane',
                payload: { parameterId: 'dev1:drive', parameterName: 'Drive', trackId: 'trk' },
            },
            [{ argument: 'trackId', id: 'trk', scope: 'stable' }],
            [],
            [],
            [],
        ],
        [
            'automateParameterRange',
            {
                type: 'automateParameterRange',
                payload: {
                    parameterId: 'dev1:drive',
                    range: { endBeat: 8, startBeat: 0 },
                    trackId: 'trk',
                    value: 0.5,
                    writeId: 'automation-range-command-1',
                },
            },
            [
                { argument: 'trackId', id: 'trk', scope: 'stable' },
                { argument: 'writeId', id: 'automation-range-command-1', scope: 'stable' },
            ],
            [{ argument: 'writeId', value: 'automation-range-command-1' }],
            [
                { argument: 'range.endBeat', unit: 'beats' },
                { argument: 'range.startBeat', unit: 'beats' },
                { argument: 'value', unit: 'unitless' },
            ],
            [
                { argument: 'range.endBeat', domain: 'musical', unit: 'beats', value: 8 },
                { argument: 'range.startBeat', domain: 'musical', unit: 'beats', value: 0 },
            ],
        ],
    ] satisfies [
        string,
        AppAction,
        CreateEnvelopeInput['objectReferences'],
        NonNullable<CreateEnvelopeInput['applicationAssignedIds']>,
        CreateEnvelopeInput['parameterUnits'],
        CreateEnvelopeInput['time'],
    ][])(
        'names the removed device as the deleted target of a %s on its parameter',
        async (_name, action, objectReferences, applicationAssignedIds, parameterUnits, time) => {
            seedProject();
            registerCrdtStorageRuntime();
            const execute = vi.fn();
            const handler = {
                describe: () => ({ inverseAction: null, label: 'Automate device parameter' }),
                execute,
                undoable: false,
                validate: () => true,
            };
            registerHandlerMap({ addAutomationLane: handler, automateParameterRange: handler });
            automergeRepository.changeDoc<TestProjectDocument>('root', (draft) => {
                draft.targets.trk = { gain: 0.8, id: 'trk', name: 'Track' };
                draft.targets.dev1 = { gain: 0, id: 'dev1', name: 'Drive device' };
            });
            const command = createVersionedCommandEnvelope({
                action,
                applicationAssignedIds,
                availableDeviceVersions: {},
                expectedEffect: 'Automate the drive.',
                normalizedProjectRevision: captureProjectRevision(),
                objectReferences,
                parameterUnits,
                reason: 'Automate the drive.',
                time,
            });
            automergeRepository.changeDoc<TestProjectDocument>('root', (draft) => {
                delete draft.targets.dev1;
                draft.targets.trk!.name = 'Track without drive';
            });

            const result = await executeVersionedCommandBatch({
                commands: [serializeVersionedCommandEnvelope(command)],
            });

            expect(result).toMatchObject({
                divergence: {
                    kind: 'deleted-target',
                    mayReapply: false,
                    repairCandidates: [{ kind: 'replan-without-deleted-target', targetIds: ['dev1'] }],
                    targetIds: ['dev1'],
                },
                status: 'conflicted',
            });
            expect(execute).not.toHaveBeenCalled();
        }
    );

    it('rejects all commands while raw project invariants require repair', async () => {
        const { command, targetStorage } = prepareTargetCommand();
        automergeRepository.changeDoc<TestProjectDocument>('root', (draft) => {
            draft.audioGraphValid = false;
        });

        const result = await executeVersionedCommandBatch({
            commands: [serializeVersionedCommandEnvelope(command)],
        });

        expect(result).toMatchObject({
            divergence: { kind: 'invariant-breaking', mayReapply: false },
            status: 'conflicted',
        });
        expect(targetStorage.get()?.['track-bass']).toMatchObject({ gain: 0.8 });
    });

    it('quarantines invalid raw merged truth from projections and exposes repair state', () => {
        seedProject();
        automergeRepository.changeDoc<TestProjectDocument>('root', (draft) => {
            draft.audioGraphValid = false;
            draft.projectInvariantsValid = false;
        });

        projectCrdtToStores();

        expect(automergeRepository.getDoc<TestProjectDocument>('root')).toMatchObject({
            audioGraphValid: false,
            projectInvariantsValid: false,
        });
        expect(projectionMocks.hydrate).not.toHaveBeenCalled();
        expect(agentProjectRepairStateStore.value).toMatchObject({
            audioGraphValid: false,
            projectInvariantsValid: false,
            rawProjectRetained: true,
            status: 'repair-required',
        });

        automergeRepository.changeDoc<TestProjectDocument>('root', (draft) => {
            draft.audioGraphValid = true;
            draft.projectInvariantsValid = true;
        });
        projectCrdtToStores();
        expect(agentProjectRepairStateStore.value).toBeNull();
        expect(projectionMocks.hydrate).toHaveBeenCalledOnce();
    });

    it('quarantines malformed raw MIDI rows instead of silently sanitizing them from the projection', () => {
        void midiStore.value;
        seedProject();
        automergeRepository.changeDoc<TestProjectDocument>('root', (draft) => {
            draft.midi = {
                probabilitySeed: 1,
                notesByClipId: {
                    'clip-midi': [
                        {
                            id: 'note-invalid',
                            pitch: 60,
                            startBeat: 0,
                            duration: 1,
                            velocity: 100,
                            collaboratorFieldThisBuildCannotProject: true,
                        },
                    ],
                },
                ccByClipId: {},
                pitchBendByClipId: {},
            };
        });

        projectCrdtToStores();

        expect(automergeRepository.getDoc<TestProjectDocument>('root')?.midi).toMatchObject({
            notesByClipId: {
                'clip-midi': [expect.objectContaining({ collaboratorFieldThisBuildCannotProject: true })],
            },
        });
        expect(projectionMocks.hydrate).not.toHaveBeenCalled();
        expect(agentProjectRepairStateStore.value).toMatchObject({
            rawProjectRetained: true,
            repairCandidates: [
                {
                    kind: 'repair-project-invariants',
                    targetIds: ['@project/raw/midi'],
                },
            ],
            status: 'repair-required',
        });
    });

    it('allows additive legacy MIDI defaults when projection preserves every raw field and row', () => {
        void midiStore.value;
        seedProject();
        automergeRepository.changeDoc<TestProjectDocument>('root', (draft) => {
            draft.midi = {
                notesByClipId: {
                    'clip-midi': [{ id: 'note-1', pitch: 60, startBeat: 0, duration: 1, velocity: 100 }],
                },
                ccByClipId: {},
                pitchBendByClipId: {},
            };
        });

        projectCrdtToStores();

        expect(agentProjectRepairStateStore.value).toBeNull();
        expect(projectionMocks.hydrate).toHaveBeenCalledOnce();
    });

    it('resets stale projection caches before quarantining an invalid project load', () => {
        seedProject();
        automergeRepository.changeDoc<TestProjectDocument>('root', (draft) => {
            draft.audioGraphValid = false;
            draft.projectInvariantsValid = false;
        });
        const reset = vi.spyOn(automergeStorage, 'resetAutomergeStorageProjections');

        projectCrdtToStores({ resetProjections: true });

        expect(reset).toHaveBeenCalledWith('root');
        expect(projectionMocks.hydrate).not.toHaveBeenCalled();
    });

    it('fails closed when merged project inspection is unavailable', () => {
        seedProject();
        agentProjectInspectionPort.setProvider(() => {
            throw new Error('Project validator unavailable');
        });

        projectCrdtToStores();

        expect(projectionMocks.hydrate).not.toHaveBeenCalled();
        expect(agentProjectRepairStateStore.value).toMatchObject({
            audioGraphValid: false,
            inspectionAvailable: false,
            projectInvariantsValid: false,
            rawProjectRetained: true,
            status: 'repair-required',
        });
    });

    it('should retain unresolved Automerge alternatives and block ordinary writes until typed repair', async () => {
        const { targetStorage } = prepareTargetCommand();
        const baseRevision = captureProjectRevision();
        const baseDocument = automergeRepository.getDoc<TestProjectDocument>('root');
        if (!baseDocument) {
            throw new Error('Expected seeded root document');
        }
        const remoteDocument = change(clone(baseDocument, { actor: 'b'.repeat(64) }), (draft) => {
            draft.targets['track-bass']!.gain = 0.7;
        });
        automergeRepository.changeDoc<TestProjectDocument>('root', (draft) => {
            draft.targets['track-bass']!.gain = 0.6;
        });
        automergeRepository.mergeRemoteDoc('root', save(remoteDocument));

        const mergedDocument = automergeRepository.getDoc<TestProjectDocument>('root');
        if (!mergedDocument) {
            throw new Error('Expected merged root document');
        }
        expect(
            findAutomergeProjectConflicts({
                document: mergedDocument,
                targetIds: ['track-bass'],
            })
        ).toEqual([
            {
                conflictIds: [expect.any(String), expect.any(String)],
                path: ['targets', 'track-bass', 'gain'],
                targetIds: ['track-bass'],
            },
        ]);
        expect(
            inspectAgentProjectDivergence({
                baseRevision,
                commandsCompatible: true,
                targetIds: ['track-bass'],
            })
        ).toMatchObject({ kind: 'ambiguous-same-object', mayReapply: false });

        projectCrdtToStores();

        expect(projectionMocks.hydrate).not.toHaveBeenCalled();
        expect(agentProjectRepairStateStore.value).toMatchObject({
            rawProjectRetained: true,
            repairCandidates: [
                {
                    kind: 'choose-automerge-conflict-value',
                    path: ['targets', 'track-bass', 'gain'],
                    targetIds: ['track-bass'],
                },
            ],
            status: 'repair-required',
        });

        await expect(
            executeAppAction({
                type: 'setTrackGain',
                payload: { expectedGain: 0.8, gain: 0.5, trackId: 'track-bass' },
            })
        ).rejects.toThrow('Action conflicts with current project state: setTrackGain');

        const retainedDocument = automergeRepository.getDoc<TestProjectDocument>('root');
        expect(retainedDocument).not.toBeNull();
        expect(
            findAutomergeProjectConflicts({
                document: retainedDocument!,
                targetIds: ['track-bass'],
            })
        ).toEqual([
            {
                conflictIds: [expect.any(String), expect.any(String)],
                path: ['targets', 'track-bass', 'gain'],
                targetIds: ['track-bass'],
            },
        ]);
        expect(targetStorage.get()?.['track-bass']).toMatchObject({ gain: 0.8 });
    });
});
