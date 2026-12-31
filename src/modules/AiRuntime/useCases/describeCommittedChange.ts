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

function formatVolume(gain: number): string {
    const level = formatGainDb(gain).replaceAll('-', '−');
    return `Volume ${level} dB`;
}

/** The value a mixer change left on its track. A level or pan is read from what its undo expects to find. */
function readMixerValue({ action, inverseAction }: ActionEntry): string | null {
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
    if (name === null) {
        return described;
    }
    const value = readMixerValue(entry);
    if (value !== null) {
        return { name, detail: value, statesValue: true };
    }
    return namesTrack(label, name) ? described : { name, detail: label, statesValue: false };
}
