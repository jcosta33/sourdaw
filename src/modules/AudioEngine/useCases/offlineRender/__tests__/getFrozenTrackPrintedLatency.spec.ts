import { beforeEach, describe, expect, it } from 'vitest';

import { TrackDummy } from '#/modules/Arrangement/__tests__/TrackDummy';
import { trackStore } from '#/modules/Arrangement/stores';

import { getFrozenTrackPrintedLatency } from '../getFrozenTrackPrintedLatency';

describe('getFrozenTrackPrintedLatency', () => {
    beforeEach(() => {
        trackStore.set({ tracks: [], selectedTrackId: null });
    });

    it('returns 0 when the track is missing or lacks a device array', () => {
        expect(getFrozenTrackPrintedLatency('missing')).toBe(0);

        const malformed = TrackDummy.create({ id: 't1', kind: 'audio' });
        trackStore.set({
            tracks: [{ ...malformed, devices: undefined as unknown as typeof malformed.devices }],
            selectedTrackId: null,
        });
        expect(getFrozenTrackPrintedLatency('t1')).toBe(0);
    });

    it('returns the device latency for a single track with builtin-compressor', () => {
        trackStore.set({
            tracks: [
                TrackDummy.create({
                    id: 't1',
                    kind: 'audio',
                    devices: [
                        {
                            id: 'comp-1',
                            name: 'Comp',
                            type: 'builtin-compressor',
                            bypassed: false,
                            parameterValues: {},
                        },
                    ],
                }),
            ],
            selectedTrackId: null,
        });

        expect(getFrozenTrackPrintedLatency('t1')).toBeCloseTo(0.006, 10);
    });

    it('returns 0 when the builtin-compressor is bypassed', () => {
        trackStore.set({
            tracks: [
                TrackDummy.create({
                    id: 't1',
                    kind: 'audio',
                    devices: [
                        { id: 'comp-1', name: 'Comp', type: 'builtin-compressor', bypassed: true, parameterValues: {} },
                    ],
                }),
            ],
            selectedTrackId: null,
        });

        expect(getFrozenTrackPrintedLatency('t1')).toBe(0);
    });

    it('returns the session depth when another track has deeper latency', () => {
        trackStore.set({
            tracks: [
                TrackDummy.create({
                    id: 't1',
                    kind: 'audio',
                    devices: [
                        {
                            id: 'comp-1',
                            name: 'Comp',
                            type: 'builtin-compressor',
                            bypassed: false,
                            parameterValues: {},
                        },
                    ],
                }),
                TrackDummy.create({
                    id: 't2',
                    kind: 'audio',
                    devices: [
                        {
                            id: 'comp-a',
                            name: 'Comp A',
                            type: 'builtin-compressor',
                            bypassed: false,
                            parameterValues: {},
                        },
                        {
                            id: 'comp-b',
                            name: 'Comp B',
                            type: 'builtin-compressor',
                            bypassed: false,
                            parameterValues: {},
                        },
                    ],
                }),
            ],
            selectedTrackId: null,
        });

        expect(getFrozenTrackPrintedLatency('t1')).toBeCloseTo(0.012, 10);
    });

    it('excludes output route delay when sending to a latent return bus', () => {
        trackStore.set({
            tracks: [
                TrackDummy.create({
                    id: 't1',
                    kind: 'audio',
                    outputId: 'hw_out',
                    devices: [
                        {
                            id: 'comp-1',
                            name: 'Comp',
                            type: 'builtin-compressor',
                            bypassed: false,
                            parameterValues: {},
                        },
                    ],
                    sends: [{ busId: 'fx-bus', level: 1, preFader: false }],
                }),
                TrackDummy.create({
                    id: 'fx-bus',
                    kind: 'bus',
                    outputId: 'hw_out',
                    devices: [
                        {
                            id: 'bus-comp-1',
                            name: 'Comp',
                            type: 'builtin-compressor',
                            bypassed: false,
                            parameterValues: {},
                        },
                        {
                            id: 'bus-comp-2',
                            name: 'Comp',
                            type: 'builtin-compressor',
                            bypassed: false,
                            parameterValues: {},
                        },
                    ],
                }),
            ],
            selectedTrackId: null,
        });

        // `t1` sends to `fx-bus` (12 ms), so its own total latency already equals
        // the session depth (18 ms): compensation = 0, own device = 6 ms, and
        // the excluded route delay is 12 ms.
        expect(getFrozenTrackPrintedLatency('t1')).toBeCloseTo(0.006, 10);
    });

    it('returns 0 for an external-plugin device', () => {
        trackStore.set({
            tracks: [
                TrackDummy.create({
                    id: 't1',
                    kind: 'audio',
                    devices: [
                        { id: 'ext-1', name: 'Plugin', type: 'external-plugin', bypassed: false, parameterValues: {} },
                    ],
                }),
            ],
            selectedTrackId: null,
        });

        expect(getFrozenTrackPrintedLatency('t1')).toBe(0);
    });
});
