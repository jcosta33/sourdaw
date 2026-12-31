import { type AppAction } from '#/utils/handlerContract';
import { valuesEqual } from '#/utils/structuralEquality';
import {
    getTempoMapInitialAddAnchor,
    type TempoMapEdit,
    type TempoMapRow,
    type TempoMapRowPlan,
} from '#/utils/tempoMapRowPlan';

import { AppActionConflictError } from '../../errors/AppActionExecutionError';
import { type MacroReplayIdMappings } from '../../models/MacroReplayIdMappings';
import { executeAppAction, type ExecuteAppActionOptions } from '../executeAppAction';
import { getCommandHandler } from '../getCommandHandler';

import { macroCoreReads } from './macroCoreReads';

type MapAction = Extract<AppAction, { type: 'editTempoMap' | 'restoreTempoMapEdit' }>;
type Intent = { edit: TempoMapEdit; destination: readonly TempoMapRow[] };
type PairedAdds = MacroReplayIdMappings['tempoAdds'];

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

function findRecordedCapture(action: MapAction, recordedPlan: TempoMapRowPlan, pairedAdds: PairedAdds) {
    const targetId = recordedPlan.after.at(-1)?.id;
    if (!targetId) {
        throw new AppActionConflictError(action.type, 'Missing recorded tempo target');
    }
    const captures = pairedAdds.get(targetId);
    const index = captures?.findLastIndex(
        (capture) =>
            valuesEqual(capture.plan, recordedPlan) &&
            valuesEqual(capture.promotion, action.payload.audioSourcePromotion)
    );
    if (!captures || index === undefined || index < 0) {
        throw new AppActionConflictError(action.type, 'Missing replayed tempo Add');
    }
    const capture = captures[index];
    if (!capture) {
        throw new AppActionConflictError(action.type, 'Missing replayed tempo capture');
    }
    return { captures, index, capture };
}

async function replayCapturedReverse(
    action: MapAction,
    recordedPlan: TempoMapRowPlan,
    pairedAdds: PairedAdds,
    options: ExecuteAppActionOptions
): Promise<void> {
    const { captures, index, capture } = findRecordedCapture(action, recordedPlan, pairedAdds);
    const actual = capture.actual;
    if (!actual) {
        captures.splice(index, 1);
        return;
    }
    const target = actual.payload.rowPlan?.after.at(-1);
    if (!target) {
        throw new AppActionConflictError(action.type, 'Missing replayed tempo target');
    }
    const witness: { committed: boolean } = { committed: false };
    await executeAppAction(
        { type: 'editTempoMap', payload: { ...actual.payload, edit: { type: 'remove', id: target.id } } },
        {
            ...options,
            replaysRecordedAction: true,
            onCommitted: () => {
                witness.committed = true;
                options.onCommitted?.();
            },
        }
    );
    if (witness.committed) {
        captures.splice(index, 1);
    }
}

type RecordedAdd = ReturnType<typeof classifyRecordedAdd>;
type Observation = {
    rows?: readonly TempoMapRow[] | null;
    action?: Extract<AppAction, { type: 'editTempoMap' }>;
    noop?: boolean;
    committed?: boolean;
};
type ForwardReplay = {
    action: MapAction;
    intent: Intent;
    recorded: RecordedAdd;
    ids: Map<string, string>;
    pairedAdds: PairedAdds;
    options: ExecuteAppActionOptions;
};

function forwardRequest(input: ForwardReplay): Extract<AppAction, { type: 'editTempoMap' }> {
    const { action, intent, recorded } = input;
    if (!recorded?.paired) {
        return { type: 'editTempoMap', payload: { edit: intent.edit } };
    }
    let edit: TempoMapEdit = {
        type: 'add',
        beat: recorded.target.beat,
        tempo: recorded.target.tempo,
        curve: recorded.target.curve,
    };
    if (action.type === 'editTempoMap' && action.payload.edit.type === 'add') {
        edit = action.payload.edit;
    }
    return {
        type: 'editTempoMap',
        payload: { edit, rowPlan: recorded.plan, audioSourcePromotion: action.payload.audioSourcePromotion },
    };
}

function observeForward(canonical: Readonly<AppAction>, observation: Observation): void {
    if (canonical.type !== 'editTempoMap') {
        return;
    }
    if (canonical.payload.rowPlan) {
        observation.action = structuredClone(canonical);
        observation.rows = canonical.payload.rowPlan.after;
        return;
    }
    if (getCommandHandler(canonical)?.isNoop?.(canonical)) {
        observation.noop = true;
        observation.rows = macroCoreReads
            .read('replayTempoMapMacroAction')
            .readTempoMapEditTargets(canonical.payload.edit);
    }
}

function rememberCapture(input: ForwardReplay, observation: Observation): void {
    const { action, recorded, pairedAdds } = input;
    if (!recorded) {
        return;
    }
    if (observation.committed && !observation.action) {
        throw new AppActionConflictError(action.type, 'Committed tempo Add has no captured owner');
    }
    if (!observation.committed && !observation.noop) {
        return;
    }
    const promotion = action.payload.audioSourcePromotion;
    if (!promotion) {
        throw new AppActionConflictError(action.type, 'Missing recorded tempo source capture');
    }
    const captures = pairedAdds.get(recorded.target.id) ?? [];
    captures.push({ plan: recorded.plan, promotion, actual: observation.action ?? null });
    pairedAdds.set(recorded.target.id, captures);
}

function bindForwardRows(input: ForwardReplay, observation: Observation): void {
    if (!observation.committed && !observation.noop) {
        return;
    }
    const { recorded, intent, ids } = input;
    const actual = observation.rows;
    const only = actual?.[0];
    if (recorded && actual?.length === 1 && only) {
        bindRow(ids, recorded.target.id, only.id);
        return;
    }
    if (!actual || actual.length !== intent.destination.length) {
        return;
    }
    for (const [index, row] of intent.destination.entries()) {
        const actualRow = actual[index];
        if (actualRow) {
            bindRow(ids, row.id, actualRow.id);
        }
    }
}

async function replayForward(input: ForwardReplay): Promise<void> {
    const observation: Observation = {};
    await executeAppAction(forwardRequest(input), {
        ...input.options,
        replaysRecordedAction: true,
        onCommitted: () => {
            observation.committed = true;
            input.options.onCommitted?.();
        },
        observeMaterializedAction: (canonical) => observeForward(canonical, observation),
    });
    rememberCapture(input, observation);
    bindForwardRows(input, observation);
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

    await replayForward({ action, intent, recorded, ids, pairedAdds, options });
}
