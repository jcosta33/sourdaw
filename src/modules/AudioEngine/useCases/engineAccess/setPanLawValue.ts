import { DEFAULT_PAN_LAW_DB, isPanLawDb, type PanLawDb } from '#/utils/audioLevelLaw';

import { forwardPanLawToNativeLiveGraphSession } from '../livePlayback/forwardPanLawToNativeLiveGraphSession';

import { panLawState } from './panLawState';
import { readAudioEngine } from './readAudioEngine';

function normalizePanLawDb(value: PanLawDb): PanLawDb {
    return value === 0 ? 0 : value;
}

/**
 * Apply the project-wide pan law to both Web Audio and any active native live
 * graph session. Invalid inputs fall back to `DEFAULT_PAN_LAW_DB` (`-3` dB).
 */
export function setPanLawValue(value: PanLawDb): void {
    const panLawDb = isPanLawDb(value) ? normalizePanLawDb(value) : DEFAULT_PAN_LAW_DB;
    panLawState.panLawDb = panLawDb;
    readAudioEngine().setPanLaw(panLawDb);
    forwardPanLawToNativeLiveGraphSession();
}
