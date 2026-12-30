import { useStore } from '#/infra/store/useStore';
import {
    defaultTransportState,
    tempoMapStore,
    type TempoMapStoreState,
    transportStore,
} from '#/modules/Transport/stores';
import { secondsBetweenBeats } from '#/modules/Transport/useCases';

import { type ExportMode, resolveExportRange } from './exportDialogDraft';
import { type ExportDialogViewData } from './exportDialogViewData';

const emptyTempoMap: TempoMapStoreState = { changes: [] };

/** How long the whole-project range lasts before the tail, by the rule the render itself follows. */
export const useProjectRangeSeconds = ({ view, mode }: { view: ExportDialogViewData; mode: ExportMode }): number => {
    const transport = useStore(transportStore, defaultTransportState);
    const tempoMap = useStore(tempoMapStore, emptyTempoMap);

    const { startBeat, durationBeats } = resolveExportRange({
        range: 'project',
        tracks: view.tracks,
        honorMuted: mode !== 'stems',
        soloMode: view.soloMode,
        loopAvailable: view.loopAvailable,
        loopStart: view.loopStart,
        loopEnd: view.loopEnd,
        marqueeSelection: view.marqueeSelection,
    });

    return secondsBetweenBeats(tempoMap.changes, startBeat, startBeat + durationBeats, transport.tempo);
};
