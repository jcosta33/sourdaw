import { describe, expect, it } from 'vitest';

import { planStemGraph, type StemGraphTrack, type StemSidechainRoute } from '../planStemGraph';

function makeTrack(overrides: Partial<StemGraphTrack> & Pick<StemGraphTrack, 'id' | 'kind'>): StemGraphTrack {
    return {
        parentId: null,
        disabled: false,
        outputId: 'hw_out',
        sends: [],
        devices: [],
        ...overrides,
    };
}

function ids(tracks: readonly StemGraphTrack[]): string[] {
    return tracks.map((track) => track.id).toSorted();
}

describe('planStemGraph', () => {
    it('pulls in a track that sends to a bus stem', () => {
        const guitar = makeTrack({
            id: 'guitar',
            kind: 'audio',
            sends: [{ busId: 'reverb', level: 0.5, preFader: false }],
        });
        const reverb = makeTrack({ id: 'reverb', kind: 'bus' });
        const unrelated = makeTrack({ id: 'unrelated', kind: 'audio' });

        const result = planStemGraph({
            stemTrackIds: new Set(['reverb']),
            allTracks: [guitar, reverb, unrelated],
            sidechainRoutes: [],
        });

        expect(ids(result.auxiliaryTracks)).toEqual(['guitar']);
        expect(result.sidechainRoutes).toEqual([]);
    });

    it('pulls in output-routed feeders for a submix bus', () => {
        const kick = makeTrack({ id: 'kick', kind: 'audio', outputId: 'drums-bus' });
        const snare = makeTrack({ id: 'snare', kind: 'audio', outputId: 'drums-bus' });
        const drumsBus = makeTrack({ id: 'drums-bus', kind: 'bus' });
        const vocal = makeTrack({ id: 'vocal', kind: 'audio', outputId: 'hw_out' });

        const result = planStemGraph({
            stemTrackIds: new Set(['drums-bus']),
            allTracks: [kick, snare, drumsBus, vocal],
            sidechainRoutes: [],
        });

        expect(ids(result.auxiliaryTracks)).toEqual(['kick', 'snare']);
    });

    it('closes transitively across bus-to-bus output and send chains', () => {
        const trackA = makeTrack({
            id: 'track-a',
            kind: 'audio',
            outputId: 'bus-1',
        });
        const bus1 = makeTrack({
            id: 'bus-1',
            kind: 'bus',
            sends: [{ busId: 'bus-2', level: 0.7, preFader: false }],
        });
        const bus2 = makeTrack({ id: 'bus-2', kind: 'bus' });

        const result = planStemGraph({
            stemTrackIds: new Set(['bus-2']),
            allTracks: [trackA, bus1, bus2],
            sidechainRoutes: [],
        });

        expect(ids(result.auxiliaryTracks)).toEqual(['bus-1', 'track-a']);
    });

    it('includes both output-routed and send-fed tracks for a hybrid bus', () => {
        const direct = makeTrack({ id: 'direct', kind: 'audio', outputId: 'fx-bus' });
        const sent = makeTrack({
            id: 'sent',
            kind: 'audio',
            sends: [{ busId: 'fx-bus', level: 0.4, preFader: true }],
        });
        const fxBus = makeTrack({ id: 'fx-bus', kind: 'bus' });

        const result = planStemGraph({
            stemTrackIds: new Set(['fx-bus']),
            allTracks: [direct, sent, fxBus],
            sidechainRoutes: [],
        });

        expect(ids(result.auxiliaryTracks)).toEqual(['direct', 'sent']);
    });

    it('plans sidechain keys on the bus stem and on its upstream feeder', () => {
        const kick = makeTrack({ id: 'kick', kind: 'audio' });
        const bassKey = makeTrack({ id: 'bass-key', kind: 'audio' });
        const bass = makeTrack({
            id: 'bass',
            kind: 'audio',
            outputId: 'sub-bus',
            devices: [{ id: 'comp-bass', type: 'builtin-sidechain-compressor', bypassed: false }],
        });
        const subBus = makeTrack({
            id: 'sub-bus',
            kind: 'bus',
            devices: [{ id: 'comp-bus', type: 'builtin-sidechain-compressor', bypassed: false }],
        });
        const sidechainRoutes: StemSidechainRoute[] = [
            { sourceTrackId: 'kick', targetTrackId: 'sub-bus', targetDeviceId: 'comp-bus' },
            { sourceTrackId: 'bass-key', targetTrackId: 'bass', targetDeviceId: 'comp-bass' },
        ];

        const result = planStemGraph({
            stemTrackIds: new Set(['sub-bus']),
            allTracks: [kick, bassKey, bass, subBus],
            sidechainRoutes,
        });

        expect(ids(result.auxiliaryTracks)).toEqual(['bass', 'bass-key', 'kick']);
        expect(result.sidechainRoutes).toEqual(sidechainRoutes);
    });

    it('terminates on output, send, and sidechain cycles without duplicating tracks', () => {
        const busA = makeTrack({
            id: 'bus-a',
            kind: 'bus',
            outputId: 'bus-b',
            sends: [{ busId: 'bus-b', level: 0.5, preFader: false }],
            devices: [{ id: 'comp-a', type: 'builtin-sidechain-compressor', bypassed: false }],
        });
        const busB = makeTrack({
            id: 'bus-b',
            kind: 'bus',
            outputId: 'bus-a',
            sends: [{ busId: 'bus-a', level: 0.5, preFader: false }],
            devices: [{ id: 'comp-b', type: 'builtin-sidechain-compressor', bypassed: false }],
        });
        const sidechainRoutes: StemSidechainRoute[] = [
            { sourceTrackId: 'bus-b', targetTrackId: 'bus-a', targetDeviceId: 'comp-a' },
            { sourceTrackId: 'bus-a', targetTrackId: 'bus-b', targetDeviceId: 'comp-b' },
        ];

        const result = planStemGraph({
            stemTrackIds: new Set(['bus-a']),
            allTracks: [busA, busB],
            sidechainRoutes,
        });

        expect(result.auxiliaryTracks.map((track) => track.id)).toEqual(['bus-b']);
        expect(result.sidechainRoutes).toHaveLength(2);
    });

    it('excludes disabled tracks and ineligible VCA tracks', () => {
        const disabledSender = makeTrack({
            id: 'disabled-sender',
            kind: 'audio',
            disabled: true,
            sends: [{ busId: 'fx', level: 1, preFader: false }],
        });
        const vcaTrack = makeTrack({
            id: 'vca-1',
            kind: 'vca',
            outputId: 'fx',
        });
        const fx = makeTrack({ id: 'fx', kind: 'bus' });

        const result = planStemGraph({
            stemTrackIds: new Set(['fx']),
            allTracks: [disabledSender, vcaTrack, fx],
            sidechainRoutes: [],
        });

        expect(result.auxiliaryTracks).toEqual([]);
    });

    it('ignores sends targeting non-bus tracks', () => {
        const sender = makeTrack({
            id: 'sender',
            kind: 'audio',
            sends: [{ busId: 'receiver', level: 0.8, preFader: false }],
        });
        const receiver = makeTrack({ id: 'receiver', kind: 'audio' });

        const result = planStemGraph({
            stemTrackIds: new Set(['receiver']),
            allTracks: [sender, receiver],
            sidechainRoutes: [],
        });

        expect(result.auxiliaryTracks).toEqual([]);
    });

    it('pulls in the Toaster parent when a pad child feeds a bus stem', () => {
        const toasterParent = makeTrack({
            id: 'toaster-parent',
            kind: 'folder',
            devices: [{ id: 'toaster-1', type: 'toaster', bypassed: false }],
        });
        const padChild = makeTrack({
            id: 'pad-0',
            kind: 'midi',
            parentId: 'toaster-parent',
            sends: [{ busId: 'verb', level: 0.6, preFader: false }],
        });
        const verb = makeTrack({ id: 'verb', kind: 'bus' });

        const result = planStemGraph({
            stemTrackIds: new Set(['verb']),
            allTracks: [toasterParent, padChild, verb],
            sidechainRoutes: [],
        });

        expect(ids(result.auxiliaryTracks)).toEqual(['pad-0', 'toaster-parent']);
    });

    it('does not pull in a disabled Toaster parent of a pad child', () => {
        const toasterParent = makeTrack({
            id: 'toaster-parent',
            kind: 'folder',
            disabled: true,
            devices: [{ id: 'toaster-1', type: 'toaster', bypassed: false }],
        });
        const padChild = makeTrack({
            id: 'pad-0',
            kind: 'midi',
            parentId: 'toaster-parent',
            sends: [{ busId: 'verb', level: 0.6, preFader: false }],
        });
        const verb = makeTrack({ id: 'verb', kind: 'bus' });

        const result = planStemGraph({
            stemTrackIds: new Set(['verb']),
            allTracks: [toasterParent, padChild, verb],
            sidechainRoutes: [],
        });

        expect(ids(result.auxiliaryTracks)).toEqual(['pad-0']);
    });
});
