import { type AppAction, type HandlerValidationContext } from '#/utils/handlerContract';

import { ARP_PATTERN_PARAM_PREFIX } from '../models/ArpPattern';

import { editsSameRack } from './rackState';

type YeastEditType =
    'setYeastProcessorParam' | 'setYeastProcessorBypass' | 'reorderYeastProcessor' | 'setYeastArpPattern';

export type YeastEditAction = Extract<AppAction, { type: YeastEditType }>;

const YEAST_EDIT_TYPES: ReadonlySet<AppAction['type']> = new Set<AppAction['type']>([
    'setYeastProcessorParam',
    'setYeastProcessorBypass',
    'reorderYeastProcessor',
    'setYeastArpPattern',
]);

/**
 * Actions that rewrite the rack a Yeast edit targets without naming a processor: a project swap, replayed
 * history, and the actions that change which track or device the active rack resolves to. No projection plans
 * their effect, so a Yeast edit never shares a batch with one.
 */
const RACK_WIDE_ACTION_TYPES: ReadonlySet<AppAction['type']> = new Set<AppAction['type']>([
    'newProject',
    'loadPreset',
    'restoreProjectVersion',
    'repairProjectData',
    'importDawProject',
    'removeAllTracks',
    'restoreTracks',
    'undo',
    'redo',
    'playMacro',
    'selectTrack',
    'addTrack',
    'removeTrack',
    'restoreTrack',
    'duplicateTrack',
    'discardCreatedTrack',
    'addDevice',
    'removeDevice',
    'restoreDevice',
    'reorderDevices',
]);

function isArpPatternParam(action: AppAction): boolean {
    return action.type === 'setYeastProcessorParam' && action.payload.paramId.startsWith(ARP_PATTERN_PARAM_PREFIX);
}

/** Whether the arp pattern of the processor is written both through a whole pattern and through one of its keys. */
function writesArpPatternTwoWays(action: YeastEditAction, other: AppAction): boolean {
    const pair = [action, other];
    const whole = pair.find((candidate) => candidate.type === 'setYeastArpPattern');
    const key = pair.find(isArpPatternParam);
    return (
        whole?.type === 'setYeastArpPattern' &&
        key?.type === 'setYeastProcessorParam' &&
        whole.payload.processorId === key.payload.processorId
    );
}

function isYeastEdit(action: AppAction): action is YeastEditAction {
    return YEAST_EDIT_TYPES.has(action.type);
}

function isUnprojectedStructureChange(
    action: YeastEditAction,
    other: Extract<AppAction, { type: 'addYeastProcessor' | 'removeYeastProcessor' }>,
    otherIndex: number,
    context: HandlerValidationContext
): boolean {
    if (action.type === 'setYeastProcessorParam' && other.payload.processorId === action.payload.processorId) {
        if (!editsSameRack(action, other, context)) {
            return false;
        }
        if (other.type === 'addYeastProcessor') {
            return otherIndex > context.actionIndex;
        }
        return !(otherIndex > context.actionIndex && context.replaysRecordedHistory === true);
    }
    // The order holds every processor, so any addition or removal moves it.
    const touchesPlan =
        action.type === 'reorderYeastProcessor' || other.payload.processorId === action.payload.processorId;
    return touchesPlan && editsSameRack(action, other, context);
}

/** Whether `other` changes rack state the plan does not replay for `action`. Only a rack-wide action reaches
 *  across racks; another device's rack holds its own processors and its own order. */
function isUnprojectedNeighbour(
    action: YeastEditAction,
    other: AppAction,
    otherIndex: number,
    context: HandlerValidationContext
): boolean {
    if (RACK_WIDE_ACTION_TYPES.has(other.type)) {
        return true;
    }
    if (other.type === 'addYeastProcessor' || other.type === 'removeYeastProcessor') {
        return isUnprojectedStructureChange(action, other, otherIndex, context);
    }
    return isYeastEdit(other) && writesArpPatternTwoWays(action, other) && editsSameRack(action, other, context);
}

/**
 * The one rule admitting a Yeast edit into a batch of more than one action, which every Yeast edit handler's
 * validation applies. A single action is admitted as it always was. Otherwise the edit is admitted only when no
 * other action of the batch changes rack state its plan does not replay, so both the grouped undo (the later
 * actions' inverses first) and the grouped redo (the earlier actions' redos first) meet the state each leg expects:
 *
 * - edits of one field of one processor chain through the plan, which reads each field as the earlier actions leave it;
 * - edits of different fields (a parameter, the bypass flag, the order, the arp pattern) do not touch each other;
 * - an arp pattern key and the whole arp pattern of one processor write the same keys and are not planned together;
 * - a `setYeastProcessorParam` after an earlier `addYeastProcessor` of the same processor is projected by its plan;
 *   during recorded history replay, a `setYeastProcessorParam` before a later `removeYeastProcessor` is also admitted;
 * - otherwise, a processor the batch adds or removes is not in the rack the plan reads, and the order holds every processor;
 * - an edit of another device's rack touches none of this rack's state, even where the racks share processor ids.
 */
export function admitsBatchYeastEdit(action: YeastEditAction, context?: HandlerValidationContext): boolean {
    if (!context || context.actions.length < 2) {
        return true;
    }
    return context.actions.every(
        (other, index) => index === context.actionIndex || !isUnprojectedNeighbour(action, other, index, context)
    );
}
