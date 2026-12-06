import { describe, expect, it } from 'vitest';

import { createTrack } from '#/modules/Arrangement/useCases';

import { selectSubgraphPrintInput, type SubgraphPrintInputSource } from '../selectSubgraphPrintInput';
import { subgraphPrintInputsMatch } from '../subgraphPrintInputsMatch';

const TARGET_ID = 'track-target';

type Track = ReturnType<typeof createTrack>;
type MidiFx = Track['midiFx'][number];

const arp: MidiFx = {
    id: 'fx-arp',
    name: 'Arpeggiator',
    type: 'arp',
    bypassed: false,
    parameterValues: { rate: 0.25, mode: 0 },
};

// Built once: a track a fresh `createTrack` mints carries ids that differ between calls.
const bare: Track = createTrack({ id: TARGET_ID, name: 'Target', kind: 'midi' });
const withFx: Track = { ...bare, midiFx: [arp] };

function select(track: Track) {
    const source: SubgraphPrintInputSource = {
        tracks: { tracks: [track], selectedTrackId: null, ghostClips: [] },
        midi: null,
        automationLanes: [],
        sidechainRoutes: [],
        vcaGroups: [],
        takeLanes: { lanes: [] },
        gainEnvelopes: {},
        adjustmentLayers: [],
        modulators: [],
    };
    return selectSubgraphPrintInput({ targetTrackId: TARGET_ID, renderTracks: [track], source });
}

describe('change detection over a track MIDI FX chain', () => {
    it.each<[string, Track]>([
        ['a track with a MIDI FX', withFx],
        ['a track with no MIDI FX', bare],
    ])('matches two selections over unchanged state for %s', (_name, track) => {
        expect(subgraphPrintInputsMatch(select(track), select(track))).toBe(true);
    });

    it('matches when the track object is rebuilt around the same midiFx array', () => {
        expect(subgraphPrintInputsMatch(select(withFx), select({ ...withFx, name: 'Renamed' }))).toBe(true);
    });

    it.each<[string, MidiFx[]]>([
        ['a parameter changes', [{ ...arp, parameterValues: { rate: 0.5, mode: 0 } }]],
        ['the device is bypassed', [{ ...arp, bypassed: true }]],
        ['the list gains a device', [arp, { ...arp, id: 'fx-vel', type: 'velocity', parameterValues: {} }]],
        ['the list loses its device', []],
    ])('stops matching when %s', (_edit, midiFx) => {
        expect(subgraphPrintInputsMatch(select(withFx), select({ ...withFx, midiFx }))).toBe(false);
    });
});
