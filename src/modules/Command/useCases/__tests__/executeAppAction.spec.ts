import { afterEach, describe, it, expect, vi, beforeEach, type Mock } from 'vitest';

import { type Logger } from '#/infra/logger/types';
import {
    AutomergeStorageWriteConflictError,
    configureAutomergeStoragePort,
    createAutomergeStorage,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { defaultTrackState, trackStore } from '#/modules/Arrangement/stores';
import { createTrack, setTrackStoreState } from '#/modules/Arrangement/useCases';
import { defaultProjectStoreState, projectStore } from '#/modules/Project/stores';
import { doesProductionBriefAllowActionBatch, productionBriefActionBatchAdmission } from '#/modules/Project/useCases';

import { fillCommandRegisteredPorts } from '../../__tests__/fillRegisteredPorts';
import {
    AppActionCommittedError,
    AppActionConflictError,
    AppActionNotDispatchedError,
    AppActionProtectionRefusedError,
} from '../../errors/AppActionExecutionError';
import { clearActionReplayCapabilities, hasActionReplayCapability } from '../../stores/actionReplayCapabilities';
import { clearHandlerRegistry, registerHandlerMap } from '../../stores/handlerRegistry';
import { undoStore } from '../../stores/undoStore';
import { createAppActionCommittedError } from '../createAppActionCommittedError';
import { executeAppAction } from '../executeAppAction';
import { isAppActionCommittedError } from '../isAppActionCommittedError';
import { productionBriefAdmissionPort } from '../productionBriefAdmissionPort';
import { redo } from '../redo';
import { undo } from '../undo';

import type {
    ActionHandler,
    AppAction,
    HandlerDescribeResult,
    HandlerExecutionResult,
    HandlerMaterializationContext,
    HandlerValidationContext,
} from '#/utils/handlerContract';
import type { ActionUndoEntry } from '../../models/UndoEntry';
import type { ActionHistoryMetadata } from '../actionHistoryMetadataPort';

beforeEach(() => {
    fillCommandRegisteredPorts();
});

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

type CommitUndoEntryModule = typeof import('../commitUndoEntry');
type CommitUndoEntryInput = Parameters<CommitUndoEntryModule['commitUndoEntry']>[0];
type SetEditingToolAction = Extract<AppAction, { type: 'setEditingTool' }>;
type SetSnapValueAction = Extract<AppAction, { type: 'setSnapValue' }>;
type SetPlaybackAction = Extract<AppAction, { type: 'setPlayback' }>;
type StopPlaybackAction = Extract<AppAction, { type: 'stopPlayback' }>;
type ToggleSidebarAction = Extract<AppAction, { type: 'toggleSidebar' }>;
type RemoveDeviceAction = Extract<AppAction, { type: 'removeDevice' }>;
type SetTrackGainAction = Extract<AppAction, { type: 'setTrackGain' }>;
type TraceEntry = { type: string; source: string; timestamp: number };
type SourdawTraceGlobals = { __sourdaw_trace__?: { entries(): TraceEntry[] } };

function readTraceEntries(): TraceEntry[] {
    return (window as typeof window & SourdawTraceGlobals).__sourdaw_trace__?.entries() ?? [];
}

type MockCommandHandler<Action extends AppAction> = ActionHandler<Action> & {
    execute: Mock<
        (
            action: Action,
            context?: HandlerValidationContext
        ) => void | HandlerExecutionResult | Promise<void | HandlerExecutionResult>
    >;
    describe: Mock<(action: Action) => HandlerDescribeResult>;
};

type CreateMockHandlerInput<Action extends AppAction> = {
    batchExecution?: ActionHandler<Action>['batchExecution'];
    label?: string;
    execute?: (
        action: Action,
        context?: HandlerValidationContext
    ) => void | HandlerExecutionResult | Promise<void | HandlerExecutionResult>;
    describe?: (action: Action) => HandlerDescribeResult;
    executionKind?: ActionHandler<Action>['executionKind'];
    isNoop?: (action: Action) => boolean;
    materializeCommandArguments?: ActionHandler<Action>['materializeCommandArguments'];
    materializeCommandArgumentsAt?: ActionHandler<Action>['materializeCommandArgumentsAt'];
    undoable?: boolean;
    validate?: ActionHandler<Action>['validate'];
};

type CreateMockHandlerOutput<Action extends AppAction> = MockCommandHandler<Action>;

function create_mock_handler<Action extends AppAction>({
    batchExecution,
    label = 'Mock Label',
    execute = () => undefined,
    describe = () => ({ label }),
    executionKind,
    isNoop,
    materializeCommandArguments,
    materializeCommandArgumentsAt,
    undoable = true,
    validate,
}: CreateMockHandlerInput<Action> = {}): CreateMockHandlerOutput<Action> {
    return {
        batchExecution,
        execute:
            vi.fn<
                (
                    action: Action,
                    context?: HandlerValidationContext
                ) => void | HandlerExecutionResult | Promise<void | HandlerExecutionResult>
            >(execute),
        describe: vi.fn<(action: Action) => HandlerDescribeResult>(describe),
        executionKind,
        undoable,
        isNoop,
        materializeCommandArguments,
        materializeCommandArgumentsAt,
        validate,
    };
}

const mocks = vi.hoisted(() => ({
    logger: {
        error: vi.fn<Logger['error']>(),
        info: vi.fn<Logger['info']>(),
        warn: vi.fn<Logger['warn']>(),
        debug: vi.fn<Logger['debug']>(),
        setWriters: vi.fn<Logger['setWriters']>(),
    } satisfies Logger,
    recordActionHistoryMetadata: vi.fn<(entry: ActionHistoryMetadata) => string[]>(),
    markActionHistoryMetadataReverted:
        vi.fn<(input: { entryId: string; expectedFingerprint: string }) => { status: 'marked' | 'unavailable' }>(),
    clearActionHistoryMetadata: vi.fn<() => void>(),
    commitUndoEntry: vi.fn<(entry: CommitUndoEntryInput) => void>(),
    recordAction: vi.fn<(action: AppAction) => void>(),
    notifyUser: vi.fn<(message: string, level?: string) => void>(),
}));

vi.mock('#/infra/logger/appLogger', () => ({ logger: mocks.logger }));

vi.mock('../actionHistoryMetadataPort', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../actionHistoryMetadataPort')>()),
    actionHistoryMetadataPort: {
        record: mocks.recordActionHistoryMetadata,
        markReverted: mocks.markActionHistoryMetadataReverted,
        clear: mocks.clearActionHistoryMetadata,
    },
}));

vi.mock('../commitUndoEntry', () => ({ commitUndoEntry: mocks.commitUndoEntry }));

vi.mock('../macro/recording/recordAction', () => ({ recordAction: mocks.recordAction }));

vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: mocks.notifyUser }));

describe('executeAppAction', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        clearHandlerRegistry();
        clearActionReplayCapabilities();
        mocks.recordActionHistoryMetadata.mockReturnValue([]);
        configureAutomergeStoragePort(null);
        productionBriefAdmissionPort.setGuard(() => ({ allowsCurrent: () => true }));
    });

    afterEach(() => {
        flushAutomergeStorageWrites();
        configureAutomergeStoragePort(null);
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('requires project reconciliation while accepting a runtime-only follow-up', () => {
        const runtimeResult = {
            status: 'written',
            afterRuntimeExecution: () => undefined,
        } satisfies HandlerExecutionResult;

        // @ts-expect-error Project deferred effects require ambiguity reconciliation.
        const invalidProjectResult: HandlerExecutionResult = {
            status: 'written',
            afterCommit: () => undefined,
        };

        expect(runtimeResult.status).toBe('written');
        expect(invalidProjectResult.status).toBe('written');
    });

    it('rejects a singleton project write when current production intent denies it', async () => {
        const action: SetEditingToolAction = { type: 'setEditingTool', payload: { tool: 'marquee' } };
        const handler = create_mock_handler<SetEditingToolAction>();
        registerHandlerMap({ [action.type]: handler });
        productionBriefAdmissionPort.setGuard(() => ({ allowsCurrent: () => false }));

        await expect(executeAppAction(action)).rejects.toBeInstanceOf(AppActionConflictError);
        expect(handler.execute).not.toHaveBeenCalled();
        expect(mocks.commitUndoEntry).not.toHaveBeenCalled();
    });

    it.each([
        [
            'synchronous',
            () => {
                throw new AutomergeStorageWriteConflictError('storage conflict');
            },
        ],
        [
            'awaited',
            async () => {
                await Promise.resolve();
                throw new AutomergeStorageWriteConflictError('storage conflict');
            },
        ],
    ] as const)('classifies a %s handler storage conflict without recording history', async (_kind, execute) => {
        const action: SetEditingToolAction = { type: 'setEditingTool', payload: { tool: 'marquee' } };
        registerHandlerMap({ [action.type]: create_mock_handler<SetEditingToolAction>({ execute }) });

        await expect(executeAppAction(action)).rejects.toBeInstanceOf(AppActionConflictError);
        expect(mocks.commitUndoEntry).not.toHaveBeenCalled();
        expect(mocks.recordActionHistoryMetadata).not.toHaveBeenCalled();
        expect(mocks.recordAction).not.toHaveBeenCalled();
    });

    it('captures and rechecks the handler-materialized single-action production-lock footprint', async () => {
        const capturedTools: string[] = [];
        const checkedTools: string[] = [];
        const action: SetEditingToolAction = { type: 'setEditingTool', payload: { tool: 'select' } };
        const handler = create_mock_handler<SetEditingToolAction>({
            materializeCommandArguments: (candidate) => {
                candidate.payload.tool = 'marquee';
            },
        });
        registerHandlerMap({ [action.type]: handler });
        productionBriefAdmissionPort.setGuard((actions) => {
            const candidate = actions[0];
            const tool = candidate?.type === 'setEditingTool' ? candidate.payload.tool : 'missing';
            capturedTools.push(tool);
            return {
                allowsCurrent: () => {
                    checkedTools.push(tool);
                    return tool === 'marquee';
                },
            };
        });

        await expect(executeAppAction(action)).resolves.toBeUndefined();

        expect(action.payload.tool).toBe('select');
        expect(capturedTools).toEqual(['marquee']);
        expect(checkedTools).toEqual(['marquee', 'marquee']);
    });

    it('aborts with a replayable conflict when a collaborator locks a removed device parent before commit', async () => {
        const previousProject = projectStore.value ? structuredClone(projectStore.value) : null;
        const previousTracks = trackStore.value ? structuredClone(trackStore.value) : null;

        let releaseHandler: (() => void) | undefined;
        let markHandlerStarted: (() => void) | undefined;
        const handlerStarted = new Promise<void>((resolve) => {
            markHandlerStarted = resolve;
        });
        const handlerRelease = new Promise<void>((resolve) => {
            releaseHandler = resolve;
        });
        const trackId = 'track-vocal';
        const deviceId = 'device-vocal-eq';
        const initialTrack = {
            ...createTrack({ id: trackId, name: 'Vocal', kind: 'audio' }),
            devices: [
                {
                    id: deviceId,
                    name: 'Vocal EQ',
                    type: 'builtin-eq',
                    bypassed: false,
                    parameterValues: {},
                },
            ],
        };
        const document: Record<string, unknown> = {};
        configureAutomergeStoragePort({
            getDoc: () => document,
            getSemanticMessage: () => undefined,
            hasDoc: () => true,
            mutateDoc: ({ changeFn }) => changeFn(document),
        });
        setTrackStoreState({ ...structuredClone(defaultTrackState), tracks: [initialTrack] });
        projectStore.set(structuredClone(defaultProjectStoreState));
        flushAutomergeStorageWrites();
        productionBriefAdmissionPort.setGuard(productionBriefActionBatchAdmission.capture);

        const action: RemoveDeviceAction = { type: 'removeDevice', payload: { deviceId } };
        const afterCommit = vi.fn();
        const onCommitted = vi.fn();
        const handler = create_mock_handler<RemoveDeviceAction>({
            execute: async () => {
                const currentTracks = trackStore.value;
                if (!currentTracks) {
                    throw new Error('Expected current tracks');
                }
                setTrackStoreState({
                    ...currentTracks,
                    tracks: currentTracks.tracks.map((track) =>
                        track.id === trackId
                            ? { ...track, devices: track.devices.filter((device) => device.id !== deviceId) }
                            : track
                    ),
                });
                markHandlerStarted?.();
                await handlerRelease;
                return { status: 'written', afterCommit, afterAmbiguousCommit: afterCommit };
            },
        });
        registerHandlerMap({ [action.type]: handler });
        expect(doesProductionBriefAllowActionBatch([action])).toBe(true);

        try {
            const execution = executeAppAction(action, { onCommitted });
            await handlerStarted;
            expect(trackStore.value?.tracks[0]?.devices).toEqual([]);
            const currentProject = projectStore.value;
            if (!currentProject) {
                throw new Error('Expected a current project');
            }
            projectStore.set({
                ...currentProject,
                productionBrief: {
                    ...currentProject.productionBrief,
                    revision: currentProject.productionBrief.revision + 1,
                    locks: [
                        {
                            id: 'collaborator-track-lock',
                            scope: { kind: 'track', trackId },
                            statement: 'Keep the vocal device chain fixed',
                            createdAt: currentProject.productionBrief.updatedAt + 1,
                        },
                    ],
                    updatedAt: currentProject.productionBrief.updatedAt + 1,
                },
            });
            releaseHandler?.();

            await expect(execution).rejects.toBeInstanceOf(AppActionConflictError);
            expect(trackStore.value?.tracks[0]?.devices).toEqual(initialTrack.devices);
            expect(document).toHaveProperty('tracks.tracks.0.devices', initialTrack.devices);
            expect(onCommitted).not.toHaveBeenCalled();
            expect(afterCommit).not.toHaveBeenCalled();
            expect(mocks.recordAction).not.toHaveBeenCalled();
            expect(mocks.recordActionHistoryMetadata).toHaveBeenCalledOnce();
            expect(mocks.commitUndoEntry).not.toHaveBeenCalled();
        } finally {
            releaseHandler?.();
            if (previousProject) {
                projectStore.set(previousProject);
            }
            if (previousTracks) {
                setTrackStoreState(previousTracks);
            }
        }
    });

    it('keeps a redo replay pending when production intent changes before singleton commit', async () => {
        const previousProject = projectStore.value ? structuredClone(projectStore.value) : null;
        const previousUndo = undoStore.value ? structuredClone(undoStore.value) : null;
        projectStore.set(structuredClone(defaultProjectStoreState));
        productionBriefAdmissionPort.setGuard(productionBriefActionBatchAdmission.capture);

        let releaseHandler: (() => void) | undefined;
        let markHandlerStarted: (() => void) | undefined;
        const handlerStarted = new Promise<void>((resolve) => {
            markHandlerStarted = resolve;
        });
        const handlerRelease = new Promise<void>((resolve) => {
            releaseHandler = resolve;
        });
        const document: Record<string, unknown> = { trackGain: { value: 1 } };
        configureAutomergeStoragePort({
            getDoc: () => document,
            getSemanticMessage: () => undefined,
            hasDoc: () => true,
            mutateDoc: ({ changeFn }) => changeFn(document),
        });
        const storage = createAutomergeStorage<{ value: number }>('root', 'trackGain');
        expect(storage.hydrate?.()).toBe(true);
        const action: SetTrackGainAction = {
            type: 'setTrackGain',
            payload: { trackId: 'track-vocal', gain: 0.7, expectedGain: 1 },
        };
        registerHandlerMap({
            setTrackGain: create_mock_handler<SetTrackGainAction>({
                execute: async () => {
                    storage.set({ value: 0.7 });
                    markHandlerStarted?.();
                    await handlerRelease;
                    return { status: 'written' };
                },
            }),
        });
        const replayEntry: ActionUndoEntry = {
            kind: 'action',
            id: 'production-brief-replay',
            label: 'Set vocal gain',
            timestamp: 1,
            source: 'manual',
            action,
            inverseAction: null,
        };
        undoStore.set({ past: [], future: [replayEntry] });

        try {
            const replay = redo();
            await handlerStarted;
            const currentProject = projectStore.value;
            if (!currentProject) {
                throw new Error('Expected a current project');
            }
            projectStore.set({
                ...currentProject,
                productionBrief: {
                    ...currentProject.productionBrief,
                    revision: currentProject.productionBrief.revision + 1,
                    locks: [
                        {
                            id: 'collaborator-track-lock',
                            scope: { kind: 'track', trackId: 'track-vocal' },
                            statement: 'Keep the vocal gain fixed',
                            createdAt: currentProject.productionBrief.updatedAt + 1,
                        },
                    ],
                    updatedAt: currentProject.productionBrief.updatedAt + 1,
                },
            });
            releaseHandler?.();

            await expect(replay).resolves.toBeUndefined();
            expect(document.trackGain).toEqual({ value: 1 });
            expect(storage.get()).toEqual({ value: 1 });
            expect(undoStore.value).toEqual({ past: [], future: [replayEntry] });
            expect(mocks.recordAction).not.toHaveBeenCalled();
        } finally {
            releaseHandler?.();
            if (previousProject) {
                projectStore.set(previousProject);
            }
            if (previousUndo) {
                undoStore.set(previousUndo);
            }
        }
    });

    it.each([
        { stackShape: 'singleton', grouped: false },
        { stackShape: 'grouped', grouped: true },
    ])('keeps a $stackShape undo pending when production intent changes before commit', async ({ grouped }) => {
        const previousProject = projectStore.value ? structuredClone(projectStore.value) : null;
        const previousUndo = undoStore.value ? structuredClone(undoStore.value) : null;
        projectStore.set(structuredClone(defaultProjectStoreState));
        productionBriefAdmissionPort.setGuard(productionBriefActionBatchAdmission.capture);

        let releaseHandler: (() => void) | undefined;
        let markHandlerStarted: (() => void) | undefined;
        const handlerStarted = new Promise<void>((resolve) => {
            markHandlerStarted = resolve;
        });
        const handlerRelease = new Promise<void>((resolve) => {
            releaseHandler = resolve;
        });
        const document: Record<string, unknown> = { trackGain: { value: 1 } };
        configureAutomergeStoragePort({
            getDoc: () => document,
            getSemanticMessage: () => undefined,
            hasDoc: () => true,
            mutateDoc: ({ changeFn }) => changeFn(document),
        });
        const storage = createAutomergeStorage<{ value: number }>('root', 'trackGain');
        expect(storage.hydrate?.()).toBe(true);
        let executionCount = 0;
        registerHandlerMap({
            setTrackGain: create_mock_handler<SetTrackGainAction>({
                execute: async (action) => {
                    storage.set({ value: statedLinearGain(action.payload) });
                    executionCount++;
                    if (executionCount === 1) {
                        markHandlerStarted?.();
                        await handlerRelease;
                    }
                    return { status: 'written' };
                },
                describe: (action) => ({
                    label: 'Set vocal gain',
                    inverseAction: {
                        type: 'setTrackGain',
                        payload: {
                            trackId: action.payload.trackId,
                            gain: action.payload.expectedGain,
                            expectedGain: statedLinearGain(action.payload),
                        },
                    },
                }),
            }),
        });
        const inverseAction: SetTrackGainAction = {
            type: 'setTrackGain',
            payload: { trackId: 'track-vocal', gain: 1, expectedGain: 0.7 },
        };
        const firstEntry: ActionUndoEntry = {
            kind: 'action',
            id: 'production-brief-undo-first',
            label: 'Set vocal gain',
            timestamp: 1,
            source: 'manual',
            action: { type: 'setTrackGain', payload: { trackId: 'track-vocal', gain: 0.7, expectedGain: 1 } },
            inverseAction,
            ...(grouped ? { groupId: 'vocal-edits', groupLabel: 'Grouped vocal edits' } : {}),
        };
        const secondEntry: ActionUndoEntry = {
            ...firstEntry,
            id: 'production-brief-undo-second',
            timestamp: 2,
            action: { type: 'setTrackGain', payload: { trackId: 'track-vocal', gain: 0.6, expectedGain: 0.7 } },
            inverseAction: {
                type: 'setTrackGain',
                payload: { trackId: 'track-vocal', gain: 0.7, expectedGain: 0.6 },
            },
        };
        const past = grouped ? [firstEntry, secondEntry] : [firstEntry];
        undoStore.set({ past, future: [] });

        try {
            const replay = undo();
            await handlerStarted;
            const currentProject = projectStore.value;
            if (!currentProject) {
                throw new Error('Expected a current project');
            }
            projectStore.set({
                ...currentProject,
                productionBrief: {
                    ...currentProject.productionBrief,
                    revision: currentProject.productionBrief.revision + 1,
                    locks: [
                        {
                            id: 'collaborator-track-lock',
                            scope: { kind: 'track', trackId: 'track-vocal' },
                            statement: 'Keep the vocal gain fixed',
                            createdAt: currentProject.productionBrief.updatedAt + 1,
                        },
                    ],
                    updatedAt: currentProject.productionBrief.updatedAt + 1,
                },
            });
            releaseHandler?.();

            // The conflicting entry stays at the head of `past`, so the call reports
            // that it consumed nothing.
            await expect(replay).resolves.toEqual({ headConsumed: false });
            expect(document.trackGain).toEqual({ value: 1 });
            expect(storage.get()).toEqual({ value: 1 });
            expect(undoStore.value).toEqual({ past, future: [] });
            expect(mocks.notifyUser).toHaveBeenCalledWith(
                grouped
                    ? 'Cannot undo "Grouped vocal edits": project state has changed'
                    : 'Cannot undo "Set vocal gain": project state has changed',
                'warning'
            );
            expect(mocks.recordAction).not.toHaveBeenCalled();
        } finally {
            releaseHandler?.();
            if (previousProject) {
                projectStore.set(previousProject);
            }
            if (previousUndo) {
                undoStore.set(previousUndo);
            }
        }
    });

    it('should reject as not dispatched and log when no handler is found', async () => {
        const action: ToggleSidebarAction = { type: 'toggleSidebar' };
        delete (window as typeof window & SourdawTraceGlobals).__sourdaw_trace__;

        await expect(executeAppAction(action)).rejects.toBeInstanceOf(AppActionNotDispatchedError);

        expect(mocks.logger.error).toHaveBeenCalled();
        expect(mocks.recordAction).not.toHaveBeenCalled();
        expect(mocks.recordActionHistoryMetadata).not.toHaveBeenCalled();
        expect(mocks.commitUndoEntry).not.toHaveBeenCalled();
        // The dispatch trace is a triage primitive, and an action that reached no handler is
        // exactly the one an operator goes looking for, so it is recorded before dispatch fails.
        expect(readTraceEntries().map((entry) => entry.type)).toEqual(['toggleSidebar']);
    });

    it('should publicly discriminate committed failures without exposing the private error class', () => {
        expect(isAppActionCommittedError(new AppActionCommittedError('togglePlayback', new Error('history')))).toBe(
            true
        );
        expect(isAppActionCommittedError(new AppActionNotDispatchedError('togglePlayback'))).toBe(false);
        expect(isAppActionCommittedError(new Error('handler failed'))).toBe(false);
    });

    it('should create a public Error value that retains committed classification', () => {
        const failure = createAppActionCommittedError({
            actionType: 'autoFixMix',
            cause: new Error('later nested write failed'),
        });

        expect(failure).toBeInstanceOf(Error);
        expect(isAppActionCommittedError(failure)).toBe(true);
    });

    it('executes a registered handler', async () => {
        const action: SetEditingToolAction = { type: 'setEditingTool', payload: { tool: 'marquee' } };
        const handler = create_mock_handler<SetEditingToolAction>();
        registerHandlerMap({ [action.type]: handler });

        await executeAppAction(action);

        expect(handler.execute).toHaveBeenCalledWith(action, {
            actions: [action],
            actionIndex: 0,
            undoEntryId: expect.any(String),
            signal: undefined,
            onDeferredEffectAttempt: undefined,
        });
        expect(mocks.commitUndoEntry).toHaveBeenCalled();
        expect(mocks.recordActionHistoryMetadata).toHaveBeenCalled();
    });

    it.each(['project', 'runtime'] as const)(
        'keeps device runtime authority ephemeral in the %s single-action context',
        async (kind) => {
            const action: SetEditingToolAction = { type: 'setEditingTool', payload: { tool: 'select' } };
            const authority = {
                trackId: 'track-1',
                deviceId: 'device-1',
                paramId: 'gain',
                owner: Symbol('preview'),
                isCurrent: () => false,
            };
            const handlerOptions: CreateMockHandlerInput<SetEditingToolAction> = {};
            if (kind === 'runtime') {
                handlerOptions.executionKind = 'runtime';
                handlerOptions.undoable = false;
            }
            const handler = create_mock_handler<SetEditingToolAction>(handlerOptions);
            const prepareAbort = vi.fn((_action: AppAction, _context?: HandlerValidationContext) => () => undefined);
            handler.prepareAbort = prepareAbort;
            registerHandlerMap({ [action.type]: handler });
            await executeAppAction(action, { deviceParameterRuntimeAuthority: authority });
            const [executed, context] = handler.execute.mock.calls[0] ?? [];
            expect(executed).toEqual(action);
            expect(context?.deviceParameterRuntimeAuthority).toBe(authority);
            expect(JSON.stringify(executed)).not.toContain('deviceParameterRuntimeAuthority');
            if (kind === 'project') {
                expect(prepareAbort.mock.calls[0]?.[1]?.deviceParameterRuntimeAuthority).toBe(authority);
            }
        }
    );

    it('passes the final materialized action, cancellation signal, and deferred-work observer to project handlers', async () => {
        const action: SetEditingToolAction = { type: 'setEditingTool', payload: { tool: 'select' } };
        const controller = new AbortController();
        const onDeferredEffectAttempt = vi.fn();
        const handler = create_mock_handler<SetEditingToolAction>({
            materializeCommandArguments: (candidate) => {
                candidate.payload.tool = 'marquee';
            },
            execute: (executedAction, context) => {
                context?.onDeferredEffectAttempt?.({
                    kind: 'work-attempt',
                    operation: executedAction.type,
                    workId: 'project-work',
                });
            },
        });
        registerHandlerMap({ [action.type]: handler });

        await executeAppAction(action, { signal: controller.signal, onDeferredEffectAttempt });

        const [executedAction, context] = handler.execute.mock.calls[0] ?? [];
        expect(executedAction).toEqual({ type: 'setEditingTool', payload: { tool: 'marquee' } });
        expect(context).toEqual({
            actions: [executedAction],
            actionIndex: 0,
            undoEntryId: expect.any(String),
            signal: controller.signal,
            onDeferredEffectAttempt,
        });
        expect(context?.actions[0]).toBe(executedAction);
        expect(onDeferredEffectAttempt).toHaveBeenCalledExactlyOnceWith({
            kind: 'work-attempt',
            operation: 'setEditingTool',
            workId: 'project-work',
        });
        expect(action).toEqual({ type: 'setEditingTool', payload: { tool: 'select' } });
    });

    it('executes runtime handlers without CRDT semantics, undo history, or macro recording', async () => {
        const action: SetPlaybackAction = { type: 'setPlayback', payload: { playing: true } };
        const handler = create_mock_handler<SetPlaybackAction>({ executionKind: 'runtime', undoable: false });
        registerHandlerMap({ [action.type]: handler });

        await executeAppAction(action);

        expect(handler.execute).toHaveBeenCalledWith(action, {
            actions: [action],
            actionIndex: 0,
            signal: undefined,
            onDeferredEffectAttempt: undefined,
        });
        expect(handler.describe).not.toHaveBeenCalled();
        expect(mocks.recordAction).not.toHaveBeenCalled();
        expect(mocks.recordActionHistoryMetadata).not.toHaveBeenCalled();
        expect(mocks.commitUndoEntry).not.toHaveBeenCalled();
    });

    it('passes the final materialized action, cancellation signal, and deferred-work observer to runtime handlers', async () => {
        const action: SetPlaybackAction = { type: 'setPlayback', payload: { playing: true } };
        const controller = new AbortController();
        const onDeferredEffectAttempt = vi.fn();
        const handler = create_mock_handler<SetPlaybackAction>({
            executionKind: 'runtime',
            materializeCommandArguments: (candidate) => {
                candidate.payload.playing = false;
            },
            undoable: false,
        });
        registerHandlerMap({ [action.type]: handler });

        await executeAppAction(action, { signal: controller.signal, onDeferredEffectAttempt });

        const [executedAction, context] = handler.execute.mock.calls[0] ?? [];
        expect(executedAction).toEqual({ type: 'setPlayback', payload: { playing: false } });
        expect(context).toEqual({
            actions: [executedAction],
            actionIndex: 0,
            signal: controller.signal,
            onDeferredEffectAttempt,
        });
        expect(context?.actions[0]).toBe(executedAction);
        expect(action).toEqual({ type: 'setPlayback', payload: { playing: true } });
    });

    it('classifies rejected Stop teardown as committed after Stop was applied', async () => {
        const teardownFailure = new Error('recording flush failed');
        const teardown = Promise.reject(teardownFailure);
        let stopApplied = false;
        const action: StopPlaybackAction = { type: 'stopPlayback' };
        const handler = create_mock_handler<StopPlaybackAction>({
            execute: () => {
                stopApplied = true;
                return {
                    status: 'written',
                    afterRuntimeExecution: () => teardown,
                };
            },
            executionKind: 'runtime',
            undoable: false,
        });
        registerHandlerMap({ [action.type]: handler });

        await expect(executeAppAction(action)).rejects.toBeInstanceOf(AppActionCommittedError);

        expect(stopApplied).toBe(true);
        expect(mocks.recordAction).not.toHaveBeenCalled();
        expect(mocks.recordActionHistoryMetadata).not.toHaveBeenCalled();
        expect(mocks.commitUndoEntry).not.toHaveBeenCalled();
    });

    it('runs deferred external effects only after the action commits', async () => {
        const action: SetEditingToolAction = { type: 'setEditingTool', payload: { tool: 'marquee' } };
        const afterCommit = vi.fn();
        const handler = create_mock_handler<SetEditingToolAction>({
            execute: () => ({ status: 'written', afterCommit, afterAmbiguousCommit: afterCommit }),
        });
        registerHandlerMap({ [action.type]: handler });

        await executeAppAction(action);

        expect(afterCommit).toHaveBeenCalledOnce();
        expect(mocks.recordActionHistoryMetadata).toHaveBeenCalledOnce();
    });

    it('classifies source evidence settlement failure after publication as committed', async () => {
        const action: SetEditingToolAction = { type: 'setEditingTool', payload: { tool: 'marquee' } };
        const afterCommit = vi.fn();
        const handler = create_mock_handler<SetEditingToolAction>({
            execute: () => ({
                status: 'written',
                commitValidation: {
                    documentId: 'root',
                    beforeCommit: () => null,
                    validateDocument: () => null,
                    release: () => undefined,
                    afterPublication: () => {
                        throw new Error('evidence settlement failed');
                    },
                },
                afterCommit,
                afterAmbiguousCommit: afterCommit,
            }),
        });
        registerHandlerMap({ [action.type]: handler });
        await expect(executeAppAction(action)).rejects.toBeInstanceOf(AppActionCommittedError);
        expect(afterCommit).toHaveBeenCalledOnce();
        expect(mocks.commitUndoEntry).not.toHaveBeenCalled();
    });

    it('recovers a deferred-effect failure by reconciling durable truth', async () => {
        const action: SetEditingToolAction = { type: 'setEditingTool', payload: { tool: 'marquee' } };
        const failure = new Error('event unavailable');
        const reconcileRuntime = vi.fn();
        const handler = create_mock_handler<SetEditingToolAction>({
            execute: () => ({
                status: 'written',
                afterCommit: () => Promise.reject(failure),
                afterAmbiguousCommit: reconcileRuntime,
            }),
        });
        registerHandlerMap({ [action.type]: handler });

        await expect(executeAppAction(action)).resolves.toBeUndefined();

        expect(reconcileRuntime).toHaveBeenCalledOnce();
        expect(mocks.recordActionHistoryMetadata).toHaveBeenCalledOnce();
    });

    it('reports both deferred-effect and reconciliation failures as committed', async () => {
        const action: SetEditingToolAction = { type: 'setEditingTool', payload: { tool: 'marquee' } };
        const effectFailure = new Error('event unavailable');
        const reconciliationFailure = new Error('runtime unavailable');
        const handler = create_mock_handler<SetEditingToolAction>({
            execute: () => ({
                status: 'written',
                afterCommit: () => Promise.reject(effectFailure),
                afterAmbiguousCommit: () => Promise.reject(reconciliationFailure),
            }),
        });
        registerHandlerMap({ [action.type]: handler });

        await expect(executeAppAction(action)).rejects.toBeInstanceOf(AppActionCommittedError);

        const reportedError = mocks.logger.error.mock.calls.at(-1)?.[0];
        expect(reportedError).toBeInstanceOf(AppActionCommittedError);
        const reportedCause = reportedError?.cause;
        expect(reportedCause).toBeInstanceOf(AggregateError);
        if (!(reportedCause instanceof AggregateError)) {
            throw new TypeError('Expected an AggregateError cause');
        }
        expect(reportedCause.errors).toEqual([effectFailure, reconciliationFailure]);
    });

    it('skips execution, macro recording, history metadata, and undo for a semantic no-op', async () => {
        const action: SetEditingToolAction = { type: 'setEditingTool', payload: { tool: 'marquee' } };
        const handler = create_mock_handler<SetEditingToolAction>({ isNoop: () => true });
        const onCommitted = vi.fn();
        registerHandlerMap({ [action.type]: handler });

        await executeAppAction(action, { onCommitted });

        expect(handler.describe).not.toHaveBeenCalled();
        expect(handler.execute).not.toHaveBeenCalled();
        expect(mocks.recordAction).not.toHaveBeenCalled();
        expect(mocks.recordActionHistoryMetadata).not.toHaveBeenCalled();
        expect(mocks.commitUndoEntry).not.toHaveBeenCalled();
        expect(onCommitted).not.toHaveBeenCalled();
    });

    it('drops history and undo when execution discovers a concurrent no-write', async () => {
        const action: SetEditingToolAction = { type: 'setEditingTool', payload: { tool: 'marquee' } };
        const handler = create_mock_handler<SetEditingToolAction>({ execute: () => ({ status: 'no-write' }) });
        const onCommitted = vi.fn();
        registerHandlerMap({ [action.type]: handler });

        await executeAppAction(action, { onCommitted });

        expect(handler.describe).toHaveBeenCalledOnce();
        expect(handler.execute).toHaveBeenCalledOnce();
        expect(mocks.recordAction).not.toHaveBeenCalled();
        expect(mocks.recordActionHistoryMetadata).not.toHaveBeenCalled();
        expect(mocks.commitUndoEntry).not.toHaveBeenCalled();
        expect(onCommitted).not.toHaveBeenCalled();
    });

    it('aborts compensated storage writes when execution returns no-write', async () => {
        const action: SetEditingToolAction = { type: 'setEditingTool', payload: { tool: 'marquee' } };
        const doc: Record<string, unknown> = { editingTool: { tool: 'select' } };
        const mutations: unknown[] = [];
        configureAutomergeStoragePort({
            getDoc: () => doc,
            getSemanticMessage: () => undefined,
            hasDoc: () => true,
            mutateDoc: ({ changeFn }) => {
                changeFn(doc);
                mutations.push(structuredClone(doc));
            },
        });
        const storage = createAutomergeStorage<{ tool: string }>('root', 'editingTool');
        expect(storage.hydrate?.()).toBe(true);
        const handler = create_mock_handler<SetEditingToolAction>({
            execute: () => {
                storage.set({ tool: 'marquee' });
                storage.set({ tool: 'select' });
                return { status: 'no-write' };
            },
        });
        registerHandlerMap({ [action.type]: handler });

        await executeAppAction(action);
        flushAutomergeStorageWrites();

        expect(storage.get()).toEqual({ tool: 'select' });
        expect(doc.editingTool).toEqual({ tool: 'select' });
        expect(mutations).toEqual([]);
    });

    it('aborts storage writes when execution reports a conflict', async () => {
        const action: SetEditingToolAction = { type: 'setEditingTool', payload: { tool: 'marquee' } };
        const doc: Record<string, unknown> = { editingTool: { tool: 'select' } };
        const mutations: unknown[] = [];
        configureAutomergeStoragePort({
            getDoc: () => doc,
            getSemanticMessage: () => undefined,
            hasDoc: () => true,
            mutateDoc: ({ changeFn }) => {
                changeFn(doc);
                mutations.push(structuredClone(doc));
            },
        });
        const storage = createAutomergeStorage<{ tool: string }>('root', 'editingTool');
        expect(storage.hydrate?.()).toBe(true);
        const handler = create_mock_handler<SetEditingToolAction>({
            execute: () => {
                storage.set({ tool: 'marquee' });
                return { status: 'conflict' };
            },
        });
        registerHandlerMap({ [action.type]: handler });

        await expect(executeAppAction(action)).rejects.toBeInstanceOf(AppActionConflictError);
        flushAutomergeStorageWrites();

        expect(storage.get()).toEqual({ tool: 'select' });
        expect(doc.editingTool).toEqual({ tool: 'select' });
        expect(mutations).toEqual([]);
    });

    it.each([
        {
            label: 'project conflict',
            handler: {
                execute: () => ({ status: 'conflict' as const, reason: 'Already shown', reported: true as const }),
            },
            expected: { name: 'AppActionConflictError', reason: 'Already shown', reported: true },
        },
        {
            label: 'project blocked conflict',
            handler: {
                execute: () => ({
                    status: 'conflict' as const,
                    reason: 'Already shown',
                    blocked: true as const,
                    reported: true as const,
                }),
            },
            expected: { name: 'AppActionConflictError', reason: 'Already shown', reported: true },
        },
        {
            label: 'runtime conflict',
            handler: {
                executionKind: 'runtime' as const,
                undoable: false,
                execute: () => ({ status: 'conflict' as const, reason: 'Runtime shown', reported: true as const }),
            },
            expected: { name: 'AppActionConflictError', reason: 'Runtime shown', reported: true },
        },
        {
            label: 'unreported default',
            handler: { execute: () => ({ status: 'conflict' as const, reason: 'Unreported' }) },
            expected: { name: 'AppActionConflictError', reason: 'Unreported', reported: false },
        },
    ])('propagates reported flag for $label', async ({ handler, expected }) => {
        const action: SetEditingToolAction = { type: 'setEditingTool', payload: { tool: 'marquee' } };

        registerHandlerMap({ [action.type]: create_mock_handler<SetEditingToolAction>(handler) });

        await expect(executeAppAction(action)).rejects.toMatchObject(expected);
    });

    it('aborts storage writes when the handler throws', async () => {
        const action: SetEditingToolAction = { type: 'setEditingTool', payload: { tool: 'marquee' } };
        const cause = new Error('handler failed after write');
        const doc: Record<string, unknown> = { editingTool: { tool: 'select' } };
        const mutations: unknown[] = [];
        configureAutomergeStoragePort({
            getDoc: () => doc,
            getSemanticMessage: () => undefined,
            hasDoc: () => true,
            mutateDoc: ({ changeFn }) => {
                changeFn(doc);
                mutations.push(structuredClone(doc));
            },
        });
        const storage = createAutomergeStorage<{ tool: string }>('root', 'editingTool');
        expect(storage.hydrate?.()).toBe(true);
        const handler = create_mock_handler<SetEditingToolAction>({
            execute: () => {
                storage.set({ tool: 'marquee' });
                throw cause;
            },
        });
        registerHandlerMap({ [action.type]: handler });

        await expect(executeAppAction(action)).rejects.toBe(cause);
        flushAutomergeStorageWrites();

        expect(storage.get()).toEqual({ tool: 'select' });
        expect(doc.editingTool).toEqual({ tool: 'select' });
        expect(mutations).toEqual([]);
    });

    it('restores storage cache and rethrows an ordinary error when mutateDoc fails before commit', async () => {
        const action: SetEditingToolAction = { type: 'setEditingTool', payload: { tool: 'marquee' } };
        const commitFailure = new Error('CRDT commit failed');
        const doc: Record<string, unknown> = { editingTool: { tool: 'select' } };
        configureAutomergeStoragePort({
            getDoc: () => doc,
            getSemanticMessage: () => undefined,
            hasDoc: () => true,
            mutateDoc: () => {
                throw commitFailure;
            },
        });
        const storage = createAutomergeStorage<{ tool: string }>('root', 'editingTool');
        expect(storage.hydrate?.()).toBe(true);
        const handler = create_mock_handler<SetEditingToolAction>({
            execute: () => storage.set({ tool: 'marquee' }),
        });
        registerHandlerMap({ [action.type]: handler });

        const execution = executeAppAction(action);

        await expect(execution).rejects.toBe(commitFailure);
        expect(isAppActionCommittedError(commitFailure)).toBe(false);
        expect(storage.get()).toEqual({ tool: 'select' });
        expect(doc.editingTool).toEqual({ tool: 'select' });
        expect(mocks.recordAction).not.toHaveBeenCalled();
        expect(mocks.recordActionHistoryMetadata).toHaveBeenCalledOnce();
        expect(mocks.commitUndoEntry).not.toHaveBeenCalled();
    });

    it('reports a committed error when a later document fails after an earlier document commits', async () => {
        const action: SetEditingToolAction = { type: 'setEditingTool', payload: { tool: 'marquee' } };
        const commitFailure = new Error('secondary document commit failed');
        const docs: Record<string, Record<string, unknown>> = {
            primary: { editingTool: { tool: 'select' } },
            secondary: { snap: { value: 0 } },
        };
        configureAutomergeStoragePort({
            getDoc: (docId) => docs[docId],
            getSemanticMessage: () => undefined,
            hasDoc: (docId) => docs[docId] !== undefined,
            mutateDoc: ({ docId, changeFn }) => {
                const doc = docs[docId];
                if (!doc) {
                    throw new Error(`Missing test document: ${docId}`);
                }
                if (docId === 'secondary') {
                    throw commitFailure;
                }
                changeFn(doc);
            },
        });
        const primaryStorage = createAutomergeStorage<{ tool: string }>('primary', 'editingTool');
        const secondaryStorage = createAutomergeStorage<{ value: number }>('secondary', 'snap');
        let reconciledRuntime: unknown;
        const reconcileRuntime = vi.fn(() => {
            reconciledRuntime = docs.primary?.editingTool;
        });
        const onCommitted = vi.fn();
        expect(primaryStorage.hydrate?.()).toBe(true);
        expect(secondaryStorage.hydrate?.()).toBe(true);
        const handler = create_mock_handler<SetEditingToolAction>({
            execute: () => {
                primaryStorage.set({ tool: 'marquee' });
                secondaryStorage.set({ value: 1 });
                return {
                    status: 'written',
                    afterCommit: () => undefined,
                    afterAmbiguousCommit: reconcileRuntime,
                };
            },
        });
        registerHandlerMap({ [action.type]: handler });

        const execution = executeAppAction(action, { onCommitted });

        await expect(execution).rejects.toBeInstanceOf(AppActionCommittedError);
        const reportedError = mocks.logger.error.mock.calls.at(-1)?.[0];
        expect(reportedError).toBeInstanceOf(AppActionCommittedError);
        expect(reportedError?.cause).toBe(commitFailure);
        expect(reconciledRuntime).toEqual({ tool: 'marquee' });
        expect(primaryStorage.get()).toEqual({ tool: 'marquee' });
        expect(docs.primary?.editingTool).toEqual({ tool: 'marquee' });
        expect(secondaryStorage.get()).toEqual({ value: 0 });
        expect(docs.secondary?.snap).toEqual({ value: 0 });
        expect(mocks.recordAction).not.toHaveBeenCalled();
        expect(mocks.recordActionHistoryMetadata).toHaveBeenCalledOnce();
        expect(mocks.commitUndoEntry).not.toHaveBeenCalled();
        expect(onCommitted).not.toHaveBeenCalled();
    });

    it('waits for snapshot ownership before describing or executing an action', async () => {
        let releaseWait!: () => void;
        const wait = new Promise<void>((resolve) => {
            releaseWait = resolve;
        });
        const waitForSnapshotTransaction = vi.fn(() => wait);
        configureAutomergeStoragePort({
            getDoc: () => undefined,
            getSemanticMessage: () => undefined,
            hasDoc: () => false,
            mutateDoc: () => undefined,
            waitForSnapshotTransaction,
        });
        const action: SetEditingToolAction = { type: 'setEditingTool', payload: { tool: 'marquee' } };
        const handler = create_mock_handler<SetEditingToolAction>();
        registerHandlerMap({ [action.type]: handler });

        const execution = executeAppAction(action);
        await Promise.resolve();

        expect(waitForSnapshotTransaction).toHaveBeenCalledWith(undefined);
        expect(handler.describe).not.toHaveBeenCalled();
        expect(handler.execute).not.toHaveBeenCalled();

        releaseWait();
        await execution;
        expect(handler.describe).toHaveBeenCalledOnce();
        expect(handler.execute).toHaveBeenCalledWith(action, {
            actions: [action],
            actionIndex: 0,
            undoEntryId: expect.any(String),
            signal: undefined,
            onDeferredEffectAttempt: undefined,
        });
    });

    it('materializes an admission-opted single action once before its snapshot wait', async () => {
        let releaseWait!: () => void;
        const wait = new Promise<void>((resolve) => {
            releaseWait = resolve;
        });
        configureAutomergeStoragePort({
            getDoc: () => undefined,
            getSemanticMessage: () => undefined,
            hasDoc: () => false,
            mutateDoc: () => undefined,
            waitForSnapshotTransaction: () => wait,
        });
        const action: SetEditingToolAction = { type: 'setEditingTool', payload: { tool: 'select' } };
        const materialize = vi.fn((candidate: SetEditingToolAction, _context?: HandlerMaterializationContext) => {
            candidate.payload.tool = 'marquee';
        });
        const handler = create_mock_handler<SetEditingToolAction>({
            materializeCommandArguments: materialize,
            materializeCommandArgumentsAt: 'admission',
        });
        registerHandlerMap({ [action.type]: handler });

        const execution = executeAppAction(action);
        await Promise.resolve();

        expect(materialize).toHaveBeenCalledOnce();
        expect(handler.describe).not.toHaveBeenCalled();
        releaseWait();
        await execution;
        expect(materialize).toHaveBeenCalledOnce();
        expect(handler.execute).toHaveBeenCalledWith(
            { type: 'setEditingTool', payload: { tool: 'marquee' } },
            expect.any(Object)
        );
        expect(materialize.mock.calls[0]?.[1]).toBeUndefined();
        expect(action.payload.tool).toBe('select');
    });

    it('scopes the snapshot transaction to storage writes made by the action', async () => {
        const action: SetEditingToolAction = { type: 'setEditingTool', payload: { tool: 'marquee' } };
        const snapshotTransaction = {};
        const mutations: Array<{ snapshotTransaction?: object }> = [];
        const doc: Record<string, unknown> = {};
        configureAutomergeStoragePort({
            getDoc: () => doc,
            getSemanticMessage: () => undefined,
            hasDoc: () => true,
            mutateDoc: ({ changeFn, snapshotTransaction: mutationTransaction }) => {
                changeFn(doc);
                mutations.push({ snapshotTransaction: mutationTransaction });
            },
        });
        const storage = createAutomergeStorage<{ tool: string }>('root', 'editingTool');
        const handler = create_mock_handler<SetEditingToolAction>({
            execute: () => storage.set({ tool: 'marquee' }),
        });
        registerHandlerMap({ [action.type]: handler });

        await executeAppAction(action, { skipUndo: true, snapshotTransaction });
        flushAutomergeStorageWrites(snapshotTransaction);

        expect(mutations).toEqual([{ snapshotTransaction }]);
        expect(doc.editingTool).toEqual({ tool: 'marquee' });
    });

    it('suppresses macro recording independently of undo-history recording', async () => {
        const action: SetEditingToolAction = { type: 'setEditingTool', payload: { tool: 'marquee' } };
        const handler = create_mock_handler<SetEditingToolAction>();
        registerHandlerMap({ [action.type]: handler });

        await executeAppAction(action, { skipMacroRecording: true });

        expect(handler.execute).toHaveBeenCalledWith(action, {
            actions: [action],
            actionIndex: 0,
            undoEntryId: expect.any(String),
            signal: undefined,
            onDeferredEffectAttempt: undefined,
        });
        expect(mocks.recordAction).not.toHaveBeenCalled();
        expect(mocks.commitUndoEntry).toHaveBeenCalled();
        expect(mocks.recordActionHistoryMetadata).toHaveBeenCalled();
    });

    it('excludes singleton actions from caller-supplied undo and metadata groups', async () => {
        const action: SetEditingToolAction = { type: 'setEditingTool', payload: { tool: 'marquee' } };
        const handler = create_mock_handler<SetEditingToolAction>({ batchExecution: 'singleton' });
        registerHandlerMap({ [action.type]: handler });

        await executeAppAction(action, { groupId: 'group-1', groupLabel: 'Unsafe group' });

        const metadata = mocks.recordActionHistoryMetadata.mock.calls[0]?.[0];
        const undoEntry = mocks.commitUndoEntry.mock.calls[0]?.[0];
        expect(metadata?.groupId).toBeUndefined();
        expect(metadata?.groupLabel).toBeUndefined();
        expect(undoEntry?.groupId).toBeUndefined();
        expect(undoEntry?.groupLabel).toBeUndefined();
    });

    it('does not consult validate on the single-action dispatch path', async () => {
        // validate is a batch co-execution preflight only: a per-clip dispatch
        // (menu delete, keyboard delete) must execute even while the predicate
        // refuses, so single-action behavior stays owned by execute's own guards.
        const action: SetEditingToolAction = { type: 'setEditingTool', payload: { tool: 'marquee' } };
        const handler = create_mock_handler<SetEditingToolAction>({
            validate: () => false,
            execute: () => ({ status: 'written' as const }),
        });
        registerHandlerMap({ [action.type]: handler });

        await executeAppAction(action);

        expect(handler.execute).toHaveBeenCalledWith(action, {
            actions: [action],
            actionIndex: 0,
            undoEntryId: expect.any(String),
            signal: undefined,
            onDeferredEffectAttempt: undefined,
        });
        expect(mocks.commitUndoEntry).toHaveBeenCalled();
    });

    it('refuses a new request its handler declares protected, naming the target, before describing or writing it', async () => {
        const action: SetEditingToolAction = { type: 'setEditingTool', payload: { tool: 'marquee' } };
        const admitForwardDispatch = vi.fn<(action: SetEditingToolAction) => string | null>(
            () => 'Clip "verse" is locked'
        );
        const handler = { ...create_mock_handler<SetEditingToolAction>(), admitForwardDispatch };
        registerHandlerMap({ [action.type]: handler });

        const refusal = executeAppAction(action);

        await expect(refusal).rejects.toBeInstanceOf(AppActionProtectionRefusedError);
        await expect(refusal).rejects.toMatchObject({ reason: 'Clip "verse" is locked' });
        expect(admitForwardDispatch).toHaveBeenCalledExactlyOnceWith(action);
        expect(handler.describe).not.toHaveBeenCalled();
        expect(handler.execute).not.toHaveBeenCalled();
        expect(mocks.commitUndoEntry).not.toHaveBeenCalled();
        expect(mocks.recordActionHistoryMetadata).not.toHaveBeenCalled();
        expect(mocks.recordAction).not.toHaveBeenCalled();
    });

    it('executes a new request its handler admits, without consulting validate', async () => {
        const action: SetEditingToolAction = { type: 'setEditingTool', payload: { tool: 'marquee' } };
        const validate = vi.fn<NonNullable<ActionHandler<SetEditingToolAction>['validate']>>(() => false);
        const handler = {
            ...create_mock_handler<SetEditingToolAction>({ validate }),
            admitForwardDispatch: () => null,
        };
        registerHandlerMap({ [action.type]: handler });

        await executeAppAction(action);

        expect(handler.execute).toHaveBeenCalledOnce();
        expect(validate).not.toHaveBeenCalled();
    });

    it('returns a no-op request silently without asking its protection admission', async () => {
        const action: SetEditingToolAction = { type: 'setEditingTool', payload: { tool: 'marquee' } };
        const admitForwardDispatch = vi.fn<(action: SetEditingToolAction) => string | null>(() => 'locked');
        const handler = { ...create_mock_handler<SetEditingToolAction>({ isNoop: () => true }), admitForwardDispatch };
        registerHandlerMap({ [action.type]: handler });

        await expect(executeAppAction(action)).resolves.toBeUndefined();

        expect(admitForwardDispatch).not.toHaveBeenCalled();
        expect(handler.execute).not.toHaveBeenCalled();
    });

    it('replays a recorded action without asking its protection admission', async () => {
        const action: SetEditingToolAction = { type: 'setEditingTool', payload: { tool: 'marquee' } };
        const admitForwardDispatch = vi.fn<(action: SetEditingToolAction) => string | null>(() => 'locked');
        const handler = { ...create_mock_handler<SetEditingToolAction>(), admitForwardDispatch };
        registerHandlerMap({ [action.type]: handler });

        await executeAppAction(action, { replaysRecordedAction: true });

        expect(admitForwardDispatch).not.toHaveBeenCalled();
        expect(handler.execute).toHaveBeenCalledOnce();
    });

    it('refuses a new request to a runtime handler that declares it protected, before executing it', async () => {
        const action: SetEditingToolAction = { type: 'setEditingTool', payload: { tool: 'marquee' } };
        const admitForwardDispatch = vi.fn<(action: SetEditingToolAction) => string | null>(
            () => 'Track "drums" is frozen'
        );
        const handler = {
            ...create_mock_handler<SetEditingToolAction>({ executionKind: 'runtime', undoable: false }),
            admitForwardDispatch,
        };
        registerHandlerMap({ [action.type]: handler });

        const refusal = executeAppAction(action);

        await expect(refusal).rejects.toBeInstanceOf(AppActionProtectionRefusedError);
        await expect(refusal).rejects.toMatchObject({ reason: 'Track "drums" is frozen' });
        expect(admitForwardDispatch).toHaveBeenCalledExactlyOnceWith(action);
        expect(handler.execute).not.toHaveBeenCalled();
    });

    it('replays a recorded action through a runtime handler without asking its protection admission', async () => {
        const action: SetEditingToolAction = { type: 'setEditingTool', payload: { tool: 'marquee' } };
        const admitForwardDispatch = vi.fn<(action: SetEditingToolAction) => string | null>(() => 'locked');
        const handler = {
            ...create_mock_handler<SetEditingToolAction>({ executionKind: 'runtime', undoable: false }),
            admitForwardDispatch,
        };
        registerHandlerMap({ [action.type]: handler });

        await executeAppAction(action, { replaysRecordedAction: true });

        expect(admitForwardDispatch).not.toHaveBeenCalled();
        expect(handler.execute).toHaveBeenCalledOnce();
    });

    it('keeps macro recording enabled when only undo-history recording is suppressed', async () => {
        const action: SetEditingToolAction = { type: 'setEditingTool', payload: { tool: 'marquee' } };
        const handler = create_mock_handler<SetEditingToolAction>();
        registerHandlerMap({ [action.type]: handler });

        await executeAppAction(action, { skipUndo: true });

        expect(handler.execute).toHaveBeenCalledWith(action, {
            actions: [action],
            actionIndex: 0,
            undoEntryId: expect.any(String),
            signal: undefined,
            onDeferredEffectAttempt: undefined,
        });
        expect(mocks.recordAction).toHaveBeenCalledWith(action);
        expect(mocks.commitUndoEntry).not.toHaveBeenCalled();
        expect(mocks.recordActionHistoryMetadata).not.toHaveBeenCalled();
    });

    it('should log and rethrow rejected registered handlers without recording side effects', async () => {
        const action: ToggleSidebarAction = { type: 'toggleSidebar' };
        const cause = new Error('handler failed');
        const handler = create_mock_handler<ToggleSidebarAction>({
            execute: () => Promise.reject(cause),
        });
        registerHandlerMap({ [action.type]: handler });

        await expect(executeAppAction(action)).rejects.toBe(cause);

        const reported_error = mocks.logger.error.mock.calls[0]?.[0];
        expect(reported_error).toBeInstanceOf(Error);
        if (reported_error === undefined) {
            throw new Error('Expected rejected handler to log an error');
        }
        expect(reported_error.message).toContain(action.type);
        expect(reported_error.cause).toBe(cause);
        expect(mocks.recordAction).not.toHaveBeenCalled();
        expect(mocks.recordActionHistoryMetadata).not.toHaveBeenCalled();
        expect(mocks.commitUndoEntry).not.toHaveBeenCalled();
    });

    it('should mint a replay capability only after a typed inverse follows successful execution', async () => {
        const action: SetSnapValueAction = { type: 'setSnapValue', payload: { value: 0.25 } };
        const handler = create_mock_handler<SetSnapValueAction>({
            describe: () => ({ label: 'Replayable', inverseAction: { type: 'togglePlayback' } }),
        });
        registerHandlerMap({ [action.type]: handler });

        await executeAppAction(action);

        const history_entry = mocks.recordActionHistoryMetadata.mock.calls[0]?.[0];
        if (!history_entry) {
            throw new Error('Expected action metadata to be recorded');
        }
        expect(hasActionReplayCapability(history_entry.id)).toBe(true);
    });

    it('should revoke an exact capability when 200 non-replayable metadata rows evict its entry', async () => {
        const action: SetSnapValueAction = { type: 'setSnapValue', payload: { value: 0.25 } };
        const replayable_entry_id = '00000000-0000-4000-8000-000000000001';
        const metadata_entry_ids: string[] = [];
        const random_uuid_spy = vi.spyOn(crypto, 'randomUUID').mockReturnValueOnce(replayable_entry_id);
        mocks.recordActionHistoryMetadata.mockImplementation((entry) => {
            metadata_entry_ids.push(entry.id);
            if (metadata_entry_ids.length <= 200) {
                return [];
            }
            return metadata_entry_ids.splice(0, metadata_entry_ids.length - 200);
        });
        registerHandlerMap({
            [action.type]: create_mock_handler<SetSnapValueAction>({
                describe: () => ({ label: 'Replayable', inverseAction: { type: 'togglePlayback' } }),
            }),
        });

        await executeAppAction(action);
        expect(hasActionReplayCapability(replayable_entry_id)).toBe(true);

        clearHandlerRegistry();
        registerHandlerMap({
            [action.type]: create_mock_handler<SetSnapValueAction>({
                describe: () => ({ label: 'Non-replayable' }),
            }),
        });
        for (let index = 0; index < 200; index += 1) {
            await executeAppAction(action);
        }

        expect(metadata_entry_ids).toHaveLength(200);
        expect(metadata_entry_ids).not.toContain(replayable_entry_id);
        expect(hasActionReplayCapability(replayable_entry_id)).toBe(false);

        random_uuid_spy.mockReturnValueOnce(replayable_entry_id);
        await executeAppAction(action);

        expect(metadata_entry_ids).toContain(replayable_entry_id);
        expect(hasActionReplayCapability(replayable_entry_id)).toBe(false);
    });

    it('should not mint a replay capability when typed action execution fails', async () => {
        const action: SetSnapValueAction = { type: 'setSnapValue', payload: { value: 0.25 } };
        const handler = create_mock_handler<SetSnapValueAction>({
            describe: () => ({ label: 'Replayable', inverseAction: { type: 'togglePlayback' } }),
            execute: () => Promise.reject(new Error('handler failed')),
        });
        registerHandlerMap({ [action.type]: handler });

        await expect(executeAppAction(action)).rejects.toThrow('handler failed');

        expect(mocks.recordActionHistoryMetadata).not.toHaveBeenCalled();
    });

    it('should preserve handler-provided committed classification', async () => {
        const action: SetSnapValueAction = { type: 'setSnapValue', payload: { value: 0.25 } };
        const committed_failure = createAppActionCommittedError({
            actionType: 'autoFixMix',
            cause: new Error('later nested write failed'),
        });
        const handler = create_mock_handler<SetSnapValueAction>({
            execute: () => Promise.reject(committed_failure),
        });
        registerHandlerMap({ [action.type]: handler });

        await expect(executeAppAction(action)).rejects.toBe(committed_failure);

        expect(isAppActionCommittedError(committed_failure)).toBe(true);
        expect(mocks.recordActionHistoryMetadata).not.toHaveBeenCalled();
    });

    it('aborts before publication when durable metadata preparation fails after handler execution', async () => {
        const action: SetSnapValueAction = { type: 'setSnapValue', payload: { value: 0.25 } };
        const metadata_failure = new Error('metadata failed');
        const doc: Record<string, unknown> = {};
        const mutations: unknown[] = [];
        configureAutomergeStoragePort({
            getDoc: () => doc,
            getSemanticMessage: () => undefined,
            hasDoc: () => true,
            mutateDoc: ({ changeFn }) => {
                changeFn(doc);
                mutations.push(structuredClone(doc));
            },
        });
        const storage = createAutomergeStorage<{ value: number }>('root', 'snap');
        const handler = {
            ...create_mock_handler<SetSnapValueAction>({
                describe: () => ({ label: 'Replayable', inverseAction: { type: 'togglePlayback' } }),
                execute: () => storage.set({ value: action.payload.value }),
            }),
            requiresAbortCompensation: false,
        };
        mocks.recordActionHistoryMetadata.mockImplementation(() => {
            throw metadata_failure;
        });
        registerHandlerMap({ [action.type]: handler });

        const execution = executeAppAction(action);

        await expect(execution).rejects.toBe(metadata_failure);
        expect(handler.execute).toHaveBeenCalledTimes(1);
        expect(mocks.recordActionHistoryMetadata).toHaveBeenCalledTimes(1);
        expect(mocks.commitUndoEntry).not.toHaveBeenCalled();
        const reported_error = mocks.logger.error.mock.calls.at(-1)?.[0];
        expect(reported_error?.message).toBe('Action storage commit failed for action: setSnapValue');
        expect(reported_error?.cause).toBe(metadata_failure);
        expect(doc.snap).toBeUndefined();
        expect(mutations).toHaveLength(0);
    });

    // Dispatch-ordering invariant. `executeAppAction` documents that, for an
    // undoable action, `describe()` must run BEFORE `execute()` so it can snapshot
    // pre-mutation state for destructive inverses (restoreTrack/restoreClip), and
    // the undo + action-history records must be pushed AFTER `execute()` resolves
    // (so an `await`ed async handler has actually committed before the entry is
    // recorded). A handler that re-ordered these — or pushed undo before awaiting —
    // would corrupt destructive undo without any other test catching it.
    it('runs describe() before execute(), and records undo/history only after execute() resolves', async () => {
        const action: SetSnapValueAction = { type: 'setSnapValue', payload: { value: 0.25 } };
        const order: string[] = [];
        const handler = create_mock_handler<SetSnapValueAction>({
            describe: () => {
                order.push('describe');
                return { label: 'Ordered' };
            },
            execute: async () => {
                order.push('execute:start');
                await Promise.resolve();
                order.push('execute:end');
            },
        });
        registerHandlerMap({ [action.type]: handler });
        mocks.commitUndoEntry.mockImplementation(() => order.push('commitUndoEntry'));
        mocks.recordActionHistoryMetadata.mockImplementation(() => {
            order.push('recordActionHistoryMetadata');
            return [];
        });

        await executeAppAction(action);

        // describe is the first thing recorded (snapshot before mutation)…
        expect(order[0]).toBe('describe');
        // …execute runs to completion before either record is pushed…
        expect(order.indexOf('execute:end')).toBeLessThan(order.indexOf('commitUndoEntry'));
        expect(order.indexOf('execute:end')).toBeLessThan(order.indexOf('recordActionHistoryMetadata'));
        // …and describe never runs after execute started.
        expect(order.indexOf('describe')).toBeLessThan(order.indexOf('execute:start'));
    });

    type ObserverInvocationSnapshot = {
        readonly entryId: unknown;
        readonly hasReplayCapability: boolean;
        readonly commitUndoEntryCalls: number;
        readonly afterCommitCalls: number;
    };

    function captureObserverInvocationSnapshot(afterCommit: ReturnType<typeof vi.fn>): ObserverInvocationSnapshot {
        const entryId = mocks.recordActionHistoryMetadata.mock.calls[0]?.[0]?.id;
        return {
            entryId,
            hasReplayCapability: typeof entryId === 'string' && hasActionReplayCapability(entryId),
            commitUndoEntryCalls: mocks.commitUndoEntry.mock.calls.length,
            afterCommitCalls: afterCommit.mock.calls.length,
        };
    }

    function expectUndoPublishedBeforeObserver(snapshot: ObserverInvocationSnapshot | undefined): void {
        expect(snapshot).toEqual({
            entryId: expect.any(String),
            hasReplayCapability: true,
            commitUndoEntryCalls: 1,
            afterCommitCalls: 0,
        });
    }

    function requireRecordedEntryId(): string {
        const entryId = mocks.recordActionHistoryMetadata.mock.calls[0]?.[0]?.id;
        if (typeof entryId !== 'string') {
            throw new TypeError('Expected recorded history entry id');
        }
        return entryId;
    }

    it('publishes replay authority, undo entry, macro recording, and afterCommit when onCommitted throws', async () => {
        const action: SetEditingToolAction = { type: 'setEditingTool', payload: { tool: 'marquee' } };
        const observerError = new Error('committed observer failed');
        const afterCommit = vi.fn();
        const handler = create_mock_handler<SetEditingToolAction>({
            describe: () => ({
                label: 'Set editing tool',
                inverseAction: { type: 'setEditingTool', payload: { tool: 'select' } },
            }),
            execute: () => ({ status: 'written', afterCommit, afterAmbiguousCommit: afterCommit }),
        });
        registerHandlerMap({ [action.type]: handler });
        let onCommittedSnapshot: ObserverInvocationSnapshot | undefined;
        let recordActionSnapshot: ObserverInvocationSnapshot | undefined;
        mocks.recordAction.mockImplementationOnce(() => {
            recordActionSnapshot = captureObserverInvocationSnapshot(afterCommit);
        });

        await expect(
            executeAppAction(action, {
                onCommitted: () => {
                    onCommittedSnapshot = captureObserverInvocationSnapshot(afterCommit);
                    throw observerError;
                },
            })
        ).rejects.toBeInstanceOf(AppActionCommittedError);

        expectUndoPublishedBeforeObserver(onCommittedSnapshot);
        expectUndoPublishedBeforeObserver(recordActionSnapshot);
        const entryId = requireRecordedEntryId();
        expect(hasActionReplayCapability(entryId)).toBe(true);
        expect(mocks.commitUndoEntry).toHaveBeenCalledOnce();
        expect(mocks.recordAction).toHaveBeenCalledOnce();
        expect(mocks.recordAction).toHaveBeenCalledWith(action);
        expect(afterCommit).toHaveBeenCalledOnce();
        const reportedError = mocks.logger.error.mock.calls.at(-1)?.[0];
        expect(reportedError).toBeInstanceOf(AppActionCommittedError);
        expect(reportedError?.cause).toBe(observerError);
    });

    it('publishes replay authority, undo entry, and afterCommit when recordAction throws', async () => {
        const action: SetEditingToolAction = { type: 'setEditingTool', payload: { tool: 'marquee' } };
        const macroError = new Error('macro recording failed');
        const afterCommit = vi.fn();
        const handler = create_mock_handler<SetEditingToolAction>({
            describe: () => ({
                label: 'Set editing tool',
                inverseAction: { type: 'setEditingTool', payload: { tool: 'select' } },
            }),
            execute: () => ({ status: 'written', afterCommit, afterAmbiguousCommit: afterCommit }),
        });
        registerHandlerMap({ [action.type]: handler });
        let onCommittedSnapshot: ObserverInvocationSnapshot | undefined;
        let recordActionSnapshot: ObserverInvocationSnapshot | undefined;
        mocks.recordAction.mockImplementationOnce(() => {
            recordActionSnapshot = captureObserverInvocationSnapshot(afterCommit);
            throw macroError;
        });

        await expect(
            executeAppAction(action, {
                onCommitted: () => {
                    onCommittedSnapshot = captureObserverInvocationSnapshot(afterCommit);
                },
            })
        ).rejects.toBeInstanceOf(AppActionCommittedError);

        expectUndoPublishedBeforeObserver(onCommittedSnapshot);
        expectUndoPublishedBeforeObserver(recordActionSnapshot);
        const entryId = requireRecordedEntryId();
        expect(hasActionReplayCapability(entryId)).toBe(true);
        expect(mocks.commitUndoEntry).toHaveBeenCalledOnce();
        expect(mocks.recordAction).toHaveBeenCalledOnce();
        expect(afterCommit).toHaveBeenCalledOnce();
        const reportedError = mocks.logger.error.mock.calls.at(-1)?.[0];
        expect(reportedError).toBeInstanceOf(AppActionCommittedError);
        expect(reportedError?.cause).toBe(macroError);
    });
});
