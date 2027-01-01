import { type OfflineRenderProjectSource } from './OfflineRenderSource';

type TakeLane = NonNullable<OfflineRenderProjectSource['takeLanes']>['lanes'][number];

/**
 * A take lane with each take without the fields no render reads: its label, and whether it is
 * selected once explicit comp regions determine what sounds.
 */
export function readPrintedTakeLane(lane: TakeLane) {
    const preservesSelection = lane.activeCompRegions.length === 0;
    return {
        ...lane,
        takes: lane.takes.map((take) => {
            const { name: _name, selected, ...read } = take;
            return preservesSelection ? { ...read, selected } : read;
        }),
    };
}
