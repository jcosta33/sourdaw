import { type TempoChange, tempoMapStore } from '../../stores/tempoMapStore';
import { type TimeSignatureChange, timeSignatureMapStore } from '../../stores/timeSignatureMapStore';
import { transportStore } from '../../stores/transportStore';

export type MapsRelevantSnapshot = Readonly<{
    tempo: number;
    timeSignatureNumerator: number;
    timeSignatureDenominator: number;
    isLooping: boolean;
    loopStart: number;
    loopEnd: number;
    tempoChanges: readonly TempoChange[];
    timeSignatureChanges: readonly TimeSignatureChange[];
    matches: (other: MapsRelevantSnapshot) => boolean;
}>;

/** `null` when any of the three stores has not been seeded yet. */
export function readTransportMapsSnapshot(): MapsRelevantSnapshot | null {
    const transport = transportStore.value;
    const tempoMap = tempoMapStore.value;
    const timeSignatureMap = timeSignatureMapStore.value;
    if (!transport || !tempoMap || !timeSignatureMap) {
        return null;
    }
    const snapshot = {
        tempo: transport.tempo,
        timeSignatureNumerator: transport.timeSignatureNumerator,
        timeSignatureDenominator: transport.timeSignatureDenominator,
        isLooping: transport.isLooping,
        loopStart: transport.loopStart,
        loopEnd: transport.loopEnd,
        tempoChanges: tempoMap.changes,
        timeSignatureChanges: timeSignatureMap.changes,
    };
    function matches(other: MapsRelevantSnapshot): boolean {
        return (
            snapshot.tempo === other.tempo &&
            snapshot.timeSignatureNumerator === other.timeSignatureNumerator &&
            snapshot.timeSignatureDenominator === other.timeSignatureDenominator &&
            snapshot.isLooping === other.isLooping &&
            snapshot.loopStart === other.loopStart &&
            snapshot.loopEnd === other.loopEnd &&
            // Reference compares — see `syncTransportMapsToNativeSession.ts` on why a
            // writer's own array identity is a sound and cheap stand-in for its content.
            snapshot.tempoChanges === other.tempoChanges &&
            snapshot.timeSignatureChanges === other.timeSignatureChanges
        );
    }
    return { ...snapshot, matches };
}
