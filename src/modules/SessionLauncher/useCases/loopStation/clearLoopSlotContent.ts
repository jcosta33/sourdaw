import { type LoopSlot } from '../../stores/loopStationStore';

export function clearLoopSlotContent({
    audioBufferId: _bufferId,
    overdubHistory: _overdubHistory,
    overdubFeedback: _overdubFeedback,
    recordedBeatsPerBar: _recordedBeatsPerBar,
    ...pad
}: LoopSlot): LoopSlot {
    return { ...pad, state: 'empty', lengthBeats: 0, layers: [], loopCount: 0 };
}
