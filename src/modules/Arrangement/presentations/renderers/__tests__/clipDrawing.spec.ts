import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { type Rgba } from '#/utils/UI/signalInk';

import {
    applyShippedTheme,
    applyTimelineTestTokens,
    removeShippedTheme,
    removeTimelineTestTokens,
} from '../../../__tests__/timelineThemeTokens';
import { resolveMidiClipFrame } from '../../../models/InlineMidiGeometry';
import { type ClipRenderModel, type TimelineRenderModel } from '../../../models/TimelineRenderModel';
import { drawClip as drawClipInRow } from '../clipDrawing';
import { computeClipLabelLayout } from '../clipLabel';
import { readTimelinePalette } from '../timelinePalette';
import { type ClipStacking, getRowStacking } from '../timelineRows';

type GetCachedAudioBufferMock = (input: { bufferId: string }) => AudioBuffer | null;

type GetCachedAudioBufferWaveformPeaksMock = (input: {
    bufferId: string;
    numBins: number;
    startSample?: number;
    endSample?: number;
}) => Float32Array;

const mocks = vi.hoisted(() => ({
    getCachedAudioBuffer: vi.fn<GetCachedAudioBufferMock>(),
    getCachedAudioBufferWaveformPeaks: vi.fn<GetCachedAudioBufferWaveformPeaksMock>(),
}));

vi.mock('#/modules/AudioEngine/useCases', () => ({
    getCachedAudioBuffer: mocks.getCachedAudioBuffer,
    getCachedAudioBufferWaveformPeaks: mocks.getCachedAudioBufferWaveformPeaks,
}));

/** The three colour channels of an ink, as the bytes a CSS `rgba()` lists. */
const byteChannels = ([red, green, blue]: Rgba): string =>
    `${Math.round(red * 255)}, ${Math.round(green * 255)}, ${Math.round(blue * 255)}`;

/** `drawClip` with its row spelled out as arguments, as the cases below read best. */
const drawClip = (
    ctx: CanvasRenderingContext2D,
    clip: ClipRenderModel,
    model: TimelineRenderModel,
    trackY: number,
    trackHeight: number,
    trackMuted?: boolean,
    now?: number,
    stacking?: ClipStacking
): void => {
    drawClipInRow({ ctx, model }, clip, { trackY, trackHeight, trackMuted, now, ground: 'lane' }, stacking);
};

const create_test_audio_buffer = (sampleRate = 48_000, length = 96_000): AudioBuffer => {
    const channel_data = new Float32Array(length);
    return {
        copyFromChannel: (destination, _channel_number, start_in_channel = 0) => {
            destination.set(channel_data.subarray(start_in_channel, start_in_channel + destination.length));
        },
        copyToChannel: (source, _channel_number, start_in_channel = 0) => {
            channel_data.set(source, start_in_channel);
        },
        duration: channel_data.length / sampleRate,
        getChannelData: () => channel_data,
        length: channel_data.length,
        numberOfChannels: 1,
        sampleRate,
    };
};

const create_test_model = (overrides: Partial<TimelineRenderModel> = {}): TimelineRenderModel => ({
    dataDirty: false,
    tracks: [],
    selectedTrackId: null,
    selectedClipId: null,
    selectedClipIds: [],
    playheadPosition: 0,
    viewportStartBeat: 0,
    viewportEndBeat: 16,
    beatsPerPixel: 1 / 25,
    pixelsPerBeat: 25,
    trackHeight: 40,
    scrollY: 0,
    tempo: 120,
    timeSignatureNumerator: 4,
    timeSignatureDenominator: 4,
    ...overrides,
});

const create_audio_clip = (overrides: Partial<ClipRenderModel> = {}): ClipRenderModel => ({
    id: 'audio-clip-1',
    startBeat: 2,
    endBeat: 6,
    name: 'Audio Clip',
    color: '#000',
    type: 'audio',
    muted: false,
    midiNotes: [],
    audioBufferId: 'buf-1',
    audioOffsetBeats: 1,
    stretchRatio: 2,
    stretchMode: 'timestretch',
    loopEnabled: false,
    loopLength: undefined,
    midiOffsetBeats: 0,
    fadeInBeats: 0,
    fadeOutBeats: 0,
    ...overrides,
});

describe('drawClip (Coordinate Conventions)', () => {
    let mockCtx: any;

    beforeEach(() => {
        vi.clearAllMocks();
        mocks.getCachedAudioBuffer.mockReturnValue(null);
        mocks.getCachedAudioBufferWaveformPeaks.mockReturnValue(new Float32Array());
        mockCtx = {
            beginPath: vi.fn(),
            closePath: vi.fn(),
            roundRect: vi.fn(),
            fill: vi.fn(),
            strokeStyle: '',
            fillStyle: '',
            shadowColor: '',
            shadowBlur: 0,
            shadowOffsetY: 0,
            stroke: vi.fn(),
            moveTo: vi.fn(),
            lineTo: vi.fn(),
            rect: vi.fn(),
            clearRect: vi.fn(),
            clip: vi.fn(),
            save: vi.fn(),
            restore: vi.fn(),
            fillRect: vi.fn(),
            createLinearGradient: vi.fn().mockReturnValue({ addColorStop: vi.fn() }),
            arc: vi.fn(),
            measureText: vi.fn().mockReturnValue({ width: 10 }),
            translate: vi.fn(),
            setLineDash: vi.fn(),
            fillText: vi.fn(),
        };
    });

    it('draws notes using clip-relative coordinates, regardless of the clip absolute startBeat', () => {
        const clip: ClipRenderModel = {
            id: 'c1',
            startBeat: 8, // Clip starts at beat 8 on timeline
            endBeat: 12,
            name: 'Test Clip',
            type: 'midi',
            midiNotes: [
                {
                    id: 'n1',
                    clipId: 'c1',
                    startBeat: 0, // Clip-relative
                    duration: 1,
                    pitch: 60,
                    velocity: 100,
                },
            ],
            isSelected: false,
            color: '#000',
            trackId: 't1',
            opacity: 1,
            audioBufferId: null,
            loopEnabled: false,
            loopLength: null,
            midiOffsetBeats: 0,
        } as any;

        const model = create_test_model();

        const trackY = 100;
        const trackHeight = 10;

        drawClip(mockCtx, clip, model, trackY, trackHeight);

        // The note should be drawn at the very beginning of the clip visual bounds.
        // x = (8 - 0) * 25 = 200 (clipX)
        // w = (12 - 8) * 25 = 100 (clipW)
        // nx = 200 + (0 / 4) * 100 = 200

        // Because trackHeight = 10 (<= 24), it is inline, so it draws using roundRect
        const noteCall = mockCtx.roundRect.mock.calls.find((args: any[]) => args[0] === 200 && args[2] <= 100);
        expect(noteCall).toBeTruthy();
        expect(noteCall[0]).toBe(200);
    });

    describe('inline MIDI editing', () => {
        const inlineClip = (overrides: Partial<ClipRenderModel>): ClipRenderModel => ({
            id: 'c1',
            startBeat: 8,
            endBeat: 12,
            name: 'Inline',
            type: 'midi',
            color: '#000',
            muted: false,
            midiNotes: [],
            isInlineEditing: true,
            fadeInBeats: 0,
            fadeOutBeats: 0,
            ...overrides,
        });

        it('places a note of a clip that starts at beat 8 by its offset and clip-relative beat', () => {
            const clip = inlineClip({
                midiOffsetBeats: 1,
                midiNotes: [{ id: 'n1', startBeat: 1.5, duration: 1, pitch: 60, velocity: 100 }],
            });

            drawClip(mockCtx, clip, create_test_model(), 0, 80);

            // x = 8 * 25 = 200, w = 4 * 25 = 100; relStart = 1.5 - 1 = 0.5 beat => 200 + 0.5 / 4 * 100.
            const noteCall = mockCtx.roundRect.mock.calls.find((args: number[]) => args[0] === 212.5);
            expect(noteCall?.[2]).toBe(25);
        });

        it('leaves the name off while the notes are edited', () => {
            drawClip(mockCtx, inlineClip({}), create_test_model(), 0, 80);

            expect(mockCtx.fillText).not.toHaveBeenCalled();
        });

        it('edges a note on the left only, as the other renderer does', () => {
            const clip = inlineClip({
                midiNotes: [{ id: 'n1', startBeat: 0, duration: 1, pitch: 60, velocity: 100 }],
            });

            drawClip(mockCtx, clip, create_test_model(), 0, 80);

            const [x, y, , height] = mockCtx.roundRect.mock.calls.find((args: number[]) => args[2] === 25)!;
            expect(mockCtx.fillRect).toHaveBeenCalledWith(x, y, 1, height);
            // No outline round the note, which would edge all four sides. The pitch grid's strokes come first.
            const noteTraced = Math.max(...mockCtx.roundRect.mock.invocationCallOrder);
            expect(mockCtx.stroke.mock.invocationCallOrder.filter((order: number) => order > noteTraced)).toEqual([]);
        });

        describe('the edge between touching notes', () => {
            beforeEach(applyTimelineTestTokens);
            afterEach(removeTimelineTestTokens);

            it('is the lane’s ink on a muted clip and the clip’s edge ink otherwise', () => {
                const palette = readTimelinePalette();
                const midiNotes = [{ id: 'n1', startBeat: 0, duration: 1, pitch: 60, velocity: 100 }];
                const edges: string[] = [];
                mockCtx.fillRect.mockImplementation((_x: number, _y: number, width: number) => {
                    if (width === 1) {
                        edges.push(mockCtx.fillStyle);
                    }
                });

                drawClip(mockCtx, inlineClip({ midiNotes, muted: true }), create_test_model(), 0, 80);
                drawClip(mockCtx, inlineClip({ midiNotes }), create_test_model(), 0, 80);

                expect(edges).toEqual([palette.lane.css, palette.clipInk('#000', 'rest').edge.css]);
            });
        });

        it('keeps a note of a crowded pitch window a device pixel tall', () => {
            const midiNotes = [0, 119].map((pitch) => ({
                id: `n${pitch}`,
                startBeat: 0,
                duration: 1,
                pitch,
                velocity: 100,
            }));

            drawClip(mockCtx, inlineClip({ midiNotes }), create_test_model(), 0, 40);

            const heights = mockCtx.roundRect.mock.calls
                .filter((args: number[]) => args[2] === 25)
                .map((args: number[]) => args[3]);
            expect(heights).toEqual([1, 1]);
        });

        it('draws the pitch grid for an inline clip with no notes', () => {
            drawClip(mockCtx, inlineClip({}), create_test_model(), 0, 80);

            // The grid backdrop covers the note area (padding 2 inside an 80px track) and the 12 rows of the octave from middle C are ruled by 13 lines.
            expect(mockCtx.fillRect).toHaveBeenCalledWith(200, 2, 100, 76);
            expect(mockCtx.moveTo.mock.calls.filter(([x, y]: [number, number]) => x === 200 && y >= 2)).toHaveLength(
                13
            );
        });

        it('draws no pitch grid for a non-inline clip with no notes', () => {
            drawClip(mockCtx, inlineClip({ isInlineEditing: false }), create_test_model(), 0, 80);

            expect(mockCtx.fillRect).not.toHaveBeenCalledWith(200, 2, 100, 76);
        });

        it('keeps the preview note placement for a non-inline clip', () => {
            const clip = inlineClip({
                isInlineEditing: false,
                midiOffsetBeats: 1,
                midiNotes: [{ id: 'n1', startBeat: 1.5, duration: 1, pitch: 60, velocity: 100 }],
            });

            drawClip(mockCtx, clip, create_test_model(), 0, 80);

            // Preview area starts 18px under the clip's top at 1 and stops 3px above its bottom at 77: height 55,
            // split in two rows for a single pitch, and the note takes the lower one, from y = 46 on whole pixels.
            // The clip's edge at 200 stays put and the offset of 12.5 rounds to 13; the right edge
            // 237.5 ends the bar at 237.
            const noteCall = mockCtx.fillRect.mock.calls.find((args: number[]) => args[0] === 213);
            expect(noteCall).toEqual([213, 46, 24, 28]);
        });
    });

    describe('clips with nothing loaded', () => {
        const unloadedClip = (overrides: Partial<ClipRenderModel>): ClipRenderModel => ({
            id: 'c1',
            startBeat: 8,
            endBeat: 12,
            name: 'Take',
            type: 'midi',
            color: '#000',
            muted: false,
            midiNotes: [],
            fadeInBeats: 0,
            fadeOutBeats: 0,
            ...overrides,
        });

        it('draws the body, top edge and name of a MIDI clip without notes, and no bars', () => {
            drawClip(mockCtx, unloadedClip({}), create_test_model(), 0, 80);

            expect(mockCtx.fill).toHaveBeenCalled();
            expect(mockCtx.fillRect).toHaveBeenCalledWith(200, 1, 99, 1);
            expect(mockCtx.fillText).toHaveBeenCalledWith('Take', expect.any(Number), expect.any(Number));
            // Bars are the only strokes an unselected, unlooped clip could make.
            expect(mockCtx.stroke).not.toHaveBeenCalled();
        });

        it('draws placeholder bars for an audio clip still loading', () => {
            drawClip(mockCtx, unloadedClip({ type: 'audio', audioBufferId: 'buf-1' }), create_test_model(), 0, 80);

            expect(mockCtx.stroke).toHaveBeenCalledTimes(1);
        });
    });

    it('draws the clip name at the shared label geometry', () => {
        const clip = {
            id: 'c1',
            startBeat: 8,
            endBeat: 12,
            name: 'Lead Vox',
            type: 'audio',
            midiNotes: [],
            isSelected: false,
            color: '#000',
            trackId: 't1',
            opacity: 1,
            audioBufferId: null,
            loopEnabled: false,
            loopLength: null,
            midiOffsetBeats: 0,
            fadeInBeats: 0,
            fadeOutBeats: 0,
        } as unknown as ClipRenderModel;

        // x = (8 - 0) * 25 = 200, w = (12 - 8) * 25 = 100, trackY = 48.
        drawClip(mockCtx, clip, create_test_model(), 48, 60);

        const layout = computeClipLabelLayout({ clipXCssPx: 200, clipWidthCssPx: 100, trackYCssPx: 48 });
        expect(mockCtx.fillText).toHaveBeenCalledWith('Lead Vox', layout.xCssPx, layout.baselineYCssPx);
    });

    it('ends a name too long for its clip in an ellipsis and keeps the linked mark in front', () => {
        mockCtx.measureText.mockImplementation((text: string) => ({ width: text.length * 10 }));
        const clip: ClipRenderModel = {
            id: 'c1',
            startBeat: 8,
            endBeat: 12,
            name: 'Lead Vocal Double',
            type: 'audio',
            color: '#000',
            muted: false,
            midiNotes: [],
            isLinkedInstance: true,
            fadeInBeats: 0,
            fadeOutBeats: 0,
        };

        drawClip(mockCtx, clip, create_test_model(), 48, 60);

        // 100 px wide leaves 88 for the name: seven characters and the ellipsis.
        expect(mockCtx.fillText).toHaveBeenCalledWith('⧉ Lead…', 206, 62);
    });

    it('draws no clip name once the clip is narrower than its own insets', () => {
        const clip = {
            id: 'c1',
            startBeat: 8,
            // 0.4 beats × 25 px/beat = 10 px wide, below the 12 px of inset.
            endBeat: 8.4,
            name: 'Lead Vox',
            type: 'audio',
            midiNotes: [],
            isSelected: false,
            color: '#000',
            trackId: 't1',
            opacity: 1,
            audioBufferId: null,
            loopEnabled: false,
            loopLength: null,
            midiOffsetBeats: 0,
            fadeInBeats: 0,
            fadeOutBeats: 0,
        } as unknown as ClipRenderModel;

        drawClip(mockCtx, clip, create_test_model(), 48, 60);

        const nameCalls = mockCtx.fillText.mock.calls.filter((args: unknown[]) => args[0] === 'Lead Vox');
        expect(nameCalls).toEqual([]);
    });

    describe('closely packed preview notes', () => {
        /** One pitch every `spacing` beats; the clips here are 25 px a beat. */
        const packed = (spacing: number, beats = 8) =>
            Array.from({ length: Math.round(beats / spacing) }, (_unused, index) => ({
                id: `hat-${index}`,
                pitch: 60,
                velocity: 100,
                startBeat: index * spacing,
                duration: spacing / 2,
            }));
        const hats = (overrides: Partial<ClipRenderModel>): ClipRenderModel => ({
            id: 'hats',
            startBeat: 0,
            endBeat: 8,
            name: 'Hats',
            type: 'midi',
            color: '#000',
            muted: false,
            midiNotes: [],
            fadeInBeats: 0,
            fadeOutBeats: 0,
            ...overrides,
        });
        /** The note and band fills: those in the content ink inside the preview note area. */
        const drawn = (clip: ClipRenderModel, viewportStartBeat = 0, pixelsPerBeat = 25) => {
            const content = readTimelinePalette().clipInk('#000', 'rest').content.css;
            const { contentTop, contentHeight } = resolveMidiClipFrame(false, 0, 0, 0, 80);
            // Row edges are fractions, so the foot of the lowest row can land a rounding error outside.
            const foot = contentTop + contentHeight + 1e-6;
            const shapes: { x: number; width: number; alpha: number }[] = [];
            mockCtx.fillRect = vi.fn((x: number, y: number, width: number, height: number) => {
                if (mockCtx.fillStyle === content && y >= contentTop - 1e-6 && y + height <= foot) {
                    shapes.push({ x, width, alpha: Math.round(mockCtx.globalAlpha * 1000) / 1000 });
                }
            });
            const view = { viewportStartBeat, viewportEndBeat: viewportStartBeat + 16, pixelsPerBeat };
            drawClip(mockCtx, clip, create_test_model(view), 0, 80);
            return shapes;
        };
        /** A grace note 1 px before a note of `duration` beats, at 20 px a beat. */
        const graced = (duration: number) => [
            { id: 'grace', pitch: 60, velocity: 100, startBeat: 0, duration: 0.02 },
            { id: 'held', pitch: 60, velocity: 100, startBeat: 0.05, duration },
        ];
        const full = (shapes: ReturnType<typeof drawn>) => shapes.filter((shape) => shape.alpha === 1);
        const bar = (x: number, width: number) => ({
            x: expect.closeTo(x, 6),
            width: expect.closeTo(width, 6),
            alpha: 1,
        });

        it('keeps a held note at full strength beside a grace note', () => {
            const shapes = drawn(hats({ endBeat: 16, midiNotes: graced(8) }), 0, 20);

            expect(full(shapes)).toEqual([bar(1, 160)]);
            // The grace note, a pixel before it, is the merged shape.
            expect(shapes.filter((shape) => shape.alpha === 0.74)).toEqual([
                expect.objectContaining({ x: 0, width: 1 }),
            ]);
        });

        it('keeps a held note in each pass of a loop', () => {
            const clip = hats({ endBeat: 16, loopEnabled: true, loopLength: 8, midiNotes: graced(8) });

            // The note runs 1 px past its pass and wraps to the head, so each bar stops at its pass end;
            // the clip is drawn 1 px short of its end, which cuts the second pass there.
            expect(full(drawn(clip, 0, 20))).toEqual([bar(1, 158), bar(161, 158)]);
        });

        it('cuts a held note to a loop shorter than it, which crowded hits fill as one shape', () => {
            const clip = hats({ endBeat: 16, loopEnabled: true, loopLength: 0.1, midiNotes: graced(8) });

            expect(drawn(clip, 0, 20)).toEqual([{ x: 0, width: 319, alpha: 0.74 }]);
        });

        it('sounds a held note once in each pass wherever the view starts', () => {
            const clip = hats({ endBeat: 64, loopEnabled: true, loopLength: 1, midiNotes: graced(8) });
            const covering = (beat: number, viewportStartBeat: number) => {
                const x = (beat - viewportStartBeat) * 20;
                return full(drawn(clip, viewportStartBeat, 20)).filter(
                    (shape) => shape.x <= x && x < shape.x + shape.width
                ).length;
            };

            // An 8 beat note on a 1 beat loop is cut to the loop, so no pass lies over the next.
            expect(covering(40.52, 32)).toBe(1);
            expect(covering(40.52, 40)).toBe(1);
            expect(covering(63.52, 63)).toBe(1);
        });

        it('draws a tiny loop as one shape over the whole view, without reading its notes pass by pass', () => {
            let lengthReads = 0;
            const midiNotes = graced(8).map((note) => ({
                ...note,
                get duration() {
                    lengthReads += 1;
                    return note.duration;
                },
            }));
            const clip = hats({ endBeat: 64, loopEnabled: true, loopLength: 0.002, midiNotes });

            // The view alone spans 8000 passes.
            const shapes = drawn(clip, 40, 20);

            // The clip runs past the view's 320 px on both sides, and only what is in view is drawn,
            // with a pixel of slack.
            expect(shapes).toEqual([{ x: -1, width: 322, alpha: 0.74 }]);
            expect(lengthReads).toBeLessThan(20);
        });

        it('draws the longer of two notes whose loop onsets differ only by rounding', () => {
            const midiNotes = [
                { id: 'short', pitch: 60, velocity: 100, startBeat: 0.1, duration: 0.02 },
                { id: 'near', pitch: 60, velocity: 100, startBeat: 0.15, duration: 0.02 },
                // One loop of 0.96 after `short`: with an offset of 1 both wrap to one onset, a rounding
                // error apart.
                { id: 'long', pitch: 60, velocity: 100, startBeat: 1.06, duration: 0.5 },
            ];
            const clip = hats({
                endBeat: 16,
                loopEnabled: true,
                loopLength: 0.96,
                midiOffsetBeats: 1,
                midiNotes,
            });

            // It starts 1.2 px in, so on the pixel at 1, and lasts 10 px.
            expect(full(drawn(clip, 0, 20)).find((shape) => shape.width > 2)).toEqual(bar(1, 10));
        });

        it('merges notes 0.5 px apart into one shape at the merged strength', () => {
            expect(drawn(hats({ midiNotes: packed(0.02) }))).toEqual([{ x: 0, width: 199, alpha: 0.74 }]);
        });

        it('keeps notes exactly 2 px apart as bars with a pixel between them', () => {
            const shapes = drawn(hats({ midiNotes: packed(0.08) }));

            expect(shapes).toEqual(Array.from({ length: 100 }, (_unused, index) => bar(2 * index, 1)));
        });

        it('leaves notes 3 px apart as they are', () => {
            const shapes = drawn(hats({ midiNotes: packed(0.12) }));

            expect(shapes).toHaveLength(67);
            expect(shapes.every((shape) => shape.alpha === 1)).toBe(true);
        });

        it('keeps a sparse pitch of the same clip at full strength', () => {
            const sparse = [1, 5].map((startBeat) => ({
                id: `kick-${startBeat}`,
                pitch: 72,
                velocity: 100,
                startBeat,
                duration: 1,
            }));

            const shapes = drawn(hats({ midiNotes: [...packed(0.02), ...sparse] }));

            expect(shapes.filter((shape) => shape.width === 25).map((shape) => shape.x)).toEqual([25, 125]);
            expect(shapes.filter((shape) => shape.alpha === 0.74)).toHaveLength(1);
        });

        it.each([
            { loopLength: 1, spacing: 0.02 },
            { loopLength: 0.96, spacing: 0.04 },
        ])('merges one shape across the passes of a loop of $loopLength beats', ({ loopLength, spacing }) => {
            const shapes = drawn(hats({ loopEnabled: true, loopLength, midiNotes: packed(spacing, loopLength) }));

            expect(shapes).toEqual([{ x: 0, width: 199, alpha: 0.74 }]);
        });

        it('draws the same runs at two scroll positions', () => {
            const clip = hats({ endBeat: 96, loopEnabled: true, loopLength: 0.96, midiNotes: packed(0.08, 0.96) });
            /**
             * Every shape between beats 12.02 and 17.98, on screen at both positions, as beats and
             * strength. The window's ends fall between note starts.
             */
            const in_beats = (viewportStartBeat: number) =>
                drawn(clip, viewportStartBeat).flatMap(({ x, width, alpha }) => {
                    const from = Math.max(12.02, x / 25 + viewportStartBeat);
                    const to = Math.min(17.98, (x + width) / 25 + viewportStartBeat);
                    return to > from ? [[from.toFixed(2), to.toFixed(2), alpha]] : [];
                });

            const near = in_beats(10);

            expect(near.length).toBeGreaterThan(70);
            expect(in_beats(12)).toEqual(near);
        });
    });

    describe('drum clip previews', () => {
        const noteArea = resolveMidiClipFrame(false, 0, 0, 0, 80);
        const foot = noteArea.contentTop + noteArea.contentHeight;
        const note = (id: string, pitch: number, startBeat: number, velocity: number) => ({
            id,
            pitch,
            startBeat,
            duration: 0.5,
            velocity,
        });
        const clip = (overrides: Partial<ClipRenderModel>): ClipRenderModel => ({
            id: 'kit',
            startBeat: 0,
            endBeat: 8,
            name: 'Kit',
            type: 'midi',
            color: '#000',
            muted: false,
            midiNotes: [],
            fadeInBeats: 0,
            fadeOutBeats: 0,
            drumNotes: true,
            ...overrides,
        });
        const drawn = (model: ClipRenderModel, viewportStartBeat = 0) => {
            const content = readTimelinePalette().clipInk('#000', 'rest').content.css;
            const shapes: { x: number; top: number; height: number; alpha: number }[] = [];
            mockCtx.fillRect = vi.fn((x: number, y: number, _width: number, height: number) => {
                if (mockCtx.fillStyle === content && y >= noteArea.contentTop - 1e-6 && y + height <= foot + 1e-6) {
                    shapes.push({ x, top: y, height, alpha: Math.round(mockCtx.globalAlpha * 1000) / 1000 });
                }
            });
            const view = { viewportStartBeat, viewportEndBeat: viewportStartBeat + 16, pixelsPerBeat: 25 };
            drawClip(mockCtx, model, create_test_model(view), 0, 80);
            return shapes;
        };
        const standing = (height: number) => ({
            top: expect.closeTo(foot - height, 6),
            height: expect.closeTo(height, 6),
        });

        it('stands every note on the bottom of the note area, as tall as its velocity, whatever its pitch', () => {
            const midiNotes = [note('loud', 36, 0, 127), note('soft', 42, 2, 64), note('other', 50, 4, 127)];

            expect(drawn(clip({ midiNotes }))).toEqual([
                expect.objectContaining(standing(noteArea.contentHeight)),
                // 64/127 of 55 is 27.7 px, drawn as 28 whole ones.
                expect.objectContaining(standing(28)),
                expect.objectContaining(standing(noteArea.contentHeight)),
            ]);
        });

        it('keeps the quietest note 3 px tall', () => {
            expect(drawn(clip({ midiNotes: [note('ghost', 38, 1, 1)] }))).toEqual([
                expect.objectContaining(standing(3)),
            ]);
        });

        it.each([0, 4])('gives each column of a merged run its loudest hit, from beat %d', (viewportStartBeat) => {
            // Notes 0.5 px apart, loud and soft by turns, so every column holds a loud one.
            const midiNotes = Array.from({ length: 400 }, (_unused, index) => ({
                ...note(`hat-${index}`, 42, index * 0.02, index % 2 === 0 ? 127 : 63),
                duration: 0.01,
            }));

            const shapes = drawn(clip({ midiNotes }), viewportStartBeat);

            expect(shapes.filter((shape) => shape.alpha === 0.74)).toEqual([
                expect.objectContaining(standing(noteArea.contentHeight)),
            ]);
        });

        it('leaves a melodic clip on its pitch rows, whatever the velocities', () => {
            const midiNotes = [note('low', 36, 0, 1), note('high', 48, 2, 127)];

            const [low, high] = drawn(clip({ midiNotes, drumNotes: false }));

            // Thirteen rows of 4.2 px in the area from 19 to 74, on whole pixels.
            expect([low?.top, low?.height]).toEqual([70, 4]);
            expect([high?.top, high?.height]).toEqual([19, 4]);
        });
    });

    it('does not stack-overflow when an inline-editing clip has very many notes', () => {
        // Regression: the inline path used Math.min(...notes.map()) / Math.max(...),
        // which throws `RangeError: Maximum call stack size exceeded` once the spread
        // argument count gets large. The fix folds the extent into a single loop.
        const noteCount = 150_000;
        const midiNotes = Array.from({ length: noteCount }, (_unused, index) => ({
            id: `n${index}`,
            clipId: 'big',
            startBeat: (index % 16) / 4,
            duration: 0.25,
            pitch: 36 + (index % 60),
            velocity: 100,
        }));

        const clip: ClipRenderModel = {
            id: 'big',
            startBeat: 0,
            endBeat: 4,
            name: 'Big Clip',
            type: 'midi',
            midiNotes,
            color: '#000',
            muted: false,
            fadeInBeats: 0,
            fadeOutBeats: 0,
            isInlineEditing: true, // forces the inline extent path
        } as any;

        const model: TimelineRenderModel = {
            tracks: [],
            viewportStartBeat: 0,
            viewportEndBeat: 16,
            pixelsPerBeat: 25,
            selectedClipIds: [],
            selectedClipId: null,
        } as any;

        // isInlineEditing:true exercises the padded-extent path that used the spread.
        expect(() => drawClip(mockCtx, clip, model, 0, 30)).not.toThrow();
    });

    describe('fade curves', () => {
        // Clip at beat 2 on a 25 px/beat model: x = 50; a 1.5-beat fade-in is 37.5 px wide.
        const fadeInEdgeCalls = () =>
            mockCtx.lineTo.mock.calls.filter((args: number[]) => args[0] === 87.5 && args[1] === 1);

        it('draws the fade-in edge on an audio clip', () => {
            drawClip(mockCtx, create_audio_clip({ fadeInBeats: 1.5 }), create_test_model(), 0, 40);

            expect(fadeInEdgeCalls()).toHaveLength(2);
        });

        it('draws no fade on a MIDI clip, which plays none', () => {
            drawClip(
                mockCtx,
                create_audio_clip({ type: 'midi', audioBufferId: undefined, fadeInBeats: 1.5, fadeOutBeats: 1.5 }),
                create_test_model(),
                0,
                40
            );

            expect(fadeInEdgeCalls()).toHaveLength(0);
        });

        it('draws partial fade-in and fade-out fill polygons and stroke lines at their normalized gain endpoints', () => {
            // Clip [2, 6] at 25 px/beat: x = 50, w = 100. A 40 px row at 0 -> the clip is y = 1, h = 36.
            // fadeIn 1 beat (25px): startGain 0.5 -> y=19, endGain 1 -> y=1.
            // fadeOut 1 beat (25px): startGain 0.5 -> y=19, endGain 0.25 -> y=28.
            const ops: string[] = [];
            mockCtx.moveTo.mockImplementation((x: number, y: number) => ops.push(`M ${x},${y}`));
            mockCtx.lineTo.mockImplementation((x: number, y: number) => ops.push(`L ${x},${y}`));
            mockCtx.closePath.mockImplementation(() => ops.push('Z'));
            mockCtx.fill.mockImplementation(() => ops.push('FILL'));
            mockCtx.stroke.mockImplementation(() => ops.push('STROKE'));

            drawClip(
                mockCtx,
                create_audio_clip({
                    fadeInBeats: 1,
                    fadeInStartGain: 0.5,
                    fadeOutBeats: 1,
                    fadeOutStartGain: 0.5,
                    fadeOutEndGain: 0.25,
                }),
                create_test_model(),
                0,
                40
            );

            // Fade-in shaded polygon (top-left, top-right, bottom-left at gain 0.5) followed by stroke.
            expect(ops).toContainEqual('M 50,1');
            const fadeInMoveIdx = ops.indexOf('M 50,1');
            expect(ops.slice(fadeInMoveIdx, fadeInMoveIdx + 8)).toEqual([
                'M 50,1',
                'L 75,1',
                'L 50,19',
                'Z',
                'FILL',
                'M 50,19',
                'L 75,1',
                'STROKE',
            ]);

            // Fade-out shaded polygon (top-left, top-right, bottom-right at gain 0.25, bottom-left at gain 0.5) followed by stroke.
            const fadeOutMoveIdx = ops.indexOf('M 125,1');
            expect(ops.slice(fadeOutMoveIdx, fadeOutMoveIdx + 9)).toEqual([
                'M 125,1',
                'L 149,1',
                'L 149,27.64',
                'L 125,19',
                'Z',
                'FILL',
                'M 125,19',
                'L 149,27.64',
                'STROKE',
            ]);
        });
    });

    it('should draw cached audio waveform peaks through AudioEngine owner use cases', () => {
        const buffer = create_test_audio_buffer(48_000, 480_000);
        mocks.getCachedAudioBuffer.mockReturnValue(buffer);
        mocks.getCachedAudioBufferWaveformPeaks.mockReturnValue(new Float32Array([0.1, 0.5, 0.25]));

        drawClip(mockCtx, create_audio_clip(), create_test_model(), 0, 40);

        expect(mocks.getCachedAudioBuffer).toHaveBeenCalledWith({ bufferId: 'buf-1' });
        expect(mocks.getCachedAudioBufferWaveformPeaks).toHaveBeenCalledWith({
            bufferId: 'buf-1',
            numBins: 100,
            startSample: 24_000,
            endSample: 216_000,
        });
    });

    it('requests the clip-start-tempo source window when the map tempo differs from base tempo', () => {
        mocks.getCachedAudioBuffer.mockReturnValue(create_test_audio_buffer(48_000, 480_000));
        drawClip(
            mockCtx,
            create_audio_clip({ clipStartTempo: 90 }),
            create_test_model({
                sourceTimeline: { secondsAtBeat: (beat) => (beat * 2) / 3, beatAtSeconds: (seconds) => seconds * 1.5 },
            }),
            0,
            40
        );
        expect(mocks.getCachedAudioBufferWaveformPeaks).toHaveBeenCalledWith(
            expect.objectContaining({ startSample: 32_000, endSample: 288_000 })
        );
    });

    it('requests canonical PCM and places its bins through the captured tempo map', () => {
        mocks.getCachedAudioBuffer.mockReturnValue(create_test_audio_buffer(48_000, 480_000));
        mocks.getCachedAudioBufferWaveformPeaks.mockReturnValue(new Float32Array([0.1, 0.5, 0.25]));
        const clip = create_audio_clip({
            startBeat: 4,
            endBeat: 8,
            audioOffsetBeats: 12,
            audioOffsetSeconds: 0,
            clipStartTempo: 60,
        });
        const model = create_test_model({
            sourceTimeline: {
                secondsAtBeat: (beat) => {
                    if (beat <= 4) {
                        return beat / 2;
                    }
                    if (beat <= 6) {
                        return 2 + beat - 4;
                    }
                    return 4 + (beat - 6) / 2;
                },
                beatAtSeconds: (seconds) => {
                    if (seconds <= 2) {
                        return seconds * 2;
                    }
                    if (seconds <= 4) {
                        return 4 + seconds - 2;
                    }
                    return 6 + (seconds - 4) * 2;
                },
            },
        });

        drawClip(mockCtx, clip, model, 0, 40);

        expect(mocks.getCachedAudioBufferWaveformPeaks).toHaveBeenCalledWith({
            bufferId: 'buf-1',
            numBins: 100,
            startSample: 0,
            endSample: 288000,
        });
        const waveform = mockCtx.lineTo.mock.calls.filter((args: number[]) => args[1] !== 2.5);
        expect(waveform.slice(0, 3).map((point: number[]) => point[0])).toEqual([100, 125, 150]);
    });

    it('moves a loaded waveform by the scrolled distance without reading the tempo map again', () => {
        mocks.getCachedAudioBuffer.mockReturnValue(create_test_audio_buffer(48_000, 480_000));
        mocks.getCachedAudioBufferWaveformPeaks.mockReturnValue(new Float32Array([0.1, 0.5, 0.25]));
        const clip = create_audio_clip({ startBeat: 4, endBeat: 8 });
        // The tempo halves at beat 6, inside the clip.
        const beatAtSeconds = vi.fn((seconds: number) => (seconds <= 3 ? seconds * 2 : 6 + (seconds - 3)));
        const sourceTimeline = {
            secondsAtBeat: (beat: number) => (beat <= 6 ? beat / 2 : 3 + (beat - 6)),
            beatAtSeconds,
        };
        const draw_at = (viewportStartBeat: number): number[] => {
            mockCtx.lineTo.mockClear();
            const view = { viewportStartBeat, viewportEndBeat: viewportStartBeat + 16, sourceTimeline };
            drawClip(mockCtx, clip, create_test_model(view), 0, 40);
            const waveform = mockCtx.lineTo.mock.calls.filter((args: number[]) => args[1] !== 2.5);
            return waveform.map((point: number[]) => point[0]);
        };

        const first = draw_at(0);
        expect(first).toHaveLength(6);
        expect(beatAtSeconds).toHaveBeenCalled();
        beatAtSeconds.mockClear();

        expect(draw_at(2)).toEqual(first.map((x) => x - 50));
        expect(beatAtSeconds).not.toHaveBeenCalled();
    });

    it('should not read waveform peaks when the cached audio buffer is missing', () => {
        mocks.getCachedAudioBuffer.mockReturnValue(null);

        drawClip(mockCtx, create_audio_clip({ audioBufferId: 'missing-buffer' }), create_test_model(), 0, 40);

        expect(mocks.getCachedAudioBuffer).toHaveBeenCalledWith({ bufferId: 'missing-buffer' });
        expect(mocks.getCachedAudioBufferWaveformPeaks).not.toHaveBeenCalled();
    });

    it('draws the pre-roll as leading silence and shortens the material for a negative offset (#2519)', () => {
        // The issue's worked example: a 2-second clip (4 beats at 120 BPM) at
        // audioOffsetBeats = -1. Heard, per the scheduler's pre-roll: 0.5 s of
        // silence, then the file's first 1.5 s. Drawn: the same thing — 1 beat
        // (25 px) of leading silence before the waveform, which then shows
        // source samples 0..72_000 (1.5 s at 48 kHz), not the full 96_000 the
        // clip width would hold. Pre-fix, the clamp hid the pre-roll entirely
        // and the drawn span covered material that never sounds.
        mocks.getCachedAudioBuffer.mockReturnValue(create_test_audio_buffer());
        mocks.getCachedAudioBufferWaveformPeaks.mockReturnValue(new Float32Array([0.5]));

        // Clip beats 2..6 at 25 px/beat → x = 50, w = 100.
        const clip = create_audio_clip({ audioOffsetBeats: -1, stretchRatio: 1 });
        drawClip(mockCtx, clip, create_test_model(), 0, 40);

        expect(mocks.getCachedAudioBufferWaveformPeaks).toHaveBeenCalledWith({
            bufferId: 'buf-1',
            numBins: 75, // 100 px minus the 25 px pre-roll
            startSample: 0,
            endSample: 72_000,
        });

        // The waveform polygon starts after the pre-roll. The only other
        // lineTo drawClip issues here is the top-edge highlight at y = 2.5,
        // so these two calls are the up- and down-sweep of the one bin.
        const waveformLineTos = mockCtx.lineTo.mock.calls.filter((args: number[]) => args[1] !== 2.5);
        expect(waveformLineTos).toHaveLength(2);
        for (const [xCoord] of waveformLineTos) {
            expect(xCoord).toBeCloseTo(50 + 25); // clip x + pre-roll, where that beat lies
        }
    });

    it('draws no waveform when the pre-roll swallows the whole clip', () => {
        // Offset -5 beats against a 4-beat clip: the scheduler's playDuration
        // is <= 0 and it starts no source, so there is no audible span to draw.
        mocks.getCachedAudioBuffer.mockReturnValue(create_test_audio_buffer());

        const clip = create_audio_clip({ audioOffsetBeats: -5, stretchRatio: 1 });
        drawClip(mockCtx, clip, create_test_model(), 0, 40);

        expect(mocks.getCachedAudioBufferWaveformPeaks).not.toHaveBeenCalled();
    });

    it('asks for at most 600 bins of a clip wider than that', () => {
        mocks.getCachedAudioBuffer.mockReturnValue(create_test_audio_buffer(48_000, 4_800_000));
        mocks.getCachedAudioBufferWaveformPeaks.mockReturnValue(new Float32Array([0.5]));
        const clip = create_audio_clip({ startBeat: 0, endBeat: 64 });

        drawClip(mockCtx, clip, create_test_model({ viewportEndBeat: 64 }), 0, 40);

        expect(mocks.getCachedAudioBufferWaveformPeaks).toHaveBeenCalledWith(expect.objectContaining({ numBins: 600 }));
    });

    it('keeps a zero offset drawing the full clip width with no leading silence', () => {
        // Anchor for the non-negative path: identical window and geometry to
        // the pre-fix renderer (offset 0 → start 0, full 2 s of material,
        // waveform starting on the clip's first beat).
        mocks.getCachedAudioBuffer.mockReturnValue(create_test_audio_buffer());
        mocks.getCachedAudioBufferWaveformPeaks.mockReturnValue(new Float32Array([0.5]));

        const clip = create_audio_clip({ audioOffsetBeats: 0, stretchRatio: 1 });
        drawClip(mockCtx, clip, create_test_model(), 0, 40);

        expect(mocks.getCachedAudioBufferWaveformPeaks).toHaveBeenCalledWith({
            bufferId: 'buf-1',
            numBins: 100,
            startSample: 0,
            endSample: 96_000,
        });

        // The waveform starts on the clip's first beat: no leading gap.
        const firstWaveformLineTo = mockCtx.lineTo.mock.calls.find((args: number[]) => args[1] !== 2.5);
        expect(firstWaveformLineTo![0]).toBeCloseTo(50); // beat 2
    });

    describe('loop seam markers on anchored slipped clips (#9136)', () => {
        it('draws loop seam markers on the anchor grid instead of clip.startBeat + loopLength', () => {
            mockCtx.setLineDash = vi.fn();
            const clip: ClipRenderModel = {
                id: 'c-loop',
                startBeat: 8,
                endBeat: 16,
                name: 'Slipped Loop',
                type: 'midi',
                color: '#000',
                muted: false,
                midiNotes: [],
                loopEnabled: true,
                loopLength: 4,
                loopOriginBeat: 5,
                midiOffsetBeats: 3,
                fadeInBeats: 0,
                fadeOutBeats: 0,
            };

            drawClip(mockCtx, clip, create_test_model(), 0, 40);

            // Seams sit at beats 9 and 13 (225px and 325px at 25px/beat), NOT beat 12 (300px).
            const seamXs = mockCtx.moveTo.mock.calls
                .filter((args: number[]) => args[1] === 1)
                .map((args: number[]) => args[0]);
            expect(seamXs).toEqual([225, 325]);
        });

        it('draws an interior loop seam even when loopLength equals the clip duration', () => {
            mockCtx.setLineDash = vi.fn();
            const clip: ClipRenderModel = {
                id: 'c-loop-one-bar',
                startBeat: 8,
                endBeat: 12,
                name: 'One Bar Slipped',
                type: 'midi',
                color: '#000',
                muted: false,
                midiNotes: [],
                loopEnabled: true,
                loopLength: 4,
                loopOriginBeat: 5,
                midiOffsetBeats: 3,
                fadeInBeats: 0,
                fadeOutBeats: 0,
            };

            drawClip(mockCtx, clip, create_test_model(), 0, 40);

            // Seam sits at beat 9 (225px at 25px/beat) strictly inside (8, 12).
            const seamXs = mockCtx.moveTo.mock.calls
                .filter((args: number[]) => args[1] === 1)
                .map((args: number[]) => args[0]);
            expect(seamXs).toEqual([225]);
        });

        it('draws triplet slipped loop seams on the anchor grid', () => {
            mockCtx.setLineDash = vi.fn();
            const clip: ClipRenderModel = {
                id: 'c-triplet',
                startBeat: 0,
                endBeat: 1,
                name: 'Triplet',
                type: 'midi',
                color: '#000',
                muted: false,
                midiNotes: [],
                loopEnabled: true,
                loopLength: 1 / 3,
                loopOriginBeat: -1 / 9,
                midiOffsetBeats: 1 / 9,
                fadeInBeats: 0,
                fadeOutBeats: 0,
            };

            drawClip(mockCtx, clip, create_test_model({ pixelsPerBeat: 90 }), 0, 40);

            const seamXs = mockCtx.moveTo.mock.calls
                .filter((args: number[]) => args[1] === 1)
                .flatMap((args: number[]) => (args[0] === undefined ? [] : [Math.round(args[0] * 100) / 100]));
            expect(seamXs).toEqual([20, 50, 80]);
        });

        it('draws no interior seams for an unanchored clip with loopLength undefined', () => {
            mockCtx.setLineDash = vi.fn();
            const clip: ClipRenderModel = {
                id: 'c-unanchored',
                startBeat: 8,
                endBeat: 12,
                name: 'No Length',
                type: 'midi',
                color: '#000',
                muted: false,
                midiNotes: [],
                loopEnabled: true,
                midiOffsetBeats: 3,
                fadeInBeats: 0,
                fadeOutBeats: 0,
            };

            drawClip(mockCtx, clip, create_test_model(), 0, 40);

            const seamXs = mockCtx.moveTo.mock.calls.filter((args: number[]) => args[1] === 1);
            expect(seamXs).toEqual([]);
        });

        it('draws the single interior loop seam at beat 12 for a left-trimmed looped MIDI clip (#9343)', () => {
            mockCtx.setLineDash = vi.fn();
            const clip: ClipRenderModel = {
                id: 'c-9343',
                startBeat: 9,
                endBeat: 16,
                name: 'Left-Trimmed Loop',
                type: 'midi',
                color: '#000',
                muted: false,
                midiNotes: [],
                loopEnabled: true,
                loopLength: 4,
                loopOriginBeat: 0,
                midiOffsetBeats: 1,
                fadeInBeats: 0,
                fadeOutBeats: 0,
            };

            drawClip(mockCtx, clip, create_test_model(), 0, 40);

            // Seam sits at beat 12 (300px at 25px/beat), NOT beat 13 (325px).
            const seamXs = mockCtx.moveTo.mock.calls
                .filter((args: number[]) => args[1] === 1)
                .map((args: number[]) => args[0]);
            expect(seamXs).toEqual([300]);
        });
    });
});

describe('drawClip outlines and names', () => {
    type Stroke = { color: string; dash: number[]; box: number[]; alpha: number };

    const recording_ctx = () => {
        const strokes: Stroke[] = [];
        const texts: { text: string; color: string; alpha: number }[] = [];
        let box: number[] = [];
        let dash: number[] = [];
        const ctx = {
            globalAlpha: 1,
            fillStyle: '',
            strokeStyle: '',
            lineWidth: 1,
            lineDashOffset: 0,
            font: '',
            beginPath: vi.fn(),
            roundRect: vi.fn((x: number, y: number, w: number, h: number) => {
                box = [x, y, w, h];
            }),
            fill: vi.fn(),
            fillRect: vi.fn(),
            save: vi.fn(),
            restore: vi.fn(),
            clip: vi.fn(),
            translate: vi.fn(),
            moveTo: vi.fn(),
            lineTo: vi.fn(),
            createLinearGradient: vi.fn(() => ({ addColorStop: vi.fn() })),
            measureText: vi.fn(() => ({ width: 10 })),
            setLineDash: vi.fn((next: number[]) => {
                dash = next;
            }),
            stroke: vi.fn(() => {
                strokes.push({ color: ctx.strokeStyle, dash, box, alpha: ctx.globalAlpha });
            }),
            fillText: vi.fn((text: string) => {
                texts.push({ text, color: ctx.fillStyle, alpha: ctx.globalAlpha });
            }),
            arc: vi.fn(),
        };
        const state = () => ({ alpha: ctx.globalAlpha, dash, dashOffset: ctx.lineDashOffset });
        const gradients = ctx.createLinearGradient;
        return { ctx: ctx as unknown as CanvasRenderingContext2D, strokes, texts, state, gradients };
    };
    // Beats 2 to 6 at 25 px a beat on a 40 px row at y 0: the body is x 50, y 2, 100 by 36.
    const clip_of = (overrides: Partial<ClipRenderModel>) =>
        create_audio_clip({ audioBufferId: undefined, ...overrides });
    const selected = create_test_model({ selectedClipIds: ['audio-clip-1'] });

    beforeEach(applyTimelineTestTokens);
    afterEach(() => {
        removeShippedTheme();
        removeTimelineTestTokens();
    });

    it.each([{ isGhost: true }, { isLinkedInstance: true }, { generating: true }])(
        'strokes the ring and the dashes of %o wholly inside the clip, the dashes inside the ring',
        (kind) => {
            const { ctx, strokes } = recording_ctx();

            drawClip(ctx, clip_of(kind), selected, 0, 40);

            const lit = readTimelinePalette().lit.css;
            // Each path runs half the 1.5 px line inside what it outlines.
            expect(strokes.find((stroke) => stroke.dash.length > 0)?.box).toEqual([52.25, 3.25, 94.5, 31.5]);
            expect(strokes.find((stroke) => stroke.color === lit)?.box).toEqual([50.75, 1.75, 97.5, 34.5]);
        }
    );

    it.each([{ isGhost: true }, { isLinkedInstance: true }, { generating: true }])(
        'draws only the ring on a selected 2 px clip with %o',
        (kind) => {
            const { ctx, strokes } = recording_ctx();

            // 0.12 beats at 25 px a beat, less the 1 px gap.
            drawClip(ctx, clip_of({ ...kind, endBeat: 2.12 }), selected, 0, 40);

            expect(strokes.filter((stroke) => stroke.dash.length > 0)).toEqual([]);
            expect(strokes.map((stroke) => stroke.color)).toContain(readTimelinePalette().lit.css);
        }
    );

    // A dark theme's ring is the lit light brought down, or back towards it on a body as bright as this.
    it('rings a selected white clip in its own ring ink, not the lit light, in the dark theme', () => {
        applyShippedTheme('dark');
        const { ctx, strokes } = recording_ctx();

        drawClip(ctx, clip_of({ color: '#ffffff' }), selected, 0, 40);

        const palette = readTimelinePalette();
        const { ring } = palette.clipInk('#ffffff', 'selected');
        expect(ring.css).not.toBe(palette.lit.css);
        expect(strokes.map((stroke) => stroke.color)).toContain(ring.css);
        expect(strokes.map((stroke) => stroke.color)).not.toContain(palette.lit.css);
    });

    it('keeps the dashes of a generating clip in their own ink in the dark theme', () => {
        applyShippedTheme('dark');
        const { ctx, strokes } = recording_ctx();

        drawClip(ctx, clip_of({ generating: true }), create_test_model(), 0, 40);

        const { mark, edge } = readTimelinePalette().clipInk('#000', 'rest');
        expect(mark.css).not.toBe(edge.css);
        expect(strokes.filter((stroke) => stroke.dash.length > 0).map((stroke) => stroke.color)).toEqual([mark.css]);
    });

    it('keeps the dashes on the edge of a clip that is not selected', () => {
        const { ctx, strokes } = recording_ctx();

        drawClip(ctx, clip_of({ isGhost: true }), create_test_model(), 0, 40);

        const dashed = strokes.filter((stroke) => stroke.dash.length > 0);
        expect(dashed.map((stroke) => stroke.box)).toEqual([[50.75, 1.75, 97.5, 34.5]]);
    });

    it.each([{ isLinkedInstance: true }, { generating: true }])(
        'leaves the canvas opaque and undashed after %o on a muted track',
        (kind) => {
            const { ctx, state } = recording_ctx();

            drawClip(ctx, clip_of(kind), selected, 0, 40, true, 1000);

            expect(state()).toEqual({ alpha: 1, dash: [], dashOffset: 0 });
        }
    );

    // The body's path starts at the clip's top, so its height is all that says where it ends.
    it.each([
        { kind: {}, height: 36 },
        { kind: { type: 'midi' as const, isInlineEditing: true }, height: 37 },
    ])('ends the body of a 40 px row $height px under its top, %o', ({ kind, height }) => {
        const { ctx } = recording_ctx();

        drawClip(ctx, clip_of(kind), create_test_model(), 0, 40);

        expect(ctx.roundRect).toHaveBeenCalledWith(50, 0, 99, height, 2);
    });

    it('draws the top line as the first pixel of the rounded body', () => {
        const { ctx } = recording_ctx();

        drawClip(ctx, clip_of({}), create_test_model(), 0, 40);

        expect(ctx.roundRect).toHaveBeenCalledWith(50, 0, 99, 36, 2);
        expect(ctx.fillRect).toHaveBeenCalledWith(50, 1, 99, 1);
        const order = (call: unknown) => vi.mocked(call as () => void).mock.invocationCallOrder[0]!;
        const line = vi.mocked(ctx.fillRect).mock.calls.findIndex((args) => args[0] === 50 && args[3] === 1);
        const lineOrder = vi.mocked(ctx.fillRect).mock.invocationCallOrder[line]!;
        // The body's path is still the current one when it becomes the clip.
        expect(order(ctx.clip)).toBeGreaterThan(order(ctx.roundRect));
        expect(lineOrder).toBeGreaterThan(order(ctx.clip));
        expect(order(ctx.restore)).toBeGreaterThan(lineOrder);
        expect(vi.mocked(ctx.beginPath).mock.invocationCallOrder[1]).toBeGreaterThan(order(ctx.restore));
    });

    /** The alpha of every paint of the clip that covers the row of pixels at `y`. */
    const alphas_on_row = (ctx: CanvasRenderingContext2D, y: number, draw: () => void): number[] => {
        const alphas: number[] = [];
        let offset = 0;
        let path = { top: 0, bottom: 0 };
        const cover = (top: number, bottom: number): void => {
            if (top <= y && y < bottom) {
                alphas.push(ctx.globalAlpha);
            }
        };
        vi.mocked(ctx.translate).mockImplementation((_x, dy) => {
            offset += dy;
        });
        vi.mocked(ctx.roundRect).mockImplementation((_x, top, _width, height) => {
            path = { top: top + offset, bottom: top + offset + height };
        });
        vi.mocked(ctx.fill).mockImplementation(() => cover(path.top, path.bottom));
        vi.mocked(ctx.fillRect).mockImplementation((_x, top, _width, height) =>
            cover(top + offset, top + offset + height)
        );
        draw();
        return alphas;
    };

    it.each([
        { kind: { muted: true }, trackMuted: false, alpha: 0.38 },
        { kind: { isGhost: true }, trackMuted: false, alpha: 0.4 },
        { kind: {}, trackMuted: true, alpha: 0.38 },
    ])('lays the top line of a see-through clip once, at $alpha', ({ kind, trackMuted, alpha }) => {
        const { ctx } = recording_ctx();

        // The body is y 1 to 37; its top line is the first row of pixels.
        const onLine = alphas_on_row(ctx, 1.5, () =>
            drawClip(ctx, clip_of(kind), create_test_model(), 0, 40, trackMuted)
        );

        expect(onLine).toEqual([alpha]);
    });

    it('fills past the sides and foot of a see-through body, so its clip alone shapes those edges', () => {
        const { ctx } = recording_ctx();

        drawClip(ctx, clip_of({ muted: true }), create_test_model(), 0, 40);

        expect(ctx.roundRect).toHaveBeenCalledWith(50, 0, 99, 36, 2);
        expect(ctx.fillRect).toHaveBeenCalledWith(49, 1, 101, 36);
    });

    it.each([{ muted: true }, {}])('paints the body under the top line, %o', (kind) => {
        const { ctx } = recording_ctx();

        const under = alphas_on_row(ctx, 2.5, () => drawClip(ctx, clip_of(kind), create_test_model(), 0, 40));

        expect(under).toHaveLength(1);
    });

    // 25 px a beat, less the 1 px gap: clips 3 and 4 px wide, no wider than two corner radii.
    it.each([
        { endBeat: 0.16, width: 3 },
        { endBeat: 0.2, width: 4 },
    ])('keeps a $width px clip square, its top line across the whole width', ({ endBeat, width }) => {
        const { ctx } = recording_ctx();

        drawClip(ctx, clip_of({ startBeat: 0, endBeat }), create_test_model(), 0, 40);

        expect(ctx.roundRect).toHaveBeenCalledWith(0, 0, width, 36, 0);
        expect(ctx.fillRect).toHaveBeenCalledWith(0, 1, width, 1);
    });

    it('keeps the body gradient for the next draw of the same clip', () => {
        const { ctx, gradients } = recording_ctx();

        drawClip(ctx, clip_of({}), create_test_model(), 0, 40);
        drawClip(ctx, clip_of({}), create_test_model(), 0, 40);

        expect(gradients).toHaveBeenCalledTimes(1);
    });

    it.each([
        // 32 px a beat: seams 16 px apart are dashed, those 8 px apart are solid at half the alpha.
        { loopLength: 0.5, dash: [3, 3], alpha: 1, seams: 7 },
        { loopLength: 0.25, dash: [], alpha: 0.5, seams: 15 },
    ])('strokes loop seams $loopLength beats apart with dash $dash', ({ loopLength, dash, alpha, seams }) => {
        const { ctx, strokes } = recording_ctx();
        const model = create_test_model({ pixelsPerBeat: 32 });

        drawClip(ctx, clip_of({ loopEnabled: true, loopLength }), model, 0, 40);

        // One stroke of placeholder bars, then the seams, then the loop icon's two.
        const drawn = strokes.slice(1, -2);
        expect(drawn).toHaveLength(seams);
        expect(drawn.every((stroke) => stroke.alpha === alpha)).toBe(true);
        expect(drawn[0]?.dash).toEqual(dash);
        expect(strokes.at(-1)?.alpha).toBe(1);
    });

    it('writes the generating name on a muted track in the unfaded name ink', () => {
        const { ctx, texts } = recording_ctx();

        drawClip(ctx, clip_of({ generating: true }), create_test_model(), 0, 40, true);

        const ink = readTimelinePalette().clipName.css;
        expect(texts).toEqual([{ text: 'Generating...', color: ink, alpha: 1 }]);
    });

    it('writes the generating name in italic and the next clip name upright', () => {
        const { ctx } = recording_ctx();
        const fonts: string[] = [];
        vi.spyOn(ctx, 'fillText').mockImplementation(() => {
            fonts.push(ctx.font);
        });

        drawClip(ctx, clip_of({ generating: true }), create_test_model(), 0, 40);
        drawClip(ctx, clip_of({}), create_test_model(), 0, 40);

        expect(fonts).toEqual([expect.stringMatching(/^italic 500 11px /), expect.stringMatching(/^500 11px /)]);
    });
});

describe('drawClip in a row of overlapping clips', () => {
    type Paint = { from: number; to: number; alpha: number; y: number };
    type Line = { from: [number, number]; to: [number, number] };
    type Label = { text: string; x: number };

    /** Records every body fill by its x range and alpha, every stroked segment and every text. */
    const recording_ctx = () => {
        const bodies: Paint[] = [];
        const lines: Line[] = [];
        const labels: Label[] = [];
        const fills: { from: number; to: number; y: number; ink: unknown; alpha: number }[] = [];
        const saved: number[] = [];
        let pen: [number, number] = [0, 0];
        const ctx = {
            globalAlpha: 1,
            fillStyle: '' as unknown,
            strokeStyle: '',
            lineWidth: 1,
            lineDashOffset: 0,
            font: '',
            beginPath: vi.fn(),
            closePath: vi.fn(),
            roundRect: vi.fn(),
            rect: vi.fn(),
            clip: vi.fn(),
            fill: vi.fn(),
            translate: vi.fn(),
            setLineDash: vi.fn(),
            arc: vi.fn(),
            stroke: vi.fn(),
            save: vi.fn(() => {
                saved.push(ctx.globalAlpha);
            }),
            restore: vi.fn(() => {
                ctx.globalAlpha = saved.pop() ?? ctx.globalAlpha;
            }),
            fillRect: vi.fn((x: number, y: number, w: number, h: number) => {
                fills.push({ from: x, to: x + w, y, ink: ctx.fillStyle, alpha: ctx.globalAlpha });
                if (h > 1) {
                    bodies.push({ from: x, to: x + w, alpha: ctx.globalAlpha, y });
                }
            }),
            moveTo: vi.fn((x: number, y: number) => {
                pen = [x, y];
            }),
            lineTo: vi.fn((x: number, y: number) => {
                lines.push({ from: pen, to: [x, y] });
                pen = [x, y];
            }),
            createLinearGradient: vi.fn(() => ({ addColorStop: vi.fn() })),
            // 6 px a character, so a name has a length of its own.
            measureText: vi.fn((text: string) => ({ width: text.length * 6 })),
            fillText: vi.fn((text: string, x: number) => {
                labels.push({ text, x });
            }),
        };
        return { ctx: ctx as unknown as CanvasRenderingContext2D, bodies, lines, labels, fills };
    };

    const clip_at = (name: string, startBeat: number, endBeat: number, changes: Partial<ClipRenderModel> = {}) =>
        create_audio_clip({ id: name, name, startBeat, endBeat, audioBufferId: undefined, ...changes });

    /** Draw a row at 25 px a beat and 40 px tall, as the renderer does. */
    const draw_row = (clips: ClipRenderModel[], model = create_test_model()) => {
        const stacking = getRowStacking(clips);
        return clips.map((clip, index) => {
            const recorded = recording_ctx();
            drawClip(recorded.ctx, clip, model, 0, 40, false, 0, stacking?.[index]);
            return recorded;
        });
    };

    beforeEach(() => {
        mocks.getCachedAudioBuffer.mockReturnValue(null);
        applyTimelineTestTokens();
    });
    afterEach(removeTimelineTestTokens);

    it('draws both fade lines of a crossfade, the later body see-through over the earlier fade-out', () => {
        const [under, over] = draw_row([
            clip_at('a', 0, 5, { fadeOutBeats: 1 }),
            clip_at('b', 4, 8, { fadeInBeats: 1 }),
        ]);

        // Full gain at the top of the body (y 1) to silence at its foot (y 37).
        expect(under!.lines).toContainEqual({ from: [100, 1], to: [125, 37] });
        expect(over!.lines).toContainEqual({ from: [100, 37], to: [125, 1] });
        expect(over!.bodies.map(({ from, to, alpha }) => [from, to, alpha])).toEqual([
            [100, 125, 0.55],
            [125, 199, 1],
            // The cut down its left side.
            [100, 101, 1],
        ]);
    });

    it('lays the top line of an overlapping clip solid over its whole width', () => {
        const [, over] = draw_row([clip_at('a', 0, 5), clip_at('b', 4, 8)]);

        expect(over!.ctx.fillRect).toHaveBeenCalledWith(100, 1, 99, 1);
        expect(over!.fills).toContainEqual(expect.objectContaining({ from: 100, to: 199, y: 1, alpha: 1 }));
    });

    it('cuts a clip on a variation or folder row in that row ground', () => {
        const clips = [clip_at('a', 0, 5), clip_at('b', 4, 8)];
        const recorded = recording_ctx();
        const row = { trackY: 0, trackHeight: 40, ground: 'folderRow' as const };

        const stacked = getRowStacking(clips)![1];
        drawClipInRow({ ctx: recorded.ctx, model: create_test_model() }, clips[1]!, row, stacked);

        // The cut down its left side, 1 px wide.
        const cut = recorded.fills.filter((fill) => fill.from === 100 && fill.to === 101);
        expect(cut.map((fill) => fill.ink)).toEqual([readTimelinePalette().folderRow.css]);
    });

    it('takes a clip inside another down to 55% over its whole length', () => {
        const [outer, inner] = draw_row([clip_at('outer', 0, 8), clip_at('inner', 2, 4)]);

        // The outer body is whole, the inner one see-through, with no gap inside the outer clip.
        expect(outer!.bodies).toEqual([]);
        // Then the cuts down both its sides.
        expect(inner!.bodies.map(({ from, to, alpha }) => [from, to, alpha])).toEqual([
            [50, 100, 0.55],
            [50, 51, 1],
            [99, 100, 1],
        ]);
    });

    it('covers each of three clips on one spot once', () => {
        const [first, second, third] = draw_row([clip_at('a', 0, 4), clip_at('b', 0, 4), clip_at('c', 0, 4)]);

        expect(first!.bodies).toEqual([]);
        for (const later of [second!, third!]) {
            expect(later.bodies.map(({ from, to, alpha }) => [from, to, alpha])).toEqual([
                [0, 99, 0.55],
                [0, 1, 1],
            ]);
        }
    });

    it('splits the body on one whole device pixel', () => {
        Object.defineProperty(window, 'devicePixelRatio', { configurable: true, value: 1.25 });
        const [, over] = draw_row([clip_at('a', 0, 4.2), clip_at('b', 1.1, 8)]);

        const [see_through, solid] = over!.bodies;
        expect(see_through!.to).toBeCloseTo(solid!.from, 10);
        expect(see_through!.to * 1.25).toBeCloseTo(131, 10);
        Object.defineProperty(window, 'devicePixelRatio', { configurable: true, value: 1 });
    });

    it('fits a covered name before the clip above, and drops one whose start is covered', () => {
        const [under] = draw_row([clip_at('long name', 0, 8), clip_at('over', 2, 4)]);
        expect(under!.labels).toEqual([{ text: 'long\u2026', x: 6 }]);

        const [hidden] = draw_row([clip_at('hidden', 2, 8), clip_at('above', 1, 4)]);
        expect(hidden!.labels).toEqual([]);
    });

    it('draws no name into less room than the ellipsis needs', () => {
        const [under] = draw_row([clip_at('under', 0, 8), clip_at('over', 0.5, 4)]);

        // 12.5 px of room less the 6 px insets holds no 10 px glyph run.
        expect(under!.labels).toEqual([]);
    });
});

describe('drawClip cuts down the sides of a covering clip', () => {
    /** Every rect filled in the lane colour, in device px, and the order of what was painted. */
    const recording_ctx = (dpr: number) => {
        const cuts: [number, number][] = [];
        const marks: string[] = [];
        const alphas: number[] = [];
        const heights: [number, number][] = [];
        const ctx = {
            globalAlpha: 1,
            fillStyle: '' as unknown,
            strokeStyle: '',
            lineWidth: 1,
            lineDashOffset: 0,
            font: '',
            beginPath: vi.fn(),
            closePath: vi.fn(),
            roundRect: vi.fn(),
            rect: vi.fn(),
            clip: vi.fn(),
            fill: vi.fn(),
            translate: vi.fn(),
            setLineDash: vi.fn(),
            arc: vi.fn(),
            moveTo: vi.fn(),
            lineTo: vi.fn(),
            save: vi.fn(),
            restore: vi.fn(),
            stroke: vi.fn(() => {
                marks.push(ctx.strokeStyle === readTimelinePalette().lit.css ? 'ring' : 'stroke');
            }),
            fillRect: vi.fn((x: number, y: number, w: number, h: number) => {
                if (ctx.fillStyle === readTimelinePalette().lane.css) {
                    cuts.push([x * dpr, w * dpr]);
                    heights.push([y, h]);
                    alphas.push(ctx.globalAlpha);
                    marks.push('cut');
                }
            }),
            createLinearGradient: vi.fn(() => ({ addColorStop: vi.fn() })),
            measureText: vi.fn(() => ({ width: 10 })),
            fillText: vi.fn(() => {
                marks.push('name');
            }),
        };
        return { ctx: ctx as unknown as CanvasRenderingContext2D, cuts, marks, alphas, heights };
    };

    const clip_at = (name: string, startBeat: number, endBeat: number, changes: Partial<ClipRenderModel> = {}) =>
        create_audio_clip({ id: name, name, startBeat, endBeat, audioBufferId: undefined, ...changes });

    /** The cuts of each clip of a 40 px row, as [left, width] in device px. */
    const draw_row = (clips: ClipRenderModel[], model = create_test_model(), dpr = 1) => {
        Object.defineProperty(window, 'devicePixelRatio', { configurable: true, value: dpr });
        const stacking = getRowStacking(clips);
        return clips.map((clip, index) => {
            const recorded = recording_ctx(dpr);
            drawClip(recorded.ctx, clip, model, 0, 40, false, 0, stacking?.[index]);
            return recorded;
        });
    };

    const rounded = (cuts: [number, number][]) => cuts.map((cut) => cut.map((value) => Math.round(value * 1e6) / 1e6));

    beforeEach(() => {
        mocks.getCachedAudioBuffer.mockReturnValue(null);
        applyTimelineTestTokens();
    });
    afterEach(() => {
        removeTimelineTestTokens();
        Object.defineProperty(window, 'devicePixelRatio', { configurable: true, value: 1 });
    });

    it.each([
        {
            case: 'a short clip inside a long one',
            spans: [
                [0, 8],
                [2, 4],
            ],
            cuts: [
                [],
                [
                    [50, 1],
                    [99, 1],
                ],
            ],
        },
        {
            case: 'a crossing pair',
            spans: [
                [0, 5],
                [4, 8],
            ],
            cuts: [[], [[100, 1]]],
        },
        {
            case: 'neighbours',
            spans: [
                [0, 4],
                [4, 8],
            ],
            cuts: [[], []],
        },
        {
            case: 'three on one spot',
            spans: [
                [0, 4],
                [0, 4],
                [0, 4],
            ],
            cuts: [[], [[0, 1]], [[0, 1]]],
        },
        {
            case: 'a clip ending with the one under it',
            spans: [
                [0, 4],
                [2, 4],
            ],
            cuts: [[], [[50, 1]]],
        },
        {
            case: 'a clip starting with the longer one under it',
            spans: [
                [0, 8],
                [0, 4],
            ],
            cuts: [
                [],
                [
                    [0, 1],
                    [99, 1],
                ],
            ],
        },
        {
            case: 'a longer clip drawn over a shorter one',
            spans: [
                [2, 4],
                [0, 8],
            ],
            cuts: [[], []],
        },
    ])('cuts $case only over the clips drawn before', ({ spans, cuts }) => {
        const clips = spans.map(([start, end], index) => clip_at(`c${index}`, start!, end!));

        expect(draw_row(clips).map((drawn) => rounded(drawn.cuts))).toEqual(cuts);
    });

    it('cuts no right side from a clip under 4 CSS px wide', () => {
        const [, narrow] = draw_row([clip_at('under', 0, 8), clip_at('narrow', 2, 2.12)]);
        const [, wide] = draw_row([clip_at('under', 0, 8), clip_at('wide', 2, 2.16)]);

        expect(rounded(narrow!.cuts)).toEqual([[50, 1]]);
        expect(rounded(wide!.cuts)).toEqual([
            [50, 1],
            [53, 1],
        ]);
    });

    it.each([
        { case: 'just under', dpr: 1, endBeat: 2.04, cuts: [] },
        { case: 'exactly', dpr: 1, endBeat: 2.08, cuts: [[50, 1]] },
        { case: 'just under', dpr: 2, endBeat: 2.06, cuts: [] },
        { case: 'exactly', dpr: 2, endBeat: 2.08, cuts: [[100, 2]] },
    ])('cuts the left side only from a clip 2 CSS px wide: $case at ratio $dpr', ({ dpr, endBeat, cuts }) => {
        const [, narrow] = draw_row([clip_at('under', 0, 8), clip_at('narrow', 2, endBeat)], create_test_model(), dpr);

        expect(rounded(narrow!.cuts)).toEqual(cuts);
    });

    it.each([
        {
            dpr: 1,
            cuts: [
                [37, 1],
                [72, 1],
            ],
        },
        {
            dpr: 2,
            cuts: [
                [74, 2],
                [145, 2],
            ],
        },
    ])('lays each cut on whole device pixels inside the clip at ratio $dpr', ({ dpr, cuts }) => {
        const model = create_test_model({ pixelsPerBeat: 27.3, viewportStartBeat: 0.013 });

        const [, inner] = draw_row([clip_at('outer', 0, 8), clip_at('inner', 1.37, 2.7)], model, dpr);

        expect(rounded(inner!.cuts)).toEqual(cuts);
    });

    it('cuts the full clip height, opaque on a muted or ghost clip', () => {
        for (const changes of [{ muted: true }, { isGhost: true }]) {
            const [, over] = draw_row([clip_at('a', 0, 8), clip_at('b', 2, 4, changes)]);

            expect(over!.alphas).toEqual([1, 1]);
            expect(over!.heights).toEqual([
                [1, 36],
                [1, 36],
            ]);
        }
    });

    it('lays the cut over the fades and under the name and the selection ring', () => {
        const selected = create_test_model({ selectedClipIds: ['b'] });
        const [, over] = draw_row([clip_at('a', 0, 5), clip_at('b', 4, 8, { fadeInBeats: 1 })], selected);

        // The loading bars and the fade line are stroked first.
        expect(over!.marks).toEqual(['stroke', 'stroke', 'cut', 'name', 'ring']);
    });

    it('takes the cut along on a generating clip', () => {
        const [, over] = draw_row([clip_at('a', 0, 5), clip_at('b', 4, 8, { generating: true })]);

        expect(rounded(over!.cuts)).toEqual([[100, 1]]);
    });
});

describe('drawClip under a name in a short row', () => {
    /** The fill style of each waveform and bar paint, and where the context stood when it was made. */
    const draw = (rowHeight: number, changes: Partial<ClipRenderModel> = {}) => {
        const gradients: { from: number; to: number; stops: [number, string][] }[] = [];
        const painted: { style: unknown; at: number }[] = [];
        let origin = 0;
        const ctx = {
            globalAlpha: 1,
            fillStyle: '' as unknown,
            strokeStyle: '' as unknown,
            lineWidth: 1,
            font: '',
            beginPath: vi.fn(),
            closePath: vi.fn(),
            moveTo: vi.fn(),
            lineTo: vi.fn(),
            arc: vi.fn(),
            rect: vi.fn(),
            roundRect: vi.fn(),
            clip: vi.fn(),
            setLineDash: vi.fn(),
            save: vi.fn(),
            restore: vi.fn(),
            fillRect: vi.fn(),
            fillText: vi.fn(),
            translate: vi.fn((x: number) => {
                origin += x;
            }),
            createLinearGradient: vi.fn((from: number, _y0: number, to: number) => {
                const gradient = { from, to, stops: [] as [number, string][] };
                gradients.push(gradient);
                return { ...gradient, addColorStop: (at: number, css: string) => gradient.stops.push([at, css]) };
            }),
            fill: vi.fn(() => painted.push({ style: ctx.fillStyle, at: origin })),
            stroke: vi.fn(() => painted.push({ style: ctx.strokeStyle, at: origin })),
            measureText: vi.fn(() => ({ width: 30 })),
        };
        const clip = create_audio_clip({ name: 'Veiled', startBeat: 0, endBeat: 8, ...changes });
        drawClip(ctx as unknown as CanvasRenderingContext2D, clip, create_test_model(), 0, rowHeight);
        return { painted, gradients, ctx };
    };

    beforeEach(() => {
        vi.clearAllMocks();
        mocks.getCachedAudioBuffer.mockReturnValue(create_test_audio_buffer(48_000, 480_000));
        mocks.getCachedAudioBufferWaveformPeaks.mockReturnValue(new Float32Array([0.6, 0.6, 0.6, 0.6]));
        applyTimelineTestTokens();
    });
    afterEach(removeTimelineTestTokens);

    it('thins the waveform behind the name and returns to full over its last 6 px', () => {
        const { painted, gradients } = draw(24);

        const veil = gradients.find((gradient) => gradient.from !== gradient.to)!;
        expect([veil.from, veil.to]).toEqual([-6, 0]);
        const content = readTimelinePalette().clipInk('#000', 'rest').content;
        expect(veil.stops).toEqual([
            [0, `rgba(${byteChannels(content.rgba)}, 0.38)`],
            [1, content.css],
        ]);
        // The box ends 3 px after the 30 px name, which starts 6 px in.
        expect(painted.some((paint) => typeof paint.style === 'object' && paint.at === 39)).toBe(true);
    });

    it('thins the placeholder bars of a loading clip the same way', () => {
        mocks.getCachedAudioBuffer.mockReturnValue(null);

        const { painted } = draw(24);

        expect(painted.some((paint) => typeof paint.style === 'object' && paint.at === 39)).toBe(true);
    });

    it.each([
        { case: 'a 30 px row', rowHeight: 30, changes: {} },
        { case: 'a clip with no room for its name', rowHeight: 24, changes: { endBeat: 0.4 } },
    ])('draws the waveform whole in $case', ({ rowHeight, changes }) => {
        const { gradients, ctx } = draw(rowHeight, changes);

        expect(gradients.filter((gradient) => gradient.from !== gradient.to)).toEqual([]);
        expect(ctx.translate).not.toHaveBeenCalledWith(39, 0);
    });

    it('draws notes whole in a short row, which thins only a waveform and its bars', () => {
        const midiNotes = [{ id: 'n', startBeat: 0, duration: 8, pitch: 60, velocity: 100 }];

        const { gradients, ctx } = draw(24, { type: 'midi', midiNotes, audioBufferId: undefined });

        expect(gradients.filter((gradient) => gradient.from !== gradient.to)).toEqual([]);
        expect(ctx.translate).not.toHaveBeenCalledWith(39, 0);
    });

    it.each([
        { case: 'muted', changes: { muted: true }, variant: 'muted' as const, share: 0.13 },
        { case: 'ghost', changes: { isGhost: true }, variant: 'rest' as const, share: 0.6 },
    ])('thins a $case waveform to its own share, and paints none of it whole', ({ changes, variant, share }) => {
        const { painted, gradients } = draw(24, changes);

        const content = readTimelinePalette().clipInk('#000', variant).content;
        const veil = gradients.find((gradient) => gradient.from !== gradient.to)!;
        expect(veil.stops[0]).toEqual([0, `rgba(${byteChannels(content.rgba)}, ${share})`]);
        expect(painted.filter((paint) => paint.style === content.css)).toEqual([]);
    });
});

describe('drawClip behind the name of a take', () => {
    type Box = [number, number, number, number];
    type Clip = { rule: string | undefined; rects: Box[] };
    type Paint = { inGradient: boolean; origin: number; clips: Clip[] };

    /** Every waveform, bar and note paint, with the clips it is made through. */
    const recording_ctx = () => {
        const paints: Paint[] = [];
        const gradients: { stops: [number, string][] }[] = [];
        let path: Box[] = [];
        let clips: Clip[] = [];
        let origin = 0;
        const saved: { clips: Clip[]; origin: number }[] = [];
        // Only the content: its own ink, or the ramp across it. The body and its top line are neither.
        const paint = (style: unknown) => {
            const inGradient = typeof style === 'object' && style !== null && 'ramp' in style;
            if (inGradient || style === readTimelinePalette().clipInk('#000', 'rest').content.css) {
                paints.push({ inGradient, origin, clips });
            }
        };
        const ctx = {
            globalAlpha: 1,
            fillStyle: '' as unknown,
            strokeStyle: '' as unknown,
            lineWidth: 1,
            font: '',
            beginPath: vi.fn(() => {
                path = [];
            }),
            closePath: vi.fn(),
            moveTo: vi.fn(),
            lineTo: vi.fn(),
            arc: vi.fn(),
            roundRect: vi.fn(),
            setLineDash: vi.fn(),
            fillRect: vi.fn(() => paint(ctx.fillStyle)),
            fillText: vi.fn(),
            rect: vi.fn((x: number, y: number, w: number, h: number) => {
                path.push([x, y, w, h]);
            }),
            clip: vi.fn((rule?: string) => {
                clips = [...clips, { rule, rects: path }];
            }),
            save: vi.fn(() => {
                saved.push({ clips, origin });
            }),
            restore: vi.fn(() => {
                ({ clips, origin } = saved.pop() ?? { clips, origin });
            }),
            translate: vi.fn((x: number) => {
                origin += x;
            }),
            createLinearGradient: vi.fn((from: number, _y0: number, to: number) => {
                const gradient = { stops: [] as [number, string][] };
                const addColorStop = (at: number, css: string) => gradient.stops.push([at, css]);
                if (from === to) {
                    return { addColorStop };
                }
                gradients.push(gradient);
                return { ramp: true, addColorStop };
            }),
            fill: vi.fn(() => paint(ctx.fillStyle)),
            stroke: vi.fn(() => paint(ctx.strokeStyle)),
            measureText: vi.fn(() => ({ width: 30 })),
        };
        return { ctx: ctx as unknown as CanvasRenderingContext2D, paints, gradients, origin: () => origin };
    };

    // A 64 px row: the clip spans x 0 to 199, a take's box x 50 to 150, y 46 to 61.
    const name_box = { left: 50, right: 89, top: 46, bottom: 61 };
    const draw = (changes: Partial<ClipRenderModel>, takeNames = [name_box]) => {
        const recorded = recording_ctx();
        const clip = create_audio_clip({ startBeat: 0, endBeat: 8, ...changes });
        const row = { trackY: 0, trackHeight: 64, ground: 'lane' as const, takeNames };
        drawClipInRow({ ctx: recorded.ctx, model: create_test_model() }, clip, row);
        return recorded;
    };

    const holds = ({ clips }: Paint, rule: string | undefined) =>
        clips.some((clip) => clip.rule === rule && clip.rects.some((rect) => rect.join() === '50,46,39,15'));

    const content = [
        { kind: 'a waveform', loaded: true, changes: {} },
        { kind: 'loading bars', loaded: false, changes: {} },
        {
            kind: 'notes',
            loaded: false,
            changes: {
                type: 'midi' as const,
                midiNotes: [{ id: 'n', startBeat: 0, duration: 8, pitch: 60, velocity: 100 }],
            },
        },
    ];

    beforeEach(() => {
        vi.clearAllMocks();
        mocks.getCachedAudioBufferWaveformPeaks.mockReturnValue(new Float32Array([0.6, 0.6, 0.6, 0.6]));
        applyTimelineTestTokens();
    });
    afterEach(removeTimelineTestTokens);

    it.each(content)('thins $kind inside the box behind the name and nowhere else', ({ loaded, changes }) => {
        mocks.getCachedAudioBuffer.mockReturnValue(loaded ? create_test_audio_buffer(48_000, 480_000) : null);

        const { paints, gradients, origin } = draw(changes);

        const [whole, thinned] = [paints.filter((p) => !p.inGradient), paints.filter((p) => p.inGradient)];
        // Whole everywhere but in the box, and thinned in it, the ramp ending on its right edge.
        expect(whole.length).toBeGreaterThan(0);
        expect(whole.every((p) => holds(p, 'evenodd'))).toBe(true);
        expect(thinned.length).toBeGreaterThan(0);
        expect(thinned.every((p) => holds(p, undefined) && p.origin === 89)).toBe(true);
        const ink = readTimelinePalette().clipInk('#000', 'rest').content;
        expect(gradients.at(-1)!.stops).toEqual([
            [0, `rgba(${byteChannels(ink.rgba)}, 0.12)`],
            [1, ink.css],
        ]);
        expect(origin()).toBe(0);
    });

    it.each([
        { kind: 'a muted clip', changes: { muted: true }, variant: 'muted' as const },
        { kind: 'a ghost clip', changes: { isGhost: true }, variant: 'rest' as const },
    ])('leaves the same share of the waveform of $kind behind a take name', ({ changes, variant }) => {
        mocks.getCachedAudioBuffer.mockReturnValue(create_test_audio_buffer(48_000, 480_000));

        const { gradients } = draw(changes);

        const ink = readTimelinePalette().clipInk('#000', variant).content;
        expect(gradients.at(-1)!.stops[0]).toEqual([0, `rgba(${byteChannels(ink.rgba)}, 0.12)`]);
    });

    it.each(content)('draws $kind whole when no name lies on the row', ({ loaded, changes }) => {
        mocks.getCachedAudioBuffer.mockReturnValue(loaded ? create_test_audio_buffer(48_000, 480_000) : null);

        const { paints } = draw(changes, []);

        expect(paints.length).toBeGreaterThan(0);
        expect(paints.some((p) => p.inGradient || p.clips.some((clip) => clip.rule === 'evenodd'))).toBe(false);
    });

    it.each(content)('thins $kind behind each of two names on the row', ({ loaded, changes }) => {
        mocks.getCachedAudioBuffer.mockReturnValue(loaded ? create_test_audio_buffer(48_000, 480_000) : null);
        const second_box = { left: 50, right: 89, top: 30, bottom: 45 };

        const { paints } = draw(changes, [name_box, second_box]);

        const thinned_in = (box: string) =>
            paints.filter((paint) =>
                paint.clips.some((clip) => clip.rule === undefined && clip.rects.some((rect) => rect.join() === box))
            );
        for (const box of ['50,46,39,15', '50,30,39,15']) {
            expect(
                thinned_in(box).some((paint) => paint.inGradient),
                box
            ).toBe(true);
        }
    });

    it('draws the notes whole under inline editing, names or not', () => {
        const midiNotes = [{ id: 'n', startBeat: 0, duration: 8, pitch: 60, velocity: 100 }];

        const { paints } = draw({ type: 'midi', midiNotes, isInlineEditing: true });

        expect(paints.length).toBeGreaterThan(0);
        expect(paints.some((p) => p.inGradient || p.clips.some((clip) => clip.rule === 'evenodd'))).toBe(false);
    });

    it('leaves a clip clear of the name whole', () => {
        mocks.getCachedAudioBuffer.mockReturnValue(create_test_audio_buffer(48_000, 480_000));

        const { paints } = draw({ startBeat: 4 });

        expect(paints.length).toBeGreaterThan(0);
        expect(paints.some((p) => p.inGradient || p.clips.some((clip) => clip.rule === 'evenodd'))).toBe(false);
    });
});

describe('drawClip placeholder bars while scrolling', () => {
    /** The height of each bar of a loading clip of beats 2 to 6, the view starting at `startBeat`. */
    const heights_at = (startBeat: number) => {
        const lines: number[][] = [];
        const ctx = new Proxy<Record<string, unknown>>(
            {
                globalAlpha: 1,
                lineTo: (_x: number, y: number) => lines.push([y]),
                createLinearGradient: () => ({ addColorStop: vi.fn() }),
                measureText: () => ({ width: 10 }),
            },
            { get: (target, key: string) => target[key] ?? (target[key] = vi.fn()) }
        );
        const clip = create_audio_clip({ audioBufferId: undefined });
        const view = create_test_model({ viewportStartBeat: startBeat, viewportEndBeat: startBeat + 16 });
        drawClip(ctx as unknown as CanvasRenderingContext2D, clip, view, 0, 80);
        return lines.map(([y]) => Math.round(y! * 1000) / 1000);
    };

    beforeEach(applyTimelineTestTokens);
    afterEach(removeTimelineTestTokens);

    it('keeps each bar its height as the view scrolls', () => {
        expect(heights_at(0).length).toBeGreaterThan(10);
        expect(heights_at(0.3)).toEqual(heights_at(0));
    });
});
