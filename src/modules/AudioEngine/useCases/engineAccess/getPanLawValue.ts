import { type PanLawDb } from '#/utils/audioLevelLaw';

import { panLawState } from './panLawState';

/** Read the current project-wide pan law applied to AudioEngine. */
export function getPanLawValue(): PanLawDb {
    return panLawState.panLawDb;
}
