import { describe, expect, it } from 'vitest';

import { TrackDummy } from '../../__tests__/TrackDummy';
import { selectOfflineRenderSubgraph } from '../selectOfflineRenderSubgraph';

describe('selectOfflineRenderSubgraph MIDI output routes', () => {
    it('marks a routed MIDI source that only feeds the target instrument as MIDI-only', () => {
        const target = TrackDummy.create({ id: 'instrument', kind: 'midi' });
        const source = TrackDummy.create({
            id: 'source',
            kind: 'midi',
            midiOutputTrackId: 'instrument',
        });

        const result = selectOfflineRenderSubgraph({
            targetTrack: target,
            allTracks: [source, target],
            sidechainRoutes: [],
            includeSendReturns: false,
        });

        expect(result.renderTracks.map((track) => track.id)).toEqual(['source', 'instrument']);
        expect(result.midiOnlyTrackIds).toEqual(['source']);
    });

    it('keeps a routed MIDI source that also carries audio into the target out of MIDI-only', () => {
        const target = TrackDummy.create({ id: 'instrument', kind: 'midi' });
        const source = TrackDummy.create({
            id: 'source',
            kind: 'midi',
            midiOutputTrackId: 'instrument',
            outputId: 'instrument',
        });

        const result = selectOfflineRenderSubgraph({
            targetTrack: target,
            allTracks: [source, target],
            sidechainRoutes: [],
            includeSendReturns: false,
        });

        expect(result.renderTracks.map((track) => track.id)).toEqual(['source', 'instrument']);
        expect(result.midiOnlyTrackIds).toEqual([]);
    });

    it('marks only the MIDI-routed source as MIDI-only beside a freeze send return', () => {
        const target = TrackDummy.create({
            id: 'target',
            kind: 'midi',
            sends: [{ busId: 'return-bus', level: 0.5, preFader: false }],
        });
        const midiSource = TrackDummy.create({
            id: 'midi-source',
            kind: 'midi',
            midiOutputTrackId: 'target',
            sends: [{ busId: 'return-bus', level: 0.5, preFader: false }],
        });
        const audioSource = TrackDummy.create({ id: 'audio-source', outputId: 'target' });
        const sidechainSource = TrackDummy.create({ id: 'sidechain-source' });
        const mixedSource = TrackDummy.create({
            id: 'mixed-source',
            kind: 'midi',
            midiOutputTrackId: 'target',
            outputId: 'target',
        });
        const returnBus = TrackDummy.create({ id: 'return-bus', kind: 'bus' });
        const graph = selectOfflineRenderSubgraph({
            targetTrack: target,
            allTracks: [target, midiSource, audioSource, sidechainSource, mixedSource, returnBus],
            sidechainRoutes: [{ sourceTrackId: 'sidechain-source', targetTrackId: 'target' }],
            includeSendReturns: true,
        });

        expect(graph.renderTracks.map((track) => track.id)).toEqual(
            expect.arrayContaining([
                'target',
                'midi-source',
                'audio-source',
                'sidechain-source',
                'mixed-source',
                'return-bus',
            ])
        );
        expect(graph.printTrackIds).toEqual(['return-bus']);
        expect(graph.midiOnlyTrackIds).toEqual(['midi-source']);
    });

    it('marks a MIDI-only source that feeds a send-return sidechain key', () => {
        const target = TrackDummy.create({
            id: 'target',
            kind: 'midi',
            sends: [{ busId: 'return-bus', level: 0.5, preFader: false }],
        });
        const returnBus = TrackDummy.create({ id: 'return-bus', kind: 'bus' });
        const keyTrack = TrackDummy.create({ id: 'key-track', kind: 'midi' });
        const keyMidiSource = TrackDummy.create({
            id: 'key-midi-source',
            kind: 'midi',
            midiOutputTrackId: 'key-track',
        });
        const graph = selectOfflineRenderSubgraph({
            targetTrack: target,
            allTracks: [target, returnBus, keyTrack, keyMidiSource],
            sidechainRoutes: [{ sourceTrackId: 'key-track', targetTrackId: 'return-bus' }],
            includeSendReturns: true,
        });

        expect(graph.renderTracks.map((track) => track.id)).toEqual(
            expect.arrayContaining(['target', 'return-bus', 'key-track', 'key-midi-source'])
        );
        expect(graph.midiOnlyTrackIds).toEqual(['key-midi-source']);
    });
});
