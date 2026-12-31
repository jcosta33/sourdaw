import { type trackStore } from '#/modules/Arrangement/stores';
import { type UndoHistoryStoreState } from '#/modules/Command/stores';
import { type transportStore } from '#/modules/Transport/stores';
import { type AppAction } from '#/utils/handlerContract';

type HistoryEntry = UndoHistoryStoreState['past'][number];
type ActionEntry = Extract<HistoryEntry, { kind: 'action' }>;
type Track = NonNullable<typeof trackStore.value>['tracks'][number];
type MasterGain = NonNullable<typeof transportStore.value>['masterGain'];

/** The values a request's mixer changes are read against. */
export type SongMix = { tracks: readonly Track[]; masterGain: MasterGain };

/** Which side of a request the song should hold: what it left, or what its undo put back. */
type Side = 'left' | 'restored';

type MixerWrite =
    | { control: 'masterGain'; left: MasterGain; restored: MasterGain }
    | {
          control: 'gain' | 'pan' | 'muted' | 'soloed';
          trackId: string;
          left: number | boolean;
          restored: number | boolean;
      };

/** A level or pan change of a track or of the master, read from what its undo expects to find and puts back. */
function readLevelWrites({ inverseAction }: ActionEntry): MixerWrite[] {
    if (inverseAction?.type === 'setTrackGain') {
        const { trackId, expectedGain, gain } = inverseAction.payload;
        if (gain === undefined) {
            return [];
        }
        return [{ trackId, control: 'gain', left: expectedGain, restored: gain }];
    }
    if (inverseAction?.type === 'setTrackPan') {
        const { trackId, expectedPan, pan } = inverseAction.payload;
        return [{ trackId, control: 'pan', left: expectedPan, restored: pan }];
    }
    if (inverseAction?.type === 'restoreMasterGain') {
        const { expectedPercent, replacementPercent } = inverseAction.payload;
        return [{ control: 'masterGain', left: expectedPercent, restored: replacementPercent }];
    }
    return [];
}

/** A mute or solo change, or the solos a request cleared, read the same way. */
function readSwitchWrites({ action, inverseAction }: ActionEntry): MixerWrite[] {
    if (inverseAction?.type === 'muteTrack') {
        const { trackId, expectedMuted, muted } = inverseAction.payload;
        return [{ trackId, control: 'muted', left: expectedMuted, restored: muted }];
    }
    if (action.type === 'soloTrack' && inverseAction?.type === 'soloTrack') {
        const { trackId, soloed } = inverseAction.payload;
        return [{ trackId, control: 'soloed', left: action.payload.soloed, restored: soloed }];
    }
    if (inverseAction?.type === 'restoreTrackSoloStates') {
        const { expected, replacement } = inverseAction.payload;
        return replacement.flatMap(({ trackId, soloed }): MixerWrite[] => {
            const cleared = expected.find((state) => state.trackId === trackId);
            if (cleared === undefined) {
                return [];
            }
            return [{ trackId, control: 'soloed', left: cleared.soloed, restored: soloed }];
        });
    }
    return [];
}

/** The mixer changes of one entry. */
function readMixerWrites(entry: ActionEntry): MixerWrite[] {
    return [...readLevelWrites(entry), ...readSwitchWrites(entry)];
}

/** The track an action takes out of the song. */
function readRemovedTrackId(action: AppAction | null): string | null {
    if (action?.type === 'removeTrack' || action?.type === 'discardCreatedTrack') {
        return action.payload.trackId;
    }
    return null;
}

/** Names the one value a write holds, so that two writes of it are told from writes of two values. */
function readWriteKey(write: MixerWrite): string {
    if (write.control === 'masterGain') {
        return write.control;
    }
    return `${write.trackId} ${write.control}`;
}

/** The mixer values one side of a request holds, and the tracks that side took out itself. */
function readSide(entries: readonly HistoryEntry[], side: Side) {
    const writes = new Map<string, MixerWrite>();
    const removedTrackIds = new Set<string>();
    for (const entry of entries) {
        if (entry.kind !== 'action') {
            continue;
        }
        for (const write of readMixerWrites(entry)) {
            const key = readWriteKey(write);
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
 * solo, or a later move of the same control, changes the song and leaves these entries in place,
 * while their undo compares the song with exactly these values.
 */
export function isMixChangedSince(entries: readonly HistoryEntry[], side: Side, song: SongMix): boolean {
    const { writes, removedTrackIds } = readSide(entries, side);
    for (const write of writes.values()) {
        if (write.control === 'masterGain') {
            if (song.masterGain !== write[side]) {
                return true;
            }
            continue;
        }
        const track = song.tracks.find((candidate) => candidate.id === write.trackId);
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
