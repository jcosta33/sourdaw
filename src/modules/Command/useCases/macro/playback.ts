import { flushAutomergeStorageWrites } from '#/infra/store/storage/createAutomergeStorage';
import { type AppAction, type AppActionType } from '#/utils/handlerContract';

import { AppActionCommittedError, AppActionConflictError } from '../../errors/AppActionExecutionError';
import { SKIPPED_RETIRED_MACRO_ACTION_TYPES } from '../../models/Macro';
import { macroGeneratedIdByActionType, noGeneratedId } from '../../models/MacroGeneratedId';
import {
    type MacroReplayCreate,
    macroReplayCreateByActionType,
    notAGeneratedCreate,
    type MacroReplayReads,
} from '../../models/MacroReplayCreate';
import { type MacroReplayIdMappings } from '../../models/MacroReplayIdMappings';
import { keepRecordedPayload, macroReplayPayloadResetByActionType } from '../../models/MacroReplayPayloadReset';
import { leaveReferencesUnmapped, macroReplayRemapByActionType } from '../../models/MacroReplayRemap';
import { type MacroReplayRoute, macroReplayRouteByActionType } from '../../models/MacroReplayRoute';
import { getHandlerByType } from '../../stores/handlerRegistry';
import { macroStore } from '../../stores/macroStore';
import { executeAppAction } from '../executeAppAction';
import { generateGroupId } from '../generateGroupId';
import { materializeCommandApplicationIds } from '../materializeCommandApplicationIds';
import { materializeCommandHandlerArguments } from '../materializeCommandHandlerArguments';

import { captureMacroUndoSnapshot } from './captureMacroUndoSnapshot';
import { formatMacroStepRefusal } from './formatMacroStepRefusal';
import { lowerSourceMacroAction } from './lowerSourceMacroAction';
import { macroCoreReads } from './macroCoreReads';
import { rollbackMacroAppliedSteps } from './rollbackMacroAppliedSteps';
import { replayTempoMapMacroAction } from './tempoMapMacroReplay';

type ActionOf<Type extends AppActionType> = Extract<AppAction, { type: Type }>;

// An exact MIDI row capture is undone one entry at a time, so these replays stay out of the macro's Undo group
// even though their handlers accept batch compensation.
const UNGROUPED_REPLAY_TYPES: ReadonlySet<AppActionType> = new Set(['slipClipContent', 'trimClipStart']);

/**
 * The lane id a replayed addAutomationLane actually produced. When the track
 * already owns a track-level lane for the parameter, the handler's noop gate
 * drops the dispatch and no lane carries the pre-minted id, so the recorded id
 * must map onto the lane the fold folded into — the same track-level resolution
 * `isAddAutomationLaneNoop` folds on. A materialized minted id, or no matching
 * lane at all, leaves the minted id standing.
 */
function resolveMaterializedLaneId(generatedLaneId: string, target: { trackId: string; parameterId: string }): string {
    const lanes = macroCoreReads.read('resolveMaterializedLaneId').readAutomationLanes();
    if (lanes?.some((lane) => lane.id === generatedLaneId)) {
        return generatedLaneId;
    }
    return (
        lanes?.find(
            (lane) => !lane.clipId && lane.trackId === target.trackId && lane.parameterId === target.parameterId
        )?.id ?? generatedLaneId
    );
}

type GeneratedIds = string | readonly string[] | undefined;

/** The replayed create with the kernel's ids and then its handler's own drawn ids in place. */
function materializeReplayedCreate(replayAction: AppAction): AppAction {
    const kernelMaterialized = materializeCommandApplicationIds(replayAction).action;
    const handler = getHandlerByType(kernelMaterialized.type);
    if (!handler) {
        return kernelMaterialized;
    }
    return materializeCommandHandlerArguments(kernelMaterialized, handler);
}

/**
 * Dispatch a replayed create and return the generated ids the executed command
 * carried. executeAppAction materializes its own copy of the action and never
 * writes generated ids back onto the caller's object (#4817), so the ids are
 * minted here through the same kernel and handler materializations
 * executeAppAction will repeat idempotently, and read back from the action that
 * was actually dispatched.
 */
async function executeGeneratedCreate(
    replayAction: AppAction,
    options: { groupId: string; groupLabel: string }
): Promise<GeneratedIds> {
    const materialized = materializeReplayedCreate(replayAction);
    await executeAppAction(materialized, { ...options, replaysRecordedAction: true });
    return lookupGeneratedId(materialized);
}

function toIdList(ids: GeneratedIds): readonly string[] {
    if (ids === undefined) {
        return [];
    }
    return typeof ids === 'string' ? [ids] : ids;
}

function lookupRemap<Type extends AppActionType>(action: ActionOf<Type>, mappings: MacroReplayIdMappings): void {
    if (!Object.hasOwn(macroReplayRemapByActionType, action.type)) {
        leaveReferencesUnmapped();
        return;
    }
    macroReplayRemapByActionType[action.type](action, mappings);
}

function lookupGeneratedId<Type extends AppActionType>(action: ActionOf<Type>): GeneratedIds {
    if (!Object.hasOwn(macroGeneratedIdByActionType, action.type)) {
        return noGeneratedId();
    }
    return macroGeneratedIdByActionType[action.type](action);
}

function lookupCreate<Type extends AppActionType>(
    action: ActionOf<Type>,
    mappings: MacroReplayIdMappings
): MacroReplayCreate | null {
    if (!Object.hasOwn(macroReplayCreateByActionType, action.type)) {
        return notAGeneratedCreate();
    }
    return macroReplayCreateByActionType[action.type](action, mappings);
}

function lookupPayloadReset<Type extends AppActionType>(action: ActionOf<Type>): AppAction {
    if (!Object.hasOwn(macroReplayPayloadResetByActionType, action.type)) {
        return keepRecordedPayload(action);
    }
    return macroReplayPayloadResetByActionType[action.type](action);
}

const macroReplayReads: MacroReplayReads = { resolveMaterializedLaneId };

const recordedReplayRoute: MacroReplayRoute = { kind: 'replay' };

function lookupReplayRoute(action: AppAction): MacroReplayRoute {
    if (!Object.hasOwn(macroReplayRouteByActionType, action.type)) {
        return recordedReplayRoute;
    }
    return macroReplayRouteByActionType[action.type];
}

function findRefusalReason(actions: readonly AppAction[]): string | null {
    let refusal: { reason: string; precedence: number } | null = null;
    for (const action of actions) {
        if (SKIPPED_RETIRED_MACRO_ACTION_TYPES.has(action.type)) {
            continue;
        }
        const route = lookupReplayRoute(action);
        if (route.kind === 'refuse' && (refusal === null || route.precedence < refusal.precedence)) {
            refusal = route;
        }
    }
    return refusal?.reason ?? null;
}

async function executeMacroAction(
    action: AppAction,
    mappings: MacroReplayIdMappings,
    options: { groupId: string; groupLabel: string }
): Promise<void> {
    if (lookupReplayRoute(action).kind === 'tempo-map') {
        await replayTempoMapMacroAction(action, mappings.tempoRowIds, options, mappings.tempoAdds);
        return;
    }
    const replayAction = lookupPayloadReset(lowerSourceMacroAction(action, mappings.tempoRowIds));
    const create = lookupCreate(replayAction, mappings);
    if (create) {
        const generatedIds = toIdList(await executeGeneratedCreate(replayAction, options));
        // A list create pairs its ids by position, up to the shorter list.
        for (const [index, recordedId] of toIdList(create.recordedId).entries()) {
            const generatedId = generatedIds[index];
            if (recordedId && generatedId) {
                create.remember(recordedId, generatedId, macroReplayReads);
            }
        }
        return;
    }
    lookupRemap(replayAction, mappings);
    const replayOptions = UNGROUPED_REPLAY_TYPES.has(replayAction.type) ? {} : options;
    if (lookupReplayRoute(replayAction).kind === 'forward') {
        await executeAppAction(replayAction, replayOptions);
        return;
    }
    await executeAppAction(replayAction, { ...replayOptions, replaysRecordedAction: true });
}

/**
 * Replay a saved macro by dispatching each action in sequence.
 * Batch-capable actions share an Undo group; singleton handlers retain
 * their individual Undo steps.
 */
export async function playMacro(macroId: string): Promise<void> {
    const state = macroStore.value;
    if (!state) {
        return;
    }

    const macro = state.macros.find((message) => message.id === macroId);
    if (!macro) {
        return;
    }
    const refusalReason = findRefusalReason(macro.actions);
    if (refusalReason !== null) {
        throw new AppActionConflictError('playMacro', refusalReason);
    }

    // Singleton-marked actions (domain-singleton handlers such as drawClip and
    // moveClips) replay through this same per-action loop — the individual
    // dispatch path they are defined for — instead of being refused. The kernel
    // drops the group id for them, so each lands as its own undo entry; every
    // batch-capable action still shares the macro's group below.
    const { groupId, groupLabel } = generateGroupId(`Macro: ${macro.name}`);
    const replayIdMappings: MacroReplayIdMappings = {
        tempoRowIds: new Map(),
        tempoAdds: new Map(),
        automationLaneIds: new Map(),
        automationPointIds: new Map(),
        sidechainRouteIds: new Map(),
        chordEventIds: new Map(),
        layerIds: new Map(),
        regionIds: new Map(),
        vcaGroupIds: new Map(),
        markerIds: new Map(),
        sectionIds: new Map(),
        trackAlternativeIds: new Map(),
        scratchPadSectionIds: new Map(),
        clipIds: new Map(),
    };

    const undoSnapshot = captureMacroUndoSnapshot();

    for (const [stepIndex, action] of macro.actions.entries()) {
        if (SKIPPED_RETIRED_MACRO_ACTION_TYPES.has(action.type)) {
            continue;
        }
        try {
            // The preceding step records history after its product transaction.
            // Settle that pending truth before the next owner captures its source.
            flushAutomergeStorageWrites();
            await executeMacroAction(action, replayIdMappings, { groupId, groupLabel });
        } catch (error) {
            const rollbackFailure = await rollbackMacroAppliedSteps(undoSnapshot);
            if (error instanceof AppActionConflictError) {
                // Intentionally collapse conflict subclasses so executeUserAppAction surfaces the step refusal instead of dropping reason on AppActionBlockedError.
                throw new AppActionConflictError(
                    'playMacro',
                    formatMacroStepRefusal({
                        action,
                        stepIndex,
                        totalSteps: macro.actions.length,
                        error,
                        rollbackFailure,
                    }),
                    error.reported && rollbackFailure === null ? { reported: true } : undefined
                );
            }
            if (rollbackFailure !== null) {
                const detail = error instanceof Error ? error.message : String(error);
                const wrapped = new Error(`${detail}; could not roll back earlier steps (${rollbackFailure})`, {
                    cause: error,
                });
                if (error instanceof AppActionCommittedError) {
                    throw new AppActionCommittedError('playMacro', wrapped);
                }
                throw wrapped;
            }
            throw error;
        }
    }
}
