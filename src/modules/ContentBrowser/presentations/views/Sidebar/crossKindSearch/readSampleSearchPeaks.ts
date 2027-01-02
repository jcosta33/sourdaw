import { isImportedSampleId } from '#/modules/SampleLibrary/useCases';
import { type SampleOutline } from '#/utils/sampleOutline';

import { type CrossKindSearchItem } from './buildSearchSections';

type SampleSearchItem = Extract<CrossKindSearchItem, { kind: 'library-sample' | 'user-sample' }>;

export function readSampleSearchPeaks({
    item,
    auditioned,
    peaksByBufferId,
}: {
    item: SampleSearchItem;
    auditioned: SampleOutline | null | undefined;
    peaksByBufferId: Record<string, readonly number[]>;
}): readonly number[] | undefined {
    let bufferId = item.sample.id;
    if (item.kind === 'user-sample' && !isImportedSampleId(item.sample.id)) {
        bufferId = item.sample.audioBufferId ?? '';
    }
    if (!bufferId) {
        return undefined;
    }
    return auditioned?.id === bufferId ? auditioned.peaks : peaksByBufferId[bufferId];
}
