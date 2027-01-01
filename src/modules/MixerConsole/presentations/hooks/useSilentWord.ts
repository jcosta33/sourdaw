import { useId } from 'react';

import { useStoreSelector } from '#/infra/store/useStoreSelector';
import { soloModeStore } from '#/modules/Arrangement/stores';
import { readSilentReasons } from '#/modules/Arrangement/useCases';
import { automationStore } from '#/modules/Automation/stores';

import { useTracks } from './useTracks';

type SilentReason = NonNullable<ReturnType<ReturnType<typeof readSilentReasons>['get']>>;

const NO_LANES: Parameters<typeof readSilentReasons>[2] = [];

const SILENT_WORDS: Record<SilentReason, string> = {
    muted: 'Muted',
    vcaMuted: 'VCA muted',
    notSoloed: 'Not soloed',
};

/** What stands in a strip's meter place, under the id the strip describes itself by. */
export type SilentWord = { word: string; id: string };

/** Set while the track is not heard. */
export function useSilentWord(trackId: string): SilentWord | undefined {
    const id = useId();
    const { tracks } = useTracks();
    const soloMode = useStoreSelector(soloModeStore, (state) => state?.soloMode ?? 'sip');
    const lanes = useStoreSelector(automationStore, (state) => state?.lanes ?? NO_LANES);
    const reason = readSilentReasons(tracks, soloMode, lanes).get(trackId);
    if (reason === undefined) {
        return undefined;
    }
    return { word: SILENT_WORDS[reason], id };
}
