import { type trackStore } from '#/modules/Arrangement/stores';
import { type UndoHistoryStoreState } from '#/modules/Command/stores';
import { type transportStore } from '#/modules/Transport/stores';

type HistoryEntry = UndoHistoryStoreState['past'][number];
type ActionEntry = Extract<HistoryEntry, { kind: 'action' }>;
type Track = NonNullable<typeof trackStore.value>['tracks'][number];
type MasterGain = NonNullable<typeof transportStore.value>['masterGain'];

/** The values a request's mixer changes are read against. */
export type SongMix = { tracks: readonly Track[]; masterGain: MasterGain };

/** A track's send to one bus: its level and tap point, or no send at all. */
type SendState = { level: number; preFader: boolean } | 'absent';

/** One mixer value as a request left it. */
type MixerWrite =
    | { control: 'masterGain'; left: MasterGain }
    | { control: 'gain' | 'pan' | 'muted' | 'soloed'; trackId: string; left: number | boolean }
    | { control: 'send'; trackId: string; busId: string; left: SendState };

/** A level or pan change of a track or of the master, read from what its undo expects to find. */
function readLevelWrites({ inverseAction }: ActionEntry): MixerWrite[] {
    if (inverseAction?.type === 'setTrackGain') {
        const { trackId, expectedGain } = inverseAction.payload;
        return [{ trackId, control: 'gain', left: expectedGain }];
    }
    if (inverseAction?.type === 'setTrackPan') {
        const { trackId, expectedPan } = inverseAction.payload;
        return [{ trackId, control: 'pan', left: expectedPan }];
    }
    if (inverseAction?.type === 'restoreMasterGain') {
        return [{ control: 'masterGain', left: inverseAction.payload.expectedPercent }];
    }
    return [];
}

/** A mute or solo change, or the solos a request cleared. */
function readSwitchWrites({ action, inverseAction }: ActionEntry): MixerWrite[] {
    if (inverseAction?.type === 'muteTrack') {
        const { trackId, expectedMuted } = inverseAction.payload;
        return [{ trackId, control: 'muted', left: expectedMuted }];
    }
    if (action.type === 'soloTrack' && inverseAction?.type === 'soloTrack') {
        const { trackId, soloed } = action.payload;
        return [{ trackId, control: 'soloed', left: soloed }];
    }
    if (inverseAction?.type === 'restoreTrackSoloStates') {
        return inverseAction.payload.expected.map(({ trackId, soloed }): MixerWrite => ({
            trackId,
            control: 'soloed',
            left: soloed,
        }));
    }
    return [];
}

/** A send the request moved, added or took away, read from what its undo expects to find. */
function readSendWrites({ inverseAction }: ActionEntry): MixerWrite[] {
    if (inverseAction?.type === 'addSend') {
        const { trackId, busId } = inverseAction.payload;
        return [{ control: 'send', trackId, busId, left: 'absent' }];
    }
    if (inverseAction?.type === 'setSend' || inverseAction?.type === 'removeSend') {
        const { trackId, busId, expectedLevel, expectedPreFader } = inverseAction.payload;
        if (expectedLevel === undefined || expectedPreFader === undefined) {
            return [];
        }
        const left = { level: expectedLevel, preFader: expectedPreFader };
        return [{ control: 'send', trackId, busId, left }];
    }
    return [];
}

/** The mixer changes of one entry. */
function readMixerWrites(entry: ActionEntry): MixerWrite[] {
    return [...readLevelWrites(entry), ...readSwitchWrites(entry), ...readSendWrites(entry)];
}

/** Names the one value a write holds, so that two writes of it are told from writes of two values. */
function readWriteKey(write: MixerWrite): string {
    if (write.control === 'masterGain') {
        return write.control;
    }
    if (write.control === 'send') {
        return `${write.trackId} ${write.control} ${write.busId}`;
    }
    return `${write.trackId} ${write.control}`;
}

/** The mixer values a request left, and the tracks it took out itself. */
function readRequest(entries: readonly HistoryEntry[]) {
    const writes = new Map<string, MixerWrite>();
    const removedTrackIds = new Set<string>();
    for (const entry of entries) {
        if (entry.kind !== 'action') {
            continue;
        }
        // Entries are in the order they ran, so the last write of a value is what the request left.
        for (const write of readMixerWrites(entry)) {
            writes.set(readWriteKey(write), write);
        }
        if (entry.action.type === 'removeTrack') {
            removedTrackIds.add(entry.action.payload.trackId);
        }
    }
    return { writes, removedTrackIds };
}

function holdsSend(track: Track, busId: string, expected: SendState): boolean {
    const send = track.sends.find((candidate) => candidate.busId === busId);
    if (expected === 'absent') {
        return send === undefined;
    }
    return send?.level === expected.level && send.preFader === expected.preFader;
}

/** Whether the song no longer holds the value one write left. */
function isWriteMoved(write: MixerWrite, song: SongMix, removedTrackIds: ReadonlySet<string>): boolean {
    if (write.control === 'masterGain') {
        return song.masterGain !== write.left;
    }
    const track = song.tracks.find((candidate) => candidate.id === write.trackId);
    if (track === undefined) {
        return !removedTrackIds.has(write.trackId);
    }
    if (write.control === 'send') {
        // A bus the request itself took out took its sends with it.
        return !removedTrackIds.has(write.busId) && !holdsSend(track, write.busId, write.left);
    }
    return track[write.control] !== write.left;
}

/**
 * Whether the song has moved on from what a request's mixer changes left. A hand-pressed mute or
 * solo, or a later move of the same control, changes the song and leaves these entries in place,
 * while their undo compares the song with exactly these values.
 */
export function isMixChangedSince(entries: readonly HistoryEntry[], song: SongMix): boolean {
    const { writes, removedTrackIds } = readRequest(entries);
    return [...writes.values()].some((write) => isWriteMoved(write, song, removedTrackIds));
}
