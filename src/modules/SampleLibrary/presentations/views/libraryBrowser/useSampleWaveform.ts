import { useEffect } from 'react';

import { useStoreSelector } from '#/infra/store/useStoreSelector';

import { type SampleRecord, isRootReady } from '../../../models/LibraryTypes';
import { readSampleFileVersion } from '../../../models/SamplePeaks';
import { libraryStore } from '../../../stores/libraryStore';
import { waveformStore } from '../../../stores/waveformStore';
import { requestSampleWaveform } from '../../../useCases/waveforms/requestSampleWaveform';
import { withdrawSampleWaveformRequest } from '../../../useCases/waveforms/withdrawSampleWaveformRequest';
import { type VisibleRequest } from '../../hooks/useVisibleRequest';

type SampleWaveformState = {
    /** `expected` while peaks may still arrive, and absent when the row will have none. */
    peaks: readonly number[] | 'expected' | undefined;
    /** Set while the sample has no answer yet and its root can be read. */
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
    const root = useStoreSelector(libraryStore, (state) =>
        state?.roots.find((candidate) => candidate.id === sample.libraryRootId)
    );

    // A row that goes away gives up its turn.
    useEffect(
        () => () => {
            withdrawSampleWaveformRequest(sample.id);
        },
        [sample.id]
    );

    if (waveform?.status === 'drawn') {
        return { peaks: waveform.peaks, peaksRequest: undefined };
    }
    if (!root || waveform?.status === 'none') {
        return { peaks: undefined, peaksRequest: undefined };
    }
    // A rescan is over soon, so the room is held and the name does not move twice.
    if (root.status === 'scanning') {
        return { peaks: 'expected', peaksRequest: undefined };
    }
    if (!isRootReady(root)) {
        return { peaks: undefined, peaksRequest: undefined };
    }
    const peaksRequest: VisibleRequest = {
        key: `${sample.id}\n${version}`,
        isAsked: waveform !== undefined,
        ask: () => {
            void requestSampleWaveform(sample);
        },
        withdraw: () => {
            withdrawSampleWaveformRequest(sample.id);
        },
    };
    return { peaks: 'expected', peaksRequest };
}
