import { describe, expect, it } from 'vitest';

import { type Track } from '#/modules/Arrangement/stores';

import { resolvePrintReachability } from '../resolvePrintReachability';

function makeTrack(overrides: Partial<Track> & { id: string }): Track {
    return {
        name: overrides.id,
        kind: 'audio',
        muted: false,
        soloed: false,
        armed: false,
        gain: 0.8,
        pan: 0,
        color: '#ffffff',
        clips: [],
        devices: [],
        sends: [],
        frozen: false,
        freezeState: { status: 'unfrozen' },
        parentId: null,
        collapsed: false,
        inputMonitoring: 'auto',
        hidden: false,
        disabled: false,
        height: 80,
        outputId: 'master',
        automationMode: 'read',
        groupId: null,
        soloSafe: false,
        notes: '',
        inputId: null,
        activeAlternativeId: 'alt-1',
        alternatives: [{ id: 'alt-1', name: 'Alternative 1', clips: [] }],
        vcaGroupId: null,
        midiOutputTrackId: null,
        followChordTrack: false,
        midiFx: [],
        ...overrides,
    };
}

describe('resolvePrintReachability', () => {
    it('keeps a muted pre-fader sidechain source contributing while blocking a muted post-fader source', () => {
        const target = makeTrack({ id: 'target' });
        const preKey = makeTrack({ id: 'pre-key', muted: true });
        const postKey = makeTrack({ id: 'post-key', muted: true });

        const contributing = resolvePrintReachability({
            tracks: [target, preKey, postKey],
            honorMuted: () => true,
            sendsRendered: () => true,
            resolveOutputRoute: (track) => (track.id === 'target' ? { kind: 'prints' } : { kind: 'outside-render' }),
            detectorRoutes: [
                {
                    sourceTrackId: 'pre-key',
                    targetTrackId: 'target',
                    targetDevice: {
                        id: 'comp-1',
                        name: 'Sidechain',
                        type: 'builtin-sidechain-compressor',
                        bypassed: false,
                        parameterValues: {},
                    },
                    tap: 'pre-fader',
                },
                {
                    sourceTrackId: 'post-key',
                    targetTrackId: 'target',
                    targetDevice: {
                        id: 'comp-2',
                        name: 'Sidechain',
                        type: 'builtin-sidechain-compressor',
                        bypassed: false,
                        parameterValues: {},
                    },
                    tap: 'post-fader',
                },
            ],
            isDirectOutputMuted: (trackId) => trackId === 'pre-key' || trackId === 'post-key',
        });

        expect(contributing.has('target')).toBe(true);
        expect(contributing.has('pre-key')).toBe(true);
        expect(contributing.has('post-key')).toBe(false);
    });

    it('blocks a solo-gated pre-fader sidechain source because the solo gate precedes preFaderTap', () => {
        const target = makeTrack({ id: 'target' });
        const gatedKey = makeTrack({ id: 'gated-key', muted: false });

        const contributing = resolvePrintReachability({
            tracks: [target, gatedKey],
            honorMuted: () => true,
            sendsRendered: () => true,
            resolveOutputRoute: (track) =>
                track.id === 'target' ? { kind: 'prints' } : { kind: 'strip', trackId: 'target' },
            detectorRoutes: [
                {
                    sourceTrackId: 'gated-key',
                    targetTrackId: 'target',
                    targetDevice: {
                        id: 'comp-1',
                        name: 'Sidechain',
                        type: 'builtin-sidechain-compressor',
                        bypassed: false,
                        parameterValues: {},
                    },
                    tap: 'pre-fader',
                },
            ],
            isSoloGated: (trackId) => trackId === 'gated-key',
        });

        expect(contributing.has('target')).toBe(true);
        expect(contributing.has('gated-key')).toBe(false);
    });

    it('prevents a directOutputMuted strip post-fader output from printing downstream', () => {
        const downstream = makeTrack({ id: 'downstream' });
        const feeder = makeTrack({ id: 'feeder', outputId: 'downstream' });

        const contributing = resolvePrintReachability({
            tracks: [downstream, feeder],
            honorMuted: () => true,
            sendsRendered: () => false,
            resolveOutputRoute: (track) =>
                track.id === 'downstream' ? { kind: 'prints' } : { kind: 'strip', trackId: 'downstream' },
            detectorRoutes: [],
            isDirectOutputMuted: (trackId) => trackId === 'feeder',
        });

        expect(contributing.has('downstream')).toBe(true);
        expect(contributing.has('feeder')).toBe(false);
    });
});
