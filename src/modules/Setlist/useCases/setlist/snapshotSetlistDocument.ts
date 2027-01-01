import { type SetlistDocumentActionSnapshot, type SetlistItemActionSnapshot } from '../../events/setlistAppActions';
import { type SetlistItem } from '../../stores/setlistStore';

type DurableSetlistSnapshot = {
    name: string;
    items: SetlistItem[];
    autoAdvance: boolean;
    countInBars: number;
};

function cloneTimeSignature(timeSignature: SetlistItemActionSnapshot['timeSignature']): SetlistItem['timeSignature'] {
    if (!timeSignature) {
        return null;
    }
    return { numerator: timeSignature.numerator, denominator: timeSignature.denominator };
}

function cloneProgramChange(programChange: SetlistItemActionSnapshot['programChange']): SetlistItem['programChange'] {
    if (!programChange) {
        return null;
    }
    return { channel: programChange.channel, program: programChange.program };
}

/**
 * Extract and deep-clone the durable document slice of a setlist state or action
 * snapshot, omitting runtime playback cursor fields.
 */
export function snapshotSetlistDocument(state: SetlistDocumentActionSnapshot): DurableSetlistSnapshot {
    return {
        name: state.name,
        items: state.items.map((item) => ({
            id: item.id,
            name: item.name,
            projectPath: item.projectPath,
            bpm: item.bpm,
            timeSignature: cloneTimeSignature(item.timeSignature),
            estimatedDuration: item.estimatedDuration,
            notes: item.notes,
            programChange: cloneProgramChange(item.programChange),
            color: item.color,
            autoStop: item.autoStop,
            gapSeconds: item.gapSeconds,
            markers: item.markers.map((marker) => ({ beatOffset: marker.beatOffset, name: marker.name })),
        })),
        autoAdvance: state.autoAdvance,
        countInBars: state.countInBars,
    };
}
