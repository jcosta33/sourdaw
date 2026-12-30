import { logger } from '#/infra/logger/appLogger';
import { executeAppActionBatch } from '#/modules/Command/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { GLUTEN_PARAM_IDS } from '../../models/GlutenParamIds';
import { type GlutenTopology } from '../../models/GlutenPatch';
import { getGlutenState, setGlutenParam } from '../../stores/glutenStore';

import { glutenPreviewLedger } from './glutenParamPreviewLedger';
import { bridgeDeps, paramBatcher, TOPOLOGY_INDEX } from './helpers';

/**
 * Bring the second stage in: its type and its full amount, as one edit that one undo takes back. Both go
 * through `setDeviceParameter`, as a knob's do, in one batch under one history group.
 */
export async function raiseGlutenStageTwo(deviceId: string, topology: GlutenTopology): Promise<void> {
    const target = bridgeDeps.resolveEligibleDeviceWriteTarget(deviceId);
    if (target.status !== 'eligible') {
        return;
    }
    glutenPreviewLedger.clearParameters(deviceId, [GLUTEN_PARAM_IDS.blendTopology, GLUTEN_PARAM_IDS.blendAmount]);

    const { blendTopology, blendAmount } = getGlutenState(deviceId).patch;
    function restore(): void {
        setGlutenParam(deviceId, GLUTEN_PARAM_IDS.blendTopology, blendTopology);
        setGlutenParam(deviceId, GLUTEN_PARAM_IDS.blendAmount, blendAmount);
        notifyUser('Could not set the second stage.', 'error');
    }

    setGlutenParam(deviceId, GLUTEN_PARAM_IDS.blendTopology, topology);
    setGlutenParam(deviceId, GLUTEN_PARAM_IDS.blendAmount, 1);

    const writes = [
        { paramId: GLUTEN_PARAM_IDS.blendTopology, value: TOPOLOGY_INDEX[topology] },
        { paramId: GLUTEN_PARAM_IDS.blendAmount, value: 1 },
    ];
    for (const { paramId } of writes) {
        paramBatcher.cancel(`${deviceId}:${paramId}`);
    }

    try {
        const result = await executeAppActionBatch(
            writes.map(({ paramId, value }) => ({
                type: 'setDeviceParameter' as const,
                payload: { deviceId: target.deviceId, paramId, value },
            })),
            { source: 'manual', groupId: crypto.randomUUID(), groupLabel: 'Set Gluten second stage' }
        );
        if (result.actions.length === 0 && result.status !== 'no-op') {
            restore();
        }
    } catch (error) {
        logger.error(new Error('Gluten second stage write failed', { cause: error }));
        restore();
    }
}
