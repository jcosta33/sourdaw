import { GLUTEN_PARAM_IDS } from '../../models/GlutenParamIds';

import { paramBatcher } from './helpers';
import { setGlutenParamWithAudio } from './setGlutenParamWithAudio';

/**
 * Write the second stage's amount at the end of a drag that was heard on the way.
 *
 * A drag may end on the value the project already holds. That write is dropped as no change and never reaches
 * the engine, so the preview still waiting for its frame is sent first rather than cancelled with the commit.
 */
export function commitGlutenStageTwoAmount(deviceId: string, amount: number): void {
    paramBatcher.flushPending(`${deviceId}:${GLUTEN_PARAM_IDS.blendAmount}`);
    setGlutenParamWithAudio(deviceId, GLUTEN_PARAM_IDS.blendAmount, amount);
}
