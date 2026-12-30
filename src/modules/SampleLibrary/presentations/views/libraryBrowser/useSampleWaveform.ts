import { useStoreSelector } from '#/infra/store/useStoreSelector';

import { type SampleRecord, isRootReady } from '../../../models/LibraryTypes';
import { readSampleFileVersion } from '../../../models/SamplePeaks';
import { libraryStore } from '../../../stores/libraryStore';
import { waveformStore } from '../../../stores/waveformStore';
import { requestSampleWaveform } from '../../../useCases/waveforms/requestSampleWaveform';
import { type VisibleRequest } from '../../hooks/useFirstVisible';

type SampleWaveformState = {
    peaks: readonly number[] | undefined;
    /** Set while there are no peaks and the sample's root can be read. */
    peaksRequest: VisibleRequest | undefined;
};

export function useSampleWaveform(sample: SampleRecord): SampleWaveformState {
    const version = readSampleFileVersion(sample);
    const peaks = useStoreSelector(waveformStore, (state) => {
        const waveform = state?.bySampleId.get(sample.id);
        if (waveform?.version !== version) {
            return undefined;
        }
        return waveform.peaks;
    });
    const readable = useStoreSelector(
        libraryStore,
        (state) => state?.roots.some((root) => root.id === sample.libraryRootId && isRootReady(root)) ?? false
    );

    if (peaks || !readable) {
        return { peaks, peaksRequest: undefined };
    }
    const run = (): void => {
        void requestSampleWaveform(sample);
    };
    return { peaks, peaksRequest: { key: `${sample.id}\n${version}`, run } };
}
