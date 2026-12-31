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
    const rows = (items: readonly TempoMapRow[]) => items.map((row) => [row.id, row.beat, row.tempo, row.curve]);
    return JSON.stringify([
        plan.operation,
        rows(plan.before),
        rows(plan.after),
        plan.order.map((group) => [group.beat, group.before, group.after]),
        plan.collision ? [plan.collision.beat, plan.collision.targetId] : null,
    ]);
}

function isMapAction(action: AppAction): action is MapAction {
    return action.type === 'editTempoMap' || action.type === 'restoreTempoMapEdit';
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
    return;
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
    const recordedPlan = action.payload.rowPlan;
    const paired = recordedPlan && getTempoMapInitialAddAnchor(recordedPlan);
    const reverse =
        (action.type === 'restoreTempoMapEdit' && action.payload.rowDirection === 'restore') ||
        (action.type === 'editTempoMap' && action.payload.edit.type === 'remove' && recordedPlan?.operation === 'add');
    const capturedAdd = action.type === 'editTempoMap' && recordedPlan?.operation === 'add';
    const recordedTarget = paired || capturedAdd ? recordedPlan?.after.at(-1) : undefined;
    if (recordedTarget && reverse && recordedPlan) {
        await replayCapturedReverse(action, recordedPlan, pairedAdds, options);
        return;
    }

    const observation: {
        rows?: readonly TempoMapRow[] | null;
        action?: Extract<AppAction, { type: 'editTempoMap' }>;
        noop?: boolean;
        committed?: boolean;
    } = {};
    await executeAppAction(
        paired && recordedTarget
            ? {
                  type: 'editTempoMap',
                  payload: {
                      edit:
                          action.type === 'editTempoMap' && action.payload.edit.type === 'add'
                              ? action.payload.edit
                              : {
                                    type: 'add',
                                    beat: recordedTarget.beat,
                                    tempo: recordedTarget.tempo,
                                    curve: recordedTarget.curve,
                                },
                      rowPlan: recordedPlan,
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
    // Cancellation has no observation. Failure throws before aliases can change.
    if (recordedTarget && recordedPlan && (observation.committed || observation.noop)) {
        const key = planKey(recordedPlan);
        const captures = pairedAdds.get(key) ?? [];
        captures.push(observation.committed ? observation.action ?? null : null);
        pairedAdds.set(key, captures);
    }
    if (!observation.committed && !observation.noop) {
        return;
    }
    const actual = observation.rows;
    if (recordedTarget && actual?.length === 1) {
        bindRow(ids, recordedTarget.id, actual[0]!.id);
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
