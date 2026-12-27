import { logger } from '#/infra/logger/appLogger';
import { executeAppActionBatch, generateGroupId } from '#/modules/Command/useCases';
import { type AppAction } from '#/utils/handlerContract';
import { notifyUser } from '#/utils/Notification/notifyUser';

import {
    ALGORITHM_MAP,
    expandSpacePreset,
    PARAM_MAP,
    type ProofChamberEngineState,
    type SpaceType,
} from '../../models/ProofChamberState';
import { hydrateChamberStateFromProject } from '../../useCases/proofChamber/hydrateChamberStateFromProject';
import { updateChamberEngine } from '../../useCases/proofChamber/updateChamberEngine';

import { engineStateFromProjectParameters } from './proofChamberPanelModel';

type SpaceBatchResult = Awaited<ReturnType<typeof executeAppActionBatch>>;

function buildSpacePresetActions(deviceId: string, nextParams: ProofChamberEngineState): AppAction[] {
    const actions: AppAction[] = [
        {
            type: 'setDeviceParameter',
            payload: { deviceId, paramId: 'algorithm', value: ALGORITHM_MAP[nextParams.algorithm] ?? 0 },
        },
    ];

    for (const [key, rawValue] of Object.entries(nextParams)) {
        if (key === 'algorithm' || key === 'space') {
            continue;
        }
        const rustKey = PARAM_MAP[key];
        if (!rustKey) {
            continue;
        }

        if (typeof rawValue === 'boolean') {
            actions.push({
                type: 'setDeviceParameter',
                payload: { deviceId, paramId: rustKey, value: rawValue ? 1 : 0 },
            });
        } else if (typeof rawValue === 'number') {
            actions.push({
                type: 'setDeviceParameter',
                payload: { deviceId, paramId: rustKey, value: rawValue },
            });
        }
    }

    return actions;
}

function handleSpaceLoadOutcome(
    deviceId: string,
    space: SpaceType,
    result: SpaceBatchResult,
    restorePreviousEngineState: () => void
): void {
    if (result.status === 'committed-with-warning') {
        // The project write landed, but post-commit history work failed, so
        // the grouped one-history-step undo entry this gesture promises is
        // missing or partial — the next undo may step past the whole load.
        // Every sibling batch consumer surfaces this status; silence here
        // would keep promising one-step undo the history no longer holds.
        logger.warn(`Load "${space}" space batch ${result.status}: ${result.warning}`);
        notifyUser(
            `The "${space}" space loaded with degraded undo history — the next undo may step past it.`,
            'warning'
        );
        return;
    }
    if (result.status === 'ambiguous') {
        // The write may or may not have persisted — the storage transaction's
        // commit state is unknown — so the toast hedges instead of naming an
        // outcome the batch never reported. The store is re-hydrated from
        // project truth, but which truth that is depends on the unknown
        // commit, so the hedge still points at reloading the project as the
        // one way to confirm what the engine is actually running.
        logger.warn(`Load "${space}" space batch ${result.status}: ${result.reason}`);
        hydrateChamberStateFromProject(deviceId);
        notifyUser(
            `The "${space}" space load may not have persisted — reload the project to confirm before retrying.`,
            'warning'
        );
        return;
    }
    if (result.status === 'failed') {
        restorePreviousEngineState();
        // A handler or storage throw, not a project refusal: the refusal
        // message here would name a false cause, so the toast stays
        // cause-neutral and the durable log keeps the reason diagnosable.
        logger.warn(`Load "${space}" space batch ${result.status}: ${result.reason}`);
        notifyUser(`Could not load "${space}" space — see logs for details.`, 'error');
        return;
    }
    if (result.status === 'rejected' || result.status === 'conflicted') {
        restorePreviousEngineState();
        // The batch resolves rather than rejecting when it is turned away,
        // so the click used to leave no trace at all. The toast names the
        // outcome; the durable log keeps the reason diagnosable.
        logger.warn(`Load "${space}" space batch ${result.status}: ${result.reason}`);
        notifyUser(`Could not load "${space}" space: the project can't be changed right now.`, 'warning');
    }
}

/**
 * Load a space preset as **one** history step, rolling the optimistic engine
 * state back to project truth when the batch is refused.
 */
export async function selectProofChamberSpace(
    deviceId: string,
    projectParameterValues: Record<string, number> | undefined,
    space: SpaceType
): Promise<void> {
    const nextParams = expandSpacePreset(space);

    // The optimistic preset must not survive a refused load (issue #3860):
    // project truth never moved, so the panel would keep showing the new
    // space and its preset while the refusal below says nothing changed.
    // The snapshot is derived through `engineStateFromProjectParameters`
    // rather than read back from the live store, because an earlier
    // unresolved optimistic click may already own that store — its preset
    // must never become this click's "previous" state. `ambiguous` is the
    // one outcome that may have landed, so instead of restoring a snapshot
    // over a landed write it re-hydrates from project truth below.
    let previousEngineState: ProofChamberEngineState | null = null;
    updateChamberEngine(deviceId, (current) => {
        previousEngineState = engineStateFromProjectParameters(projectParameterValues, current);
        return nextParams;
    });
    const restorePreviousEngineState = (): void => {
        const engineState = previousEngineState;
        if (engineState === null) {
            return;
        }
        updateChamberEngine(deviceId, () => engineState);
    };

    const actions = buildSpacePresetActions(deviceId, nextParams);
    const { groupId, groupLabel } = generateGroupId(`Load ${space} space`);
    const result = await executeAppActionBatch(actions, { groupId, groupLabel });
    handleSpaceLoadOutcome(deviceId, space, result, restorePreviousEngineState);
}
