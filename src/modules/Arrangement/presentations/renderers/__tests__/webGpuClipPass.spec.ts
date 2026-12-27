import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { applyTimelineTestTokens, removeTimelineTestTokens } from '../../../__tests__/timelineThemeTokens';
import { type ClipRenderModel, type TimelineRenderModel } from '../../../models/TimelineRenderModel';
import { readTimelinePalette } from '../timelinePalette';
import { createWebGpuClipPass } from '../webGpuClipPass';
import { createQuadBatch, FLOATS_PER_VERTEX, VERTICES_PER_QUAD } from '../webGpuQuadBatch';

const CLIP_COLOR = '#446688';

const clip: ClipRenderModel = {
    id: 'clip',
    startBeat: 0,
    endBeat: 8,
    name: '',
    type: 'audio',
    color: CLIP_COLOR,
    muted: false,
    midiNotes: [],
    fadeInBeats: 2,
    fadeOutBeats: 0,
};

const model: TimelineRenderModel = {
    dataDirty: false,
    tracks: [],
    playheadPosition: 0,
    viewportStartBeat: 0,
    viewportEndBeat: 16,
    beatsPerPixel: 1 / 25,
    pixelsPerBeat: 25,
    selectedClipId: null,
    selectedClipIds: [],
    selectedTrackId: null,
    scrollY: 0,
    trackHeight: 80,
    tempo: 120,
    timeSignatureNumerator: 4,
    timeSignatureDenominator: 4,
};

describe('createWebGpuClipPass', () => {
    beforeEach(applyTimelineTestTokens);
    afterEach(removeTimelineTestTokens);

    it('draws a fade line in its own ink right after the wedge in the lane colour', () => {
        const palette = readTimelinePalette();
        // Room for the placeholder bars under the fade, up to 80 of them.
        const batch = createQuadBatch(256, 256);
        batch.begin(400, 200);
        const pass = createWebGpuClipPass({
            batch,
            model,
            palette,
            width: 400,
            dpr: 1,
            view: { viewportStartBeat: model.viewportStartBeat, pixelsPerBeat: model.pixelsPerBeat, dpr: 1 },
            now: 0,
            addLabel: vi.fn(),
            binStep: 1,
        });

        pass.drawClip(
            clip,
            { color: CLIP_COLOR, muted: false, ground: 'lane', top: 40, height: 80 },
            {
                used: { notes: 0, waveform: 0, hints: 0 },
                allowed: null,
            }
        );

        // The wedge and its line are the last two quads of a clip that is neither looped nor selected.
        const floatsPerQuad = FLOATS_PER_VERTEX * VERTICES_PER_QUAD;
        const colorOfQuad = (quad: number) => [
            ...batch.data.subarray(quad * floatsPerQuad + 2, quad * floatsPerQuad + 5),
        ];
        const channels = (ink: readonly number[]) => ink.slice(0, 3).map((channel) => Math.fround(channel));
        expect(colorOfQuad(batch.count - 2)).toEqual(channels(palette.lane.rgba));
        expect(colorOfQuad(batch.count - 1)).toEqual(channels(palette.clipInk(CLIP_COLOR, 'rest').content.rgba));
    });
});
