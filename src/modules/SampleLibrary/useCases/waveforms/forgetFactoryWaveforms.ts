import { FACTORY_LIBRARY_ROOT_ID } from '#/modules/FactorySynthesis/useCases';

import { dropFactoryPackPeaks } from '../../stores/factoryPackPeaks';
import { removeRootWaveforms } from '../../stores/waveformStore';

/** Drops the render and every factory row's waveform, so the rows take them from the rescanned pack. */
export function forgetFactoryWaveforms(): void {
    dropFactoryPackPeaks();
    removeRootWaveforms(FACTORY_LIBRARY_ROOT_ID);
}
