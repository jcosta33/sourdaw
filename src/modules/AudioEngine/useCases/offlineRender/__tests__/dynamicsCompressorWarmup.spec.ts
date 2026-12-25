import { describe, expect, it, vi } from 'vitest';

import { COMPRESSOR_AUTO_MAKEUP_TWIN_NODE } from '../../../models/DeviceParamLaws';
import { type DeviceNodeEntry } from '../../buildDeviceChain';
import {
    DYNAMICS_COMPRESSOR_DEVICE_TYPES,
    DYNAMICS_COMPRESSOR_WARMUP_SECONDS,
    hasActiveDynamicsCompressorDevice,
    resolveDynamicsWarmupFrameCount,
    scheduleDynamicsWarmupAttackRelease,
    scheduleDynamicsWarmupRestore,
} from '../dynamicsCompressorWarmup';

function makeParam(initialValue: number) {
    return {
        value: initialValue,
        setValueAtTime: vi.fn(),
    };
}

function makeFakeCompressorNode(attack: number, release: number) {
    return {
        attack: makeParam(attack),
        release: makeParam(release),
    };
}

function makeEntry(
    deviceType: string,
    node: { nodes: unknown[]; namedNodes?: Record<string, unknown> }
): DeviceNodeEntry {
    return {
        deviceId: `dev-${deviceType}`,
        deviceType,
        contributesAudio: true,
        node: node as unknown as DeviceNodeEntry['node'],
        strategy: {} as unknown as DeviceNodeEntry['strategy'],
    };
}

describe('dynamicsCompressorWarmup', () => {
    it('exports the 100 ms warmup duration and built-in dynamics device types', () => {
        expect(DYNAMICS_COMPRESSOR_WARMUP_SECONDS).toBe(0.1);
        expect(DYNAMICS_COMPRESSOR_DEVICE_TYPES).toContain('builtin-compressor');
        expect(DYNAMICS_COMPRESSOR_DEVICE_TYPES).toContain('builtin-limiter');
    });

    describe('hasActiveDynamicsCompressorDevice', () => {
        it('returns false when no tracks have dynamics devices', () => {
            expect(hasActiveDynamicsCompressorDevice([{ devices: [{ type: 'builtin-gain' }] }])).toBe(false);
            expect(hasActiveDynamicsCompressorDevice([])).toBe(false);
        });

        it('returns false when dynamics devices are bypassed', () => {
            expect(
                hasActiveDynamicsCompressorDevice([
                    {
                        devices: [
                            { type: 'builtin-compressor', bypassed: true },
                            { type: 'builtin-limiter', bypassed: true },
                        ],
                    },
                ])
            ).toBe(false);
        });

        it('returns true when a track has a non-bypassed builtin-compressor or builtin-limiter', () => {
            expect(
                hasActiveDynamicsCompressorDevice([{ devices: [{ type: 'builtin-compressor', bypassed: false }] }])
            ).toBe(true);
            expect(hasActiveDynamicsCompressorDevice([{ devices: [{ type: 'builtin-limiter' }] }])).toBe(true);
        });
    });

    describe('resolveDynamicsWarmupFrameCount', () => {
        const activeTracks = [{ devices: [{ type: 'builtin-compressor', bypassed: false }] }];

        it('returns 0 when inactive or when roomFrames is non-positive', () => {
            expect(resolveDynamicsWarmupFrameCount({ tracks: [], sampleRate: 48_000, roomFrames: 48_000 })).toBe(0);
            expect(resolveDynamicsWarmupFrameCount({ tracks: activeTracks, sampleRate: 48_000, roomFrames: 0 })).toBe(
                0
            );
            expect(resolveDynamicsWarmupFrameCount({ tracks: activeTracks, sampleRate: 48_000, roomFrames: -10 })).toBe(
                0
            );
        });

        it('returns rounded 100 ms in frames when enough room exists', () => {
            expect(
                resolveDynamicsWarmupFrameCount({ tracks: activeTracks, sampleRate: 48_000, roomFrames: 100_000 })
            ).toBe(4_800);
            expect(
                resolveDynamicsWarmupFrameCount({ tracks: activeTracks, sampleRate: 44_100, roomFrames: 100_000 })
            ).toBe(4_410);
        });

        it('caps warmup frames at roomFrames when space is limited', () => {
            expect(
                resolveDynamicsWarmupFrameCount({ tracks: activeTracks, sampleRate: 48_000, roomFrames: 1_234 })
            ).toBe(1_234);
        });
    });

    describe('scheduleDynamicsWarmupRestore and scheduleDynamicsWarmupAttackRelease', () => {
        it('restores and primes main and twin nodes for builtin-compressor and builtin-limiter', () => {
            const compMain = makeFakeCompressorNode(0.01, 0.1);
            const compTwin = makeFakeCompressorNode(0.01, 0.1);
            const limMain = makeFakeCompressorNode(0.001, 0.25);
            const limTwin = makeFakeCompressorNode(0.001, 0.25);

            const entries = new Map<string, DeviceNodeEntry[]>([
                [
                    'track-comp',
                    [
                        makeEntry('builtin-compressor', {
                            nodes: [compMain],
                            namedNodes: { [COMPRESSOR_AUTO_MAKEUP_TWIN_NODE]: compTwin },
                        }),
                    ],
                ],
                [
                    'track-lim',
                    [
                        makeEntry('builtin-limiter', {
                            nodes: [{}],
                            namedNodes: { comp: limMain, [COMPRESSOR_AUTO_MAKEUP_TWIN_NODE]: limTwin },
                        }),
                    ],
                ],
            ]);

            scheduleDynamicsWarmupRestore(entries, 0.1);
            scheduleDynamicsWarmupAttackRelease(entries);

            for (const [node, attack, release] of [
                [compMain, 0.01, 0.1],
                [compTwin, 0.01, 0.1],
                [limMain, 0.001, 0.25],
                [limTwin, 0.001, 0.25],
            ] as const) {
                expect(node.attack.setValueAtTime).toHaveBeenNthCalledWith(1, attack, 0.1);
                expect(node.attack.setValueAtTime).toHaveBeenNthCalledWith(2, 1, 0);
                expect(node.release.setValueAtTime).toHaveBeenNthCalledWith(1, release, 0.1);
                expect(node.release.setValueAtTime).toHaveBeenNthCalledWith(2, 0, 0);
            }
        });

        it('falls back to nodes[0] for builtin-limiter when namedNodes.comp is absent and ignores mock nodes without AudioParams or node', () => {
            const limFallback = makeFakeCompressorNode(0.002, 0.15);
            const entries = new Map<string, DeviceNodeEntry[]>([
                ['track-lim', [makeEntry('builtin-limiter', { nodes: [limFallback] })]],
                ['track-mock', [makeEntry('builtin-compressor', { nodes: [{ notAParam: true }] })]],
                [
                    'track-missing-node',
                    [
                        {
                            deviceId: 'dev-missing',
                            deviceType: 'builtin-limiter',
                            contributesAudio: true,
                        } as unknown as DeviceNodeEntry,
                    ],
                ],
                ['track-gain', [makeEntry('builtin-gain', { nodes: [makeFakeCompressorNode(0.5, 0.5)] })]],
            ]);

            expect(() => {
                scheduleDynamicsWarmupRestore(entries, 0.1);
                scheduleDynamicsWarmupAttackRelease(entries);
            }).not.toThrow();

            expect(limFallback.attack.setValueAtTime).toHaveBeenCalledWith(0.002, 0.1);
            expect(limFallback.attack.setValueAtTime).toHaveBeenCalledWith(1, 0);
            expect(limFallback.release.setValueAtTime).toHaveBeenCalledWith(0.15, 0.1);
            expect(limFallback.release.setValueAtTime).toHaveBeenCalledWith(0, 0);
        });
    });
});
