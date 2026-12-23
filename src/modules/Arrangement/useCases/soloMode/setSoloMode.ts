import { type SoloMode } from '../../services/applySoloLogic';
import { soloModeStore } from '../../stores/soloModeStore';
import { applySoloLogic } from '../toggleTrackState/applySoloLogic';

export const setSoloMode = (soloMode: SoloMode): void => {
    if (!soloModeStore.value) {
        return;
    }
    soloModeStore.set({ soloMode });
    applySoloLogic();
};
