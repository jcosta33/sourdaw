import { describe, expect, it } from 'vitest';

import { createTrack } from '#/modules/Arrangement/useCases';

import { describeSubgraphPrintInput } from '../describeSubgraphPrintInput';
import { selectSubgraphPrintInput, type SubgraphPrintInputSource } from '../selectSubgraphPrintInput';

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
const target: Track = { ...createTrack({ id: TARGET_ID, name: 'Target', kind: 'midi' }), midiFx: [arp] };

function read(track: Track) {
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
    const selected = selectSubgraphPrintInput({ targetTrackId: TARGET_ID, renderTracks: [track], source });
    return { description: describeSubgraphPrintInput(selected, (content) => content), refs: selected.refs };
}

const baseline = read(target);

describe('the freeze signature of a track MIDI FX chain', () => {
    it.each<[string, MidiFx[]]>([
        ['an arpeggiator parameter changes', [{ ...arp, parameterValues: { rate: 0.5, mode: 0 } }]],
        ['an arpeggiator mode changes', [{ ...arp, parameterValues: { rate: 0.25, mode: 2 } }]],
        ['the device is bypassed', [{ ...arp, bypassed: true }]],
        ['the device is removed', []],
        ['a velocity device is added', [arp, { ...arp, id: 'fx-vel', type: 'velocity', parameterValues: {} }]],
    ])('changes the description and the refs when %s', (_edit, midiFx) => {
        const edited = read({ ...target, midiFx });
        expect(edited.description).not.toEqual(baseline.description);
        expect(edited.refs).not.toEqual(baseline.refs);
    });

    it('stays put when only the device name changes, which no render reads', () => {
        const renamed = read({ ...target, midiFx: [{ ...arp, name: 'Renamed' }] });
        expect(renamed.description).toEqual(baseline.description);
        expect(renamed.refs).toEqual(baseline.refs);
    });
});
