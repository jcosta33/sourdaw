import { type trackStore } from '#/modules/Arrangement/stores';
import { type UndoHistoryStoreState } from '#/modules/Command/stores';
import { type AppAction } from '#/utils/handlerContract';

type HistoryEntry = UndoHistoryStoreState['past'][number];
type ActionEntry = Extract<HistoryEntry, { kind: 'action' }>;
type Track = NonNullable<typeof trackStore.value>['tracks'][number];

/** Which side of a request the song should hold: what it left, or what its undo put back. */
type Side = 'left' | 'restored';

type MixerWrite = {
    trackId: string;
    control: 'gain' | 'pan' | 'muted' | 'soloed';
    left: number | boolean;
    restored: number | boolean;
};

/** A level, pan, mute or solo change, read from what its undo expects to find and what it puts back. */
function readMixerWrite({ action, inverseAction }: ActionEntry): MixerWrite | null {
    if (inverseAction?.type === 'setTrackGain') {
        const { trackId, expectedGain, gain } = inverseAction.payload;
        if (gain === undefined) {
            return null;
        }
        return { trackId, control: 'gain', left: expectedGain, restored: gain };
    }
    if (inverseAction?.type === 'setTrackPan') {
        const { trackId, expectedPan, pan } = inverseAction.payload;
        return { trackId, control: 'pan', left: expectedPan, restored: pan };
    }
    if (inverseAction?.type === 'muteTrack') {
        const { trackId, expectedMuted, muted } = inverseAction.payload;
        return { trackId, control: 'muted', left: expectedMuted, restored: muted };
    }
    if (action.type === 'soloTrack' && inverseAction?.type === 'soloTrack') {
        const { trackId, soloed } = inverseAction.payload;
        return { trackId, control: 'soloed', left: action.payload.soloed, restored: soloed };
    }
    return null;
}

/** The track an action takes out of the song. */
function readRemovedTrackId(action: AppAction | null): string | null {
    if (action?.type === 'removeTrack' || action?.type === 'discardCreatedTrack') {
        return action.payload.trackId;
    }
    return null;
}

/** The mixer values one side of a request holds, and the tracks that side took out itself. */
function readSide(entries: readonly HistoryEntry[], side: Side) {
    const writes = new Map<string, MixerWrite>();
    const removedTrackIds = new Set<string>();
    for (const entry of entries) {
        if (entry.kind !== 'action') {
            continue;
        }
        const write = readMixerWrite(entry);
        if (write !== null) {
            const key = `${write.trackId} ${write.control}`;
            // Entries are in the order they ran: the last write holds what the request left, the first what was there.
            if (side === 'left' || !writes.has(key)) {
                writes.set(key, write);
            }
        }
        let ran: AppAction | null = entry.action;
        if (side === 'restored') {
            ran = entry.inverseAction;
        }
        const removedTrackId = readRemovedTrackId(ran);
        if (removedTrackId !== null) {
            removedTrackIds.add(removedTrackId);
        }
    }
    return { writes, removedTrackIds };
}

/**
 * Whether the song has moved on from one side of a request's mixer changes. A hand-pressed mute or
 * solo, or a later move of the same control, changes the track and leaves these entries in place,
 * while their undo compares the track with exactly these values.
 */
export function isMixChangedSince(entries: readonly HistoryEntry[], side: Side, tracks: readonly Track[]): boolean {
    const { writes, removedTrackIds } = readSide(entries, side);
    for (const write of writes.values()) {
        const track = tracks.find((candidate) => candidate.id === write.trackId);
        if (track === undefined) {
            if (!removedTrackIds.has(write.trackId)) {
                return true;
            }
        } else if (track[write.control] !== write[side]) {
            return true;
        }
    }
    return false;
}
