import { useEffect, useState } from 'react';

import { logger } from '#/infra/logger/appLogger';
import { getCachedAudioBuffer } from '#/modules/AudioEngine/useCases';
import { readSampleOutline, type SampleOutline } from '#/utils/sampleOutline';

import { type LibraryPreview } from '../libraryPreviewTypes';

/** What the player draws for a sample: the audition's reading of it, or one of audio that is already resident. */
export function useSampleOutline(sampleId: string, auditioned: LibraryPreview['auditioned']): SampleOutline | null {
    const [resident, setResident] = useState<SampleOutline | null>(null);
    const isAuditioned = auditioned?.id === sampleId;

    useEffect(() => {
        if (isAuditioned) {
            return undefined;
        }
        const buffer = getCachedAudioBuffer({ bufferId: sampleId });
        if (!buffer) {
            return undefined;
        }
        const job = new AbortController();
        const readResident = async (): Promise<void> => {
            const read = await readSampleOutline(sampleId, buffer, job.signal);
            if (read) {
                setResident(read);
            }
        };
        void readResident().catch((error: unknown) =>
            logger.warn(new Error('Could not read the sample outline', { cause: error }))
        );
        return () => job.abort();
    }, [sampleId, isAuditioned]);

    if (auditioned?.id === sampleId) {
        return auditioned;
    }
    if (resident?.id === sampleId) {
        return resident;
    }
    return null;
}
