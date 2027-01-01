import { type UndoHistoryStoreState } from '#/modules/Command/stores';
import { describeAction } from '#/modules/Command/useCases';
import { formatGainDb } from '#/utils/audioLevelLaw';
import { type AppAction } from '#/utils/handlerContract';
import { isRecord } from '#/utils/structuralEquality';

import { type ChangeText } from '../transformers/summarizeCommittedChanges';

type HistoryEntry = UndoHistoryStoreState['past'][number];
type ActionEntry = Extract<HistoryEntry, { kind: 'action' }>;
type NamedTracks = ReadonlyArray<{ id: string; name: string }>;

const ID_KEY = /^id$|Ids?$/u;
/** These name a parameter a musician reads; every other id key holds an internal identifier. */
const PARAMETER_ID_KEY = /^param(?:eter)?Ids?$/u;

/** Every internal identifier the payload holds, at any depth. */
function readIds(value: unknown, isUnderIdKey = false): string[] {
    if (typeof value === 'string') {
        return isUnderIdKey && value !== '' ? [value] : [];
    }
    if (Array.isArray(value)) {
        return value.flatMap((item) => readIds(item, isUnderIdKey));
    }
    if (!isRecord(value)) {
        return [];
    }
    return Object.entries(value).flatMap(([key, child]) => {
        if (PARAMETER_ID_KEY.test(key)) {
            return [];
        }
        return readIds(child, ID_KEY.test(key));
    });
}

/** The entry's own label, or the action's plain description when the label cannot shed its ids. */
function readLabelWithoutIds(entry: HistoryEntry): string {
    if (entry.kind !== 'action') {
        return entry.label;
    }
    const ids = readIds(entry.action.payload).filter((id) => entry.label.includes(id));
    let label = entry.label;
    for (const id of ids) {
        label = label.replaceAll(` (${id})`, '');
    }
    if (ids.some((id) => label.includes(id))) {
        return describeAction(entry.action);
    }
    return label;
}

function formatPan(pan: number): string {
    const position = Math.round(pan);
    if (position === 0) {
        return 'C';
    }
    if (position > 0) {
        return `R${position}`;
    }
    return `L${-position}`;
}

/** A linear level as the mixer's faders and sends read it out. */
function formatLevel(gain: number): string {
    return `${formatGainDb(gain).replaceAll('-', '−')} dB`;
}

function formatVolume(gain: number): string {
    return `Volume ${formatLevel(gain)}`;
}

/** A tap point goes unsaid only where the send sits after the fader, as it did before the change. */
function readTapWords({ isPreFader, wasPreFader }: { isPreFader: boolean; wasPreFader: boolean }): string {
    if (isPreFader) {
        return ', pre-fader';
    }
    return wasPreFader ? ', post-fader' : '';
}

/** The value of a send the change left in place, read from what its undo expects to find. */
function readLeftSend({ inverseAction }: ActionEntry): { busId: string; value: string } | null {
    if (inverseAction?.type !== 'setSend' && inverseAction?.type !== 'removeSend') {
        return null;
    }
    const { busId, expectedLevel, expectedPreFader } = inverseAction.payload;
    if (expectedLevel === undefined || expectedPreFader === undefined) {
        return null;
    }
    const wasPreFader = inverseAction.type === 'setSend' && inverseAction.payload.preFader === true;
    const tapWords = readTapWords({ isPreFader: expectedPreFader, wasPreFader });
    return { busId, value: `${formatLevel(expectedLevel)}${tapWords}` };
}

function readSendValue(entry: ActionEntry, tracks: NamedTracks): Pick<ChangeText, 'lead' | 'detail'> | null {
    const send = readLeftSend(entry);
    const bus = tracks.find((track) => track.id === send?.busId);
    if (send === null || bus === undefined) {
        return null;
    }
    return { lead: `Send to ${bus.name}`, detail: send.value };
}

/** A removed send leaves no value to state, so its words name the bus it went to. */
function readRemovedSend({ inverseAction }: ActionEntry, tracks: NamedTracks): string | null {
    if (inverseAction?.type !== 'addSend') {
        return null;
    }
    const { busId } = inverseAction.payload;
    const bus = tracks.find((track) => track.id === busId);
    return bus === undefined ? null : `Remove send to ${bus.name}`;
}

/** The value a mixer change left on the track itself. A level or pan is read from what its undo expects to find. */
function readTrackValue({ action, inverseAction }: ActionEntry): string | null {
    if (action.type === 'muteTrack') {
        return action.payload.muted ? 'Muted' : 'Unmuted';
    }
    if (action.type === 'soloTrack') {
        return action.payload.soloed ? 'Soloed' : 'Solo off';
    }
    if (inverseAction?.type === 'setTrackGain') {
        return formatVolume(inverseAction.payload.expectedGain);
    }
    if (inverseAction?.type === 'setTrackPan') {
        return `Pan ${formatPan(inverseAction.payload.expectedPan)}`;
    }
    return null;
}

function readMixerValue(entry: ActionEntry, tracks: NamedTracks): Pick<ChangeText, 'lead' | 'detail'> | null {
    const detail = readTrackValue(entry);
    return detail === null ? readSendValue(entry, tracks) : { detail };
}

/** Whether the change left a value, whatever the song still holds to name it by. */
function leavesValue(entry: ActionEntry): boolean {
    return readTrackValue(entry) !== null || readLeftSend(entry) !== null;
}

function readTrackName(action: AppAction, tracks: NamedTracks): string | null {
    const payload: Record<string, unknown> = action.payload ?? {};
    const trackId = payload.trackId ?? payload.expectedTrackId;
    return tracks.find((track) => track.id === trackId)?.name ?? null;
}

/** Whether the label names the track as words of its own, not as part of a longer word. */
function namesTrack(label: string, trackName: string): boolean {
    const literal = trackName.replaceAll(/[$()*+.?[\\\]^{|}]/gu, String.raw`\$&`);
    return new RegExp(String.raw`(?<![\p{L}\p{N}])${literal}(?![\p{L}\p{N}])`, 'u').test(label);
}

/** One change of a request in the musician's words, naming its track when it has one and never an id. */
export function describeCommittedChange(entry: HistoryEntry, tracks: NamedTracks): ChangeText {
    const label = readLabelWithoutIds(entry);
    const described = { name: null, detail: label, statesValue: false };
    if (entry.kind !== 'action') {
        return described;
    }
    if (entry.inverseAction?.type === 'restoreMasterGain') {
        const detail = formatVolume(entry.inverseAction.payload.expectedPercent / 100);
        return { name: 'Master', detail, statesValue: true };
    }
    const name = readTrackName(entry.action, tracks);
    const value = name === null ? null : readMixerValue(entry, tracks);
    if (value !== null) {
        return { name, ...value, statesValue: true };
    }
    const change = readRemovedSend(entry, tracks) ?? label;
    const words = name === null || namesTrack(label, name) ? described : { name, detail: change, statesValue: false };
    return leavesValue(entry) ? { ...words, unnamed: true } : words;
}
