import { type LoopSlot } from '../../stores/loopStationStore';

export function createEmptyLoopSlot(pad: Pick<LoopSlot, 'id' | 'trackId' | 'row' | 'column'>): LoopSlot {
    const { id, trackId, row, column } = pad;
    return {
        id,
        trackId,
        row,
        column,
        state: 'empty',
        lengthBeats: 0,
        layers: [],
        loopCount: 0,
        volume: 1,
        quantize: true,
        fadeBeats: 0.125,
    };
}
