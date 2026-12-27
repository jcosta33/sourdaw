import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { adjustmentLayerStore, type AdjustmentLayer } from '#/modules/Arrangement/stores';
import {
    beatAtSecondsFromAnchor,
    projectPpqEndpoints,
    restoreTimelineMapSnapshot,
    restoreTransportSnapshot,
} from '#/modules/Transport/useCases';

import { configureOfflinePpqEndpointProjection } from '../../configureOfflinePpqEndpointProjection';
import { resolveTrackAdjustmentComposition } from '../offlineAdjustmentLayers';
import { readAdjustmentLayerConstancyThresholds } from '../readAdjustmentLayerConstancyThresholds';
import { readOfflineAdjustmentRenderClass } from '../readOfflineAdjustmentRenderClass';

const TRACK_ID = 'track-a';

function layer(
    id: string,
    regions: AdjustmentLayer['regions'],
    overrides: Partial<AdjustmentLayer> = {}
): AdjustmentLayer {
    return {
        id,
        name: id,
        effectType: 'eq',
        parameters: [{ name: 'Low Gain', value: -6, min: -24, max: 24, unit: 'dB' }],
        affectedTrackIds: [TRACK_ID],
        insertionIndex: 0,
        regions,
        enabled: true,
        mix: 1,
        color: '#fff',
        ...overrides,
    };
}

function region(startBeat: number, endBeat: number, fadeInBeats = 0, fadeOutBeats = 0) {
    return { id: `${startBeat}-${endBeat}`, startBeat, endBeat, blend: 1, fadeInBeats, fadeOutBeats };
}

/** Region shapes on either side of every branch of the classification. */
const LAYERS: AdjustmentLayer[] = [
    layer('always-on', []),
    layer('from-zero', [region(0, 8)]),
    layer('from-before-zero', [region(-4, 6)]),
    layer('late-start', [region(4, 12)]),
    layer('fade-in-from-zero', [region(0, 8, 2, 0)]),
    layer('fade-out-from-zero', [region(0, 8, 0, 2)]),
    layer('ends-before-zero', [region(-8, 0)]),
    layer('two-regions', [region(0, 10), region(6, 14)]),
    layer('disabled', [region(0, 4)], { enabled: false }),
];

const END_BEATS = Array.from({ length: 40 }, (_, index) => (index + 1) / 2);

/** Whether the real composition, over `[0, spanEndBeat]`, keeps the layer's DSP steady. */
function steadyOver(subject: AdjustmentLayer, spanEndBeat: number): boolean | null {
    const composition = resolveTrackAdjustmentComposition({
        layers: [subject],
        trackId: TRACK_ID,
        allTrackIds: [TRACK_ID],
        spanStartBeat: 0,
        spanEndBeat,
    });
    return composition.dsp[0]?.constant ?? null;
}

describe('adjustment-layer constancy thresholds', () => {
    it.each(LAYERS)('mark exactly where the composition turns $id from steady to moving', (subject) => {
        const thresholds = readAdjustmentLayerConstancyThresholds([subject]);
        expect(thresholds.length).toBeLessThanOrEqual(1);
        const threshold = thresholds[0] ?? Number.POSITIVE_INFINITY;
        for (const endBeat of END_BEATS) {
            const steady = steadyOver(subject, endBeat);
            if (steady === null) {
                // A layer the composition skips takes no decision a render end could change.
                expect(thresholds).toEqual([]);
                continue;
            }
            expect({ endBeat, steady }).toEqual({ endBeat, steady: endBeat <= threshold });
        }
    });
});

describe('the adjustment render class of a render end', () => {
    /** The document the renders read: the live project's tempo and tempo map below. */
    const TIMELINE = { tempo: 97, changes: [{ id: 'slower', beat: 6, tempo: 71, curve: 'instant' as const }] };

    beforeEach(() => {
        fillAudioEngineToken();
        restoreTransportSnapshot({ tempo: TIMELINE.tempo });
        restoreTimelineMapSnapshot({ tempoMap: { changes: TIMELINE.changes } });
        configureOfflinePpqEndpointProjection({
            project: projectPpqEndpoints,
            resolveTempoAtBeat: ({ defaultTempo: tempo }) => tempo,
            beatAtSecondsFromAnchor,
        });
        adjustmentLayerStore.set({ layers: LAYERS });
    });

    afterEach(() => {
        adjustmentLayerStore.set({ layers: [] });
        restoreTransportSnapshot({ tempo: 120 });
        restoreTimelineMapSnapshot({ tempoMap: { changes: [] } });
    });

    /** The layers a render ending at `endBeat` takes as moving, classified over `spanEndBeat`. */
    function movingLayers(spanEndBeat: number): number {
        return LAYERS.filter((subject) => steadyOver(subject, spanEndBeat) === false).length;
    }

    it('counts the layers an isolated subgraph render classifies as moving over its own end', () => {
        for (const endBeat of END_BEATS) {
            expect({
                endBeat,
                renderClass: readOfflineAdjustmentRenderClass({ endBeat, route: 'subgraph', timeline: TIMELINE }),
            }).toEqual({
                endBeat,
                renderClass: movingLayers(endBeat),
            });
        }
    });

    it('does not classify movement at an unrelated tempo change outside the render', () => {
        adjustmentLayerStore.set({ layers: [layer('late', [region(16, 24)])] });
        const timeline = { tempo: 120, changes: [{ id: 'future', beat: 32, tempo: 60, curve: 'instant' as const }] };
        expect(readOfflineAdjustmentRenderClass({ endBeat: 8, route: 'mixdown', timeline })).toBe(0);
    });

    it('classifies a fade reached after an acceleration at beat zero', () => {
        adjustmentLayerStore.set({ layers: [layer('fade', [region(6, 8, 2)])] });
        const timeline = { tempo: 120, changes: [{ id: 'fast', beat: 0, tempo: 240, curve: 'instant' as const }] };
        expect(readOfflineAdjustmentRenderClass({ endBeat: 8, route: 'mixdown', timeline })).toBe(1);
    });

    it('classifies the frame-rounded end on the preview document’s tempo map', () => {
        const preview = {
            tempo: 120,
            changes: [{ id: 'start', beat: 0, tempo: 127, curve: 'instant' as const }],
        };
        const live = { tempo: 120, changes: [] };
        restoreTransportSnapshot({ tempo: live.tempo });
        restoreTimelineMapSnapshot({ tempoMap: { changes: live.changes } });
        adjustmentLayerStore.set({ layers: [layer('late', [region(16, 24)])] });
        const read = (endBeat: number, timeline: typeof preview) =>
            readOfflineAdjustmentRenderClass({ endBeat, route: 'mixdown', timeline });
        // At 127 BPM, beat 16 lands at frame 362834.646 and the render rounds to 362835.
        expect(
            projectPpqEndpoints({
                startPpq: 0,
                endPpq: 16,
                defaultTempo: preview.tempo,
                sampleRate: 48_000,
                changes: preview.changes,
            }).durationSamples
        ).toBe(362_835);
        expect([read(8, live), read(16, live)]).toEqual([0, 0]);
        expect([read(8, preview), read(16, preview)]).toEqual([0, 1]);
    });

    it('reads zero for every end with no layer that can move', () => {
        adjustmentLayerStore.set({ layers: [LAYERS[0]!] });
        expect(readOfflineAdjustmentRenderClass({ endBeat: 64, route: 'mixdown', timeline: TIMELINE })).toBe(0);
    });
});
