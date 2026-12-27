import { from } from '@automerge/automerge';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
    configureAutomergeStoragePort,
    createAutomergeStorage,
    createAutomergeStoragePreview,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { type ActionHandler, type AppAction } from '#/utils/handlerContract';

import { fillCommandRegisteredPorts } from '../../__tests__/fillRegisteredPorts';
import { clearHandlerRegistry, registerHandlerMap } from '../../stores/handlerRegistry';
import { commandBatchPreflightPort } from '../commandBatchPreflightPort';
import { commandBatchPreviewPort } from '../commandBatchPreviewPort';
import { commandProjectDivergencePort } from '../commandProjectDivergencePort';
import { commandProjectRevisionPort } from '../commandProjectRevisionPort';
import { compileVersionedCommandBatchEnvelope } from '../compileVersionedCommandBatchEnvelope';
import { createExecutionCommandEnvelope } from '../createExecutionCommandEnvelope';

import { executeApprovedVersionedCommandBatchEnvelope } from './commandApprovalTestFixture';

type SetTrackGainAction = Extract<AppAction, { type: 'setTrackGain' }>;
type IsolatedPreviewGainHandler = Extract<ActionHandler<SetTrackGainAction>, { previewExecution: 'isolated-project' }>;

describe('preview same-content and compatible-divergence authority', () => {
    const BASE_REVISION = 'revision-saga-0';
    let projectDocument: Record<string, unknown>;
    let previewProjectDocument: Record<string, unknown> | null;
    let projectRevision: string;
    let workspaceRevisions: string[];

    function compileGainBatch(mode: 'commit' | 'preview') {
        const action: SetTrackGainAction = {
            type: 'setTrackGain',
            payload: { trackId: 'track-vocal', gain: 0.8, expectedGain: 1 },
        };
        const command = {
            ...createExecutionCommandEnvelope({
                action,
                expectedEffect: 'Set the vocal gain to 0.8.',
                normalizedProjectRevision: BASE_REVISION,
            }).envelope,
            commandId: '11111111-1111-4111-8111-111111111111',
        };
        return compileVersionedCommandBatchEnvelope({
            baseRevision: BASE_REVISION,
            batchId: `batch-saga-${mode}`,
            commands: [JSON.stringify(command)],
            intent: 'Set vocal gain',
            mode,
            projectId: 'project-saga',
            runId: `run-saga-${mode}`,
        });
    }

    function registerGainHandler(
        execute: IsolatedPreviewGainHandler['execute'],
        validation: {
            validate?: IsolatedPreviewGainHandler['validate'];
            validationRefusalReason?: IsolatedPreviewGainHandler['validationRefusalReason'];
        } = {}
    ): void {
        registerHandlerMap({
            setTrackGain: {
                canReapplyAfterDivergence: () => true,
                describe: () => ({
                    label: 'Set vocal gain',
                    inverseAction: {
                        type: 'setTrackGain',
                        payload: { trackId: 'track-vocal', gain: 1, expectedGain: 0.8 },
                    },
                }),
                execute,
                previewExecution: 'isolated-project',
                undoable: true,
                validate: () => true,
                ...validation,
            },
        });
    }

    beforeEach(() => {
        vi.clearAllMocks();
        fillCommandRegisteredPorts();
        clearHandlerRegistry();
        projectDocument = { trackGain: { value: 1 } };
        previewProjectDocument = null;
        projectRevision = BASE_REVISION;
        workspaceRevisions = [];
        configureAutomergeStoragePort({
            getDoc: () => projectDocument,
            getSemanticMessage: () => undefined,
            hasDoc: () => true,
            mutateDoc: ({ changeFn }) => {
                const draft = structuredClone(projectDocument);
                changeFn(draft);
                projectDocument = draft;
            },
        });
        commandBatchPreviewPort.setProvider((revision) => {
            workspaceRevisions.push(revision);
            const preview = createAutomergeStoragePreview(
                new Map([['root', from(previewProjectDocument ?? projectDocument)]])
            );
            return {
                getProjectDocument: () => preview.getDocument('root') ?? {},
                release: preview.release,
                scope: preview.scope,
            };
        });
        commandBatchPreflightPort.setProvider(() => ({
            audioGraphValid: true,
            availableAssetHashes: [],
            availableAudioBufferIds: [],
            lockedRanges: [],
            projectId: 'project-saga',
            projectInvariantsValid: true,
            targetFingerprints: { 'track-vocal': 'track:track-vocal' },
        }));
        commandProjectRevisionPort.setProvider(() => projectRevision);
    });

    afterEach(() => {
        flushAutomergeStorageWrites();
        configureAutomergeStoragePort(null);
        clearHandlerRegistry();
    });

    it.each([true, false])('classifies a raw-equal pending divergence with mayReapply=%s', async (mayReapply) => {
        const gainStorage = createAutomergeStorage<{ value: number }>('root', 'trackGain');
        gainStorage.hydrate?.();
        registerGainHandler(() => {
            gainStorage.set({ value: 0.8 });
            return { status: 'written' };
        });
        commandProjectRevisionPort.setLiveMatchIgnoringSaveWrites(() => {
            projectRevision = 'settled-edit';
            return false;
        });
        const classify = vi.fn(() => ({
            kind: 'non-overlapping' as const,
            mayReapply,
            repairCandidates: [],
            targetIds: [],
        }));
        commandProjectDivergencePort.setProvider(classify);
        const result = await executeApprovedVersionedCommandBatchEnvelope(compileGainBatch('preview'));
        expect(classify).toHaveBeenCalledWith({
            baseRevision: BASE_REVISION,
            commandsCompatible: true,
            targetIds: ['track-vocal'],
        });
        expect(result.status).toBe(mayReapply ? 'previewed' : 'conflicted');
        expect(workspaceRevisions).toEqual(mayReapply ? ['settled-edit'] : []);
        expect(projectDocument).toEqual({ trackGain: { value: 1 } });
        if (result.status === 'previewed') {
            expect(result).toMatchObject({ baseRevision: BASE_REVISION, divergence: { kind: 'non-overlapping' } });
            result.resource.release();
        }
    });

    it('does not classify save-only movement or restamp preview authority', async () => {
        const gainStorage = createAutomergeStorage<{ value: number }>('root', 'trackGain');
        gainStorage.hydrate?.();
        registerGainHandler(() => {
            gainStorage.set({ value: 0.8 });
            return { status: 'written' };
        });
        projectRevision = 'saved';
        const matches = vi.fn(() => true);
        commandProjectRevisionPort.setLiveMatchIgnoringSaveWrites(matches);
        const classify = vi.fn(() => ({
            kind: 'ambiguous-same-object' as const,
            mayReapply: false,
            repairCandidates: [],
            targetIds: [],
        }));
        commandProjectDivergencePort.setProvider(classify);
        const result = await executeApprovedVersionedCommandBatchEnvelope(compileGainBatch('preview'));
        expect(result.status, JSON.stringify(result)).toBe('previewed');
        expect(matches).toHaveBeenCalledWith(BASE_REVISION);
        expect(classify).not.toHaveBeenCalled();
        expect(workspaceRevisions).toEqual([BASE_REVISION]);
        if (result.status === 'previewed') {
            expect(result).toMatchObject({
                baseRevision: BASE_REVISION,
                resource: { baseRevision: BASE_REVISION },
            });
            result.resource.release();
        }
    });

    describe('preview refusal reasons', () => {
        const GENERIC_CONFLICT = 'Action conflicts with current project state: setTrackGain';
        const action: SetTrackGainAction = {
            type: 'setTrackGain',
            payload: { trackId: 'track-vocal', gain: 0.8, expectedGain: 1 },
        };

        it.each([
            {
                label: 'appends the handler-specific validation refusal from scoped state',
                refusal: 'The preview gain is 0.25.',
                expected: `${GENERIC_CONFLICT}: The preview gain is 0.25.`,
            },
            {
                label: 'retains the generic validation conflict without a refusal',
                refusal: null,
                expected: GENERIC_CONFLICT,
            },
        ])('$label', async ({ refusal, expected }) => {
            const gainStorage = createAutomergeStorage<{ value: number }>('root', 'trackGain');
            gainStorage.hydrate?.();
            previewProjectDocument = { trackGain: { value: 0.25 } };
            const execute = vi.fn(() => ({ status: 'written' }) as const);
            const validationRefusalReason = vi.fn(() =>
                refusal === null ? null : `The preview gain is ${String(gainStorage.get()?.value)}.`
            );
            registerGainHandler(execute, {
                validate: () => false,
                validationRefusalReason,
            });

            const result = await executeApprovedVersionedCommandBatchEnvelope(compileGainBatch('preview'));

            expect(result).toEqual({ status: 'conflicted', reason: expected, actions: [] });
            expect(validationRefusalReason).toHaveBeenCalledExactlyOnceWith(action, {
                actions: [action],
                actionIndex: 0,
                executionMode: 'isolated-preview',
            });
            expect(execute).not.toHaveBeenCalled();
            expect(projectDocument).toEqual({ trackGain: { value: 1 } });
        });

        it.each([
            {
                label: 'appends an execute conflict reason',
                result: { status: 'conflict', reason: 'The vocal gain changed during preview.' } as const,
                expected: `${GENERIC_CONFLICT}: The vocal gain changed during preview.`,
            },
            {
                label: 'retains the generic execute conflict without a reason',
                result: { status: 'conflict' } as const,
                expected: GENERIC_CONFLICT,
            },
            {
                label: 'appends a no-write reason',
                result: { status: 'no-write', reason: 'The vocal gain edit could not be written.' } as const,
                expected: `${GENERIC_CONFLICT}: The vocal gain edit could not be written.`,
            },
            {
                label: 'retains the generic no-write conflict without a reason',
                result: { status: 'no-write' } as const,
                expected: GENERIC_CONFLICT,
            },
        ])('$label', async ({ result: executionResult, expected }) => {
            registerGainHandler(() => executionResult);

            const result = await executeApprovedVersionedCommandBatchEnvelope(compileGainBatch('preview'));

            expect(result).toEqual({ status: 'conflicted', reason: expected, actions: [] });
            expect(projectDocument).toEqual({ trackGain: { value: 1 } });
        });
    });
});
