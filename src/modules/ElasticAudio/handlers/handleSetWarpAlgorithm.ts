import { createExpectedValueHandler } from '#/utils/createExpectedValueHandler';
import { createExpectedValueSessionEntryValidator } from '#/utils/createExpectedValueSessionEntryValidator';

import { audioWarpStore, DEFAULT_WARP_SETTINGS, type WarpAlgorithm } from '../stores/audioWarp';
import { setWarpAlgorithm } from '../useCases/audioWarping/setWarpAlgorithm';

export const handleSetWarpAlgorithm = createExpectedValueHandler<'setWarpAlgorithm', string>({
    canReportConflict: true,
    label: () => 'Set Warp Algorithm',
    requested: (action) => action.payload.algorithm,
    expected: (action) => action.payload.expectedAlgorithm,
    read: (action, context) => {
        const state = audioWarpStore.value;
        if (!state) {
            return undefined;
        }
        let algorithm: string = (state.clipSettings.get(action.payload.clipId) ?? DEFAULT_WARP_SETTINGS).algorithm;
        for (const earlier of context?.actions.slice(0, context.actionIndex) ?? []) {
            if (earlier.type === 'setWarpAlgorithm' && earlier.payload.clipId === action.payload.clipId) {
                algorithm = earlier.payload.algorithm;
            }
        }
        return algorithm;
    },
    withExpected: (action, algorithm, expectedAlgorithm) => ({
        type: 'setWarpAlgorithm',
        payload: { clipId: action.payload.clipId, algorithm, expectedAlgorithm },
    }),
    write: (action) => {
        if (!audioWarpStore.value) {
            return { status: 'no-write' };
        }
        setWarpAlgorithm(action.payload.clipId, action.payload.algorithm as WarpAlgorithm);
        return { status: 'written' };
    },
    validateSessionEntry: createExpectedValueSessionEntryValidator({
        readLeg: (action) => {
            if (action === null || action === undefined || action.type !== 'setWarpAlgorithm') {
                return null;
            }
            const { clipId, algorithm, expectedAlgorithm } = action.payload;
            return { target: clipId, value: algorithm, expected: expectedAlgorithm };
        },
    }),
});
