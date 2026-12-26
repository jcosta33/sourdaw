import { describe, expect, it } from 'vitest';

import { MAX_TRACK_HEIGHT, MIN_TRACK_HEIGHT } from '#/utils/trackHeightLimits';

import { createTrack, type Clip, type Track } from '../../models/Track';
import { isExactTrackSnapshot } from '../isExactTrackSnapshot';

function makeClip(overrides: Partial<Clip> = {}): Clip {
    return {
        id: 'clip-1',
        trackId: 'track-1',
        name: 'Clip 1',
        startBeat: 0,
        endBeat: 4,
        type: 'audio',
        fadeInBeats: 0,
        fadeOutBeats: 0,
        gain: 1,
        color: '#336699',
        locked: false,
        muted: false,
        ...overrides,
    };
}

function makeTrack(overrides: Partial<Track> = {}): Track {
    return {
        ...createTrack({
            id: 'track-1',
            name: 'Lead',
            kind: 'audio',
            initialAlternativeId: 'alt-1',
        }),
        clips: [makeClip()],
        alternatives: [{ id: 'alt-1', name: 'Alternative 1', clips: [makeClip()] }],
        ...overrides,
    };
}

function withExtraKey(value: object, key: string, extraValue: unknown): Record<string, unknown> {
    return { ...value, [key]: extraValue };
}

function withoutKey(value: object, removedKey: string): Record<string, unknown> {
    const copy: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
        if (key !== removedKey) {
            copy[key] = entry;
        }
    }
    return copy;
}

describe('isExactTrackSnapshot', () => {
    it('accepts a valid track snapshot with optional fields absent or undefined', () => {
        const base = makeTrack();
        expect(isExactTrackSnapshot(base, 'track-1')).toBe(true);
        expect(isExactTrackSnapshot({ ...base, frozenBufferId: undefined, showVariationLanes: undefined })).toBe(true);
        expect(isExactTrackSnapshot({ ...base, frozenBufferId: 'buf-1', showVariationLanes: true })).toBe(true);
    });

    it('accepts valid master, bus, midi, and folder tracks', () => {
        expect(isExactTrackSnapshot(createTrack({ id: 'master', name: 'Master', kind: 'master' }), 'master')).toBe(
            true
        );
        expect(isExactTrackSnapshot(createTrack({ id: 'bus-1', name: 'Bus', kind: 'bus' }), 'bus-1')).toBe(true);
        expect(isExactTrackSnapshot(createTrack({ id: 'folder-1', name: 'Folder', kind: 'folder' }), 'folder-1')).toBe(
            true
        );
        expect(
            isExactTrackSnapshot(
                createTrack({ id: 'midi-1', name: 'Synth', kind: 'midi', initialDeviceId: 'dev-1' }),
                'midi-1'
            )
        ).toBe(true);
    });

    it('rejects mismatched expectedTrackId, unknown keys, missing required keys, and non-plain objects', () => {
        const base = makeTrack();
        expect(isExactTrackSnapshot(base, 'track-other')).toBe(false);
        expect(isExactTrackSnapshot(withExtraKey(base, 'extra', true), 'track-1')).toBe(false);
        expect(isExactTrackSnapshot(withoutKey(base, 'followChordTrack'), 'track-1')).toBe(false);
        expect(isExactTrackSnapshot(Object.assign(Object.create({ inherited: 1 }), base), 'track-1')).toBe(false);
        expect(isExactTrackSnapshot(null)).toBe(false);
        expect(isExactTrackSnapshot([])).toBe(false);
    });

    it('rejects out-of-range scalars, invalid enums, and self-parenting', () => {
        const base = makeTrack();
        expect(isExactTrackSnapshot({ ...base, id: '' })).toBe(false);
        expect(isExactTrackSnapshot({ ...base, kind: 'aux' })).toBe(false);
        expect(isExactTrackSnapshot({ ...base, gain: -0.1 })).toBe(false);
        expect(isExactTrackSnapshot({ ...base, gain: Number.NaN })).toBe(false);
        expect(isExactTrackSnapshot({ ...base, pan: -50 })).toBe(true);
        expect(isExactTrackSnapshot({ ...base, pan: 50 })).toBe(true);
        expect(isExactTrackSnapshot({ ...base, pan: -20 })).toBe(true);
        expect(isExactTrackSnapshot({ ...base, pan: -50.1 })).toBe(false);
        expect(isExactTrackSnapshot({ ...base, pan: 50.1 })).toBe(false);
        expect(isExactTrackSnapshot({ ...base, height: MIN_TRACK_HEIGHT - 1 })).toBe(false);
        expect(isExactTrackSnapshot({ ...base, height: MAX_TRACK_HEIGHT + 1 })).toBe(false);
        expect(isExactTrackSnapshot({ ...base, parentId: 'track-1' })).toBe(false);
        expect(isExactTrackSnapshot({ ...base, parentId: '' })).toBe(false);
        expect(isExactTrackSnapshot({ ...base, outputId: '' })).toBe(false);
        expect(isExactTrackSnapshot({ ...base, inputMonitoring: 'invalid' })).toBe(false);
        expect(isExactTrackSnapshot({ ...base, automationMode: 'invalid' })).toBe(false);
    });

    it('validates clips and alternatives ownership and uniqueness', () => {
        const base = makeTrack();
        expect(isExactTrackSnapshot({ ...base, clips: [makeClip({ id: '' })] })).toBe(false);
        expect(isExactTrackSnapshot({ ...base, clips: [makeClip(), makeClip()] })).toBe(false);
        expect(isExactTrackSnapshot({ ...base, clips: [makeClip({ trackId: 'other' })] })).toBe(false);
        expect(isExactTrackSnapshot({ ...base, alternatives: [] })).toBe(false);
        expect(
            isExactTrackSnapshot({
                ...base,
                activeAlternativeId: 'missing-alt',
            })
        ).toBe(false);
        expect(
            isExactTrackSnapshot({
                ...base,
                alternatives: [
                    { id: 'alt-1', name: 'A', clips: [makeClip({ id: 'c-1' })] },
                    { id: 'alt-2', name: 'B', clips: [makeClip({ id: 'c-1' })] },
                ],
            })
        ).toBe(true);
        expect(
            isExactTrackSnapshot({
                ...base,
                alternatives: [{ id: 'alt-1', name: 'A', clips: [makeClip({ id: 'c-1' }), makeClip({ id: 'c-1' })] }],
            })
        ).toBe(false);
        expect(
            isExactTrackSnapshot({
                ...base,
                alternatives: [{ id: 'alt-1', name: 'A', clips: [makeClip({ trackId: 'other' })] }],
            })
        ).toBe(false);
    });

    it('validates devices, portable plugin id, deviceState, sends, midiFx, and freezeState', () => {
        const base = makeTrack({
            devices: [
                {
                    id: 'dev-1',
                    name: 'EQ',
                    type: 'builtin-eq',
                    bypassed: false,
                    parameterValues: { gain: 0 },
                    externalPluginPortableId: 'clap:urn:vendor:eq',
                    deviceState: { version: 1, data: { label: 'Warm', bands: [1, 2, null], enabled: true } },
                },
            ],
            sends: [{ busId: 'bus-1', level: 0.5, preFader: true }],
            midiFx: [{ id: 'fx-1', name: 'Arp', type: 'arp', bypassed: false, parameterValues: { rate: 4 } }],
            freezeState: {
                status: 'frozen',
                compensationSeconds: 0.01,
                renderProgress: 1,
                renderSettings: {
                    sampleRate: 48000,
                    bitDepth: 32,
                    channelCount: 2,
                    tailLengthSeconds: 1,
                    printedLatencySeconds: 0.006,
                    bakeVersion: 2,
                },
            },
        });
        expect(isExactTrackSnapshot(base)).toBe(true);

        expect(
            isExactTrackSnapshot({
                ...base,
                devices: [{ ...base.devices[0]!, externalPluginPortableId: 'not-a-portable-id' }],
            })
        ).toBe(false);
        expect(
            isExactTrackSnapshot({
                ...base,
                devices: [
                    { ...base.devices[0]!, deviceState: { version: 1, data: { bad: Number.POSITIVE_INFINITY } } },
                ],
            })
        ).toBe(false);
        expect(isExactTrackSnapshot({ ...base, devices: [base.devices[0]!, base.devices[0]!] })).toBe(false);
        expect(isExactTrackSnapshot({ ...base, sends: [{ busId: 'bus-1', level: -1, preFader: false }] })).toBe(false);
        expect(isExactTrackSnapshot({ ...base, sends: [base.sends[0]!, base.sends[0]!] })).toBe(false);
        expect(isExactTrackSnapshot({ ...base, midiFx: [{ ...base.midiFx[0]!, type: 'chord' }] })).toBe(false);
        expect(
            isExactTrackSnapshot({
                ...base,
                freezeState: { status: 'frozen', compensationSeconds: -0.1 },
            })
        ).toBe(false);
        expect(
            isExactTrackSnapshot({
                ...base,
                freezeState: { status: 'freezing', renderProgress: 1.5 },
            })
        ).toBe(false);
        expect(
            isExactTrackSnapshot({
                ...base,
                devices: [{ ...base.devices[0]!, externalPluginId: '' }],
            })
        ).toBe(false);
        expect(
            isExactTrackSnapshot({
                ...base,
                freezeState: {
                    status: 'frozen',
                    renderSettings: {
                        sampleRate: 48000,
                        bitDepth: 32,
                        channelCount: 2,
                        tailLengthSeconds: 1,
                        printedLatencySeconds: -0.001,
                    },
                },
            })
        ).toBe(false);
        expect(
            isExactTrackSnapshot({
                ...base,
                freezeState: {
                    status: 'frozen',
                    renderSettings: {
                        sampleRate: 48000,
                        bitDepth: 32,
                        channelCount: 2,
                        tailLengthSeconds: 1,
                        printedLatencySeconds: Number.NaN,
                    },
                },
            })
        ).toBe(false);
        expect(
            isExactTrackSnapshot({
                ...base,
                freezeState: {
                    status: 'frozen',
                    renderSettings: { sampleRate: 0, bitDepth: 32, channelCount: 2, tailLengthSeconds: 0 },
                },
            })
        ).toBe(false);
        expect(
            isExactTrackSnapshot({
                ...base,
                freezeState: withExtraKey(base.freezeState, 'unexpected', true),
            })
        ).toBe(false);
    });
});
