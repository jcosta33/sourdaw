import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { fillCrdtDocumentRegisteredPorts } from '#/app/__tests__/fillCrdtDocumentRegisteredPorts';
import { createStore } from '#/infra/store/createStore';
import { createAutomergeStorage, flushAutomergeStorageWrites } from '#/infra/store/storage/createAutomergeStorage';
import { defaultTrackState, trackStore } from '#/modules/Arrangement/stores';
import { createTrack, getArrangementHandlers } from '#/modules/Arrangement/useCases';
import { clearHandlerRegistry, registerHandlerMap } from '#/modules/Command/stores';
import {
    commandBatchPreflightPort,
    commandBatchPreviewPort,
    commandDeviceVersionsPort,
    commandProjectRevisionPort,
    compilePartialCommandBatchAcceptance,
    compileVersionedCommandBatchEnvelope,
    configureCommandBatchIdempotency,
    createVersionedCommandEnvelope,
    executeVersionedCommandBatchEnvelope,
    issueCommandApprovalBinding,
    parseVersionedCommandBatchEnvelope,
    serializeVersionedCommandEnvelope,
} from '#/modules/Command/useCases';
import { tempoMapStore, transportStore } from '#/modules/Transport/stores';
import { defaultTransportState, getTransportHandlers } from '#/modules/Transport/useCases';
import { type AppAction, type HandlerValidationContext } from '#/utils/handlerContract';

const runtimeMocks = vi.hoisted(() => ({
    addDeviceToStrip: vi.fn(),
    updateDeviceParam: vi.fn(),
}));

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    addDeviceToStrip: runtimeMocks.addDeviceToStrip,
    updateDeviceParam: runtimeMocks.updateDeviceParam,
}));

import { automergeRepository } from '../../repositories/automergeRepository';
import { captureProjectRevision } from '../captureProjectRevision';
import { createCommandPreviewWorkspace } from '../createCommandPreviewWorkspace';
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

describe('previewCommandBatch', () => {
    beforeEach(() => {
        fillCommandRegisteredPorts();
        fillCrdtDocumentRegisteredPorts();
        vi.stubGlobal('navigator', {
            ...navigator,
            locks: {
                request: (_name: string, _options: LockOptions, task: () => unknown) => Promise.resolve(task()),
            },
        });
        configureCommandBatchIdempotency({ canExecute: () => true });
        automergeRepository.reset();
        automergeRepository.createProject('preview');
        automergeRepository.changeDoc('root', (document: Record<string, unknown>) => {
            document.tempo = { bpm: 100 };
        });
        registerCrdtStorageRuntime();
        clearHandlerRegistry();
        commandProjectRevisionPort.setProvider(captureProjectRevision);
        commandBatchPreviewPort.setProvider(createCommandPreviewWorkspace);
        commandDeviceVersionsPort.setDeviceTypeResolver(() => ({}));
        commandDeviceVersionsPort.setResolver(() => undefined);
    });

    it('previews the registered production tempo command without changing live transport truth', async () => {
        automergeRepository.changeDoc('root', (document: Record<string, unknown>) => {
            document.transport = { ...defaultTransportState, tempo: 100 };
            document.tempoMap = { changes: [] };
        });
        transportStore.hydrate();
        tempoMapStore.hydrate();
        registerHandlerMap(getTransportHandlers());
        commandBatchPreflightPort.setProvider(() => ({
            audioGraphValid: true,
            availableAssetHashes: [],
            availableAudioBufferIds: [],
            lockedRanges: [],
            projectId: 'project-preview',
            projectInvariantsValid: true,
            targetFingerprints: {},
        }));
        const revision = captureProjectRevision();
        const command = createVersionedCommandEnvelope({
            action: { type: 'setTempo', payload: { bpm: 120 } },
            availableDeviceVersions: {},
            expectedEffect: 'Tempo becomes 120 beats per minute.',
            normalizedProjectRevision: revision,
            objectReferences: [],
            parameterUnits: [{ argument: 'bpm', unit: 'beats-per-minute' }],
            reason: 'Preview a tempo change.',
            time: [],
        });
        const batch = compileVersionedCommandBatchEnvelope({
            baseRevision: revision,
            batchId: 'batch-production-preview',
            commands: [serializeVersionedCommandEnvelope(command)],
            intent: 'Preview tempo change',
            mode: 'preview',
            projectId: 'project-preview',
            runId: 'run-production-preview',
        });

        const preview = await executeVersionedCommandBatchEnvelope({
            authority: batch.authority,
            serialized: batch.serialized,
        });

        expect(preview.status, JSON.stringify(preview)).toBe('previewed');
        expect(preview).toMatchObject({
            status: 'previewed',
            projectDocument: { transport: { tempo: 120 } },
            semanticDiff: {
                schemaVersion: 1,
                baseRevision: revision,
                batchId: 'batch-production-preview',
                summary: 'Preview tempo change',
                estimatedAudioImpact: { level: 'structural' },
                facts: {
                    project: [expect.objectContaining({ commandId: command.commandId })],
                },
            },
        });
        expect(transportStore.value?.tempo).toBe(100);
        expect(automergeRepository.getDoc<Record<string, unknown>>('root')?.transport).toMatchObject({ tempo: 100 });
        if (preview.status !== 'previewed') {
            throw new Error('Expected a production preview resource');
        }
        const partial = compilePartialCommandBatchAcceptance({
            batchId: 'batch-production-partial',
            previewSelection: preview.partialAcceptance,
            runId: 'run-production-partial',
            selectedIntentGroupIds: [command.commandId],
        });
        expect(partial.status).toBe('compiled');
        if (partial.status !== 'compiled') {
            throw new Error(partial.reason);
        }
        const parsedPartial = parseVersionedCommandBatchEnvelope(partial.serialized, partial.authority);
        expect(parsedPartial).toMatchObject({
            status: 'valid',
            envelope: {
                batchId: 'batch-production-partial',
                mode: 'commit',
                commands: [expect.objectContaining({ operation: 'setTempo' })],
            },
        });
        preview.resource.release();
        expect(
            compilePartialCommandBatchAcceptance({
                batchId: 'batch-released-preview',
                previewSelection: preview.partialAcceptance,
                runId: 'run-released-preview',
                selectedIntentGroupIds: [command.commandId],
            })
        ).toEqual({
            status: 'rejected',
            reason: 'Partial acceptance requires a successful preview outcome',
        });
    });

    it('supplies complete ordered batch context while describing and executing preview actions', async () => {
        const described: Array<{ type: AppAction['type']; context?: HandlerValidationContext }> = [];
        const executed: Array<{ type: AppAction['type']; context?: HandlerValidationContext }> = [];
        registerHandlerMap({
            setTrackGain: {
                describe: (action, context) => {
                    described.push({ type: action.type, context });
                    return { label: 'Set track gain' };
                },
                execute: (action, context) => {
                    executed.push({ type: action.type, context });
                    return { status: 'written' };
                },
                previewExecution: 'isolated-project',
                undoable: false,
                validate: () => true,
            },
            setTrackPan: {
                describe: (action, context) => {
                    described.push({ type: action.type, context });
                    return { label: 'Set track pan' };
                },
                execute: (action, context) => {
                    executed.push({ type: action.type, context });
                    return { status: 'written' };
                },
                previewExecution: 'isolated-project',
                undoable: false,
                validate: () => true,
            },
        });
        commandBatchPreflightPort.setProvider(() => ({
            audioGraphValid: true,
            availableAssetHashes: [],
            availableAudioBufferIds: [],
            lockedRanges: [],
            projectId: 'project-preview',
            projectInvariantsValid: true,
            targetFingerprints: { 'track-gain': 'gain-v1', 'track-pan': 'pan-v1' },
        }));
        const revision = captureProjectRevision();
        const first = createVersionedCommandEnvelope({
            action: { type: 'setTrackGain', payload: { trackId: 'track-gain', gain: 0.8, expectedGain: 1 } },
            availableDeviceVersions: {},
            expectedEffect: 'Track gain changes.',
            normalizedProjectRevision: revision,
            objectReferences: [{ argument: 'trackId', id: 'track-gain', scope: 'stable' }],
            parameterUnits: [
                { argument: 'gain', unit: 'linear-gain' },
                { argument: 'expectedGain', unit: 'linear-gain' },
            ],
            reason: 'Preview track gain.',
            time: [],
        });
        const second = createVersionedCommandEnvelope({
            action: { type: 'setTrackPan', payload: { trackId: 'track-pan', pan: -0.2, expectedPan: 0 } },
            availableDeviceVersions: {},
            dependencyIds: [first.commandId],
            expectedEffect: 'Track pan changes.',
            normalizedProjectRevision: revision,
            objectReferences: [{ argument: 'trackId', id: 'track-pan', scope: 'stable' }],
            parameterUnits: [
                { argument: 'pan', unit: 'pan-percent' },
                { argument: 'expectedPan', unit: 'pan-percent' },
            ],
            reason: 'Preview track pan.',
            time: [],
        });
        const batch = compileVersionedCommandBatchEnvelope({
            baseRevision: revision,
            batchId: 'batch-ordered-preview-context',
            commands: [serializeVersionedCommandEnvelope(first), serializeVersionedCommandEnvelope(second)],
            intent: 'Preview ordered context',
            mode: 'preview',
            projectId: 'project-preview',
            runId: 'run-ordered-preview-context',
        });

        const preview = await executeVersionedCommandBatchEnvelope({
            authority: batch.authority,
            serialized: batch.serialized,
        });

        expect(preview.status).toBe('previewed');
        const actions = [first, second].map((command) => ({ type: command.operation, payload: command.arguments }));
        for (const [index, observed] of described.entries()) {
            expect(observed.context).toMatchObject({ actions, actionIndex: index, executionMode: 'isolated-preview' });
        }
        for (const [index, observed] of executed.entries()) {
            expect(observed.context).toMatchObject({ actions, actionIndex: index, executionMode: 'isolated-preview' });
        }
        if (preview.status === 'previewed') {
            preview.resource.release();
        }
    });

    it('previews a registered production addTrack command without publishing the track', async () => {
        automergeRepository.changeDoc('root', (document: Record<string, unknown>) => {
            document.tracks = defaultTrackState;
        });
        trackStore.hydrate();
        registerHandlerMap({ addTrack: getArrangementHandlers().addTrack });
        commandBatchPreflightPort.setProvider(() => ({
            audioGraphValid: true,
            availableAssetHashes: [],
            availableAudioBufferIds: [],
            lockedRanges: [],
            projectId: 'project-preview',
            projectInvariantsValid: true,
            targetFingerprints: {},
        }));
        const revision = captureProjectRevision();
        const command = createVersionedCommandEnvelope({
            action: {
                type: 'addTrack',
                payload: {
                    color: 'oklch(0.40 0.08 250)',
                    id: 'track-preview',
                    initialAlternativeId: 'alternative-preview',
                    kind: 'audio',
                    name: 'Preview Audio',
                },
            },
            applicationAssignedIds: [
                { argument: 'id', value: 'track-preview' },
                { argument: 'initialAlternativeId', value: 'alternative-preview' },
            ],
            availableDeviceVersions: {},
            expectedEffect: 'One audio track is added.',
            normalizedProjectRevision: revision,
            objectReferences: [
                { argument: 'id', id: 'track-preview', scope: 'stable' },
                { argument: 'initialAlternativeId', id: 'alternative-preview', scope: 'stable' },
            ],
            parameterUnits: [],
            reason: 'Preview adding one track.',
            time: [],
        });
        const batch = compileVersionedCommandBatchEnvelope({
            baseRevision: revision,
            batchId: 'batch-production-add-track-preview',
            commands: [serializeVersionedCommandEnvelope(command)],
            intent: 'Preview adding one track',
            mode: 'preview',
            projectId: 'project-preview',
            runId: 'run-production-add-track-preview',
        });

        const preview = await executeVersionedCommandBatchEnvelope({
            authority: batch.authority,
            serialized: batch.serialized,
        });

        expect(preview.status, JSON.stringify(preview)).toBe('previewed');
        expect(preview).toMatchObject({
            status: 'previewed',
            projectDocument: {
                tracks: {
                    tracks: [expect.objectContaining({ id: 'track-preview', name: 'Preview Audio' })],
                },
            },
        });
        expect(trackStore.value).toEqual(defaultTrackState);
        expect(automergeRepository.getDoc<Record<string, unknown>>('root')?.tracks).toEqual(defaultTrackState);
        if (preview.status !== 'previewed') {
            throw new Error('Expected an addTrack preview resource');
        }
        preview.resource.release();
    });

    it('previews a production device-parameter handler without touching the live audio engine', async () => {
        const track = createTrack({ id: 'track-audio', name: 'Audio', kind: 'audio' });
        track.devices.push({
            id: 'device-compressor',
            name: 'Compressor',
            type: 'builtin-compressor',
            bypassed: false,
            parameterValues: { 'comp-threshold': -24 },
        });
        automergeRepository.changeDoc('root', (document: Record<string, unknown>) => {
            document.tracks = { ...defaultTrackState, tracks: [track] };
        });
        trackStore.hydrate();
        registerHandlerMap({ setDeviceParameter: getArrangementHandlers().setDeviceParameter });
        commandBatchPreflightPort.setProvider(() => ({
            audioGraphValid: true,
            availableAssetHashes: [],
            availableAudioBufferIds: [],
            lockedRanges: [],
            projectId: 'project-preview',
            projectInvariantsValid: true,
            targetFingerprints: {
                'comp-threshold': 'parameter:comp-threshold',
                'device-compressor': 'device:device-compressor',
            },
        }));
        const revision = captureProjectRevision();
        const command = createVersionedCommandEnvelope({
            action: {
                type: 'setDeviceParameter',
                payload: { deviceId: 'device-compressor', paramId: 'comp-threshold', value: -18 },
            },
            availableDeviceVersions: {},
            expectedEffect: 'Compressor threshold becomes -18 dB.',
            normalizedProjectRevision: revision,
            objectReferences: [
                { argument: 'deviceId', id: 'device-compressor', scope: 'stable' },
                { argument: 'paramId', id: 'comp-threshold', scope: 'stable' },
            ],
            parameterUnits: [{ argument: 'value', unit: 'unitless' }],
            reason: 'Preview a compressor parameter change.',
            time: [],
        });
        const batch = compileVersionedCommandBatchEnvelope({
            baseRevision: revision,
            batchId: 'batch-production-device-parameter-preview',
            commands: [serializeVersionedCommandEnvelope(command)],
            intent: 'Preview a compressor parameter change',
            mode: 'preview',
            projectId: 'project-preview',
            runId: 'run-production-device-parameter-preview',
        });

        const preview = await executeVersionedCommandBatchEnvelope({
            authority: batch.authority,
            serialized: batch.serialized,
        });

        expect(preview).toMatchObject({
            status: 'previewed',
            projectDocument: {
                tracks: {
                    tracks: [
                        expect.objectContaining({
                            id: 'track-audio',
                            devices: [
                                expect.objectContaining({
                                    id: 'device-compressor',
                                    parameterValues: { 'comp-threshold': -18 },
                                }),
                            ],
                        }),
                    ],
                },
            },
        });
        expect(runtimeMocks.updateDeviceParam).not.toHaveBeenCalled();
        expect(trackStore.value?.tracks[0]?.devices[0]?.parameterValues['comp-threshold']).toBe(-24);
        if (preview.status !== 'previewed') {
            throw new Error('Expected a device parameter preview resource');
        }
        preview.resource.release();
    });

    it('previews a production add-device handler without creating a live device node', async () => {
        const track = createTrack({ id: 'track-audio', name: 'Audio', kind: 'audio' });
        automergeRepository.changeDoc('root', (document: Record<string, unknown>) => {
            document.tracks = { ...defaultTrackState, tracks: [track] };
        });
        trackStore.hydrate();
        registerHandlerMap({ addDevice: getArrangementHandlers().addDevice });
        commandBatchPreflightPort.setProvider(() => ({
            audioGraphValid: true,
            availableAssetHashes: [],
            availableAudioBufferIds: [],
            lockedRanges: [],
            projectId: 'project-preview',
            projectInvariantsValid: true,
            targetFingerprints: { 'track-audio': 'track:track-audio' },
        }));
        const revision = captureProjectRevision();
        const command = createVersionedCommandEnvelope({
            action: {
                type: 'addDevice',
                payload: {
                    trackId: 'track-audio',
                    deviceType: 'builtin-compressor',
                    deviceId: 'device-preview',
                },
            },
            applicationAssignedIds: [{ argument: 'deviceId', value: 'device-preview' }],
            availableDeviceVersions: {},
            expectedEffect: 'A compressor is added to the audio track.',
            normalizedProjectRevision: revision,
            objectReferences: [
                { argument: 'trackId', id: 'track-audio', scope: 'stable' },
                { argument: 'deviceId', id: 'device-preview', scope: 'stable' },
            ],
            parameterUnits: [],
            reason: 'Preview adding a compressor.',
            time: [],
        });
        const batch = compileVersionedCommandBatchEnvelope({
            baseRevision: revision,
            batchId: 'batch-production-add-device-preview',
            commands: [serializeVersionedCommandEnvelope(command)],
            intent: 'Preview adding a compressor',
            mode: 'preview',
            projectId: 'project-preview',
            runId: 'run-production-add-device-preview',
        });

        const preview = await executeVersionedCommandBatchEnvelope({
            authority: batch.authority,
            serialized: batch.serialized,
        });

        expect(preview).toMatchObject({
            status: 'previewed',
            projectDocument: {
                tracks: {
                    tracks: [
                        expect.objectContaining({
                            id: 'track-audio',
                            devices: [expect.objectContaining({ id: 'device-preview', type: 'builtin-compressor' })],
                        }),
                    ],
                },
            },
        });
        expect(runtimeMocks.addDeviceToStrip).not.toHaveBeenCalled();
        expect(trackStore.value?.tracks[0]?.devices).toEqual([]);
        if (preview.status !== 'previewed') {
            throw new Error('Expected an add-device preview resource');
        }
        preview.resource.release();
    });

    afterEach(() => {
        flushAutomergeStorageWrites();
        clearHandlerRegistry();
        automergeRepository.reset();
        localStorage.removeItem('sourdaw:command-batch-idempotency:v1');
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
    });

    it('applies a guarded commit handler to isolated CRDT state and releases its owned preview resource', async () => {
        let ownedWorkspace: ReturnType<typeof createCommandPreviewWorkspace> | null = null;
        commandBatchPreviewPort.setProvider((baseRevision) => {
            ownedWorkspace = createCommandPreviewWorkspace(baseRevision);
            return ownedWorkspace;
        });
        automergeRepository.changeDoc('root', (document: Record<string, unknown>) => {
            document.previewGain = { gain: 1 };
        });
        const gainStore = createStore({
            storage: createAutomergeStorage<{ gain: number }>('root', 'previewGain'),
        });
        gainStore.hydrate();
        const execute = vi.fn((action: { payload: { expectedGain: number; gain?: number } }) => {
            if (gainStore.value?.gain !== action.payload.expectedGain) {
                return { status: 'conflict' as const };
            }
            gainStore.set({ gain: statedLinearGain(action.payload) });
            return { status: 'written' as const };
        });
        registerHandlerMap({
            setTrackGain: {
                canReapplyAfterDivergence: () => true,
                describe: (action) => ({
                    inverseAction: {
                        type: 'setTrackGain',
                        payload: {
                            trackId: action.payload.trackId,
                            gain: gainStore.value?.gain ?? action.payload.expectedGain,
                            expectedGain: statedLinearGain(action.payload),
                        },
                    },
                    label: 'Set preview track gain',
                }),
                execute,
                previewExecution: 'isolated-project',
                requiresAbortCompensation: false,
                undoable: true,
                validate: (action) => gainStore.value?.gain === action.payload.expectedGain,
            },
        });
        const inspectedDocuments: Array<Readonly<Record<string, unknown>> | undefined> = [];
        commandBatchPreflightPort.setProvider((input) => {
            inspectedDocuments.push(input.projectDocument);
            return {
                audioGraphValid: true,
                availableAssetHashes: [],
                availableAudioBufferIds: [],
                lockedRanges: [],
                projectId: 'project-preview',
                projectInvariantsValid: true,
                targetFingerprints: { 'track-preview': 'fixture-track-preview' },
            };
        });
        const revision = captureProjectRevision();
        const command = createVersionedCommandEnvelope({
            action: {
                type: 'setTrackGain',
                payload: { trackId: 'track-preview', gain: 0.8, expectedGain: 1 },
            },
            availableDeviceVersions: {},
            expectedEffect: 'Preview track gain becomes 0.8.',
            normalizedProjectRevision: revision,
            objectReferences: [{ argument: 'trackId', id: 'track-preview', scope: 'stable' }],
            parameterUnits: [
                { argument: 'gain', unit: 'linear-gain' },
                { argument: 'expectedGain', unit: 'linear-gain' },
            ],
            reason: 'Preview a guarded gain change.',
            time: [],
        });
        const previewBatch = compileVersionedCommandBatchEnvelope({
            baseRevision: revision,
            batchId: 'batch-preview',
            commands: [serializeVersionedCommandEnvelope(command)],
            intent: 'Preview guarded gain change',
            mode: 'preview',
            projectId: 'project-preview',
            runId: 'run-preview',
        });
        const liveDocumentBefore = JSON.stringify(automergeRepository.getDoc<Record<string, unknown>>('root'));
        const liveHeadsBefore = automergeRepository.getHeads('root');
        const observedLiveValues: Array<{ gain: number } | null> = [];
        const unsubscribe = gainStore.subscribe((value) => observedLiveValues.push(value));

        const preview = await executeVersionedCommandBatchEnvelope({
            authority: previewBatch.authority,
            serialized: previewBatch.serialized,
            options: { skipUndo: true },
        });
        expect(preview).toMatchObject({
            status: 'previewed',
            audioGraphValid: true,
            baseRevision: revision,
            projectDocument: { previewGain: { gain: 0.8 } },
            projectInvariantsValid: true,
        });
        expect(execute).toHaveBeenCalledTimes(1);
        expect(gainStore.value).toEqual({ gain: 1 });
        expect(JSON.stringify(automergeRepository.getDoc('root'))).toBe(liveDocumentBefore);
        expect(automergeRepository.getHeads('root')).toEqual(liveHeadsBefore);
        expect(captureProjectRevision()).toBe(revision);
        expect(observedLiveValues).toEqual([]);
        expect(inspectedDocuments).toEqual([undefined, expect.objectContaining({ previewGain: { gain: 0.8 } })]);

        if (preview.status !== 'previewed') {
            throw new Error('Expected a preview resource');
        }
        preview.resource.release();
        preview.resource.release();
        expect(() => ownedWorkspace?.getProjectDocument()).toThrowError('Command preview has been released');

        const commitBatch = compileVersionedCommandBatchEnvelope({
            baseRevision: revision,
            batchId: 'batch-commit',
            commands: [serializeVersionedCommandEnvelope(command)],
            intent: 'Commit guarded gain change',
            mode: 'commit',
            projectId: 'project-preview',
            runId: 'run-commit',
        });
        const committed = await executeVersionedCommandBatchEnvelope({
            approvalBinding: issueCommandApprovalBinding({
                ...commitBatch,
                validate: () => ({ status: 'valid' }),
            }),
            authority: commitBatch.authority,
            serialized: commitBatch.serialized,
            options: { skipUndo: true },
        });

        expect(committed.status, JSON.stringify(committed)).toBe('committed');
        expect(execute).toHaveBeenCalledTimes(2);
        expect(gainStore.value).toEqual({ gain: 0.8 });
        unsubscribe();
    });

    it('rejects a handler with pre-commit runtime ownership before its first effect', async () => {
        const execute = vi.fn(() => ({ status: 'written' as const }));
        registerHandlerMap({
            setTempo: {
                describe: () => ({ label: 'Set tempo' }),
                execute,
                undoable: false,
                validate: () => true,
            },
        });
        commandBatchPreflightPort.setProvider(() => ({
            audioGraphValid: true,
            availableAssetHashes: [],
            availableAudioBufferIds: [],
            lockedRanges: [],
            projectId: 'project-preview',
            projectInvariantsValid: true,
            targetFingerprints: {},
        }));
        const revision = captureProjectRevision();
        const command = createVersionedCommandEnvelope({
            action: { type: 'setTempo', payload: { bpm: 120 } },
            availableDeviceVersions: {},
            expectedEffect: 'Tempo becomes 120 beats per minute.',
            normalizedProjectRevision: revision,
            objectReferences: [],
            parameterUnits: [{ argument: 'bpm', unit: 'beats-per-minute' }],
            reason: 'Preview a tempo change.',
            time: [],
        });
        const batch = compileVersionedCommandBatchEnvelope({
            baseRevision: revision,
            batchId: 'batch-unsafe-preview',
            commands: [serializeVersionedCommandEnvelope(command)],
            intent: 'Preview tempo change',
            mode: 'preview',
            projectId: 'project-preview',
            runId: 'run-unsafe-preview',
        });

        const result = await executeVersionedCommandBatchEnvelope({
            authority: batch.authority,
            serialized: batch.serialized,
        });

        expect(result).toEqual({
            status: 'rejected',
            reason: 'Action cannot execute inside an isolated preview: setTempo',
            actions: [],
        });
        expect(execute).not.toHaveBeenCalled();
        expect(automergeRepository.getDoc('root')).toMatchObject({ tempo: { bpm: 100 } });
    });

    it('rejects an uncertified thenable handler before it can escape the isolated scope', async () => {
        const tempoStore = createStore({
            storage: createAutomergeStorage<{ bpm: number }>('root', 'tempo'),
        });
        tempoStore.hydrate();
        const execute = vi.fn(() => Promise.resolve().then(() => tempoStore.set({ bpm: 120 })));
        registerHandlerMap({
            setTempo: {
                describe: () => ({ label: 'Set tempo' }),
                execute,
                undoable: false,
                validate: () => true,
            },
        });
        commandBatchPreflightPort.setProvider(() => ({
            audioGraphValid: true,
            availableAssetHashes: [],
            availableAudioBufferIds: [],
            lockedRanges: [],
            projectId: 'project-preview',
            projectInvariantsValid: true,
            targetFingerprints: {},
        }));
        const revision = captureProjectRevision();
        const command = createVersionedCommandEnvelope({
            action: { type: 'setTempo', payload: { bpm: 120 } },
            availableDeviceVersions: {},
            expectedEffect: 'Tempo becomes 120 beats per minute.',
            normalizedProjectRevision: revision,
            objectReferences: [],
            parameterUnits: [{ argument: 'bpm', unit: 'beats-per-minute' }],
            reason: 'Preview a tempo change.',
            time: [],
        });
        const batch = compileVersionedCommandBatchEnvelope({
            baseRevision: revision,
            batchId: 'batch-thenable-preview',
            commands: [serializeVersionedCommandEnvelope(command)],
            intent: 'Preview tempo change',
            mode: 'preview',
            projectId: 'project-preview',
            runId: 'run-thenable-preview',
        });

        const result = await executeVersionedCommandBatchEnvelope({
            authority: batch.authority,
            serialized: batch.serialized,
        });
        await Promise.resolve();

        expect(result).toEqual({
            status: 'rejected',
            reason: 'Action cannot execute inside an isolated preview: setTempo',
            actions: [],
        });
        expect(execute).not.toHaveBeenCalled();
        expect(tempoStore.value).toEqual({ bpm: 100 });
    });

    it('returns a typed rejection when workspace acquisition fails', async () => {
        registerHandlerMap({
            setTempo: {
                describe: () => ({ label: 'Set tempo' }),
                execute: () => ({ status: 'written' as const }),
                previewExecution: 'isolated-project',
                undoable: false,
                validate: () => true,
            },
        });
        commandBatchPreflightPort.setProvider(() => ({
            audioGraphValid: true,
            availableAssetHashes: [],
            availableAudioBufferIds: [],
            lockedRanges: [],
            projectId: 'project-preview',
            projectInvariantsValid: true,
            targetFingerprints: {},
        }));
        commandBatchPreviewPort.setProvider(() => {
            throw new Error('stale preview revision');
        });
        const revision = captureProjectRevision();
        const command = createVersionedCommandEnvelope({
            action: { type: 'setTempo', payload: { bpm: 120 } },
            availableDeviceVersions: {},
            expectedEffect: 'Tempo becomes 120 beats per minute.',
            normalizedProjectRevision: revision,
            objectReferences: [],
            parameterUnits: [{ argument: 'bpm', unit: 'beats-per-minute' }],
            reason: 'Preview a tempo change.',
            time: [],
        });
        const batch = compileVersionedCommandBatchEnvelope({
            baseRevision: revision,
            batchId: 'batch-provider-failure',
            commands: [serializeVersionedCommandEnvelope(command)],
            intent: 'Preview tempo change',
            mode: 'preview',
            projectId: 'project-preview',
            runId: 'run-provider-failure',
        });

        await expect(
            executeVersionedCommandBatchEnvelope({ authority: batch.authority, serialized: batch.serialized })
        ).resolves.toEqual({
            status: 'rejected',
            reason: 'Command batch preview workspace is unavailable: stale preview revision',
            actions: [],
        });
        expect(automergeRepository.getDoc('root')).toMatchObject({ tempo: { bpm: 100 } });
    });
});
