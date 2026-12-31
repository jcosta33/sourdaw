import { type AppAction } from '#/utils/handlerContract';
import {
    getTempoMapInitialAddAnchor,
    type TempoMapEdit,
    type TempoMapRow,
    type TempoMapRowPlan,
} from '#/utils/tempoMapRowPlan';

import { AppActionConflictError } from '../../errors/AppActionExecutionError';
import { executeAppAction, type ExecuteAppActionOptions } from '../executeAppAction';
import { getCommandHandler } from '../getCommandHandler';

import { macroCoreReads } from './macroCoreReads';

type MapAction = Extract<AppAction, { type: 'editTempoMap' | 'restoreTempoMapEdit' }>;
type Intent = { edit: TempoMapEdit; destination: readonly TempoMapRow[] };
type CapturedAdd = Extract<AppAction, { type: 'editTempoMap' }>;
type PairedAdds = Map<string, (CapturedAdd | null)[]>;

function mappedEdit(edit: TempoMapEdit, ids: ReadonlyMap<string, string>): TempoMapEdit {
    if (edit.type === 'update' || edit.type === 'remove') {
        return { ...edit, id: ids.get(edit.id) ?? edit.id };
    }
    return structuredClone(edit);
}

function restoredEdit(plan: TempoMapRowPlan, direction: 'apply' | 'restore', ids: ReadonlyMap<string, string>): Intent {
    const destination = direction === 'restore' ? plan.before : plan.after;
    const source = direction === 'restore' ? plan.after : plan.before;
    if (plan.operation === 'replace') {
        return {
            edit: { type: 'replace', changes: destination.map(({ beat, tempo, curve }) => ({ beat, tempo, curve })) },
            destination,
        };
    }
    const row = destination[0];
    if (!row) {
        const original = source[0];
        if (!original) {
            throw new Error('Captured tempo operation has no target');
        }
        return { edit: { type: 'remove', id: ids.get(original.id) ?? original.id }, destination };
    }
    if (plan.operation === 'update') {
        return { edit: { type: 'update', id: ids.get(row.id) ?? row.id, tempo: row.tempo }, destination };
    }
    return { edit: { type: 'add', beat: row.beat, tempo: row.tempo, curve: row.curve }, destination };
}

function readIntent(action: MapAction, ids: ReadonlyMap<string, string>): Intent {
    const captured =
        action.type === 'restoreTempoMapEdit' ||
        Object.hasOwn(action.payload, 'rowPlan') ||
        Object.hasOwn(action.payload, 'audioSourcePromotion');
    if (captured && !getCommandHandler(action)?.validateSessionActionArguments?.(action.payload)) {
        throw new AppActionConflictError(action.type, 'Invalid captured macro tempo action');
    }
    if (action.type === 'restoreTempoMapEdit') {
        return restoredEdit(action.payload.rowPlan, action.payload.rowDirection, ids);
    }
    return { edit: mappedEdit(action.payload.edit, ids), destination: action.payload.rowPlan?.after ?? [] };
}

/** Rebinding one logical row also retains older aliases restored by an inverse add or replace. */
function bindRow(ids: Map<string, string>, recorded: string, actual: string): void {
    const previous = ids.get(recorded) ?? recorded;
    for (const [alias, target] of ids) {
        if (target === previous) {
            ids.set(alias, actual);
        }
    }
    ids.set(recorded, actual);
}

function planKey(plan: TempoMapRowPlan): string {
    const exactNumber = (value: number) => (Object.is(value, -0) ? '-0' : value);
    const rows = (items: readonly TempoMapRow[]) =>
        items.map((row) => [row.id, exactNumber(row.beat), exactNumber(row.tempo), row.curve]);
    return JSON.stringify([
        plan.operation,
        rows(plan.before),
        rows(plan.after),
        plan.order.map((group) => [exactNumber(group.beat), group.before, group.after]),
        plan.collision ? [exactNumber(plan.collision.beat), plan.collision.targetId] : null,
    ]);
}

function isMapAction(action: AppAction): action is MapAction {
    return action.type === 'editTempoMap' || action.type === 'restoreTempoMapEdit';
}

function classifyRecordedAdd(action: MapAction) {
    const plan = action.payload.rowPlan;
    if (!plan) {
        return null;
    }
    const paired = getTempoMapInitialAddAnchor(plan) !== null;
    const capturedAdd = action.type === 'editTempoMap' && plan.operation === 'add';
    if (!paired && !capturedAdd) {
        return null;
    }
    const target = plan.after.at(-1);
    if (!target) {
        return null;
    }
    const reverse =
        (action.type === 'restoreTempoMapEdit' && action.payload.rowDirection === 'restore') ||
        (action.type === 'editTempoMap' && action.payload.edit.type === 'remove' && plan.operation === 'add');
    return { plan, paired, target, reverse };
}

async function replayCapturedReverse(
    action: MapAction,
    recordedPlan: TempoMapRowPlan,
    pairedAdds: PairedAdds,
    options: ExecuteAppActionOptions
): Promise<void> {
    const key = planKey(recordedPlan);
    const captures = pairedAdds.get(key);
    if (!captures?.length) {
        throw new AppActionConflictError(action.type, 'Missing replayed tempo Add');
    }
    const actual = captures.at(-1);
    if (!actual) {
        captures.pop();
        return;
    }
    const target = actual.payload.rowPlan?.after.at(-1);
    if (!target) {
        throw new AppActionConflictError(action.type, 'Missing replayed tempo target');
    }
    let committed = false;
    await executeAppAction(
        { type: 'editTempoMap', payload: { ...actual.payload, edit: { type: 'remove', id: target.id } } },
        {
            ...options,
            replaysRecordedAction: true,
            onCommitted: () => {
                committed = true;
                options.onCommitted?.();
            },
        }
    );
    if (committed) {
        captures.pop();
    }
}

async function replayForward(
    action: MapAction,
    intent: Intent,
    recorded: ReturnType<typeof classifyRecordedAdd>,
    ids: Map<string, string>,
    pairedAdds: PairedAdds,
    options: ExecuteAppActionOptions
): Promise<void> {
    const observation: {
        rows?: readonly TempoMapRow[] | null;
        action?: Extract<AppAction, { type: 'editTempoMap' }>;
        noop?: boolean;
        committed?: boolean;
    } = {};
    await executeAppAction(
        recorded?.paired
            ? {
                  type: 'editTempoMap',
                  payload: {
                      edit:
                          action.type === 'editTempoMap' && action.payload.edit.type === 'add'
                              ? action.payload.edit
                              : {
                                    type: 'add',
                                    beat: recorded.target.beat,
                                    tempo: recorded.target.tempo,
                                    curve: recorded.target.curve,
                                },
                      rowPlan: recorded.plan,
                      audioSourcePromotion: action.payload.audioSourcePromotion,
                  },
              }
            : { type: 'editTempoMap', payload: { edit: intent.edit } },
        {
            ...options,
            replaysRecordedAction: true,
            onCommitted: () => {
                observation.committed = true;
                options.onCommitted?.();
            },
            observeMaterializedAction: (canonical) => {
                if (canonical.type === 'editTempoMap') {
                    // Noop admission has no plan. Read its actual owner in this same
                    // synchronous phase, before dispatch can yield to later edits.
                    if (canonical.payload.rowPlan) {
                        observation.action = structuredClone(canonical);
                        observation.rows = canonical.payload.rowPlan.after;
                    } else if (getCommandHandler(canonical)?.isNoop?.(canonical)) {
                        observation.noop = true;
                        observation.rows = macroCoreReads
                            .read('replayTempoMapMacroAction')
                            .readTempoMapEditTargets(canonical.payload.edit);
                    }
                }
            },
        }
    );
    if (recorded && observation.committed && !observation.action) {
        throw new AppActionConflictError(action.type, 'Committed tempo Add has no captured owner');
    }
    if (recorded && (observation.committed || observation.noop)) {
        const key = planKey(recorded.plan);
        const captures = pairedAdds.get(key) ?? [];
        captures.push(observation.action ?? null);
        pairedAdds.set(key, captures);
    }
    if (!observation.committed && !observation.noop) {
        return;
    }
    const actual = observation.rows;
    if (recorded && actual?.length === 1) {
        bindRow(ids, recorded.target.id, actual[0]!.id);
        return;
    }
    if (!actual || actual.length !== intent.destination.length) {
        return;
    }
    for (const [index, recorded] of intent.destination.entries()) {
        const row = actual[index];
        if (row) {
            bindRow(ids, recorded.id, row.id);
        }
    }
}

export async function replayTempoMapMacroAction(
    action: AppAction,
    ids: Map<string, string>,
    options: ExecuteAppActionOptions,
    pairedAdds: PairedAdds = new Map()
): Promise<void> {
    if (!isMapAction(action)) {
        throw new AppActionConflictError(action.type, 'Not a tempo map macro action');
    }
    const intent = readIntent(action, ids);
    const recorded = classifyRecordedAdd(action);
    if (recorded?.reverse) {
        await replayCapturedReverse(action, recorded.plan, pairedAdds, options);
        return;
    }

    await replayForward(action, intent, recorded, ids, pairedAdds, options);
}
