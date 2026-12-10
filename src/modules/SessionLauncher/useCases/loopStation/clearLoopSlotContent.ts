import { type LoopSlot } from '../../stores/loopStationStore';

export function clearLoopSlotContent({ audioBufferId: _bufferId, ...pad }: LoopSlot): LoopSlot {
    return { ...pad, state: 'empty', lengthBeats: 0, layers: [], loopCount: 0 };
}
