import {
    type ActionHandler,
    type AppAction,
    type HandlerDescribeResult,
    type HandlerExecutionResult,
    type HandlerMaterializationContext,
    type HandlerNoopContext,
    type HandlerDeviceOwnerChange,
    type HandlerSessionActionEntry,
    type HandlerValidationContext,
} from './handlerContract';

/**
 * Build an `ActionHandler` for one `AppAction` discriminant. Use **only** in `handlers/`.
 * Typical shape: `execute: (action) => myUseCase(…unpack action.payload…)`, plus `describe` / `undoable`.
 * Do **not** call from `get<Module>Handlers` — that file only merges maps.
 */
type HandlerConfig<ActionType extends AppAction['type']> = {
    undoable: boolean;
    describe: (
        action: Extract<AppAction, { type: ActionType }>,
        context?: HandlerValidationContext
    ) => HandlerDescribeResult;
    validate?: (action: Extract<AppAction, { type: ActionType }>, context: HandlerValidationContext) => boolean;
    /** See `ActionHandlerCommon.validationRefusalReason`. */
    validationRefusalReason?: (
        action: Extract<AppAction, { type: ActionType }>,
        context: HandlerValidationContext
    ) => string | null;
    /** See `ActionHandlerCommon.compensationRefusalReason`. */
    compensationRefusalReason?: (
        action: Extract<AppAction, { type: ActionType }>,
        context: HandlerValidationContext
    ) => string | null;
    /** See `ActionHandlerCommon.admitForwardDispatch`. */
    admitForwardDispatch?: (action: Extract<AppAction, { type: ActionType }>) => string | null;
    canReapplyAfterDivergence?: (
        action: Extract<AppAction, { type: ActionType }>,
        context?: HandlerValidationContext
    ) => boolean;
    /** See `ActionHandlerCommon.canReportConflict`; only set it once `execute` has a genuine conflict path. */
    canReportConflict?: boolean;
    materializeCommandArguments?: (
        action: Extract<AppAction, { type: ActionType }>,
        context?: HandlerMaterializationContext
    ) => void;
    materializeCommandArgumentsAt?: 'admission' | 'execution';
    validateMaterializedCommandArguments?: (payload: unknown) => boolean;
    validateSessionActionArguments?: (payload: unknown) => boolean;
    prepareAbort?: (
        action: Extract<AppAction, { type: ActionType }>,
        context?: HandlerValidationContext
    ) => () => void | Promise<void>;
    /** See `ActionHandlerCommon.leaseDescription`. */
    leaseDescription?: (action: Extract<AppAction, { type: ActionType }>) => () => void;
    /** See `ActionHandlerCommon.afterRedoReplay`; runs when a redo replays the entry this inverse inverts. */
    afterRedoReplay?: (action: Extract<AppAction, { type: ActionType }>) => void;
    isNoop?: (action: Extract<AppAction, { type: ActionType }>, context?: HandlerNoopContext) => boolean;
    validateSessionEntry?: (entry: HandlerSessionActionEntry) => boolean;
    /** See `ActionHandlerCommon.restoreSessionEntry`. */
    restoreSessionEntry?: (entry: HandlerSessionActionEntry) => void;
    rebindDeviceOwner?: (
        action: Extract<AppAction, { type: ActionType }>,
        owner: HandlerDeviceOwnerChange
    ) => Extract<AppAction, { type: ActionType }>;
    requiresAbortCompensation?: boolean;
    executionKind?: 'project' | 'runtime';
    historyNavigationWait?: 'commit' | 'none';
    batchExecution?: 'singleton';
} & (
    | {
          previewExecution: 'isolated-project';
          execute: (
              action: Extract<AppAction, { type: ActionType }>,
              context?: HandlerValidationContext
          ) => void | HandlerExecutionResult;
      }
    | {
          previewExecution: 'unsupported-external';
          requiresAbortCompensation: false;
          execute: (
              action: Extract<AppAction, { type: ActionType }>,
              context?: HandlerValidationContext
          ) => void | HandlerExecutionResult | Promise<void | HandlerExecutionResult>;
      }
    | {
          previewExecution?: undefined;
          requiresAbortCompensation?: true | undefined;
          execute: (
              action: Extract<AppAction, { type: ActionType }>,
              context?: HandlerValidationContext
          ) => void | HandlerExecutionResult | Promise<void | HandlerExecutionResult>;
      }
);

export function createHandler<ActionType extends AppAction['type']>(
    config: HandlerConfig<ActionType>
): ActionHandler<Extract<AppAction, { type: ActionType }>> {
    const batchExecution = config.batchExecution ?? (config.validate ? undefined : 'singleton');
    let batchRestriction: ActionHandler['batchRestriction'];
    if (config.batchExecution === 'singleton') {
        batchRestriction = 'domain-singleton';
    } else if (!config.validate) {
        batchRestriction = 'missing-validation';
    }
    const common = {
        undoable: config.undoable,
        describe: config.describe,
        validate: config.validate ?? (() => true),
        validationRefusalReason: config.validationRefusalReason,
        compensationRefusalReason: config.compensationRefusalReason,
        admitForwardDispatch: config.admitForwardDispatch,
        canReapplyAfterDivergence: config.canReapplyAfterDivergence,
        canReportConflict: config.canReportConflict ?? false,
        materializeCommandArguments: config.materializeCommandArguments,
        materializeCommandArgumentsAt: config.materializeCommandArgumentsAt,
        validateMaterializedCommandArguments: config.validateMaterializedCommandArguments,
        validateSessionActionArguments: config.validateSessionActionArguments,
        prepareAbort: config.prepareAbort,
        leaseDescription: config.leaseDescription,
        afterRedoReplay: config.afterRedoReplay,
        isNoop: config.isNoop,
        validateSessionEntry: config.validateSessionEntry,
        restoreSessionEntry: config.restoreSessionEntry,
        rebindDeviceOwner: config.rebindDeviceOwner,
        requiresAbortCompensation: config.requiresAbortCompensation,
        executionKind: config.executionKind,
        historyNavigationWait: config.historyNavigationWait,
        batchExecution,
        batchRestriction,
    };
    if (config.previewExecution === 'isolated-project') {
        return { ...common, execute: config.execute, previewExecution: 'isolated-project' };
    }
    if (config.previewExecution === 'unsupported-external') {
        return { ...common, execute: config.execute, previewExecution: 'unsupported-external' };
    }
    return { ...common, execute: config.execute, previewExecution: undefined };
}
