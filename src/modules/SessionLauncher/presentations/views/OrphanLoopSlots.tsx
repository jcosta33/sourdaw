import { type ReactElement } from 'react';

import { useStore } from '#/infra/store/useStore';
import { defaultTrackState, trackStore } from '#/modules/Arrangement/stores';
import { arrangementStore, hasLiveTrackReference } from '#/modules/Project/stores';

import { committedLoopStationStore } from '../../stores/committedLoopStationStore';

export const OrphanLoopSlots = (): ReactElement | null => {
    const committed = useStore(committedLoopStationStore, { slots: [] });
    const tracks = useStore(trackStore, defaultTrackState);
    const arrangements = useStore(arrangementStore);
    const orphaned = committed.slots.filter(
        (slot) => !hasLiveTrackReference(slot.trackId, tracks.tracks, arrangements)
    );

    if (orphaned.length === 0) {
        return null;
    }

    return (
        <section
            aria-label="Loops with missing tracks"
            className="max-h-24 shrink-0 overflow-y-auto border-b border-border-hairline px-1.5 py-1.5"
        >
            <p className="text-dense text-text-tertiary">These loops cannot play because their tracks are missing.</p>
            <ul className="text-dense text-text-primary">
                {orphaned.map((slot) => (
                    <li key={slot.id}>
                        Slot {slot.row + 1} · Track {slot.trackId}
                    </li>
                ))}
            </ul>
        </section>
    );
};
