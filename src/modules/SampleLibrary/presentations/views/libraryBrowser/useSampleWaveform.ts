import { useStoreSelector } from '#/infra/store/useStoreSelector';

import { type SampleRecord, isRootReady } from '../../../models/LibraryTypes';
import { readSampleFileVersion } from '../../../models/SamplePeaks';
import { libraryStore } from '../../../stores/libraryStore';
import { waveformStore } from '../../../stores/waveformStore';
import { requestSampleWaveform } from '../../../useCases/waveforms/requestSampleWaveform';
import { type VisibleRequest } from '../../hooks/useFirstVisible';

type SampleWaveformState = {
    /** `expected` while peaks may still arrive, and absent when the row will have none. */
    peaks: readonly number[] | 'expected' | undefined;
    /** Set while the sample has not been tried and its root can be read. */
    peaksRequest: VisibleRequest | undefined;
};

export function useSampleWaveform(sample: SampleRecord): SampleWaveformState {
    const version = readSampleFileVersion(sample);
    const waveform = useStoreSelector(waveformStore, (state) => {
        const entry = state?.bySampleId.get(sample.id);
        if (entry?.version !== version) {
            return undefined;
        }
        return entry;
    });
    const readable = useStoreSelector(
        libraryStore,
        (state) => state?.roots.some((root) => root.id === sample.libraryRootId && isRootReady(root)) ?? false
    );

    if (waveform?.status === 'drawn') {
        return { peaks: waveform.peaks, peaksRequest: undefined };
    }
    if (!readable || waveform?.status === 'none') {
        return { peaks: undefined, peaksRequest: undefined };
    }
    if (waveform) {
        return { peaks: 'expected', peaksRequest: undefined };
    }
    const run = (): void => {
        void requestSampleWaveform(sample);
    };
    return { peaks: 'expected', peaksRequest: { key: `${sample.id}\n${version}`, run } };
}
