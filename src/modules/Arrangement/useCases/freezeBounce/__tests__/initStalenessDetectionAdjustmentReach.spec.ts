import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { subgraphPrintInputsMatch } from '#/modules/AudioEngine/useCases';
import { FREEZE_BAKE_VERSION } from '#/utils/frozenBufferTail';

import { type Track } from '../../../models/Track';
import { adjustmentLayerStore, type AdjustmentLayer } from '../../../stores/adjustmentLayer';
import { trackStore } from '../../../stores/trackStore';
import { createTrack } from '../../createTrack';
import { digestFreezePrintInput } from '../digestFreezePrintInput';
import { initStalenessDetection } from '../initStalenessDetection';
import { readLiveFreezePrintInput } from '../readLiveFreezePrintInput';

const targetId = 'track-t';
const target = createTrack({ id: targetId, name: 'Target', kind: 'audio' });
const x = { ...createTrack({ id: 'track-x', name: 'X', kind: 'audio' }), outputId: targetId };
const y = { ...createTrack({ id: 'track-y', name: 'Y', kind: 'audio' }), outputId: targetId };
const layer: AdjustmentLayer = {
    id: 'layer-1',
    name: 'Volume',
    effectType: 'volume',
    parameters: [{ name: 'Gain', value: 3, min: -60, max: 12, unit: 'dB' }],
    affectedTrackIds: [],
    insertionIndex: 1,
    regions: [],
    enabled: true,
    mix: 1,
    color: '#fff',
};

function setTracks(tracks: Track[]): void {
    trackStore.set({ tracks, selectedTrackId: null });
}

function input() {
    const result = readLiveFreezePrintInput(targetId);
    if (!result) {
        throw new Error('Missing target print input');
    }
    return result;
}

function layerAssignments() {
    const selected = input();
    return selected.tracks.map((track, index) => [
        track.id,
        selected.adjustmentLayersByTrack[index]?.map((item) => item.id),
    ]);
}

function frozenTarget(): Track {
    const result = trackStore.value?.tracks.find((track) => track.id === targetId);
    if (!result) {
        throw new Error('Missing target track');
    }
    return result;
}

describe('freeze staleness on adjustment reach reorder', () => {
    let stop = () => {};
    function startFrozen(tracks: Track[]): void {
        setTracks(tracks);
        const hash = digestFreezePrintInput(input());
        setTracks(
            tracks.map((track) =>
                track.id === targetId
                    ? {
                          ...track,
                          freezeState: {
                              status: 'frozen',
                              sourceContentHash: hash,
                              renderSettings: {
                                  sampleRate: 44_100,
                                  bitDepth: 32,
                                  channelCount: 2,
                                  tailLengthSeconds: 0,
                                  bakeVersion: FREEZE_BAKE_VERSION,
                              },
                          },
                      }
                    : track
            )
        );
        stop = initStalenessDetection();
    }

    beforeEach(() => {
        adjustmentLayerStore.set({ layers: [layer] });
        startFrozen([x, target, y]);
    });
    afterEach(() => {
        stop();
        adjustmentLayerStore.set({ layers: [] });
        setTracks([]);
    });

    it('marks the target stale when the layer moves from Y to X', () => {
        expect(layerAssignments()).toEqual([
            ['track-t', []],
            ['track-x', []],
            ['track-y', ['layer-1']],
        ]);
        setTracks([y, frozenTarget(), x]);
        expect(layerAssignments()).toEqual([
            ['track-t', []],
            ['track-x', ['layer-1']],
            ['track-y', []],
        ]);
        expect(frozenTarget().freezeState.status).toBe('stale');
    });

    it('keeps the target current when moving it into the layer reach while its sources remain covered', () => {
        stop();
        const unrelated = createTrack({ id: 'track-unrelated', name: 'Unrelated', kind: 'audio' });
        startFrozen([target, x, y, unrelated]);
        expect(layerAssignments()).toEqual([
            ['track-t', []],
            ['track-x', ['layer-1']],
            ['track-y', ['layer-1']],
        ]);
        setTracks([unrelated, x, y, frozenTarget()]);
        expect(layerAssignments()).toEqual([
            ['track-t', []],
            ['track-x', ['layer-1']],
            ['track-y', ['layer-1']],
        ]);
        expect(frozenTarget().freezeState.status).toBe('frozen');
    });

    it('keeps the target current when moving it within the covered portion', () => {
        const before = input();
        setTracks([x, y, frozenTarget()]);
        expect(layerAssignments()).toEqual([
            ['track-t', []],
            ['track-x', []],
            ['track-y', ['layer-1']],
        ]);
        expect(subgraphPrintInputsMatch(before, input())).toBe(true);
        expect(frozenTarget().freezeState.status).toBe('frozen');
    });
});
