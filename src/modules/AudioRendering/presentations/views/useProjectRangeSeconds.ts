import { useStore } from '#/infra/store/useStore';
import {
    defaultTransportState,
    tempoMapStore,
    type TempoMapStoreState,
    transportStore,
} from '#/modules/Transport/stores';
import { secondsBetweenBeats } from '#/modules/Transport/useCases';

import { type ExportMode, type ExportRange, resolveExportRange } from './exportDialogDraft';
import { type ExportDialogViewData } from './exportDialogViewData';

const emptyTempoMap: TempoMapStoreState = { changes: [] };

/** Where a range starts and how long it lasts before the tail, by the rule the render itself follows. */
export const useExportRange = ({
    view,
    mode,
    range,
}: {
    view: ExportDialogViewData;
    mode: ExportMode;
    range: ExportRange;
}): { startBeat: number; seconds: number } => {
    const transport = useStore(transportStore, defaultTransportState);
    const tempoMap = useStore(tempoMapStore, emptyTempoMap);

    const { startBeat, durationBeats } = resolveExportRange({
        range,
        tracks: view.tracks,
        honorMuted: mode !== 'stems',
        soloMode: view.soloMode,
        loopAvailable: view.loopAvailable,
        loopStart: view.loopStart,
        loopEnd: view.loopEnd,
        marqueeSelection: view.marqueeSelection,
    });

    const seconds = secondsBetweenBeats(tempoMap.changes, startBeat, startBeat + durationBeats, transport.tempo);

    return { startBeat, seconds };
};

export const useProjectRangeSeconds = ({ view, mode }: { view: ExportDialogViewData; mode: ExportMode }): number =>
    useExportRange({ view, mode, range: 'project' }).seconds;
