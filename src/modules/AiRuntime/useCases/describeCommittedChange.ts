import { type UndoHistoryStoreState } from '#/modules/Command/stores';
import { describeAction } from '#/modules/Command/useCases';
import { formatGainDb } from '#/utils/audioLevelLaw';
import { type AppAction } from '#/utils/handlerContract';

type HistoryEntry = UndoHistoryStoreState['past'][number];
type ActionEntry = Extract<HistoryEntry, { kind: 'action' }>;
type NamedTracks = ReadonlyArray<{ id: string; name: string }>;

/** `paramId` names a parameter a musician reads; every other id key holds an internal identifier. */
const ID_KEY = /^id$|Ids?$/u;

function readPayloadIds(action: AppAction): string[] {
    return Object.entries({ ...action.payload }).flatMap(([key, value]) => {
        if (key === 'paramId' || !ID_KEY.test(key)) {
            return [];
        }
        return [value].flat().filter((id): id is string => typeof id === 'string' && id !== '');
    });
}

/** The entry's own label, or the action's plain description when the label cannot shed its ids. */
function readLabelWithoutIds(entry: HistoryEntry): string {
    if (entry.kind !== 'action') {
        return entry.label;
    }
    const ids = readPayloadIds(entry.action);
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

/** The value a mixer change left on its track. A level or pan is read from what its undo expects to find. */
function readMixerValue({ action, inverseAction }: ActionEntry): string | null {
    if (action.type === 'muteTrack') {
        return action.payload.muted ? 'Muted' : 'Unmuted';
    }
    if (action.type === 'soloTrack') {
        return action.payload.soloed ? 'Soloed' : 'Solo off';
    }
    if (inverseAction?.type === 'setTrackGain') {
        const level = formatGainDb(inverseAction.payload.expectedGain).replaceAll('-', '−');
        return `Volume ${level} dB`;
    }
    if (inverseAction?.type === 'setTrackPan') {
        return `Pan ${formatPan(inverseAction.payload.expectedPan)}`;
    }
    return null;
}

function readTrackName(action: AppAction, tracks: NamedTracks): string | null {
    const payload: Record<string, unknown> = { ...action.payload };
    const trackId = payload.trackId ?? payload.expectedTrackId;
    return tracks.find((track) => track.id === trackId)?.name ?? null;
}

/** One change of a request in the musician's words, naming its track when it has one and never an id. */
export function describeCommittedChange(entry: HistoryEntry, tracks: NamedTracks): string {
    const label = readLabelWithoutIds(entry);
    if (entry.kind !== 'action') {
        return label;
    }
    const trackName = readTrackName(entry.action, tracks);
    if (trackName === null) {
        return label;
    }
    return `${trackName}, ${readMixerValue(entry) ?? label}`;
}
