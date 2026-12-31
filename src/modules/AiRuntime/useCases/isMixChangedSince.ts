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

/** A track's send to one bus: its level and tap point, or no send at all. */
type SendState = { level: number; preFader: boolean } | 'absent';

type MixerWrite =
    | { control: 'masterGain'; left: MasterGain; restored: MasterGain }
    | {
          control: 'gain' | 'pan' | 'muted' | 'soloed';
          trackId: string;
          left: number | boolean;
          restored: number | boolean;
      }
    | { control: 'send'; trackId: string; busId: string; left: SendState; restored: SendState };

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

/** A send as a payload states it whole, or `null` where it leaves out the level or the tap point. */
function readStatedSend(level: number | undefined, preFader: boolean | undefined): SendState | null {
    if (level === undefined || preFader === undefined) {
        return null;
    }
    return { level, preFader };
}

/** The write of one send, or none where a side of it is not stated whole. */
function toSendWrites(
    trackId: string,
    busId: string,
    left: SendState | null,
    restored: SendState | null
): MixerWrite[] {
    if (left === null || restored === null) {
        return [];
    }
    return [{ control: 'send', trackId, busId, left, restored }];
}

/** A send moved, added or taken away, read the same way. */
function readSendWrites({ inverseAction }: ActionEntry): MixerWrite[] {
    if (inverseAction?.type === 'setSend') {
        const { trackId, busId, level, preFader, expectedLevel, expectedPreFader } = inverseAction.payload;
        const left = readStatedSend(expectedLevel, expectedPreFader);
        return toSendWrites(trackId, busId, left, readStatedSend(level, preFader));
    }
    if (inverseAction?.type === 'removeSend') {
        const { trackId, busId, expectedLevel, expectedPreFader } = inverseAction.payload;
        return toSendWrites(trackId, busId, readStatedSend(expectedLevel, expectedPreFader), 'absent');
    }
    if (inverseAction?.type === 'addSend') {
        const { trackId, busId, level, preFader } = inverseAction.payload;
        return toSendWrites(trackId, busId, 'absent', readStatedSend(level, preFader));
    }
    return [];
}

/** The mixer changes of one entry. */
function readMixerWrites(entry: ActionEntry): MixerWrite[] {
    return [...readLevelWrites(entry), ...readSwitchWrites(entry), ...readSendWrites(entry)];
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
    if (write.control === 'send') {
        return `${write.trackId} ${write.control} ${write.busId}`;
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

function holdsSend(track: Track, busId: string, expected: SendState): boolean {
    const send = track.sends.find((candidate) => candidate.busId === busId);
    if (expected === 'absent') {
        return send === undefined;
    }
    return send?.level === expected.level && send.preFader === expected.preFader;
}

/** Whether the song no longer holds the value one write has on this side. */
function isWriteMoved(write: MixerWrite, side: Side, song: SongMix, removedTrackIds: ReadonlySet<string>): boolean {
    if (write.control === 'masterGain') {
        return song.masterGain !== write[side];
    }
    const track = song.tracks.find((candidate) => candidate.id === write.trackId);
    if (track === undefined) {
        return !removedTrackIds.has(write.trackId);
    }
    if (write.control === 'send') {
        // A bus the side itself took out took its sends with it.
        return !removedTrackIds.has(write.busId) && !holdsSend(track, write.busId, write[side]);
    }
    return track[write.control] !== write[side];
}

/**
 * Whether the song has moved on from one side of a request's mixer changes. A hand-pressed mute or
 * solo, or a later move of the same control, changes the song and leaves these entries in place,
 * while their undo compares the song with exactly these values.
 */
export function isMixChangedSince(entries: readonly HistoryEntry[], side: Side, song: SongMix): boolean {
    const { writes, removedTrackIds } = readSide(entries, side);
    return [...writes.values()].some((write) => isWriteMoved(write, side, song, removedTrackIds));
}
