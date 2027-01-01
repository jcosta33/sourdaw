import { type SetlistDocumentActionSnapshot } from '../../events/setlistAppActions';
import { type SetlistItem } from '../../stores/setlistStore';

type DurableSetlistSnapshot = {
    name: string;
    items: SetlistItem[];
    autoAdvance: boolean;
    countInBars: number;
};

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
            timeSignature: item.timeSignature
                ? { numerator: item.timeSignature.numerator, denominator: item.timeSignature.denominator }
                : null,
            estimatedDuration: item.estimatedDuration,
            notes: item.notes,
            programChange: item.programChange
                ? { channel: item.programChange.channel, program: item.programChange.program }
                : null,
            color: item.color,
            autoStop: item.autoStop,
            gapSeconds: item.gapSeconds,
            markers: item.markers.map((marker) => ({ beatOffset: marker.beatOffset, name: marker.name })),
        })),
        autoAdvance: state.autoAdvance,
        countInBars: state.countInBars,
    };
}
