import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { transportStore } from '#/modules/Transport/stores';
import { defaultTransportState } from '#/modules/Transport/useCases';
import { resetResolvedTokenCache } from '#/utils/UI/resolveToken';
import { clampRgba, parseCssColor, type Rgba } from '#/utils/UI/signalInk';

import {
    applyShippedTheme,
    applyTimelineTestTokens,
    removeShippedTheme,
    removeTimelineTestTokens,
} from '../../../__tests__/timelineThemeTokens';
import { TRACK_COLOR_PALETTE } from '../../../models/ColorPalette';
import {
    forEachMidiNoteRect,
    resolveMidiClipFrame,
    resolveMidiPitchWindow,
    type InlineMidiTimingClip,
} from '../../../models/InlineMidiGeometry';
import { type TakeLane } from '../../../models/TakeLane';
import {
    type ClipRenderModel,
    type TimelineRenderModel,
    type TrackRenderModel,
} from '../../../models/TimelineRenderModel';
import {
    clipFade,
    clipInkVariant,
    CONTENT_SHARE_BEHIND_TAKE_NAME,
    FADE_WEDGE_ALPHA,
    HINT_BAR_ALPHA,
} from '../clipAppearance';
import { drawClip } from '../clipDrawing';
import { CLIP_LABEL_ASCENT_CSS_PX, CLIP_LABEL_INSET_CSS_PX } from '../clipLabel';
import { createWebGpuRenderer } from '../createWebGpuRenderer';
import { getPlayheadShape } from '../playheadShape';
import { readTimelinePalette } from '../timelinePalette';
import { COMP_REGION_ALPHA, TAKE_NAME_INK, takeBox, takeLinePixels, takeRowHeight } from '../timelineRows';
import { BYTES_PER_QUAD } from '../webGpuQuadBatch';

type GetCachedAudioBufferMock = (input: { bufferId: string }) => AudioBuffer | null;

type GetCachedAudioBufferWaveformPeaksMock = (input: {
    bufferId: string;
    numBins: number;
    startSample?: number;
    endSample?: number;
}) => Float32Array;

const mocks = vi.hoisted(
    (): {
        getCachedAudioBuffer: ReturnType<typeof vi.fn<GetCachedAudioBufferMock>>;
        getCachedAudioBufferWaveformPeaks: ReturnType<typeof vi.fn<GetCachedAudioBufferWaveformPeaksMock>>;
        takeLanes: { lanes: TakeLane[] };
        /** The text of every label asked of the texture cache. */
        acquired: string[];
    } => ({
        takeLanes: { lanes: [] },
        acquired: [],
        getCachedAudioBuffer: vi.fn<GetCachedAudioBufferMock>(),
        getCachedAudioBufferWaveformPeaks: vi.fn<GetCachedAudioBufferWaveformPeaksMock>(),
    })
);

// The timeline grid reaches Transport's barrel, which needs the rest of this one.
vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    getCachedAudioBuffer: mocks.getCachedAudioBuffer,
    getCachedAudioBufferWaveformPeaks: mocks.getCachedAudioBufferWaveformPeaks,
}));

// The real cache, noting what it is asked for.
vi.mock('../createClipLabelTextureCache', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../createClipLabelTextureCache')>();
    return {
        ...actual,
        createClipLabelTextureCache: (options: Parameters<typeof actual.createClipLabelTextureCache>[0]) => {
            const cache = actual.createClipLabelTextureCache(options);
            return {
                ...cache,
                acquire: (input: Parameters<typeof cache.acquire>[0]) => {
                    mocks.acquired.push(input.text);
                    return cache.acquire(input);
                },
            };
        },
    };
});

vi.mock('../../../stores/takeLaneStore', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../../../stores/takeLaneStore')>()),
    takeLaneStore: {
        get value() {
            return mocks.takeLanes;
        },
    },
}));

const original_device_pixel_ratio = window.devicePixelRatio;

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

const create_test_model = (): TimelineRenderModel => ({
    dataDirty: false,
    tracks: [
        {
            id: 'track-1',
            name: 'Audio',
            index: 0,
            kind: 'audio',
            color: '#224466',
            muted: false,
            soloed: false,
            height: 48,
            automationMode: 'read',
            clips: [
                {
                    id: 'clip-1',
                    startBeat: 2,
                    endBeat: 6,
                    name: 'Audio Clip',
                    color: '#336699',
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
                },
            ],
        },
    ],
    selectedTrackId: null,
    selectedClipId: null,
    selectedClipIds: [],
    playheadPosition: 0,
    viewportStartBeat: 0,
    viewportEndBeat: 16,
    beatsPerPixel: 1 / 25,
    pixelsPerBeat: 25,
    trackHeight: 48,
    scrollY: 0,
    tempo: 120,
    timeSignatureNumerator: 4,
    timeSignatureDenominator: 4,
});

/** A call the render pass took: the pipeline set, the vertex buffer bound, or a draw of vertices from a first one. */
type PassStep = ['pipeline', string] | ['buffer', number] | ['draw', number, number];

type FakeDeviceLostInfo = Pick<GPUDeviceLostInfo, 'reason' | 'message'>;

type WebGpuMockHandles = {
    passLog: PassStep[];
    draw: ReturnType<typeof vi.fn>;
    writeBuffer: ReturnType<typeof vi.fn>;
    submit: ReturnType<typeof vi.fn>;
    configure: ReturnType<typeof vi.fn>;
    getCurrentTexture: ReturnType<typeof vi.fn>;
    deviceDestroy: ReturnType<typeof vi.fn>;
    createRenderPipeline: ReturnType<typeof vi.fn>;
    loseDevice: (info?: FakeDeviceLostInfo) => void;
    rejectDeviceLost: (error: unknown) => void;
    /** Every `fillText` call made on a rasterised label's 2D context. */
    labelFillText: ReturnType<typeof vi.fn>;
    /** Every `createTexture` descriptor the renderer asked the device for. */
    createTexture: ReturnType<typeof vi.fn>;
    setBindGroup: ReturnType<typeof vi.fn>;
    /**
     * Ids of the label textures whose bind group the *current* frame encoded,
     * in encode order. Reset by `startFrameRecording`.
     */
    boundTextureIds: string[];
    /**
     * Ids of every label texture destroyed, in destruction order. A texture
     * that appears here before the frame that bound it reached `submit` is the
     * frame-loss bug: WebGPU rejects the whole command buffer.
     */
    destroyedTextureIds: string[];
    /** Snapshot of `destroyedTextureIds` taken the instant `queue.submit` ran. */
    destroyedAtSubmit: string[];
    /** Text-quad vertex floats captured at `writeBuffer` time, per frame. */
    textQuadWrites: Float32Array[];
    /** Clear the per-frame recorders so one `render` call can be read in isolation. */
    startFrameRecording: () => void;
    /** Every vertex buffer asked of the device: the rect buffer, the text buffer, then any regrowth. */
    createBuffer: ReturnType<typeof vi.fn>;
};

/**
 * jsdom has no 2D rasteriser. The label rasteriser is the conventional
 * WebGPU text path (2D `fillText` → texture upload), so stubbing it lets the
 * spec observe exactly which strings the renderer rasterises for which clips.
 */
function measured_width(text: string, fixed: number): number {
    return label_metrics.per_char_css_px > 0 ? text.length * label_metrics.per_char_css_px : fixed;
}

/** Set `per_char_css_px` for a case that needs names of their own lengths; 0 measures every name alike. */
const label_metrics = { per_char_css_px: 0 };

type GetContext2d = (
    this: HTMLCanvasElement,
    contextId: '2d',
    options?: CanvasRenderingContext2DSettings
) => CanvasRenderingContext2D | null;

function install_label_canvas_stub(
    labelFillText: ReturnType<typeof vi.fn>,
    measuredWidthCssPx = 10,
    inkMetrics: {
        actualBoundingBoxLeft?: number;
        actualBoundingBoxRight?: number;
        actualBoundingBoxAscent?: number;
        actualBoundingBoxDescent?: number;
    } = {}
): void {
    const labelContext = (canvas: HTMLCanvasElement) => ({
        canvas,
        font: '',
        fillStyle: '',
        textBaseline: '',
        scale: vi.fn(),
        clearRect: vi.fn(),
        fillText: labelFillText,
        measureText: vi.fn((text: string) => ({
            width: measured_width(text, measuredWidthCssPx),
            ...inkMetrics,
        })),
    });
    const proto: { getContext: GetContext2d } = HTMLCanvasElement.prototype;
    vi.spyOn(proto, 'getContext').mockImplementation(function (this: HTMLCanvasElement, contextId: string) {
        if (contextId !== '2d') {
            return null;
        }
        // The double covers only the members the label cache uses.
        return labelContext(this) as unknown as CanvasRenderingContext2D;
    });
}

/** `maxBufferSize` defaults to what the WebGPU specification guarantees a device. */
function install_webgpu_mocks(canvas: HTMLCanvasElement, maxBufferSize = 268_435_456): WebGpuMockHandles {
    const draw = vi.fn();
    const labelFillText = vi.fn();

    // Label textures carry an identity so the spec can follow one texture from
    // `createTexture` through the bind group that samples it, into the render
    // pass that encodes it, and out through `destroy`. Without the identity a
    // destroyed-while-queued texture is invisible: every stub texture looks the
    // same.
    const destroyedTextureIds: string[] = [];
    const destroyedAtSubmit: string[] = [];
    let textureSeq = 0;
    const createTexture = vi.fn(() => {
        const id = `label-tex-${(textureSeq += 1)}`;
        return {
            id,
            createView: vi.fn(() => ({ textureId: id })),
            destroy: vi.fn(() => {
                destroyedTextureIds.push(id);
            }),
        };
    });
    // Binding 1 of the text pipeline's group 0 is the label's texture view, so
    // the descriptor is what ties a bind group back to its texture.
    const createBindGroup = vi.fn((descriptor?: { entries?: { resource?: { textureId?: string } }[] }) => ({
        textureId: descriptor?.entries?.[1]?.resource?.textureId,
    }));

    const passLog: PassStep[] = [];
    const boundTextureIds: string[] = [];
    const setBindGroup = vi.fn((_index: number, group?: { textureId?: string }) => {
        if (group?.textureId !== undefined) {
            boundTextureIds.push(group.textureId);
        }
    });

    // The renderer creates the rect vertex buffer first and the text quad
    // buffer second, and reuses both across frames — so the CPU-side array is
    // mutated in place and has to be copied at write time, not read afterwards.
    let bufferSeq = 0;
    let textBufferIndex = -1;
    const textQuadWrites: Float32Array[] = [];
    const writeBuffer = vi.fn(
        (
            buffer?: { bufferIndex?: number; size?: number },
            offset?: number,
            data?: Float32Array,
            dataOffset?: number,
            size?: number
        ) => {
            if (!data) {
                return;
            }
            // A device rejects a write past the end of its buffer, so the double does.
            const elements = size ?? data.length - (dataOffset ?? 0);
            if ((offset ?? 0) + elements * data.BYTES_PER_ELEMENT > (buffer?.size ?? 0)) {
                throw new Error('a write is larger than its buffer');
            }
            if (buffer?.bufferIndex !== textBufferIndex) {
                return;
            }
            textQuadWrites.push(data.slice(dataOffset ?? 0, (dataOffset ?? 0) + elements));
        }
    );

    const submit = vi.fn(() => {
        destroyedAtSubmit.length = 0;
        destroyedAtSubmit.push(...destroyedTextureIds);
    });

    draw.mockImplementation((vertices: number, _instances: number, first: number) => {
        passLog.push(['draw', vertices, first]);
    });
    const render_pass = {
        setPipeline: vi.fn((pipeline: { name: string }) => {
            passLog.push(['pipeline', pipeline.name]);
        }),
        setVertexBuffer: vi.fn((_slot: number, buffer: { bufferIndex: number }) => {
            passLog.push(['buffer', buffer.bufferIndex]);
        }),
        setBindGroup,
        draw,
        end: vi.fn(),
    };
    const configure = vi.fn();
    const getCurrentTexture = vi.fn(() => ({
        createView: vi.fn(() => ({})),
    }));
    const gpu_context = {
        configure,
        getCurrentTexture,
    };
    const createBuffer = vi.fn(({ size }: { size: number }) => {
        const bufferIndex = bufferSeq++;
        // Buffer 0 is the rect vertex buffer, buffer 1 the text quad buffer.
        if (bufferIndex === 1) {
            textBufferIndex = bufferIndex;
        }
        return { size, bufferIndex, destroy: vi.fn() };
    });
    let resolveLost!: (info: FakeDeviceLostInfo) => void;
    let rejectLost!: (reason?: unknown) => void;
    const lost = new Promise<FakeDeviceLostInfo>((resolve, reject) => {
        resolveLost = resolve;
        rejectLost = reject;
    });
    let lostSettled = false;
    const loseDevice = (info: FakeDeviceLostInfo = { reason: 'unknown', message: 'gpu crash' }): void => {
        if (!lostSettled) {
            lostSettled = true;
            resolveLost(info);
        }
    };
    const rejectDeviceLost = (error: unknown): void => {
        if (!lostSettled) {
            lostSettled = true;
            rejectLost(error);
        }
    };
    const deviceDestroy = vi.fn(() => {
        loseDevice({ reason: 'destroyed', message: '' });
    });
    // The renderer makes its rect pipeline first and its text pipeline second.
    let pipelineSeq = 0;
    const createRenderPipeline = vi.fn(() => ({
        name: pipelineSeq++ === 0 ? 'rects' : 'text',
        getBindGroupLayout: vi.fn(() => ({})),
    }));
    const device = {
        createShaderModule: vi.fn(() => ({})),
        createRenderPipeline,
        createBuffer,
        createSampler: vi.fn(() => ({})),
        // Every real `GPUDevice` exposes `limits`, and the label cache reads
        // `maxTextureDimension2D` from it to bound the raster it asks for. 8192
        // is the WebGPU default a device must support.
        limits: { maxTextureDimension2D: 8192, maxBufferSize },
        createTexture,
        createBindGroup,
        lost,
        queue: {
            writeBuffer,
            submit,
            copyExternalImageToTexture: vi.fn(),
        },
        createCommandEncoder: vi.fn(() => ({
            beginRenderPass: vi.fn(() => render_pass),
            finish: vi.fn(() => ({})),
        })),
        destroy: deviceDestroy,
    };
    const adapter = {
        requestDevice: vi.fn().mockResolvedValue(device),
    };
    const gpu = {
        requestAdapter: vi.fn().mockResolvedValue(adapter),
        getPreferredCanvasFormat: vi.fn(() => 'bgra8unorm'),
    };

    Object.defineProperty(canvas, 'getContext', {
        configurable: true,
        value: vi.fn((context_id: string) => {
            if (context_id === 'webgpu') {
                return gpu_context;
            }
            return null;
        }),
    });
    Object.defineProperty(navigator, 'gpu', {
        configurable: true,
        value: gpu,
    });
    vi.stubGlobal('GPUBufferUsage', {
        COPY_DST: 2,
        VERTEX: 1,
    });
    vi.stubGlobal('GPUTextureUsage', {
        TEXTURE_BINDING: 4,
        COPY_DST: 2,
        RENDER_ATTACHMENT: 16,
    });
    install_label_canvas_stub(labelFillText);

    return {
        draw,
        writeBuffer,
        submit,
        configure,
        getCurrentTexture,
        deviceDestroy,
        createRenderPipeline,
        loseDevice,
        rejectDeviceLost,
        labelFillText,
        createTexture,
        setBindGroup,
        boundTextureIds,
        destroyedTextureIds,
        destroyedAtSubmit,
        textQuadWrites,
        passLog,
        startFrameRecording: () => {
            boundTextureIds.length = 0;
            destroyedAtSubmit.length = 0;
            textQuadWrites.length = 0;
        },
        createBuffer,
    };
}

const channels_of = (rgba: Rgba): number[] => rgba.slice(0, 3).map((channel) => Math.round(channel * 255));

/** The content ink of a clip of this colour, which its waveform and notes are drawn in. */
const content_ink = (color: string): Rgba => readTimelinePalette().clipInk(color, 'rest').content.rgba;

/** The device-px left edge of every waveform bin of the '#336699' clips in the last frame. */
function decode_waveform_rect_left_edges(handles: WebGpuMockHandles, canvas: HTMLCanvasElement): number[] {
    return rects_in(decode_rects(handles, canvas), content_ink('#336699'), 1).map((rect) => rect.x1);
}

beforeEach(() => {
    vi.clearAllMocks();
    mocks.getCachedAudioBuffer.mockReturnValue(null);
    mocks.getCachedAudioBufferWaveformPeaks.mockReturnValue(new Float32Array());
    Object.defineProperty(window, 'devicePixelRatio', {
        configurable: true,
        value: 1,
    });
    applyTimelineTestTokens();
});

afterEach(() => {
    removeTimelineTestTokens();
    Reflect.deleteProperty(navigator, 'gpu');
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    document.body.replaceChildren();
    Object.defineProperty(window, 'devicePixelRatio', {
        configurable: true,
        value: original_device_pixel_ratio,
    });
});

/** One quad the frame wrote to the vertex buffer, in device pixels, with its first vertex colour. */
type DecodedRect = {
    x1: number;
    y1: number;
    x2: number;
    y2: number;
    rgb: number[];
    alpha: number;
    /** The colour and alpha of its bottom left vertex, which a gradient sets apart from the first. */
    footRgb: number[];
    footAlpha: number;
    /** Both sides vertical and the top level: a rectangle rather than a sloped stroke or triangle. */
    upright: boolean;
    /** Top left, top right, bottom left and bottom right, as the quad was written. */
    corners: [number, number][];
};

/** A coordinate without the noise of its round trip through 32-bit clip space. */
const device_px = (value: number): number => Math.round(value * 1000) / 1000;

/** Quads drawn in this ink, at this alpha when one is named. */
function rects_in(rects: DecodedRect[], ink: Rgba, alpha?: number): DecodedRect[] {
    const rgb = channels_of(ink).join();
    return rects.filter(
        (rect) => rect.rgb.join() === rgb && (alpha === undefined || Math.abs(rect.alpha - alpha) < 1e-6)
    );
}

/** The quads of the latest frame. Buffer 1 holds the text quads; every other one holds rects. */
function decode_rects(handles: WebGpuMockHandles, canvas: HTMLCanvasElement): DecodedRect[] {
    const rect_write = handles.writeBuffer.mock.calls.findLast(
        (call: unknown[]) => (call[0] as { bufferIndex?: number } | undefined)?.bufferIndex !== 1
    );
    if (!rect_write) {
        throw new Error('expected the frame to write the rect vertex buffer');
    }
    const data = rect_write[2] as Float32Array;
    // 6 vertices x 6 floats (xy + rgba) per rect, matching pushRect: vertex 0 is
    // the top-left corner, vertex 1 the top-right, vertex 2 the bottom-left.
    const floatsPerRect = 36;
    const rect_count = (rect_write[4] as number) / floatsPerRect;
    const rects: DecodedRect[] = [];
    for (let rect = 0; rect < rect_count; rect++) {
        const base = rect * floatsPerRect;
        rects.push({
            x1: device_px(((data[base]! + 1) / 2) * canvas.width),
            y1: device_px(((1 - data[base + 1]!) / 2) * canvas.height),
            x2: device_px(((data[base + 6]! + 1) / 2) * canvas.width),
            y2: device_px(((1 - data[base + 13]!) / 2) * canvas.height),
            rgb: [2, 3, 4].map((channel) => Math.round(data[base + channel]! * 255)),
            alpha: data[base + 5]!,
            footRgb: [14, 15, 16].map((channel) => Math.round(data[base + channel]! * 255)),
            footAlpha: data[base + 17]!,
            upright: data[base] === data[base + 12] && data[base + 1] === data[base + 7],
            corners: [0, 6, 12, 24].map((vertex) => [
                device_px(((data[base + vertex]! + 1) / 2) * canvas.width),
                device_px(((1 - data[base + vertex + 1]!) / 2) * canvas.height),
            ]),
        });
    }
    return rects;
}

describe('createWebGpuRenderer clip name labels', () => {
    it('rasterises each visible clip name at the shared Canvas2D label geometry', async () => {
        const canvas = document.createElement('canvas');
        canvas.width = 400;
        canvas.height = 80;
        const handles = install_webgpu_mocks(canvas);
        const renderer = await createWebGpuRenderer(canvas);
        if (!renderer) {
            throw new Error('expected WebGPU renderer');
        }

        renderer.render(create_test_model());

        // The clip spans beats 2..6 at 25 px/beat → 100 CSS px wide, so the
        // squeeze budget is `100 - 2 * inset` = 88. Inside its own texture the
        // glyph run starts at the origin and sits on the shared ascent; the
        // timeline placement is carried by the quad, not by `fillText`.
        //
        // The `maxWidth` argument is the *raster* width, which is the narrower
        // of the run and that budget — here the stubbed run, 10 px. `maxWidth`
        // only ever condenses, so passing the run's own width when it already
        // fits is a no-op, and passing the budget when it does not is the
        // condense. Sizing the raster from the budget instead would ask for a
        // texture as wide as the clip is drawn, which past
        // `maxTextureDimension2D` is a validation error and a missing label.
        expect(handles.labelFillText).toHaveBeenCalledWith('Audio Clip', 0, CLIP_LABEL_ASCENT_CSS_PX, 10);
        expect(10).toBeLessThan(100 - CLIP_LABEL_INSET_CSS_PX * 2);
        expect(handles.setBindGroup).toHaveBeenCalled();
    });

    it('rasterises a clip name at weight 500', async () => {
        const canvas = document.createElement('canvas');
        canvas.width = 400;
        canvas.height = 80;
        const handles = install_webgpu_mocks(canvas);
        const fonts: string[] = [];
        handles.labelFillText.mockImplementation(function (this: { font: string }) {
            fonts.push(this.font);
        });
        const renderer = await createWebGpuRenderer(canvas);
        if (!renderer) {
            throw new Error('expected WebGPU renderer');
        }

        renderer.render(create_test_model());

        expect(fonts).toEqual([expect.stringMatching(/^500 11px /)]);
    });

    it('measures and rasterises names again when a font loads, and not after dispose', async () => {
        const fonts = new EventTarget();
        Object.defineProperty(document, 'fonts', { value: fonts, configurable: true });
        const canvas = document.createElement('canvas');
        canvas.width = 400;
        canvas.height = 80;
        const handles = install_webgpu_mocks(canvas);
        const renderer = await createWebGpuRenderer(canvas);
        if (!renderer) {
            throw new Error('expected WebGPU renderer');
        }
        const model = create_test_model();
        model.tracks[0]!.clips[0]!.name = 'Late Face';
        renderer.render(model);
        handles.labelFillText.mockClear();

        // The loaded face is wider, so the name no longer fits its clip.
        label_metrics.per_char_css_px = 20;
        fonts.dispatchEvent(new Event('loadingdone'));
        const redrawn = handles.labelFillText.mock.calls.map(([text]) => String(text));
        const destroyed = [...handles.destroyedTextureIds];
        renderer.dispose();
        handles.labelFillText.mockClear();
        fonts.dispatchEvent(new Event('loadingdone'));
        label_metrics.per_char_css_px = 0;
        Reflect.deleteProperty(document, 'fonts');

        expect(redrawn).toEqual([expect.stringMatching(/…$/)]);
        expect(destroyed).toEqual(['label-tex-1']);
        expect(handles.labelFillText).not.toHaveBeenCalled();
    });

    it('measures names again in a renderer created after a face loaded unheard', async () => {
        const model = create_test_model();
        model.tracks[0]!.clips[0]!.name = 'Absent Face';
        // Each renderer gets its own device, as after a device loss.
        const draw = async (): Promise<string[]> => {
            const canvas = document.createElement('canvas');
            canvas.width = 400;
            canvas.height = 80;
            const handles = install_webgpu_mocks(canvas);
            const renderer = await createWebGpuRenderer(canvas);
            if (!renderer) {
                throw new Error('expected WebGPU renderer');
            }
            renderer.render(model);
            renderer.dispose();
            return handles.labelFillText.mock.calls.map(([text]) => String(text));
        };
        const before = await draw();

        // The wider face arrives with no renderer subscribed, so no event reaches one.
        label_metrics.per_char_css_px = 20;
        const after = await draw();
        label_metrics.per_char_css_px = 0;

        expect(before).toEqual(['Absent Face']);
        expect(after).toEqual([expect.stringMatching(/…$/)]);
    });

    it('rasterises the label of a generating clip in italic', async () => {
        const canvas = document.createElement('canvas');
        canvas.width = 400;
        canvas.height = 80;
        const handles = install_webgpu_mocks(canvas);
        const fonts: string[] = [];
        handles.labelFillText.mockImplementation(function (this: { font: string }) {
            fonts.push(this.font);
        });
        const renderer = await createWebGpuRenderer(canvas);
        if (!renderer) {
            throw new Error('expected WebGPU renderer');
        }
        const model = create_test_model();
        model.tracks[0]!.clips[0]!.generating = true;

        renderer.render(model);

        expect(fonts).toEqual([expect.stringMatching(/^italic 500 11px /)]);
    });

    it('draws variation clips, light-backed inline automation, and following clips in separate rows', async () => {
        const canvas = document.createElement('canvas');
        canvas.width = 400;
        canvas.height = 128;
        const handles = install_webgpu_mocks(canvas);
        const renderer = await createWebGpuRenderer(canvas);
        if (!renderer) {
            throw new Error('expected WebGPU renderer');
        }
        const base = create_test_model();
        const track = base.tracks[0]!;
        const clip = { ...track.clips[0]!, name: 'Variation Clip' };

        const model: TimelineRenderModel = {
            ...base,
            scrollY: 8,
            tracks: [
                {
                    ...track,
                    clips: [],
                    variationLanes: [{ id: 'variation-1', name: 'Variation 1', clips: [clip] }],
                    automationLanes: [
                        {
                            id: 'pan',
                            trackId: track.id,
                            parameterId: 'pan',
                            parameterName: 'Pan',
                            minValue: -1,
                            maxValue: 1,
                            color: '#428391',
                            valueAtBeat: () => 0,
                        },
                    ],
                },
                {
                    ...track,
                    id: 'following-track',
                    index: 1,
                    height: 24,
                    clips: [{ ...clip, id: 'following-clip', name: 'Following Clip' }],
                },
            ],
        };
        document.documentElement.style.setProperty('--color-timeline-lane', '#dfd9d0');
        resetResolvedTokenCache();
        renderer.render(model);

        expect(handles.labelFillText).toHaveBeenCalledWith('Variation Clip', 0, CLIP_LABEL_ASCENT_CSS_PX, 10);
        expect(handles.labelFillText).toHaveBeenCalledWith('Following Clip', 0, CLIP_LABEL_ASCENT_CSS_PX, 10);
        const rects = decode_rects(handles, canvas);
        // The variation lane spans 40..64 and the clip starts 1 px under its top; its 1 px top edge follows the corner.
        const edge = readTimelinePalette().clipInk('#336699', 'rest').edge.rgba;
        expect(rects_in(rects, edge)).toContainEqual(expect.objectContaining({ x1: 51, y1: 41, x2: 148, y2: 42 }));
        // The body ends 3 px over the lane's foot, its last row in by the corner.
        expect(rects).toContainEqual(expect.objectContaining({ x1: 50, y1: 42, x2: 149, y2: 60 }));
        expect(rects).toContainEqual(expect.objectContaining({ x1: 51, y1: 60, x2: 148, y2: 61 }));
        const backing = rects.findIndex(
            (rect) => rect.x1 === 0 && rect.x2 === 400 && rect.y1 === 64 && rect.y2 === 104
        );
        expect(rects[backing]).toMatchObject({ rgb: [223, 217, 208], alpha: 1 });
        const gridBar = readTimelinePalette().gridBar.rgba;
        const grid = rects.indexOf(rects_in(rects, gridBar)[0]!);
        expect(rects[grid]).toMatchObject({ x1: 0, y1: 0, x2: 1, y2: 128 });
        expect(grid).toBeGreaterThan(backing);
        const stroke = rects.findIndex((rect) => rect.x1 === 0 && rect.y1 === 83 && rect.y2 === 85);
        expect(stroke).toBeGreaterThan(grid);
        expect(rects[stroke]).toMatchObject({ rgb: [66, 131, 145], alpha: 1 });
        expect(rects[stroke]?.x2).toBeCloseTo(4);
        expect(rects_in(rects, edge)).toContainEqual(expect.objectContaining({ x1: 51, y1: 105, x2: 148, y2: 106 }));
        expect(rects).toContainEqual(expect.objectContaining({ x1: 51, y1: 124, x2: 148, y2: 125 }));
    });

    it('skips the label when the clip is too narrow to hold any text', async () => {
        const canvas = document.createElement('canvas');
        canvas.width = 400;
        canvas.height = 80;
        const handles = install_webgpu_mocks(canvas);
        const renderer = await createWebGpuRenderer(canvas);
        if (!renderer) {
            throw new Error('expected WebGPU renderer');
        }

        const base = create_test_model();
        // 0.4 beats × 25 px/beat = 10 CSS px < the 12 px of horizontal inset,
        // so `maxWidth` is non-positive and Canvas2D's `fillText` draws nothing.
        const narrow: TimelineRenderModel = {
            ...base,
            tracks: [{ ...base.tracks[0]!, clips: [{ ...base.tracks[0]!.clips[0]!, endBeat: 2.4 }] }],
        };

        renderer.render(narrow);

        expect(handles.labelFillText).not.toHaveBeenCalled();
    });

    it('reuses one cached texture for an unchanged label and re-rasterises when zoom changes', async () => {
        const canvas = document.createElement('canvas');
        canvas.width = 400;
        canvas.height = 80;
        const handles = install_webgpu_mocks(canvas);
        const renderer = await createWebGpuRenderer(canvas);
        if (!renderer) {
            throw new Error('expected WebGPU renderer');
        }

        const model = create_test_model();
        renderer.render(model);
        renderer.render(model);
        const afterTwoIdenticalFrames = handles.createTexture.mock.calls.length;

        renderer.render({ ...model, pixelsPerBeat: 50 });

        expect(afterTwoIdenticalFrames).toBe(1);
        expect(handles.createTexture.mock.calls.length).toBe(2);
    });

    it('sizes a label raster to the glyph run, not to the clip it sits on', async () => {
        const canvas = document.createElement('canvas');
        canvas.width = 400;
        canvas.height = 80;
        const handles = install_webgpu_mocks(canvas);
        const renderer = await createWebGpuRenderer(canvas);
        if (!renderer) {
            throw new Error('expected WebGPU renderer');
        }

        // A long clip at editing zoom. 400 beats × 25 px/beat is 10 000 CSS px
        // of drawn clip — well past `maxTextureDimension2D` once dpr is applied,
        // and the whole point is that the label does not care how wide the clip
        // is. The stubbed `measureText` reports a 10 px glyph run.
        const base = create_test_model();
        const wide: TimelineRenderModel = {
            ...base,
            tracks: [{ ...base.tracks[0]!, clips: [{ ...base.tracks[0]!.clips[0]!, startBeat: 0, endBeat: 400 }] }],
        };

        renderer.render(wide);

        const lastCall = handles.createTexture.mock.calls.at(-1) as [GPUTextureDescriptor] | undefined;
        const width = lastCall?.[0].size as { width: number } | undefined;
        expect(width?.width).toBeLessThanOrEqual(8192);
        // The run is 10 CSS px, so the raster is that wide (times dpr), not the
        // clip's 10 000. Asserting the actual value rather than just the ceiling
        // keeps this from passing on a texture that is merely clamped.
        expect(width?.width).toBe(10);
    });
});

/**
 * One clip per beat, each with its own name, so the number of *distinct* label
 * cache keys in a single frame is exactly `clipCount`. Every clip is 25 CSS px
 * wide, which clears the 12 px inset pair and so renders a label.
 */
const create_many_labelled_clips_model = (clipCount: number, namePrefix = 'Clip'): TimelineRenderModel => {
    const base = create_test_model();
    const template = base.tracks[0]!.clips[0]!;
    const clips = Array.from({ length: clipCount }, (_unused, index) => ({
        ...template,
        id: `clip-${index}`,
        name: `${namePrefix} ${index}`,
        startBeat: index,
        endBeat: index + 1,
        audioBufferId: undefined,
        type: 'midi' as const,
        midiNotes: [],
    }));
    return {
        ...base,
        tracks: [{ ...base.tracks[0]!, clips }],
        viewportEndBeat: clipCount,
    };
};

const create_wide_renderer_canvas = (clipCount: number): HTMLCanvasElement => {
    const canvas = document.createElement('canvas');
    // 25 device px per beat at dpr 1, plus slack, so no clip is viewport-culled.
    canvas.width = clipCount * 25 + 100;
    canvas.height = 80;
    return canvas;
};

/**
 * The label cache evicts by destroying a `GPUTexture`. The renderer collects
 * every label's bind group during the clip pass and only encodes them into the
 * render pass *after* that pass finishes — so any texture destroyed during the
 * pass is destroyed while a bind group referencing it is already queued for the
 * frame. WebGPU rejects the whole command buffer at submit: not one missing
 * label, the entire frame.
 *
 * These guards live past the cache's retention bound on purpose. A frame with
 * ten labels never evicts and passes identically with the bug present.
 */
describe('createWebGpuRenderer label texture lifetime across one frame', () => {
    const render_one_frame = async (clipCount: number) => {
        const canvas = create_wide_renderer_canvas(clipCount);
        const handles = install_webgpu_mocks(canvas);
        const renderer = await createWebGpuRenderer(canvas);
        if (!renderer) {
            throw new Error('expected WebGPU renderer');
        }
        handles.startFrameRecording();
        renderer.render(create_many_labelled_clips_model(clipCount));
        return handles;
    };

    it('keeps every encoded label texture alive through submit at 257 distinct labels', async () => {
        const handles = await render_one_frame(257);

        // The fixture really does put 257 distinct labels in the frame — the
        // assertion below is worthless if the frame quietly drew fewer.
        expect(handles.boundTextureIds).toHaveLength(257);

        const destroyedWhileQueued = handles.boundTextureIds.filter((id) => handles.destroyedAtSubmit.includes(id));
        expect(destroyedWhileQueued).toEqual([]);
    });

    it('keeps every encoded label texture alive through submit at 256 distinct labels', async () => {
        const handles = await render_one_frame(256);

        expect(handles.boundTextureIds).toHaveLength(256);
        expect(handles.destroyedAtSubmit).toEqual([]);
    });

    it('keeps every encoded label texture alive through submit well past the retention bound', async () => {
        const handles = await render_one_frame(500);

        expect(handles.boundTextureIds).toHaveLength(500);

        const destroyedWhileQueued = handles.boundTextureIds.filter((id) => handles.destroyedAtSubmit.includes(id));
        expect(destroyedWhileQueued).toEqual([]);
    });

    it('rasterises a 400-label frame once, not once per frame', async () => {
        const canvas = create_wide_renderer_canvas(400);
        const handles = install_webgpu_mocks(canvas);
        const renderer = await createWebGpuRenderer(canvas);
        if (!renderer) {
            throw new Error('expected WebGPU renderer');
        }
        const model = create_many_labelled_clips_model(400);

        renderer.render(model);
        const afterFirstFrame = handles.createTexture.mock.calls.length;
        renderer.render(model);
        renderer.render(model);

        // 400 distinct labels, three identical frames. A cache that retains the
        // frame's working set rasterises 400 textures and no more; one that
        // evicts inside the frame re-rasterises all 400 every frame.
        expect(afterFirstFrame).toBe(400);
        expect(handles.createTexture.mock.calls.length).toBe(400);
    });

    it('reclaims label textures once later frames stop naming them', async () => {
        const canvas = create_wide_renderer_canvas(400);
        const handles = install_webgpu_mocks(canvas);
        const renderer = await createWebGpuRenderer(canvas);
        if (!renderer) {
            throw new Error('expected WebGPU renderer');
        }

        // Two frames, 400 distinct names each, none shared — renaming a folder
        // of takes, or scrolling a long arrangement. 800 rasters against a 640
        // retention bound (512 clip names and 128 lines of lane text), so 160 of
        // the first frame's must be given back.
        renderer.render(create_many_labelled_clips_model(400, 'First'));
        renderer.render(create_many_labelled_clips_model(400, 'Second'));

        // Deferring destruction is not the same as never destroying. A renderer
        // that stops closing its frames leaks every texture it ever rasterised.
        expect(handles.destroyedTextureIds).toHaveLength(160);
    });
});

/**
 * The label sampler filters linearly. A quad whose edges land between texel
 * centres therefore resolves as a blur rather than as the glyphs, and because
 * the fractional part moves with the scroll offset, the blur crawls while the
 * timeline moves. Two things have to hold: the quad's origin is a whole device
 * pixel, and its extent is exactly the raster's — a quad a fraction narrower
 * than its texture minifies it, which blurs even at an integral origin.
 *
 * A power-of-two canvas keeps the clip-space round trip exact in float32, so
 * these read the vertices the GPU would actually receive.
 */
describe('createWebGpuRenderer label quad device-pixel snapping', () => {
    const CANVAS_W = 2048;
    const CANVAS_H = 512;

    /** Undo `pushTexturedQuad`'s clip-space mapping to recover device px. */
    const read_quad_device_px = (quad: Float32Array) => ({
        x1: (quad[0]! + 1) * (CANVAS_W / 2),
        y1: (1 - quad[1]!) * (CANVAS_H / 2),
        x2: (quad[4]! + 1) * (CANVAS_W / 2),
        y2: (1 - quad[9]!) * (CANVAS_H / 2),
    });

    /**
     * One clip whose left edge and track offset are both fractional in CSS px —
     * which is the ordinary case, not a contrived one: any non-integer zoom or
     * mid-scroll position produces it.
     */
    const create_fractional_model = (): TimelineRenderModel => {
        const base = create_test_model();
        return {
            ...base,
            pixelsPerBeat: 25.3,
            scrollY: 0.5,
            tracks: [
                {
                    ...base.tracks[0]!,
                    clips: [
                        {
                            ...base.tracks[0]!.clips[0]!,
                            startBeat: 1,
                            endBeat: 2,
                            audioBufferId: undefined,
                            type: 'midi' as const,
                            midiNotes: [],
                        },
                    ],
                },
            ],
        };
    };

    const render_fractional_frame = async (
        dpr: number,
        measuredWidthCssPx: number,
        inkMetrics: {
            actualBoundingBoxLeft?: number;
            actualBoundingBoxRight?: number;
            actualBoundingBoxAscent?: number;
            actualBoundingBoxDescent?: number;
        } = {}
    ) => {
        Object.defineProperty(window, 'devicePixelRatio', { configurable: true, value: dpr });
        const canvas = document.createElement('canvas');
        canvas.width = CANVAS_W;
        canvas.height = CANVAS_H;
        const handles = install_webgpu_mocks(canvas);
        install_label_canvas_stub(vi.fn(), measuredWidthCssPx, inkMetrics);
        const renderer = await createWebGpuRenderer(canvas);
        if (!renderer) {
            throw new Error('expected WebGPU renderer');
        }
        handles.startFrameRecording();
        renderer.render(create_fractional_model());
        const quad = handles.textQuadWrites.at(-1);
        if (!quad) {
            throw new Error('expected the frame to write a label quad');
        }
        return read_quad_device_px(quad);
    };

    it('places a label quad on whole device pixels from a fractional layout at dpr 1', async () => {
        // Pen at (1 × 25.3 + 6) = 31.3 CSS px, block top at (−0.5 + 4) = 3.5.
        const { x1, y1, x2, y2 } = await render_fractional_frame(1, 10);

        expect(Number.isInteger(x1)).toBe(true);
        expect(Number.isInteger(y1)).toBe(true);
        expect(x1).toBe(31);
        expect(y1).toBe(4);
        // A 10 CSS px run at dpr 1 is a 10-texel raster, and the quad covers it
        // exactly: one texel per device pixel.
        expect(x2 - x1).toBe(10);
        expect(y2 - y1).toBe(14);
    });

    it('matches the quad to the rounded-up raster size at dpr 2', async () => {
        // A 10.3 CSS px run at dpr 2 needs ceil(20.6) = 21 texels. Sizing the
        // quad from the CSS width instead gives 20.6 device px, so the raster
        // is minified by 2% — blurry at every position, integral or not.
        const { x1, y1, x2, y2 } = await render_fractional_frame(2, 10.3);

        expect(x1).toBe(63);
        expect(y1).toBe(7);
        expect(x2 - x1).toBe(21);
        expect(y2 - y1).toBe(28);
    });

    it('shifts the quad left by the raster overhang so the glyphs stay where the layout put them', async () => {
        // 2 CSS px of left side bearing: the raster grew leftwards to hold it,
        // so the quad has to move left by the same amount. Placing it at the
        // pen instead pushes every glyph 2px right of where the Canvas2D
        // renderer draws the same name.
        const { x1, x2 } = await render_fractional_frame(1, 10, {
            actualBoundingBoxLeft: 2,
            actualBoundingBoxRight: 12,
            actualBoundingBoxAscent: 10,
            actualBoundingBoxDescent: 4,
        });

        // Pen is at 31.3 device px; the raster starts 2px left of it.
        expect(x1).toBe(29);
        // 2px of bearing + 12px of ink.
        expect(x2 - x1).toBe(14);
    });
});

describe('createWebGpuRenderer audio waveform cache reads', () => {
    it('should draw cached audio waveform peaks through AudioEngine owner use cases', async () => {
        const canvas = document.createElement('canvas');
        canvas.width = 200;
        canvas.height = 80;
        const handles = install_webgpu_mocks(canvas);
        const renderer = await createWebGpuRenderer(canvas);
        if (!renderer) {
            throw new Error('expected WebGPU renderer');
        }
        mocks.getCachedAudioBuffer.mockReturnValue(create_test_audio_buffer(48_000, 480_000));
        mocks.getCachedAudioBufferWaveformPeaks.mockReturnValue(new Float32Array([0.1, 0.5, 0.25]));

        renderer.render(create_test_model());

        expect(mocks.getCachedAudioBuffer).toHaveBeenCalledWith({ bufferId: 'buf-1' });
        expect(mocks.getCachedAudioBufferWaveformPeaks).toHaveBeenCalledWith({
            bufferId: 'buf-1',
            numBins: 100,
            startSample: 24_000,
            endSample: 216_000,
        });
        expect(handles.writeBuffer).toHaveBeenCalled();
        expect(handles.draw).toHaveBeenCalled();
    });

    it('requests the clip-start-tempo source window when the map tempo differs from base tempo', async () => {
        const canvas = document.createElement('canvas');
        canvas.width = 200;
        canvas.height = 80;
        install_webgpu_mocks(canvas);
        const renderer = await createWebGpuRenderer(canvas);
        if (!renderer) {
            throw new Error('expected WebGPU renderer');
        }
        mocks.getCachedAudioBuffer.mockReturnValue(create_test_audio_buffer(48_000, 480_000));
        mocks.getCachedAudioBufferWaveformPeaks.mockReturnValue(new Float32Array([0.1, 0.5, 0.25]));
        const model = create_test_model();
        model.tracks[0]!.clips[0]!.clipStartTempo = 90;
        model.sourceTimeline = { secondsAtBeat: (beat) => (beat * 2) / 3, beatAtSeconds: (seconds) => seconds * 1.5 };
        renderer.render(model);
        expect(mocks.getCachedAudioBufferWaveformPeaks).toHaveBeenCalledWith(
            expect.objectContaining({ startSample: 32_000, endSample: 288_000 })
        );
    });

    it('requests canonical PCM and places its bins through the captured tempo map', async () => {
        const canvas = document.createElement('canvas');
        canvas.width = 400;
        canvas.height = 80;
        const handles = install_webgpu_mocks(canvas);
        const renderer = await createWebGpuRenderer(canvas);
        if (!renderer) {
            throw new Error('expected WebGPU renderer');
        }
        mocks.getCachedAudioBuffer.mockReturnValue(create_test_audio_buffer(48_000, 480_000));
        mocks.getCachedAudioBufferWaveformPeaks.mockReturnValue(new Float32Array([0.1, 0.5, 0.25]));
        const model = create_test_model();
        Object.assign(model.tracks[0]!.clips[0]!, {
            startBeat: 4,
            endBeat: 8,
            audioOffsetBeats: 12,
            audioOffsetSeconds: 0,
            clipStartTempo: 60,
        });
        model.sourceTimeline = {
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
        };

        renderer.render(model);

        expect(mocks.getCachedAudioBufferWaveformPeaks).toHaveBeenCalledWith({
            bufferId: 'buf-1',
            numBins: 100,
            startSample: 0,
            endSample: 288000,
        });
        // The first bin starts on beat 4, x 100, and is cut to the clip's 2 px padding.
        expect(decode_waveform_rect_left_edges(handles, canvas)).toEqual([102, 125, 150]);
    });

    it('moves a loaded waveform by the scrolled distance without reading the tempo map again', async () => {
        const canvas = document.createElement('canvas');
        canvas.width = 400;
        canvas.height = 80;
        const handles = install_webgpu_mocks(canvas);
        const renderer = await createWebGpuRenderer(canvas);
        if (!renderer) {
            throw new Error('expected WebGPU renderer');
        }
        mocks.getCachedAudioBuffer.mockReturnValue(create_test_audio_buffer(48_000, 480_000));
        mocks.getCachedAudioBufferWaveformPeaks.mockReturnValue(new Float32Array([0.1, 0.5, 0.25]));
        const model = create_test_model();
        Object.assign(model.tracks[0]!.clips[0]!, { startBeat: 4, endBeat: 8 });
        // The tempo halves at beat 6, inside the clip.
        const beatAtSeconds = vi.fn((seconds: number) => (seconds <= 3 ? seconds * 2 : 6 + (seconds - 3)));
        model.sourceTimeline = {
            secondsAtBeat: (beat) => (beat <= 6 ? beat / 2 : 3 + (beat - 6)),
            beatAtSeconds,
        };

        renderer.render(model);
        const first = decode_waveform_rect_left_edges(handles, canvas);
        expect(first).toHaveLength(3);
        expect(beatAtSeconds).toHaveBeenCalled();
        beatAtSeconds.mockClear();

        renderer.render({ ...model, viewportStartBeat: 2, viewportEndBeat: model.viewportEndBeat + 2 });

        expect(decode_waveform_rect_left_edges(handles, canvas)).toEqual(first.map((x) => x - 50));
        expect(beatAtSeconds).not.toHaveBeenCalled();
    });

    it('draws the pre-roll as leading silence and shortens the material for a negative offset (#2519)', async () => {
        const canvas = document.createElement('canvas');
        canvas.width = 400;
        canvas.height = 80;
        const handles = install_webgpu_mocks(canvas);
        const renderer = await createWebGpuRenderer(canvas);
        if (!renderer) {
            throw new Error('expected WebGPU renderer');
        }
        mocks.getCachedAudioBuffer.mockReturnValue(create_test_audio_buffer());
        mocks.getCachedAudioBufferWaveformPeaks.mockReturnValue(new Float32Array([0.6, 0.6, 0.6, 0.6]));

        // The issue's worked example: 4-beat clip (2 s at 120 BPM) at offset
        // -1 beat. The scheduler plays 0.5 s of silence then the file's first
        // 1.5 s, so the renderer must reserve 1 beat (25 device px at dpr 1)
        // as leading silence and window the source at samples 0..72_000.
        const base = create_test_model();
        const model: TimelineRenderModel = {
            ...base,
            tracks: [
                {
                    ...base.tracks[0]!,
                    clips: [{ ...base.tracks[0]!.clips[0]!, audioOffsetBeats: -1, stretchRatio: 1 }],
                },
            ],
        };

        renderer.render(model);

        expect(mocks.getCachedAudioBufferWaveformPeaks).toHaveBeenCalledWith({
            bufferId: 'buf-1',
            numBins: 75, // 100 device px minus the 25 px pre-roll
            startSample: 0,
            endSample: 72_000,
        });

        // The first waveform bin's left edge sits at cx1 (50) + 25 px of
        // pre-roll; the four equal bins tile the remaining 75 px.
        const waveformLeftEdges = decode_waveform_rect_left_edges(handles, canvas);
        expect(waveformLeftEdges).toHaveLength(4);
        expect(waveformLeftEdges[0]).toBeCloseTo(75);
        expect(waveformLeftEdges[3]).toBeCloseTo(75 + (75 / 4) * 3);
    });

    it('reads no peaks when the pre-roll swallows the whole clip', async () => {
        const canvas = document.createElement('canvas');
        canvas.width = 400;
        canvas.height = 80;
        install_webgpu_mocks(canvas);
        const renderer = await createWebGpuRenderer(canvas);
        if (!renderer) {
            throw new Error('expected WebGPU renderer');
        }
        mocks.getCachedAudioBuffer.mockReturnValue(create_test_audio_buffer());

        // Offset -5 beats against a 4-beat clip: the scheduler starts no
        // source, so there is no audible span to read or draw.
        const base = create_test_model();
        const model: TimelineRenderModel = {
            ...base,
            tracks: [
                {
                    ...base.tracks[0]!,
                    clips: [{ ...base.tracks[0]!.clips[0]!, audioOffsetBeats: -5, stretchRatio: 1 }],
                },
            ],
        };

        renderer.render(model);

        expect(mocks.getCachedAudioBufferWaveformPeaks).not.toHaveBeenCalled();
    });

    it('should skip waveform peak reads when the cached audio buffer is missing', async () => {
        const canvas = document.createElement('canvas');
        canvas.width = 200;
        canvas.height = 80;
        install_webgpu_mocks(canvas);
        const renderer = await createWebGpuRenderer(canvas);
        if (!renderer) {
            throw new Error('expected WebGPU renderer');
        }
        mocks.getCachedAudioBuffer.mockReturnValue(null);

        renderer.render(create_test_model());

        expect(mocks.getCachedAudioBuffer).toHaveBeenCalledWith({ bufferId: 'buf-1' });
        expect(mocks.getCachedAudioBufferWaveformPeaks).not.toHaveBeenCalled();
    });

    it('renders MIDI clip notes across the pitch range and submits a draw', async () => {
        const canvas = document.createElement('canvas');
        canvas.width = 400;
        canvas.height = 120;
        const handles = install_webgpu_mocks(canvas);
        const renderer = await createWebGpuRenderer(canvas);
        if (!renderer) {
            throw new Error('expected WebGPU renderer');
        }

        const midiModel: TimelineRenderModel = {
            ...create_test_model(),
            tracks: [
                {
                    id: 'midi-track',
                    name: 'MIDI',
                    index: 0,
                    kind: 'midi',
                    color: '#335577',
                    muted: false,
                    soloed: false,
                    height: 120,
                    automationMode: 'read',
                    clips: [
                        {
                            id: 'midi-1',
                            startBeat: 0,
                            endBeat: 8,
                            name: 'MIDI Clip',
                            color: '#446688',
                            type: 'midi',
                            muted: false,
                            // Notes span a pitch range so both the min and max
                            // update branches fire; a mid note covers neither.
                            // First note seeds min=max=60; a later lower note
                            // drives the `param < minPitch` branch and a later
                            // higher note the `param > maxPitch` branch.
                            midiNotes: [
                                { id: 'n1', pitch: 60, velocity: 100, startBeat: 0, duration: 2 },
                                { id: 'n2', pitch: 72, velocity: 100, startBeat: 2, duration: 2 },
                                { id: 'n3', pitch: 48, velocity: 100, startBeat: 4, duration: 2 },
                            ],
                            loopEnabled: true,
                            loopLength: 4,
                            midiOffsetBeats: undefined,
                            fadeInBeats: 0,
                            fadeOutBeats: 0,
                        },
                    ],
                },
            ],
        };

        renderer.render(midiModel);

        // A MIDI clip with visible notes must push rects onto the GPU buffer and draw.
        expect(handles.writeBuffer).toHaveBeenCalled();
        expect(handles.draw).toHaveBeenCalled();
    });

    it('completes a render of a dense non-looped clip and a clip narrower than its own margins', async () => {
        const canvas = document.createElement('canvas');
        canvas.width = 400;
        canvas.height = 120;
        const handles = install_webgpu_mocks(canvas);
        const renderer = await createWebGpuRenderer(canvas);
        if (!renderer) {
            throw new Error('expected WebGPU renderer');
        }

        // A dense clip: the shared rect budget, not a per-clip note cap, bounds the vertex buffer.
        const manyNotes = Array.from({ length: 400 }, (_, index) => ({
            id: `n${index}`,
            pitch: 60,
            velocity: 100,
            startBeat: index * 0.01,
            duration: 0.01,
        }));
        // A short non-looped clip with few notes: the while-loop reaches the
        // `!loopEnabled` break on its first pass (the cap path short-circuits
        // earlier in the dense clip above, so this clip covers the break).
        const midiModel: TimelineRenderModel = {
            ...create_test_model(),
            tracks: [
                {
                    id: 'midi-track',
                    name: 'MIDI',
                    index: 0,
                    kind: 'midi',
                    color: '#335577',
                    muted: false,
                    soloed: false,
                    height: 120,
                    automationMode: 'read',
                    clips: [
                        {
                            id: 'midi-many',
                            startBeat: 0,
                            endBeat: 8,
                            name: 'Dense',
                            color: '#446688',
                            type: 'midi',
                            muted: false,
                            midiNotes: manyNotes,
                            loopEnabled: false,
                            loopLength: 0,
                            midiOffsetBeats: 0,
                            fadeInBeats: 0,
                            fadeOutBeats: 0,
                        },
                        {
                            id: 'midi-sparse',
                            startBeat: 10,
                            endBeat: 10.05,
                            name: 'Sparse',
                            color: '#446688',
                            type: 'midi',
                            muted: false,
                            // A clip narrower than the 2px+2px inner margin
                            // (0.05 beats * 25px/beat = 1.25px < 4px). Any note
                            // inside it has finalX1 = cx1+2 > finalX2 = cx2-2, so
                            // the rect is suppressed (guard at line 396).
                            midiNotes: [{ id: 'sn', pitch: 60, velocity: 100, startBeat: 0, duration: 0.001 }],
                            loopEnabled: false,
                            loopLength: 0,
                            midiOffsetBeats: 0,
                            fadeInBeats: 0,
                            fadeOutBeats: 0,
                        },
                    ],
                },
            ],
        };

        renderer.render(midiModel);
        // The renderer must complete the render (draw called) without exhausting the buffer.
        expect(handles.draw).toHaveBeenCalled();
    });

    it('resize updates the canvas backing store and reconfigures the GPU context', async () => {
        const canvas = document.createElement('canvas');
        canvas.width = 100;
        canvas.height = 50;
        install_webgpu_mocks(canvas);
        const renderer = await createWebGpuRenderer(canvas);
        if (!renderer) {
            throw new Error('expected WebGPU renderer');
        }

        renderer.resize(320, 200);

        expect(canvas.width).toBe(320);
        expect(canvas.height).toBe(200);
        expect(canvas.style.width).toBe('320px');
        expect(canvas.style.height).toBe('200px');
    });

    it('resize is a no-op for a zero or negative pixel size', async () => {
        const canvas = document.createElement('canvas');
        canvas.width = 100;
        canvas.height = 50;
        install_webgpu_mocks(canvas);
        const renderer = await createWebGpuRenderer(canvas);
        if (!renderer) {
            throw new Error('expected WebGPU renderer');
        }

        renderer.resize(0, 200);
        // Backing store untouched by the zero-size guard.
        expect(canvas.width).toBe(100);
        expect(canvas.height).toBe(50);
    });

    it('resize honours a devicePixelRatio of 0 by falling back to 1', async () => {
        const canvas = document.createElement('canvas');
        canvas.width = 100;
        canvas.height = 50;
        install_webgpu_mocks(canvas);
        const renderer = await createWebGpuRenderer(canvas);
        if (!renderer) {
            throw new Error('expected WebGPU renderer');
        }
        Object.defineProperty(window, 'devicePixelRatio', { configurable: true, value: 0 });

        renderer.resize(320, 200);

        expect(canvas.width).toBe(320);
        expect(canvas.height).toBe(200);
    });
});

describe('createWebGpuRenderer render-path branches', () => {
    const base_model = (): TimelineRenderModel => ({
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
        trackHeight: 48,
        scrollY: 0,
        tempo: 120,
        timeSignatureNumerator: 4,
        timeSignatureDenominator: 4,
    });

    const make_renderer = async (width = 400, height = 120) => {
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const handles = install_webgpu_mocks(canvas);
        const renderer = await createWebGpuRenderer(canvas);
        if (!renderer) {
            throw new Error('expected WebGPU renderer');
        }
        return { renderer, canvas, handles };
    };

    beforeEach(() => {
        vi.clearAllMocks();
        mocks.getCachedAudioBuffer.mockReturnValue(null);
        mocks.getCachedAudioBufferWaveformPeaks.mockReturnValue(new Float32Array());
    });

    it('submits a frame that contains only grid lines when there are no clips', async () => {
        const { renderer, handles } = await make_renderer();
        // No tracks and the playhead offscreen: the only rects produced are the
        // bar/beat grid lines, which always cover beat 0 of the viewport.
        renderer.render({ ...base_model(), playheadPosition: 9999 });
        expect(handles.draw).toHaveBeenCalled();
    });

    it('parses an oklch clip color through the OKLab→sRGB path', async () => {
        const { renderer, handles } = await make_renderer();
        const model: TimelineRenderModel = {
            ...base_model(),
            tracks: [
                {
                    id: 't',
                    name: 'T',
                    index: 0,
                    kind: 'midi',
                    color: '',
                    muted: false,
                    soloed: false,
                    height: 48,
                    automationMode: 'read',
                    clips: [
                        {
                            id: 'c',
                            startBeat: 0,
                            endBeat: 8,
                            name: 'C',
                            // Two oklch clips cover both gamma branches: a bright
                            // warm color (channels well above 0.0031308) and a
                            // near-black color (channels at/below 0.0031308 take
                            // the 12.92*x linear segment of the sRGB curve).
                            color: 'oklch(0.62 0.18 35)',
                            type: 'midi',
                            muted: false,
                            midiNotes: [{ id: 'on', pitch: 60, velocity: 100, startBeat: 0, duration: 2 }],
                            loopEnabled: false,
                            midiOffsetBeats: 0,
                            fadeInBeats: 0,
                            fadeOutBeats: 0,
                        },
                        {
                            id: 'c-dark',
                            startBeat: 8,
                            endBeat: 16,
                            name: 'Dark',
                            color: 'oklch(0.002 0 0)',
                            type: 'midi',
                            muted: false,
                            midiNotes: [{ id: 'dn', pitch: 60, velocity: 100, startBeat: 0, duration: 2 }],
                            loopEnabled: false,
                            midiOffsetBeats: 0,
                            fadeInBeats: 0,
                            fadeOutBeats: 0,
                        },
                    ],
                },
            ],
        };

        renderer.render(model);
        // If the oklch parse produced NaN/garbage the renderer would still run,
        // but the draw completing confirms the color path did not throw.
        expect(handles.draw).toHaveBeenCalled();
    });

    it('falls back to the track color and the default oklch when clip/track colors are empty', async () => {
        const { renderer, handles } = await make_renderer();
        // Empty clip color AND empty track color forces both `||` fallbacks to
        // resolve to the hard-coded oklch default.
        const model: TimelineRenderModel = {
            ...base_model(),
            tracks: [
                {
                    id: 't',
                    name: 'T',
                    index: 0,
                    kind: 'audio',
                    color: '',
                    muted: false,
                    soloed: false,
                    height: 48,
                    automationMode: 'read',
                    clips: [
                        {
                            id: 'c',
                            startBeat: 0,
                            endBeat: 8,
                            name: 'C',
                            color: '',
                            type: 'audio',
                            muted: false,
                            midiNotes: [],
                            loopEnabled: false,
                            fadeInBeats: 0,
                            fadeOutBeats: 0,
                        },
                    ],
                },
            ],
        };

        renderer.render(model);
        expect(handles.draw).toHaveBeenCalled();
    });

    it('parses a 3-character shorthand hex color', async () => {
        const { renderer, handles } = await make_renderer();
        const model: TimelineRenderModel = {
            ...base_model(),
            tracks: [
                {
                    id: 't',
                    name: 'T',
                    index: 0,
                    kind: 'audio',
                    color: '#abc',
                    muted: false,
                    soloed: false,
                    height: 48,
                    automationMode: 'read',
                    clips: [
                        {
                            id: 'c',
                            startBeat: 0,
                            endBeat: 8,
                            name: 'C',
                            color: '#abc',
                            type: 'audio',
                            muted: false,
                            midiNotes: [],
                            loopEnabled: false,
                            fadeInBeats: 0,
                            fadeOutBeats: 0,
                        },
                    ],
                },
            ],
        };

        renderer.render(model);
        expect(handles.draw).toHaveBeenCalled();
    });

    it('parses a malformed hex color by falling back to the 0.4 defaults', async () => {
        const { renderer, handles } = await make_renderer();
        const model: TimelineRenderModel = {
            ...base_model(),
            tracks: [
                {
                    id: 't',
                    name: 'T',
                    index: 0,
                    kind: 'audio',
                    // Non-hex garbage in every channel slice: parseInt yields NaN
                    // for r/g/b alike, so each resolves to the 0.4 fallback
                    // (the isNaN ternaries on line 80).
                    color: 'zzzzzz',
                    muted: false,
                    soloed: false,
                    height: 48,
                    automationMode: 'read',
                    clips: [
                        {
                            id: 'c',
                            startBeat: 0,
                            endBeat: 8,
                            name: 'C',
                            color: 'zzzzzz',
                            type: 'audio',
                            muted: false,
                            midiNotes: [],
                            loopEnabled: false,
                            fadeInBeats: 0,
                            fadeOutBeats: 0,
                        },
                    ],
                },
            ],
        };

        renderer.render(model);
        expect(handles.draw).toHaveBeenCalled();
    });

    it('dims a muted clip and highlights a selected clip', async () => {
        const { renderer, canvas, handles } = await make_renderer();
        const model: TimelineRenderModel = {
            ...base_model(),
            selectedTrackId: 't',
            selectedClipIds: ['c-sel'],
            tracks: [
                {
                    id: 't',
                    name: 'T',
                    index: 0,
                    kind: 'audio',
                    color: '#336699',
                    muted: false,
                    soloed: false,
                    height: 48,
                    automationMode: 'read',
                    clips: [
                        {
                            id: 'c-mute',
                            startBeat: 0,
                            endBeat: 4,
                            name: 'Mute',
                            color: '#336699',
                            type: 'audio',
                            muted: true,
                            midiNotes: [],
                            loopEnabled: false,
                            fadeInBeats: 0,
                            fadeOutBeats: 0,
                        },
                        {
                            id: 'c-sel',
                            startBeat: 4,
                            endBeat: 8,
                            name: 'Sel',
                            color: '#336699',
                            type: 'audio',
                            muted: false,
                            midiNotes: [],
                            loopEnabled: false,
                            fadeInBeats: 0,
                            fadeOutBeats: 0,
                        },
                    ],
                },
            ],
        };

        renderer.render(model);

        const palette = readTimelinePalette();
        const rects = decode_rects(handles, canvas);
        // The muted clip's edge carries the muted body alpha; the other one wears the lit ring.
        const mutedEdge = palette.clipInk('#336699', 'muted').edge.rgba;
        expect(rects_in(rects, mutedEdge)).toEqual([expect.objectContaining({ x1: 1, x2: 98 })]);
        expect(rects_in(rects, mutedEdge)[0]!.alpha).toBeCloseTo(0.38);
        const lit = rects_in(rects, palette.lit.rgba, 1);
        expect(lit).toContainEqual(expect.objectContaining({ x1: 100, y1: 2, x2: 199, y2: 2.5 }));
        expect(lit).toContainEqual(expect.objectContaining({ x1: 100, y1: 43.5, x2: 199, y2: 44 }));
    });

    it('lays the top line of a muted clip once, beside its body', async () => {
        const { renderer, canvas, handles } = await make_renderer();
        const model = base_model();

        renderer.render({
            ...model,
            tracks: [
                {
                    id: 't',
                    name: 'T',
                    index: 0,
                    kind: 'audio',
                    color: '#336699',
                    muted: false,
                    soloed: false,
                    height: 48,
                    automationMode: 'read',
                    clips: [
                        {
                            id: 'c-mute',
                            startBeat: 0,
                            endBeat: 4,
                            name: '',
                            color: '#336699',
                            type: 'audio',
                            muted: true,
                            midiNotes: [],
                            loopEnabled: false,
                            fadeInBeats: 0,
                            fadeOutBeats: 0,
                        },
                    ],
                },
            ],
        });

        // The body starts at y 1; the muted body alpha is 0.38.
        const onRow = (y: number) =>
            decode_rects(handles, canvas).filter(
                (rect) =>
                    Math.abs(rect.alpha - 0.38) < 1e-6 && rect.x1 <= 50 && rect.x2 > 50 && rect.y1 <= y && y < rect.y2
            );
        expect(onRow(1.5)).toHaveLength(1);
        expect(onRow(2.5)).toHaveLength(1);
    });

    it('culls clips that fall entirely outside the viewport horizontally', async () => {
        const { renderer, handles } = await make_renderer(400, 120);
        // Viewport is 0..16 beats (0..400px). A clip at beat 100..104 is fully
        // offscreen to the right and is skipped by the cx1 > w cull.
        const model: TimelineRenderModel = {
            ...base_model(),
            tracks: [
                {
                    id: 't',
                    name: 'T',
                    index: 0,
                    kind: 'audio',
                    color: '#336699',
                    muted: false,
                    soloed: false,
                    height: 48,
                    automationMode: 'read',
                    clips: [
                        {
                            id: 'c-off',
                            startBeat: 100,
                            endBeat: 104,
                            name: 'Off',
                            color: '#336699',
                            type: 'audio',
                            muted: false,
                            midiNotes: [],
                            loopEnabled: false,
                            fadeInBeats: 0,
                            fadeOutBeats: 0,
                        },
                    ],
                },
            ],
        };

        renderer.render(model);
        // Grid lines and playhead still draw, so the frame is submitted even
        // though the clip itself was culled.
        expect(handles.draw).toHaveBeenCalled();
    });

    it('skips audio waveform drawing when the clip is narrower than 4px', async () => {
        const { renderer } = await make_renderer(400, 120);
        mocks.getCachedAudioBuffer.mockReturnValue(create_test_audio_buffer());

        // A 0.05-beat clip is ~1.25px wide (< 4px), so the waveform branch's
        // `w >= 4` guard short-circuits and no peaks are read.
        const model: TimelineRenderModel = {
            ...base_model(),
            tracks: [
                {
                    id: 't',
                    name: 'T',
                    index: 0,
                    kind: 'audio',
                    color: '#336699',
                    muted: false,
                    soloed: false,
                    height: 48,
                    automationMode: 'read',
                    clips: [
                        {
                            id: 'c-thin',
                            startBeat: 0,
                            endBeat: 0.05,
                            name: 'Thin',
                            color: '#336699',
                            type: 'audio',
                            muted: false,
                            midiNotes: [],
                            audioBufferId: 'buf-1',
                            loopEnabled: false,
                            fadeInBeats: 0,
                            fadeOutBeats: 0,
                        },
                    ],
                },
            ],
        };

        renderer.render(model);
        expect(mocks.getCachedAudioBufferWaveformPeaks).not.toHaveBeenCalled();
    });

    it('applies default offset and stretch when the clip omits them', async () => {
        const { renderer } = await make_renderer(400, 120);
        mocks.getCachedAudioBuffer.mockReturnValue(create_test_audio_buffer());
        mocks.getCachedAudioBufferWaveformPeaks.mockReturnValue(new Float32Array([0.5, 0.5]));

        // audioOffsetBeats and stretchRatio omitted → the renderer applies the
        // `?? 0` / `?? 1` defaults when computing the sample window.
        const model: TimelineRenderModel = {
            ...base_model(),
            tracks: [
                {
                    id: 't',
                    name: 'T',
                    index: 0,
                    kind: 'audio',
                    color: '#336699',
                    muted: false,
                    soloed: false,
                    height: 48,
                    automationMode: 'read',
                    clips: [
                        {
                            id: 'c',
                            startBeat: 0,
                            endBeat: 8,
                            name: 'C',
                            color: '#336699',
                            type: 'audio',
                            muted: false,
                            midiNotes: [],
                            audioBufferId: 'buf-1',
                            loopEnabled: false,
                            fadeInBeats: 0,
                            fadeOutBeats: 0,
                        },
                    ],
                },
            ],
        };

        renderer.render(model);
        // With defaults (offset 0, stretch 1) the sample window starts at 0.
        expect(mocks.getCachedAudioBufferWaveformPeaks).toHaveBeenCalledWith(
            expect.objectContaining({ bufferId: 'buf-1', startSample: 0 })
        );
    });

    it('skips waveform bins that resolve to zero amplitude', async () => {
        const { renderer } = await make_renderer(400, 120);
        mocks.getCachedAudioBuffer.mockReturnValue(create_test_audio_buffer());
        // A sparse peak array with a leading zero bin (a height of 0 is
        // skipped) followed by a real bin; index access on a Float32Array never
        // yields undefined, so the `?? 0` only fires on a hand-built sparse-like
        // input — here we assert the zero bin draws nothing while a real bin does.
        mocks.getCachedAudioBufferWaveformPeaks.mockReturnValue(new Float32Array([0, 0.6]));

        const model: TimelineRenderModel = {
            ...base_model(),
            tracks: [
                {
                    id: 't',
                    name: 'T',
                    index: 0,
                    kind: 'audio',
                    color: '#336699',
                    muted: false,
                    soloed: false,
                    height: 48,
                    automationMode: 'read',
                    clips: [
                        {
                            id: 'c',
                            startBeat: 0,
                            endBeat: 8,
                            name: 'C',
                            color: '#336699',
                            type: 'audio',
                            muted: false,
                            midiNotes: [],
                            audioBufferId: 'buf-1',
                            audioOffsetBeats: 0,
                            stretchRatio: 1,
                            loopEnabled: false,
                            fadeInBeats: 0,
                            fadeOutBeats: 0,
                        },
                    ],
                },
            ],
        };

        renderer.render(model);
        expect(mocks.getCachedAudioBufferWaveformPeaks).toHaveBeenCalled();
    });

    it('skips the waveform pass entirely when the cached buffer is absent', async () => {
        const { renderer } = await make_renderer(400, 120);
        mocks.getCachedAudioBuffer.mockReturnValue(null);

        const model: TimelineRenderModel = {
            ...base_model(),
            tracks: [
                {
                    id: 't',
                    name: 'T',
                    index: 0,
                    kind: 'audio',
                    color: '#336699',
                    muted: false,
                    soloed: false,
                    height: 48,
                    automationMode: 'read',
                    clips: [
                        {
                            id: 'c',
                            startBeat: 0,
                            endBeat: 8,
                            name: 'C',
                            color: '#336699',
                            type: 'audio',
                            muted: false,
                            midiNotes: [],
                            audioBufferId: 'buf-1',
                            loopEnabled: false,
                            fadeInBeats: 0,
                            fadeOutBeats: 0,
                        },
                    ],
                },
            ],
        };

        renderer.render(model);
        expect(mocks.getCachedAudioBufferWaveformPeaks).not.toHaveBeenCalled();
    });

    it('draws the playhead when it sits within the viewport', async () => {
        const { renderer, handles } = await make_renderer(400, 120);
        const model: TimelineRenderModel = {
            ...base_model(),
            playheadPosition: 4,
        };

        renderer.render(model);
        expect(handles.draw).toHaveBeenCalled();
    });

    it('renders with a zero devicePixelRatio by falling back to 1', async () => {
        const { renderer, handles } = await make_renderer(400, 120);
        Object.defineProperty(window, 'devicePixelRatio', { configurable: true, value: 0 });

        const model: TimelineRenderModel = {
            ...base_model(),
            tracks: [
                {
                    id: 't',
                    name: 'T',
                    index: 0,
                    kind: 'audio',
                    color: '#336699',
                    muted: false,
                    soloed: false,
                    height: 48,
                    automationMode: 'read',
                    clips: [
                        {
                            id: 'c',
                            startBeat: 0,
                            endBeat: 8,
                            name: 'C',
                            color: '#336699',
                            type: 'audio',
                            muted: false,
                            midiNotes: [],
                            loopEnabled: false,
                            fadeInBeats: 0,
                            fadeOutBeats: 0,
                        },
                    ],
                },
            ],
        };

        renderer.render(model);
        expect(handles.draw).toHaveBeenCalled();
    });

    it('is a no-op when the canvas backing store has no area', async () => {
        const { renderer, handles } = await make_renderer(0, 0);
        const model: TimelineRenderModel = {
            ...base_model(),
            playheadPosition: 4,
        };

        renderer.render(model);
        // Zero-sized canvas → render returns before emitting any rects.
        expect(handles.draw).not.toHaveBeenCalled();
    });

    it('reads no waveform bins when the cached peaks array is empty', async () => {
        const { renderer } = await make_renderer(400, 120);
        mocks.getCachedAudioBuffer.mockReturnValue(create_test_audio_buffer());
        // Buffer present but peaks empty: the `binsToDraw > 0` guard short-
        // circuits so the per-bin loop never runs.
        mocks.getCachedAudioBufferWaveformPeaks.mockReturnValue(new Float32Array());

        const model: TimelineRenderModel = {
            ...base_model(),
            tracks: [
                {
                    id: 't',
                    name: 'T',
                    index: 0,
                    kind: 'audio',
                    color: '#336699',
                    muted: false,
                    soloed: false,
                    height: 48,
                    automationMode: 'read',
                    clips: [
                        {
                            id: 'c',
                            startBeat: 0,
                            endBeat: 8,
                            name: 'C',
                            color: '#336699',
                            type: 'audio',
                            muted: false,
                            midiNotes: [],
                            audioBufferId: 'buf-1',
                            audioOffsetBeats: 0,
                            stretchRatio: 1,
                            loopEnabled: false,
                            fadeInBeats: 0,
                            fadeOutBeats: 0,
                        },
                    ],
                },
            ],
        };

        renderer.render(model);
        expect(mocks.getCachedAudioBufferWaveformPeaks).toHaveBeenCalled();
    });
});

describe('createWebGpuRenderer factory failure paths', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.getCachedAudioBuffer.mockReturnValue(null);
        mocks.getCachedAudioBufferWaveformPeaks.mockReturnValue(new Float32Array());
    });
    afterEach(() => {
        Reflect.deleteProperty(navigator, 'gpu');
        vi.unstubAllGlobals();
    });

    it('returns null when WebGPU is unavailable', async () => {
        Reflect.deleteProperty(navigator, 'gpu');
        const canvas = document.createElement('canvas');
        const renderer = await createWebGpuRenderer(canvas);
        expect(renderer).toBeNull();
    });

    it('returns null when no adapter is available', async () => {
        const canvas = document.createElement('canvas');
        Object.defineProperty(navigator, 'gpu', {
            configurable: true,
            value: {
                requestAdapter: vi.fn().mockResolvedValue(null),
                getPreferredCanvasFormat: vi.fn(() => 'bgra8unorm'),
            },
        });
        const renderer = await createWebGpuRenderer(canvas);
        expect(renderer).toBeNull();
    });

    it('returns null when the canvas has no webgpu context', async () => {
        const canvas = document.createElement('canvas');
        const device = {
            createShaderModule: vi.fn(),
            createRenderPipeline: vi.fn(),
            createBuffer: vi.fn(() => ({ size: 0, destroy: vi.fn() })),
            createCommandEncoder: vi.fn(),
            destroy: vi.fn(),
            queue: { writeBuffer: vi.fn(), submit: vi.fn() },
        };
        const adapter = { requestDevice: vi.fn().mockResolvedValue(device) };
        Object.defineProperty(navigator, 'gpu', {
            configurable: true,
            value: {
                requestAdapter: vi.fn().mockResolvedValue(adapter),
                getPreferredCanvasFormat: vi.fn(() => 'bgra8unorm'),
            },
        });
        Object.defineProperty(canvas, 'getContext', {
            configurable: true,
            value: vi.fn(() => null),
        });
        const onContextLocked = vi.fn();
        const renderer = await createWebGpuRenderer(canvas, { onContextLocked });
        expect(renderer).toBeNull();
        expect(device.destroy).toHaveBeenCalledOnce();
        expect(onContextLocked).not.toHaveBeenCalled();
    });

    it('destroys the acquired device and skips onDeviceLost when pipeline setup throws', async () => {
        const canvas = document.createElement('canvas');
        canvas.width = 400;
        canvas.height = 80;
        const handles = install_webgpu_mocks(canvas);
        handles.createRenderPipeline.mockImplementationOnce(() => {
            throw new Error('pipeline compilation failed');
        });
        const onDeviceLost = vi.fn();
        const onContextLocked = vi.fn();

        const renderer = await createWebGpuRenderer(canvas, { onDeviceLost, onContextLocked });

        await Promise.resolve();
        expect(renderer).toBeNull();
        expect(handles.deviceDestroy).toHaveBeenCalledOnce();
        expect(onDeviceLost).not.toHaveBeenCalled();
        expect(onContextLocked).toHaveBeenCalledOnce();
    });

    it('calls onDeviceLost once on unexpected device loss and stops touching the device', async () => {
        const canvas = document.createElement('canvas');
        canvas.width = 400;
        canvas.height = 80;
        const handles = install_webgpu_mocks(canvas);
        const onDeviceLost = vi.fn();
        const renderer = await createWebGpuRenderer(canvas, { onDeviceLost });
        if (!renderer) {
            throw new Error('expected WebGPU renderer');
        }
        handles.writeBuffer.mockClear();
        handles.submit.mockClear();
        handles.configure.mockClear();
        handles.getCurrentTexture.mockClear();

        handles.loseDevice({ reason: 'unknown', message: 'gpu crash' });
        await Promise.resolve();
        await Promise.resolve();

        expect(onDeviceLost).toHaveBeenCalledOnce();

        renderer.render(create_test_model());
        renderer.resize(500, 100);

        expect(handles.writeBuffer).not.toHaveBeenCalled();
        expect(handles.submit).not.toHaveBeenCalled();
        expect(handles.configure).not.toHaveBeenCalled();
        expect(handles.getCurrentTexture).not.toHaveBeenCalled();
    });

    it('ignores destroyed device losses and makes dispose idempotent', async () => {
        const canvas = document.createElement('canvas');
        canvas.width = 400;
        canvas.height = 80;
        const handles = install_webgpu_mocks(canvas);
        const onDeviceLost = vi.fn();
        const renderer = await createWebGpuRenderer(canvas, { onDeviceLost });
        if (!renderer) {
            throw new Error('expected WebGPU renderer');
        }
        handles.writeBuffer.mockClear();
        handles.submit.mockClear();
        handles.configure.mockClear();
        handles.getCurrentTexture.mockClear();

        handles.loseDevice({ reason: 'destroyed', message: '' });
        await Promise.resolve();
        await Promise.resolve();

        expect(onDeviceLost).not.toHaveBeenCalled();
        renderer.render(create_test_model());
        renderer.resize(500, 100);
        expect(handles.writeBuffer).not.toHaveBeenCalled();
        expect(handles.submit).not.toHaveBeenCalled();
        expect(handles.configure).not.toHaveBeenCalled();
        expect(handles.getCurrentTexture).not.toHaveBeenCalled();

        renderer.dispose();
        renderer.dispose();
        await Promise.resolve();

        expect(onDeviceLost).not.toHaveBeenCalled();
        expect(handles.deviceDestroy).toHaveBeenCalledOnce();
        expect(handles.createBuffer).toHaveBeenCalledTimes(2);
        for (const result of handles.createBuffer.mock.results) {
            expect((result.value as { destroy: ReturnType<typeof vi.fn> }).destroy).toHaveBeenCalledOnce();
        }
    });

    it('ignores the destroyed loss fired by dispose itself', async () => {
        const canvas = document.createElement('canvas');
        canvas.width = 400;
        canvas.height = 80;
        const handles = install_webgpu_mocks(canvas);
        const onDeviceLost = vi.fn();
        const renderer = await createWebGpuRenderer(canvas, { onDeviceLost });
        if (!renderer) {
            throw new Error('expected WebGPU renderer');
        }
        handles.writeBuffer.mockClear();
        handles.submit.mockClear();
        handles.configure.mockClear();
        handles.getCurrentTexture.mockClear();

        renderer.dispose();
        await Promise.resolve();
        await Promise.resolve();

        renderer.render(create_test_model());
        renderer.resize(500, 100);

        expect(onDeviceLost).not.toHaveBeenCalled();
        expect(handles.deviceDestroy).toHaveBeenCalledOnce();
        expect(handles.writeBuffer).not.toHaveBeenCalled();
        expect(handles.submit).not.toHaveBeenCalled();
        expect(handles.configure).not.toHaveBeenCalled();
        expect(handles.getCurrentTexture).not.toHaveBeenCalled();
    });

    it('calls onDeviceLost once when device.lost rejects unexpectedly and stops touching the device', async () => {
        const canvas = document.createElement('canvas');
        canvas.width = 400;
        canvas.height = 80;
        const handles = install_webgpu_mocks(canvas);
        const onDeviceLost = vi.fn();
        const renderer = await createWebGpuRenderer(canvas, { onDeviceLost });
        if (!renderer) {
            throw new Error('expected WebGPU renderer');
        }
        handles.writeBuffer.mockClear();
        handles.submit.mockClear();
        handles.configure.mockClear();
        handles.getCurrentTexture.mockClear();

        handles.rejectDeviceLost(new Error('unexpected lost rejection'));
        await Promise.resolve();
        await Promise.resolve();

        expect(onDeviceLost).toHaveBeenCalledOnce();

        renderer.render(create_test_model());
        renderer.resize(500, 100);

        expect(handles.writeBuffer).not.toHaveBeenCalled();
        expect(handles.submit).not.toHaveBeenCalled();
        expect(handles.configure).not.toHaveBeenCalled();
        expect(handles.getCurrentTexture).not.toHaveBeenCalled();
    });

    it('suppresses onDeviceLost when device.lost rejects after dispose', async () => {
        const canvas = document.createElement('canvas');
        canvas.width = 400;
        canvas.height = 80;
        const handles = install_webgpu_mocks(canvas);
        const onDeviceLost = vi.fn();
        const renderer = await createWebGpuRenderer(canvas, { onDeviceLost });
        if (!renderer) {
            throw new Error('expected WebGPU renderer');
        }
        // Keep destroy from settling the lost promise so we can test a post-dispose rejection.
        handles.deviceDestroy.mockImplementationOnce(() => {});

        renderer.dispose();
        handles.rejectDeviceLost(new Error('late rejection'));
        await Promise.resolve();
        await Promise.resolve();

        expect(onDeviceLost).not.toHaveBeenCalled();
    });
});

/**
 * Both timeline renderers must draw the same audio window for the same clip
 * (#2519): the drawn sample span and the leading pre-roll gap are the shared
 * `audioWaveformSpan` law, so any divergence between the Canvas2D and WebGPU
 * paths here is a renderer re-deriving the math on its own. Each case renders
 * the identical clip through `drawClip` and through a full WebGPU frame (dpr 1,
 * so both work in the same pixels) and compares what each asked the peaks
 * cache for and where each started drawing the waveform.
 */
describe('audio waveform span parity across renderers (#2519)', () => {
    /**
     * The Canvas2D context stub drawClip needs; geometry-relevant calls only.
     * `any`-shaped like the sibling clipDrawing.spec stub — a full
     * CanvasRenderingContext2D double would reimplement 46 unused members.
     */
    const create_canvas_2d_stub = (): any => ({
        beginPath: vi.fn(),
        closePath: vi.fn(),
        roundRect: vi.fn(),
        fill: vi.fn(),
        stroke: vi.fn(),
        moveTo: vi.fn(),
        lineTo: vi.fn(),
        rect: vi.fn(),
        clip: vi.fn(),
        save: vi.fn(),
        restore: vi.fn(),
        fillRect: vi.fn(),
        clearRect: vi.fn(),
        translate: vi.fn(),
        arc: vi.fn(),
        fillText: vi.fn(),
        measureText: vi.fn().mockReturnValue({ width: 10 }),
        createLinearGradient: vi.fn().mockReturnValue({ addColorStop: vi.fn() }),
        fillStyle: '',
        strokeStyle: '',
        font: '',
        globalAlpha: 1,
        lineWidth: 1,
        lineDashOffset: 0,
        shadowColor: '',
        shadowBlur: 0,
        shadowOffsetY: 0,
        setLineDash: vi.fn(),
    });

    /** Render one clip through both renderers; report each one's span and gap. */
    const render_through_both = async (audioOffsetBeats: number, stretchRatio: number) => {
        const base = create_test_model();
        const clip = { ...base.tracks[0]!.clips[0]!, audioOffsetBeats, stretchRatio };
        mocks.getCachedAudioBuffer.mockReturnValue(create_test_audio_buffer(48_000, 480_000));
        mocks.getCachedAudioBufferWaveformPeaks.mockReturnValue(new Float32Array([0.6, 0.6, 0.6, 0.6]));

        // Canvas2D: clip beats 2..6 at 25 px/beat → x = 50, w = 100, inset 2.
        const canvasCtx = create_canvas_2d_stub();
        drawClip({ ctx: canvasCtx, model: base }, clip, { trackY: 0, trackHeight: 48, ground: 'lane' });
        const canvasPeaksCall = mocks.getCachedAudioBufferWaveformPeaks.mock.calls.at(-1)![0];
        // Only the waveform draws with lineTo here.
        const firstWaveformX = canvasCtx.lineTo.mock.calls[0]![0];
        const canvasGapPx = firstWaveformX - 50;

        // WebGPU, at dpr 1 so its device px are the canvas renderer's CSS px.
        const canvas = document.createElement('canvas');
        canvas.width = 400;
        canvas.height = 80;
        const handles = install_webgpu_mocks(canvas);
        const renderer = await createWebGpuRenderer(canvas);
        if (!renderer) {
            throw new Error('expected WebGPU renderer');
        }
        renderer.render({ ...base, tracks: [{ ...base.tracks[0]!, clips: [clip] }] });
        const gpuPeaksCall = mocks.getCachedAudioBufferWaveformPeaks.mock.calls.at(-1)![0];
        const gpuGapPx = decode_waveform_rect_left_edges(handles, canvas)[0]! - 50;

        return { canvasPeaksCall, canvasGapPx, gpuPeaksCall, gpuGapPx };
    };

    it.each([
        { audioOffsetBeats: 2, stretchRatio: 1, startSample: 48_000, endSample: 144_000, gapPx: 0 },
        { audioOffsetBeats: 0, stretchRatio: 1, startSample: 0, endSample: 96_000, gapPx: 0 },
        // 1 px of pre-roll ends inside the box's 2 px padding.
        { audioOffsetBeats: -0.04, stretchRatio: 1, startSample: 0, endSample: 95_040, gapPx: 1 },
        { audioOffsetBeats: -0.5, stretchRatio: 1, startSample: 0, endSample: 84_000, gapPx: 12.5 },
        { audioOffsetBeats: -1, stretchRatio: 1, startSample: 0, endSample: 72_000, gapPx: 25 },
        // The pre-roll is the offset span crossed at the clip's rate, so a
        // ratio of 2 halves it (scheduler: preRollSeconds = span / ratio).
        { audioOffsetBeats: -1, stretchRatio: 2, startSample: 0, endSample: 168_000, gapPx: 12.5 },
    ])(
        'offset $audioOffsetBeats (stretch $stretchRatio): span $startSample to $endSample, gap $gapPx px',
        async ({ audioOffsetBeats, stretchRatio, startSample, endSample, gapPx }) => {
            const { canvasPeaksCall, canvasGapPx, gpuPeaksCall, gpuGapPx } = await render_through_both(
                audioOffsetBeats,
                stretchRatio
            );

            expect(canvasPeaksCall.startSample).toBe(startSample);
            expect(canvasPeaksCall.endSample).toBe(endSample);
            expect(gpuPeaksCall.startSample).toBe(startSample);
            expect(gpuPeaksCall.endSample).toBe(endSample);
            expect(canvasGapPx).toBeCloseTo(gapPx);
            // The GPU pass cuts its quads to the padded box Canvas clips its path to, so its first
            // visible bar starts no nearer the clip's left edge than that box's 2 px edge.
            const paddedBoxEdgePx = 2;
            const gpuFirstBarPx = Math.max(gapPx, paddedBoxEdgePx);
            expect(gpuGapPx).toBeCloseTo(gpuFirstBarPx);
        }
    );

    it('both renderers decline to draw when the pre-roll swallows the clip', async () => {
        const base = create_test_model();
        const clip = { ...base.tracks[0]!.clips[0]!, audioOffsetBeats: -5, stretchRatio: 1 };
        mocks.getCachedAudioBuffer.mockReturnValue(create_test_audio_buffer());

        drawClip({ ctx: create_canvas_2d_stub(), model: base }, clip, { trackY: 0, trackHeight: 48, ground: 'lane' });
        const canvasReads = mocks.getCachedAudioBufferWaveformPeaks.mock.calls.length;

        const canvas = document.createElement('canvas');
        canvas.width = 400;
        canvas.height = 80;
        install_webgpu_mocks(canvas);
        const renderer = await createWebGpuRenderer(canvas);
        if (!renderer) {
            throw new Error('expected WebGPU renderer');
        }
        renderer.render({ ...base, tracks: [{ ...base.tracks[0]!, clips: [clip] }] });

        expect(canvasReads).toBe(0);
        expect(mocks.getCachedAudioBufferWaveformPeaks).not.toHaveBeenCalled();
    });

    /** The model's one clip through both renderers, 16 beats of it across a 400 px canvas. */
    const draw_both = async (clip_changes: Partial<ClipRenderModel>, trackHeight = 48) => {
        const base = create_test_model();
        const track = base.tracks[0]!;
        const clip = { ...track.clips[0]!, ...clip_changes };
        const model = {
            ...base,
            viewportStartBeat: 0,
            viewportEndBeat: 16,
            pixelsPerBeat: 25,
            tracks: [{ ...track, height: trackHeight, clips: [clip] }],
        };

        const ctx = create_canvas_2d_stub();
        drawClip({ ctx, model }, clip, { trackY: 0, trackHeight, ground: 'lane' });

        const canvas = document.createElement('canvas');
        canvas.width = 400;
        canvas.height = 80;
        const handles = install_webgpu_mocks(canvas);
        const renderer = await createWebGpuRenderer(canvas);
        if (!renderer) {
            throw new Error('expected WebGPU renderer');
        }
        renderer.render(model);
        const content = rects_in(decode_rects(handles, canvas), content_ink('#336699'), 1);
        const inked = rects_in(decode_rects(handles, canvas), content_ink('#336699'));
        return { ctx, content, inked };
    };

    it('centres a waveform in the area 18 px under the clip top and 3 px over its bottom', async () => {
        mocks.getCachedAudioBuffer.mockReturnValue(create_test_audio_buffer(48_000, 480_000));
        mocks.getCachedAudioBufferWaveformPeaks.mockReturnValue(new Float32Array([0.6, 0.6, 0.6, 0.6]));

        const { ctx, content } = await draw_both({ startBeat: 2, endBeat: 6, color: '#336699' });

        const points: Array<[number, number]> = ctx.lineTo.mock.calls;
        const xs = points.map(([x]) => x);
        const ys = points.map(([, y]) => y);
        // Peaks sit on their true beats; the box they are cut to is padded 2 px.
        expect(xs).toEqual([50, 75, 100, 125, 125, 100, 75, 50]);
        expect(content.map((rect) => rect.x1)).toEqual([52, 75, 100, 125]);
        expect(ctx.rect).toHaveBeenCalledWith(52, 1, 95, 44);
        // A 48 px row: the clip spans y 1 to 45 and the area y 19 to 42, so peaks of 0.6 reach 6.9 px from y 30.5.
        expect(Math.min(...ys)).toBeCloseTo(23.6, 3);
        expect(Math.max(...ys)).toBeCloseTo(37.4, 3);
        expect(Math.min(...content.map((rect) => rect.x1))).toBeCloseTo(52, 3);
        expect(Math.max(...content.map((rect) => rect.x2))).toBeCloseTo(147, 3);
        expect(Math.min(...content.map((rect) => rect.y1))).toBeCloseTo(Math.min(...ys), 3);
        expect(Math.max(...content.map((rect) => rect.y2))).toBeCloseTo(Math.max(...ys), 3);
    });

    // A 48 px row centres its waveform on y 30.5 and a full-scale peak reaches 11.5 px from it, both times
    // the ratio. A peak of 0.02 reaches 0.23 px at ratio 1 and 0.46 px at ratio 2, under half a device px.
    it.each([
        { dpr: 1, midY: 30.5, quiet: [52, 75], loud: [125, 147], coverage: 0.46, reach: 6.9 },
        { dpr: 2, midY: 61, quiet: [104, 150], loud: [250, 294], coverage: 0.92, reach: 13.8 },
    ])(
        'draws a quiet part one device px high and thinned, leaves silence out and a loud part whole at ratio $dpr',
        async ({ dpr, midY, quiet, loud, coverage, reach }) => {
            Object.defineProperty(window, 'devicePixelRatio', { configurable: true, value: dpr });
            mocks.getCachedAudioBuffer.mockReturnValue(create_test_audio_buffer(48_000, 480_000));
            // The third peak would cover less than 1/255 of a pixel.
            mocks.getCachedAudioBufferWaveformPeaks.mockReturnValue(new Float32Array([0.02, 0, 0.00001, 0.6]));

            const { inked } = await draw_both({ startBeat: 2, endBeat: 6, color: '#336699' });

            const waveform = inked.filter((rect) => device_px((rect.y1 + rect.y2) / 2) === midY);
            expect(waveform.map(({ x1, x2, y1, y2 }) => [x1, x2, y1, y2])).toEqual([
                [...quiet, midY - 0.5, midY + 0.5],
                [...loud, device_px(midY - reach), device_px(midY + reach)],
            ]);
            expect(waveform[0]!.alpha).toBeCloseTo(coverage, 5);
            expect(waveform[1]!.alpha).toBe(1);
        }
    );

    it('draws a peak of exactly half a device px one px high at full alpha', async () => {
        mocks.getCachedAudioBuffer.mockReturnValue(create_test_audio_buffer(48_000, 480_000));
        mocks.getCachedAudioBufferWaveformPeaks.mockReturnValue(new Float32Array([0.0625]));

        // A 41 px row centres its waveform on y 27 and a full-scale peak reaches 8 px from it.
        const { inked } = await draw_both({ startBeat: 2, endBeat: 6, color: '#336699' }, 41);

        const waveform = inked.filter((rect) => device_px((rect.y1 + rect.y2) / 2) === 27);
        expect(waveform.map(({ y1, y2, alpha }) => [y1, y2, alpha])).toEqual([[26.5, 27.5, 1]]);
    });

    /** Where each renderer starts a seam: at the top of the clip, y 1. */
    const seam_xs = ({ ctx, content }: Awaited<ReturnType<typeof draw_both>>) => ({
        canvas: ctx.moveTo.mock.calls.filter(([, y]: [number, number]) => y === 1).map(([x]: [number]) => x),
        gpu: content.filter((rect) => rect.y1 === 1 && rect.x2 - rect.x1 === 1).map((rect) => rect.x1),
    });

    it('draws no seams for a loop too short to tell them apart', async () => {
        const drawn = await draw_both({
            startBeat: 0,
            endBeat: 8,
            color: '#336699',
            loopEnabled: true,
            loopLength: 0.1,
        });

        expect(seam_xs(drawn)).toEqual({ canvas: [], gpu: [] });
    });

    it.each([
        ['two seams on the grid of a slipped loop', { endBeat: 16, loopOriginBeat: 5 }, [225, 325]],
        ['the seam of a slipped loop as long as its clip', { endBeat: 12, loopOriginBeat: 5 }, [225]],
        ['no seam for an unshifted loop as long as its clip', { endBeat: 12 }, []],
    ])('draws %s', async (_case, changes, xs) => {
        const drawn = await draw_both({
            startBeat: 8,
            color: '#336699',
            loopEnabled: true,
            loopLength: 4,
            midiOffsetBeats: 3,
            ...changes,
        });

        expect(seam_xs(drawn)).toEqual({ canvas: xs, gpu: xs });
    });

    it('draws the seams of a long clip only across the canvas', async () => {
        const drawn = await draw_both({
            startBeat: 0,
            endBeat: 400,
            color: '#336699',
            loopEnabled: true,
            loopLength: 4,
        });

        expect(seam_xs(drawn)).toEqual({ canvas: [100, 200, 300], gpu: [100, 200, 300] });
    });
});

describe('createWebGpuRenderer MIDI notes follow the shared geometry law', () => {
    const TRACK_HEIGHT = 80;

    type MidiClipOptions = Partial<TimelineRenderModel['tracks'][number]['clips'][number]> & {
        notes: TimelineRenderModel['tracks'][number]['clips'][number]['midiNotes'];
    };

    const midi_model = (options: MidiClipOptions, view: Partial<TimelineRenderModel> = {}): TimelineRenderModel => {
        const { notes, ...clipOptions } = options;
        return {
            ...create_test_model(),
            ...view,
            tracks: [
                {
                    id: 'midi-track',
                    name: 'MIDI',
                    index: 0,
                    kind: 'midi',
                    color: '#335577',
                    muted: false,
                    soloed: false,
                    height: TRACK_HEIGHT,
                    automationMode: 'read',
                    clips: [
                        {
                            id: 'midi-1',
                            startBeat: 2,
                            endBeat: 10,
                            name: 'MIDI Clip',
                            color: '#446688',
                            type: 'midi',
                            muted: false,
                            midiNotes: notes,
                            fadeInBeats: 0,
                            fadeOutBeats: 0,
                            ...clipOptions,
                        },
                    ],
                },
            ],
        };
    };

    const render_midi = async (model: TimelineRenderModel): Promise<DecodedRect[]> => {
        const canvas = document.createElement('canvas');
        canvas.width = 400;
        canvas.height = 120;
        const handles = install_webgpu_mocks(canvas);
        const renderer = await createWebGpuRenderer(canvas);
        if (!renderer) {
            throw new Error('expected WebGPU renderer');
        }
        renderer.render(model);
        return decode_rects(handles, canvas);
    };

    const note_rects = (rects: DecodedRect[]): DecodedRect[] =>
        rects_in(rects, content_ink('#446688'), 1).filter((rect) => rect.upright);
    /** Loop seams share the note ink and are exactly 1 px wide. */
    const note_rects_between_seams = (rects: DecodedRect[]): DecodedRect[] =>
        note_rects(rects).filter((rect) => rect.x2 - rect.x1 > 1);
    /** Pitch lines share the bar line ink; only they start at the clip and run its width. */
    const pitch_lines = (rects: DecodedRect[], dpr = 1): DecodedRect[] =>
        rects_in(rects, readTimelinePalette().gridBar.rgba).filter(
            (rect) => rect.x1 === 2 * 25 * dpr && rect.x2 === 10 * 25 * dpr
        );
    /** The backdrop is in the lane ink, and unlike the lane rows starts at the clip. */
    const backdrops = (rects: DecodedRect[]): DecodedRect[] =>
        rects_in(rects, readTimelinePalette().lane.rgba).filter((rect) => rect.x1 === 2 * 25);

    it('draws a lone pitch-71 note inline in the row the law assigns 71, the top row', async () => {
        const clip: InlineMidiTimingClip & Pick<ClipRenderModel, 'midiNotes'> = {
            startBeat: 2,
            endBeat: 10,
            midiNotes: [{ id: 'n1', pitch: 71, velocity: 100, startBeat: 0, duration: 2 }],
        };
        const frame = resolveMidiClipFrame(true, 2 * 25, 8 * 25, 0, TRACK_HEIGHT);
        const pitch_window = resolveMidiPitchWindow(clip.midiNotes, true, frame.contentHeight);
        let law_y = NaN;
        forEachMidiNoteRect(clip, frame, pitch_window, { inline: true }, (_note, { y }) => {
            law_y = y;
        });

        const notes = note_rects(await render_midi(midi_model({ isInlineEditing: true, notes: clip.midiNotes })));

        // Pitch 71 tops the 60..71 window: the first row, not the bottom one.
        expect(notes).toHaveLength(1);
        expect(notes[0]!.y1).toBeCloseTo(law_y, 3);
        expect(notes[0]!.y1).toBeCloseTo(frame.contentTop, 3);
        expect(notes[0]!.y2).toBeLessThan(frame.contentTop + pitch_window.rowHeight);
        expect(notes[0]!.x1).toBeCloseTo(2 * 25, 3);
    });

    it('places notes of an inline clip off the grid start, offset and loop repeats the way the law does', async () => {
        const clip: InlineMidiTimingClip & Pick<ClipRenderModel, 'midiNotes'> = {
            startBeat: 2,
            endBeat: 10,
            midiOffsetBeats: 1,
            loopEnabled: true,
            loopLength: 3,
            midiNotes: [
                { id: 'a', pitch: 64, velocity: 100, startBeat: 1.5, duration: 1 },
                { id: 'b', pitch: 55, velocity: 100, startBeat: 2.5, duration: 0.5 },
            ],
        };
        const frame = resolveMidiClipFrame(true, 2 * 25, 8 * 25, 0, TRACK_HEIGHT);
        const pitch_window = resolveMidiPitchWindow(clip.midiNotes, true, frame.contentHeight);
        const expected: Array<[number, number, number]> = [];
        forEachMidiNoteRect(clip, frame, pitch_window, { inline: true }, (_note, { x, y, width }) => {
            expected.push([x, y, width]);
        });

        const { midiNotes: _clipNotes, ...timing } = clip;
        const notes = note_rects_between_seams(
            await render_midi(midi_model({ ...timing, isInlineEditing: true, notes: clip.midiNotes }))
        );

        expect(expected).toHaveLength(6);
        expect(notes.map((rect) => [rect.x1, rect.y1, rect.x2 - rect.x1])).toEqual(
            expected.map(([x, y, width]) => [expect.closeTo(x, 3), expect.closeTo(y, 3), expect.closeTo(width, 3)])
        );
    });

    it('edges each inline note on the left, so two touching notes stay apart', async () => {
        const rects = await render_midi(
            midi_model({
                isInlineEditing: true,
                notes: [
                    { id: 'first', pitch: 60, velocity: 100, startBeat: 0, duration: 1 },
                    { id: 'second', pitch: 60, velocity: 100, startBeat: 1, duration: 1 },
                ],
            })
        );

        const edge = readTimelinePalette().clipInk('#446688', 'rest').edge.rgba;
        const noteStarts = note_rects(rects).map((rect) => rect.x1);
        const edgeStarts = rects_in(rects, edge)
            .filter((rect) => rect.x2 - rect.x1 === 1)
            .map((rect) => rect.x1);
        expect(noteStarts).toHaveLength(2);
        expect(edgeStarts).toEqual(noteStarts);
    });

    it('draws the pitch grid for an inline clip with no notes', async () => {
        const rects = await render_midi(midi_model({ isInlineEditing: true, notes: [] }));
        const frame = resolveMidiClipFrame(true, 2 * 25, 8 * 25, 0, TRACK_HEIGHT);

        const backdrop = backdrops(rects);
        expect(backdrop).toHaveLength(1);
        expect(backdrop[0]!.y1).toBeCloseTo(frame.contentTop, 3);
        expect(backdrop[0]!.y2).toBeCloseTo(frame.contentTop + frame.contentHeight, 3);
        // The octave from middle C is twelve rows, ruled by thirteen lines.
        expect(pitch_lines(rects)).toHaveLength(13);
        // Half the lane ink over the clip body, and the lines in the grid ink as it is, which is opaque.
        expect(backdrop[0]!.alpha).toBeCloseTo(0.5);
        expect(pitch_lines(rects).every((line) => line.alpha === 1)).toBe(true);
    });

    it.each([0.8, 1, 1.25, 1.5, 2])('rules the pitch rows on whole device pixels at ratio %d', async (dpr) => {
        Object.defineProperty(window, 'devicePixelRatio', { configurable: true, value: dpr });

        for (const height of [40, 80]) {
            const model = midi_model({ isInlineEditing: true, notes: [] });
            model.tracks = model.tracks.map((track) => ({ ...track, height }));
            const lines = pitch_lines(await render_midi(model), dpr);

            expect(lines).toHaveLength(13);
            for (const line of lines) {
                expect(Number.isInteger(line.y1)).toBe(true);
                expect(line.y2 - line.y1).toBe(Math.max(1, Math.round(dpr / 2)));
            }
        }
    });

    it.each([0.8, 1, 2])('keeps a note of a crowded pitch window a device pixel tall at ratio %d', async (dpr) => {
        Object.defineProperty(window, 'devicePixelRatio', { configurable: true, value: dpr });
        // Ten octaves in 36 px: a row is a third of a px, less than the px an inline note leaves under it.
        const notes = [0, 119].map((pitch) => ({ id: `n${pitch}`, pitch, velocity: 100, startBeat: 0, duration: 2 }));
        const model = midi_model({ isInlineEditing: true, notes });
        model.tracks = model.tracks.map((track) => ({ ...track, height: 40 }));

        const drawn = note_rects(await render_midi(model));

        expect(drawn).toHaveLength(2);
        for (const note of drawn) {
            expect(note.y2 - note.y1).toBeGreaterThanOrEqual(1 - 1e-3);
        }
    });

    it('leaves the name off a clip whose notes are being edited', async () => {
        const canvas = document.createElement('canvas');
        canvas.width = 400;
        canvas.height = 120;
        const handles = install_webgpu_mocks(canvas);
        const renderer = await createWebGpuRenderer(canvas);
        if (!renderer) {
            throw new Error('expected WebGPU renderer');
        }

        renderer.render(midi_model({ isInlineEditing: true, notes: [] }));

        expect(handles.labelFillText.mock.calls.map(([text]) => text)).not.toContain('MIDI Clip');
    });

    it('draws the body, top edge and name of a clip without notes, and no bars', async () => {
        const canvas = document.createElement('canvas');
        canvas.width = 400;
        canvas.height = 120;
        const handles = install_webgpu_mocks(canvas);
        const renderer = await createWebGpuRenderer(canvas);
        if (!renderer) {
            throw new Error('expected WebGPU renderer');
        }

        renderer.render(midi_model({ notes: [] }));
        const rects = decode_rects(handles, canvas);

        const edge = readTimelinePalette().clipInk('#446688', 'rest').edge.rgba;
        expect(rects.filter((rect) => rect.x1 === 2 * 25 && rect.x2 === 10 * 25 - 1)).not.toHaveLength(0);
        expect(rects_in(rects, edge)).toContainEqual(expect.objectContaining({ y1: 1, y2: 2 }));
        expect(handles.labelFillText).toHaveBeenCalledWith('MIDI Clip', 0, CLIP_LABEL_ASCENT_CSS_PX, 10);
        expect(rects_in(rects, content_ink('#446688'))).toHaveLength(0);
    });

    it('draws placeholder bars for an audio clip still loading', async () => {
        const rects = await render_midi(midi_model({ type: 'audio', audioBufferId: 'buf-1', notes: [] }));

        expect(rects_in(rects, content_ink('#446688')).filter((rect) => rect.upright)).not.toHaveLength(0);
    });

    it('keeps each placeholder bar its height as the view scrolls', async () => {
        const heights_at = async (viewportStartBeat: number) => {
            const view = { viewportStartBeat, viewportEndBeat: viewportStartBeat + 16 };
            const rects = await render_midi(midi_model({ type: 'audio', audioBufferId: 'buf-1', notes: [] }, view));
            return rects_in(rects, content_ink('#446688'))
                .filter((rect) => rect.upright)
                .map((rect) => Math.round((rect.y2 - rect.y1) * 100) / 100);
        };

        const still = await heights_at(0);

        expect(still.length).toBeGreaterThan(10);
        expect(await heights_at(0.3)).toEqual(still);
    });

    it('draws no grid for a non-inline clip with no notes', async () => {
        const rects = await render_midi(midi_model({ notes: [] }));

        expect(backdrops(rects)).toHaveLength(0);
        expect(pitch_lines(rects)).toHaveLength(0);
    });

    it('places a non-inline preview note where the law puts it', async () => {
        const clip: InlineMidiTimingClip & Pick<ClipRenderModel, 'midiNotes'> = {
            startBeat: 2,
            endBeat: 10,
            midiNotes: [
                { id: 'lo', pitch: 50, velocity: 100, startBeat: 0, duration: 1 },
                { id: 'hi', pitch: 70, velocity: 100, startBeat: 1, duration: 1 },
            ],
        };
        const frame = resolveMidiClipFrame(false, 2 * 25, 8 * 25, 0, TRACK_HEIGHT);
        const pitch_window = resolveMidiPitchWindow(clip.midiNotes, false, frame.contentHeight);
        const expected: Array<[number, number]> = [];
        forEachMidiNoteRect(clip, frame, pitch_window, { inline: false }, (_note, { x, y }) => {
            expected.push([x, y]);
        });

        const notes = note_rects(await render_midi(midi_model({ notes: clip.midiNotes })));

        // A preview bar starts on the first pixel whose centre the law's edge reaches.
        expect(notes.map((rect) => [rect.x1, rect.y1])).toEqual(
            expected.map(([x, y]) => [expect.closeTo(Math.ceil(x - 0.5), 3), expect.closeTo(Math.ceil(y - 0.5), 3)])
        );
    });

    /** One pitch every `spacing` beats through a clip of 8 beats, which is 200 px wide. */
    const packed = (spacing: number, beats = 8) =>
        Array.from({ length: Math.round(beats / spacing) }, (_unused, index) => ({
            id: `hat-${index}`,
            pitch: 60,
            velocity: 100,
            startBeat: index * spacing,
            duration: spacing / 2,
        }));
    const shapes = (rects: DecodedRect[]): DecodedRect[] =>
        rects_in(rects, content_ink('#446688')).filter((rect) => rect.upright);
    const at_alpha = (rects: DecodedRect[], alpha: number): DecodedRect[] =>
        shapes(rects).filter((rect) => Math.abs(rect.alpha - alpha) < 1e-4);

    it('merges notes 0.5 px apart into one shape at the merged strength', async () => {
        const rects = await render_midi(midi_model({ notes: packed(0.02) }));

        expect(shapes(rects)).toHaveLength(1);
        expect(at_alpha(rects, 0.74)).toEqual([expect.objectContaining({ x1: 50, x2: 249 })]);
    });

    it('keeps a held note at full strength beside a grace note', async () => {
        const notes = [
            { id: 'grace', pitch: 60, velocity: 100, startBeat: 0, duration: 0.02 },
            { id: 'held', pitch: 60, velocity: 100, startBeat: 0.04, duration: 4 },
        ];

        const rects = await render_midi(midi_model({ notes }));

        expect(at_alpha(rects, 1)).toEqual([expect.objectContaining({ x1: 51, x2: 151 })]);
        expect(at_alpha(rects, 0.74)).toEqual([expect.objectContaining({ x1: 50, x2: 51 })]);
    });

    it('keeps notes exactly 2 px apart as bars with a pixel between them', async () => {
        const rects = await render_midi(midi_model({ notes: packed(0.08) }));

        expect(at_alpha(rects, 1).map((rect) => [rect.x1, rect.x2])).toEqual(
            Array.from({ length: 100 }, (_unused, index) => [50 + 2 * index, 51 + 2 * index])
        );
        expect(shapes(rects)).toHaveLength(100);
    });

    it('leaves notes 3 px apart as they are', async () => {
        const rects = await render_midi(midi_model({ notes: packed(0.12) }));

        expect(at_alpha(rects, 1)).toHaveLength(67);
        expect(shapes(rects)).toHaveLength(67);
    });

    it('keeps a sparse pitch of the same clip at full strength', async () => {
        const sparse = [1, 5].map((startBeat) => ({
            id: `kick-${startBeat}`,
            pitch: 72,
            velocity: 100,
            startBeat,
            duration: 1,
        }));

        const rects = await render_midi(midi_model({ notes: [...packed(0.02), ...sparse] }));

        expect(at_alpha(rects, 0.74)).toHaveLength(1);
        const sparseBars = at_alpha(rects, 1).filter((rect) => rect.x2 - rect.x1 === 25);
        expect(sparseBars.map((rect) => rect.x1)).toEqual([75, 175]);
    });

    it.each([
        { loopLength: 1, spacing: 0.02 },
        { loopLength: 0.96, spacing: 0.04 },
    ])('merges one shape across the passes of a loop of $loopLength beats', async ({ loopLength, spacing }) => {
        const clip = { loopEnabled: true, loopLength, notes: packed(spacing, loopLength) };

        const rects = await render_midi(midi_model(clip));

        expect(at_alpha(rects, 0.74)).toEqual([expect.objectContaining({ x1: 50, x2: 249 })]);
    });

    it('draws the same runs at two scroll positions', async () => {
        const clip = { startBeat: 0, endBeat: 96, loopEnabled: true, loopLength: 0.96, notes: packed(0.08, 0.96) };
        /**
         * Every shape between beats 12.02 and 17.98, on screen at both positions, as beats and
         * strength. The window's ends fall between note starts.
         */
        const in_beats = async (viewportStartBeat: number) => {
            const view = { viewportStartBeat, viewportEndBeat: viewportStartBeat + 16 };
            const rects = await render_midi(midi_model(clip, view));
            return [1, 0.74].flatMap((alpha) =>
                at_alpha(rects, alpha).flatMap((rect) => {
                    const from = Math.max(12.02, rect.x1 / 25 + viewportStartBeat);
                    const to = Math.min(17.98, rect.x2 / 25 + viewportStartBeat);
                    return to > from ? [[from.toFixed(2), to.toFixed(2), alpha]] : [];
                })
            );
        };

        const near = await in_beats(10);
        expect(near.length).toBeGreaterThan(70);
        expect(await in_beats(12)).toEqual(near);
    });

    it('draws every note of a dense inline clip rather than the first 300', async () => {
        const notes = Array.from({ length: 400 }, (_unused, index) => ({
            id: `n${index}`,
            pitch: 60 + (index % 12),
            velocity: 100,
            startBeat: index * 0.02,
            duration: 0.02,
        }));

        const rects = await render_midi(midi_model({ isInlineEditing: true, notes }));

        expect(note_rects(rects)).toHaveLength(400);
    });

    it('draws the loop repeats in view of a long clip, past the hundredth', async () => {
        const model = midi_model(
            {
                startBeat: 0,
                endBeat: 128,
                isInlineEditing: true,
                loopEnabled: true,
                loopLength: 1,
                notes: [{ id: 'n1', pitch: 60, velocity: 100, startBeat: 0, duration: 0.5 }],
            },
            { viewportStartBeat: 118, viewportEndBeat: 126 }
        );

        const rects = note_rects_between_seams(await render_midi(model));

        // One bar per repeat in view, the one starting on the right edge included: pass k starts k beats in, at (k - 118) * 25 px.
        expect(rects).toHaveLength(9);
        expect(rects.map((rect) => rect.x1)).toEqual(
            [118, 119, 120, 121, 122, 123, 124, 125, 126].map((beat) => expect.closeTo((beat - 118) * 25, 3))
        );
    });
});

describe('createWebGpuRenderer frame composition', () => {
    const clip_at = (id: string, startBeat: number, endBeat: number, name = id): ClipRenderModel => ({
        id,
        startBeat,
        endBeat,
        name,
        color: '#336699',
        type: 'audio',
        muted: false,
        midiNotes: [],
        fadeInBeats: 0,
        fadeOutBeats: 0,
    });
    const track_of = (id: string, index: number, clips: ClipRenderModel[]): TrackRenderModel => ({
        id,
        name: id,
        index,
        kind: 'audio',
        color: '#336699',
        muted: false,
        soloed: false,
        height: 48,
        automationMode: 'read',
        clips,
    });
    const render = async (
        tracks: TrackRenderModel[],
        canvasHeight: number,
        view: Partial<TimelineRenderModel> = {}
    ) => {
        const canvas = document.createElement('canvas');
        canvas.width = 1600;
        canvas.height = canvasHeight;
        const handles = install_webgpu_mocks(canvas);
        const renderer = await createWebGpuRenderer(canvas);
        if (!renderer) {
            throw new Error('expected WebGPU renderer');
        }
        renderer.render({ ...create_test_model(), tracks, ...view });
        return { handles, rects: decode_rects(handles, canvas) };
    };

    it('keeps the playhead and every visible clip body in a dense frame of unloaded clips', async () => {
        const tracks = Array.from({ length: 20 }, (_, row) =>
            track_of(
                `t${row}`,
                row,
                Array.from({ length: 20 }, (_unused, column) =>
                    clip_at(`c${row}-${column}`, column * 3.2, column * 3.2 + 3.2)
                )
            )
        );

        const { rects } = await render(tracks, 960, { playheadPosition: 5 });

        const palette = readTimelinePalette();
        const edges = rects_in(rects, palette.clipInk('#336699', 'rest').edge.rgba);
        expect(edges).toHaveLength(400);
        expect(rects_in(rects, palette.playhead.rgba, 1)[0]).toMatchObject({ x1: 125, y1: 0, y2: 960 });
        expect(rects.length).toBeLessThanOrEqual(32768);
    });

    it('draws nothing for a track scrolled out of the canvas', async () => {
        const tracks = [track_of('above', 0, [clip_at('a', 0, 4)]), track_of('in-view', 1, [clip_at('b', 0, 4)])];

        const { handles, rects } = await render(tracks, 48, { scrollY: 48 });

        const edge = readTimelinePalette().clipInk('#336699', 'rest').edge.rgba;
        expect(rects_in(rects, edge)).toHaveLength(1);
        expect(handles.labelFillText).not.toHaveBeenCalledWith('a', 0, CLIP_LABEL_ASCENT_CSS_PX, 10);
    });

    it('draws the grid under the clips and the playhead after every name', async () => {
        const { handles, rects } = await render([track_of('t', 0, [clip_at('c', 0, 4)])], 48);

        const palette = readTimelinePalette();
        const grid = rects.indexOf(rects_in(rects, palette.gridBar.rgba)[0]!);
        const body = rects.indexOf(rects_in(rects, palette.clipInk('#336699', 'rest').edge.rgba)[0]!);
        expect(grid).toBeGreaterThanOrEqual(0);
        expect(grid).toBeLessThan(body);
        // The last draw is the playhead at x 0: the line and the 7 glow columns right of it, after the name.
        expect(handles.draw.mock.calls.at(-1)).toEqual([8 * 6, 1, (rects.length - 8) * 6]);
        expect(handles.setBindGroup).toHaveBeenCalled();
    });

    it('gives a muted clip and a clip on a muted track the same muted look', async () => {
        const muted = { ...clip_at('muted', 4, 8), muted: true };
        const track = { ...track_of('t', 0, [clip_at('plain', 0, 4), muted]), muted: true };

        const { rects } = await render([track], 48);

        const edge = readTimelinePalette().clipInk('#336699', 'muted').edge.rgba;
        expect(rects_in(rects, edge).map((rect) => Math.round(rect.alpha * 100) / 100)).toEqual([0.38, 0.38]);
    });

    it('dashes a ghost and a linked clip in their own inks', async () => {
        const ghost = { ...clip_at('ghost', 0, 4), isGhost: true };
        const linked = { ...clip_at('linked', 8, 12), isLinkedInstance: true };

        const { rects } = await render([track_of('t', 0, [ghost, linked])], 48);

        const palette = readTimelinePalette();
        const ghostDashes = rects_in(rects, palette.ghost.rgba);
        const linkedDashes = rects_in(rects, palette.linked.rgba);
        expect(ghostDashes.length).toBeGreaterThan(4);
        expect(ghostDashes.every((dash) => dash.x1 >= 0 && dash.x2 <= 100)).toBe(true);
        expect(linkedDashes.length).toBeGreaterThan(4);
        expect(linkedDashes.every((dash) => dash.x1 >= 200 && dash.x2 <= 300)).toBe(true);
    });

    it('dashes the loop seams of a long clip only across the canvas', async () => {
        const looped = { ...clip_at('looped', 0, 4000), loopEnabled: true, loopLength: 4 };

        const { rects } = await render([track_of('t', 0, [looped])], 48);

        const content = content_ink('#336699');
        const seams = rects_in(rects, content, 1).filter((rect) => rect.upright && rect.x2 - rect.x1 === 1);
        // A seam every 100 px of a 1600 px canvas.
        expect(new Set(seams.map((rect) => rect.x1))).toEqual(
            new Set(Array.from({ length: 15 }, (_, index) => (index + 1) * 100))
        );
    });

    it('runs a fade-out diagonal from the top of the fade to the foot of the clip end', async () => {
        const faded = { ...clip_at('faded', 0, 4), fadeOutBeats: 2 };

        const { rects } = await render([track_of('t', 0, [faded])], 48);

        const sloped = rects_in(rects, content_ink('#336699'), 1).filter((rect) => !rect.upright);
        expect(sloped).toHaveLength(1);
        // The line is cut at the drawn edge, 1 px short of the clip's end, just above its foot.
        expect(sloped[0]!.x1).toBeCloseTo(99, 0);
        expect(sloped[0]!.y1).toBeCloseTo(44.5, 0);
        expect(sloped[0]!.x2).toBeCloseTo(50, 0);
    });

    /** The fade wedges, and each fade line's two ends, midway across its stroke. */
    const fades_of = (rects: DecodedRect[]) => {
        const middle = ([ax, ay]: [number, number], [bx, by]: [number, number]): [number, number] => [
            Math.round((ax + bx) / 2),
            Math.round((ay + by) / 2),
        ];
        return {
            wedges: rects_in(rects, readTimelinePalette().lane.rgba, FADE_WEDGE_ALPHA).map((rect) => rect.corners),
            lines: rects_in(rects, content_ink('#336699'), 1)
                .filter((rect) => !rect.upright)
                .map(({ corners }) => [middle(corners[0]!, corners[2]!), middle(corners[1]!, corners[3]!)]),
        };
    };

    it('draws a full fade-in and fade-out as one triangle and one line each', async () => {
        const plain = clip_at('faded', 0, 4);
        const faded = { ...plain, fadeInBeats: 1, fadeOutBeats: 1 };

        const unfaded = await render([track_of('t', 0, [plain])], 48);
        const { rects } = await render([track_of('t', 0, [faded])], 48);

        expect(fades_of(rects).wedges).toEqual([
            [
                [0, 1],
                [25, 1],
                [0, 45],
                [0, 45],
            ],
            [
                [99, 1],
                [75, 1],
                [99, 43.24],
                [99, 43.24],
            ],
        ]);
        expect(rects).toHaveLength(unfaded.rects.length + 4);
    });

    it('veils a fade on a muted clip at 0.8 of the wedge strength, though its ink is not faded', async () => {
        const faded = { ...clip_at('faded', 0, 4), muted: true, fadeInBeats: 1 };

        const { rects } = await render([track_of('t', 0, [faded])], 48);

        expect(rects_in(rects, readTimelinePalette().lane.rgba, 0.8 * FADE_WEDGE_ALPHA)).toHaveLength(1);
    });

    it('parts touching notes with the lane’s ink on a muted clip and the edge ink otherwise', async () => {
        const inline: ClipRenderModel = {
            ...clip_at('inline', 0, 4),
            type: 'midi',
            isInlineEditing: true,
            midiNotes: [{ id: 'n1', startBeat: 0, duration: 1, pitch: 60, velocity: 100 }],
        };
        const { lane, clipInk } = readTimelinePalette();
        // The note's edge is the one quad a device pixel wide: it stands at the clip's left, at beat 0.
        const edgesIn = (rects: DecodedRect[], ink: Rgba) =>
            rects_in(rects, ink, 1).filter((rect) => rect.x2 - rect.x1 === 1);

        const muted = await render([track_of('t', 0, [{ ...inline, muted: true }])], 48);
        const playing = await render([track_of('t', 0, [inline])], 48);

        expect(edgesIn(muted.rects, lane.rgba)).toHaveLength(1);
        expect(edgesIn(playing.rects, lane.rgba)).toHaveLength(0);
        expect(edgesIn(playing.rects, clipInk('#336699', 'rest').edge.rgba)).toHaveLength(1);
    });

    it('cuts the wedge and the line of a partial fade at its gains', async () => {
        const plain = clip_at('faded', 0, 4);
        // The clip runs from y 1 to 45: gain 0.5 is y 23 and gain 0.25 is y 34.
        const faded = {
            ...plain,
            fadeInBeats: 1,
            fadeInStartGain: 0.5,
            fadeOutBeats: 1,
            fadeOutStartGain: 0.5,
            fadeOutEndGain: 0.25,
        };

        const unfaded = await render([track_of('t', 0, [plain])], 48);
        const { rects } = await render([track_of('t', 0, [faded])], 48);

        expect(fades_of(rects)).toEqual({
            wedges: [
                [
                    [0, 1],
                    [25, 1],
                    [0, 23],
                    [0, 23],
                ],
                [
                    [99, 1],
                    [75, 1],
                    [99, 33.56],
                    [75, 23],
                ],
            ],
            lines: [
                // A line's ends are read to the whole px: 33.56 as 34.
                [
                    [0, 23],
                    [25, 1],
                ],
                [
                    [99, 34],
                    [75, 23],
                ],
            ],
        });
        expect(rects).toHaveLength(unfaded.rects.length + 4);
    });

    it('takes a fade-out that starts at zero gain down to the foot, not the default full gain', async () => {
        const faded = { ...clip_at('faded', 0, 4), fadeOutBeats: 1, fadeOutStartGain: 0 };

        const { rects } = await render([track_of('t', 0, [faded])], 48);

        expect(fades_of(rects).wedges).toEqual([
            [
                [99, 1],
                [75, 1],
                [99, 45],
                [75, 45],
            ],
        ]);
    });

    it('gives the wedge of a fade-in cut below full gain four corners', async () => {
        const faded = { ...clip_at('faded', 0, 4), fadeInBeats: 1, fadeInEndGain: 0.5 };

        const { rects } = await render([track_of('t', 0, [faded])], 48);

        expect(fades_of(rects)).toEqual({
            wedges: [
                [
                    [0, 1],
                    [25, 1],
                    [0, 45],
                    [25, 23],
                ],
            ],
            lines: [
                [
                    [0, 45],
                    [25, 23],
                ],
            ],
        });
    });

    it('fills a folder row in the folder ink and writes nothing on it', async () => {
        const folder: TrackRenderModel = { ...track_of('Drums', 0, []), kind: 'folder', height: 26 };

        const { handles, rects } = await render([folder], 48);

        const palette = readTimelinePalette();
        expect(rects_in(rects, palette.folderLane.rgba)).toContainEqual(
            expect.objectContaining({ x1: 0, y1: 0, x2: 1600, y2: 26 })
        );
        expect(handles.labelFillText).not.toHaveBeenCalled();
    });

    /** Where a quad sits and how opaque it is. */
    const box_of = ({ x1, y1, x2, y2, alpha }: DecodedRect) => [x1, y1, x2, y2, Math.round(alpha * 1000) / 1000];

    it('draws a selected row as any other, with its ground and its row line and no more', async () => {
        const tracks = [track_of('a', 0, [clip_at('a', 0, 4)]), track_of('b', 1, [clip_at('b', 0, 4)])];

        const { rects } = await render(tracks, 96, { selectedTrackId: 'a' });

        const { lane, rowLine, textTertiary } = readTimelinePalette();
        expect(rects_in(rects, textTertiary.rgba, 0.35)).toEqual([]);
        const rowLines = rects_in(rects, rowLine.rgba).filter((rect) => rect.x2 - rect.x1 === 1600);
        expect(rowLines.map(box_of)).toEqual([
            [0, 47, 1600, 48, 1],
            [0, 95, 1600, 96, 1],
        ]);
        const ground = rects_in(rects, lane.rgba).filter((rect) => rect.y1 === 0 && rect.y2 === 48);
        expect(ground).toHaveLength(1);
    });

    it('draws a selected row with the same shapes and inks as an unselected one', async () => {
        const tracks = () => [track_of('a', 0, [clip_at('a', 0, 4)]), track_of('b', 1, [clip_at('b', 0, 4)])];

        const selected = await render(tracks(), 96, { selectedTrackId: 'a' });
        const unselected = await render(tracks(), 96, { selectedTrackId: null });

        expect(selected.rects).toEqual(unselected.rects);
    });

    it('binds, sets and draws the rows, their lane names, the clips, their names and the takes in that order', async () => {
        const laned = {
            ...track_of('t', 0, [clip_at('c', 2, 6)]),
            variationLanes: [{ id: 'v', name: 'Alt', clips: [] }],
        };
        const take = { id: 'take', clipId: 'c', name: 'Take A', startBeat: 2, endBeat: 6, selected: true };
        mocks.takeLanes = { lanes: [{ id: 'lane-t', trackId: 't', takes: [take], activeCompRegions: [] }] };

        const { handles, rects } = await render([laned], 96);

        const steps = handles.passLog.map(([kind, value]) => (kind === 'draw' ? kind : `${kind} ${value}`));
        const quads = ['pipeline rects', 'buffer 0', 'draw'];
        const label = ['pipeline text', 'buffer 1', 'draw'];
        expect(steps).toEqual([...quads, ...label, ...quads, ...label, ...quads, ...label, ...quads]);
        // Each label draw takes the next quad of the text buffer; the rect draws take the rest in turn.
        const draws = handles.passLog.filter((step) => step[0] === 'draw');
        const labelDraws = draws.filter((_step, index) => index % 2 === 1);
        expect(labelDraws).toEqual([
            ['draw', 6, 0],
            ['draw', 6, 6],
            ['draw', 6, 12],
        ]);
        const rectDraws = draws.filter((_step, index) => index % 2 === 0);
        let next = 0;
        for (const [, vertices, first] of rectDraws) {
            expect(first).toBe(next);
            next += vertices;
        }
        expect(next).toBe(rects.length * 6);
        // Take names are rasterised first, to be measured before the clips.
        expect(handles.labelFillText.mock.calls.map(([text]) => text)).toEqual(['Take A', 'Alt', 'c']);
        // Each label draw samples its own name's texture: the lane's, the clip's, then the take's.
        const [takeTexture, laneTexture, clipTexture] = handles.createTexture.mock.results.map(
            (result) => (result.value as { id: string }).id
        );
        expect(handles.boundTextureIds).toEqual([laneTexture, clipTexture, takeTexture]);
        expect(new Set(handles.boundTextureIds).size).toBe(3);
        mocks.takeLanes = { lanes: [] };
    });

    it('places the empty-row hint and a clip name each at its own spot', async () => {
        const { handles } = await render([track_of('empty', 0, []), track_of('t', 1, [clip_at('c', 2, 6)])], 96);

        const quads = handles.textQuadWrites.at(-1)!;
        const origin = (quad: number) => [
            Math.round(((quads[quad * 24]! + 1) / 2) * 1600),
            Math.round(((1 - quads[quad * 24 + 1]!) / 2) * 96),
        ];
        expect(handles.labelFillText.mock.calls.map(([text]) => text)).toEqual([
            'Drop audio/MIDI here or use Draw tool',
            'c',
        ]);
        expect(quads).toHaveLength(2 * 24);
        // The hint starts 8 px in, its baseline 4 px under the row's middle. The name stands in the clip,
        // which starts at x 50 in the second row.
        expect(origin(0)).toEqual([8, 48 / 2 + 4 - CLIP_LABEL_ASCENT_CSS_PX]);
        const [nameX, nameY] = origin(1);
        expect(nameX).toBe(50 + CLIP_LABEL_INSET_CSS_PX);
        expect(nameY).toBeGreaterThan(48);
        expect(nameY).toBeLessThan(48 + 18);
    });

    it('shades a resting body from its top ink to its foot ink', async () => {
        const { rects } = await render([track_of('t', 0, [clip_at('c', 2, 6)])], 48);

        const { bodyTop, bodyBottom, edge } = readTimelinePalette().clipInk('#336699', 'rest');
        // The body is y 1 to 47 less the gap, the top line its first px; the middle runs from there to the corner.
        const middle = rects.find((rect) => rect.x1 === 50 && rect.x2 === 149 && rect.y1 === 2)!;
        const foot = rects.find((rect) => rect.x1 === 51 && rect.x2 === 148 && rect.y2 === 45)!;
        const height = 44;
        const mixed = (share: number) =>
            [0, 1, 2].map((channel) =>
                Math.round(
                    (bodyTop.rgba[channel]! + (bodyBottom.rgba[channel]! - bodyTop.rgba[channel]!) * share) * 255
                )
            );
        expect(rects_in(rects, edge.rgba)).toContainEqual(expect.objectContaining({ y1: 1, y2: 2 }));
        expect(middle.rgb).toEqual(mixed(1 / height));
        expect(middle.footRgb).toEqual(mixed((height - 1) / height));
        expect(foot.footRgb).toEqual(channels_of(bodyBottom.rgba));
        expect(middle.alpha).toBeCloseTo(bodyTop.rgba[3]);
        expect(foot.footAlpha).toBeCloseTo(bodyBottom.rgba[3]);
    });

    describe('transport loop range', () => {
        const previous_transport = transportStore.value;
        const set_loop = (isLooping: boolean) => {
            transportStore.set({ ...defaultTransportState, isLooping, loopStart: 6, loopEnd: 14 });
        };
        // At 25 px a beat from beat 2: the clip spans x 0 to 400, the loop 100 to 300, the playhead 50.
        const render_loop = () =>
            render([track_of('t', 0, [clip_at('c', 2, 18)])], 96, {
                viewportStartBeat: 2,
                playheadPosition: 4,
                scrollY: 8,
            });

        afterEach(() => {
            transportStore.set(previous_transport);
        });

        it('draws nothing in the canvas for the loop range of a looping project', async () => {
            set_loop(false);
            const notLooping = await render_loop();
            set_loop(true);
            const looping = await render_loop();

            expect(looping.rects).toEqual(notLooping.rects);
            const line = rects_in(looping.rects, readTimelinePalette().playhead.rgba);
            expect(line.map(box_of)).toEqual([[50, 0, 51, 96, 1]]);
        });
    });

    describe('take lanes and comping', () => {
        const take = (name: string, startBeat: number, endBeat: number, selected: boolean) => ({
            id: name,
            clipId: 'c',
            name,
            startBeat,
            endBeat,
            selected,
        });
        const lane_on = (trackId: string): TakeLane => ({
            id: `lane-${trackId}`,
            trackId,
            takes: [take('Take A', 2, 6, true), take('Take B', 6, 10, false)],
            activeCompRegions: [{ startBeat: 3, endBeat: 8, takeId: 'Take A' }],
        });
        // Rows of 48 and 64: the second spans y 48 to 112.
        const tracks = () => [track_of('above', 0, []), { ...track_of('t', 1, [clip_at('c', 0, 12)]), height: 64 }];

        afterEach(() => {
            removeShippedTheme();
            mocks.takeLanes = { lanes: [] };
        });

        const take_ink = (selected: boolean, stacks: readonly (readonly string[])[] = [['#336699']]) =>
            readTimelinePalette().takeInk('#336699', stacks, selected);

        /** The fills and lines drawn for the chosen takes of the track, or for the others. */
        const take_quads = (
            rects: DecodedRect[],
            selected = false,
            stacks: readonly (readonly string[])[] = [['#336699']]
        ) => {
            const { fill, fillAlpha, line } = take_ink(selected, stacks);
            return [...rects_in(rects, fill.rgba, fillAlpha), ...rects_in(rects, line.rgba, 1)];
        };

        /** A take's fill, then its four solid lines. */
        const slot = (left: number, right: number, top: number, height: number, selected: boolean, line: number) => {
            const bottom = top + height;
            return [
                [left, top, right, bottom, take_ink(selected).fillAlpha],
                [left, top, right, top + line, 1],
                [left, bottom - line, right, bottom, 1],
                [left, top, left + line, bottom, 1],
                [right - line, top, right, bottom, 1],
            ];
        };

        it('stacks named takes up from the foot of the row, the selected one more opaque', async () => {
            mocks.takeLanes = { lanes: [lane_on('t')] };

            const { handles, rects } = await render(tracks(), 160);

            // Takes are 15 px tall in 16 px slots, the first 2 px above the foot of the row.
            // A take stops the shared gap short of its end, as a clip does.
            expect(take_quads(rects, true).map(box_of)).toEqual(slot(50, 149, 94, 15, true, 1));
            const [fill, ...lines] = slot(150, 249, 78, 15, false, 1);
            const strip = [150, 93, 249, 94, take_ink(false).fillAlpha];
            expect(take_quads(rects).map(box_of)).toEqual([fill, strip, ...lines]);
            const names = handles.labelFillText.mock.calls.map(([text]) => text);
            expect(names).toEqual(expect.arrayContaining(['Take A', 'Take B']));
        });

        it('draws the selected take with a line of 2 device px and the others of 1 at ratio 2', async () => {
            Object.defineProperty(window, 'devicePixelRatio', { configurable: true, value: 2 });
            mocks.takeLanes = { lanes: [lane_on('t')] };

            const { rects } = await render(tracks(), 320);

            expect(take_quads(rects, true).map(box_of)).toEqual(slot(100, 298, 188, 30, true, 2));
            const [fill, ...lines] = slot(300, 498, 156, 30, false, 1);
            const strip = [300, 186, 498, 188, take_ink(false).fillAlpha];
            expect(take_quads(rects).map(box_of)).toEqual([fill, strip, ...lines]);
        });

        it('draws the chosen take of a dark lane in the track colour and veils the others', async () => {
            applyShippedTheme('dark');
            mocks.takeLanes = { lanes: [lane_on('t')] };

            const { rects } = await render(tracks(), 160);

            const palette = readTimelinePalette();
            const chosen = palette.takeInk('#336699', [['#336699']], true);
            const other = palette.takeInk('#336699', [['#336699']], false);
            expect(rects_in(rects, chosen.fill.rgba, 0.65).map(box_of)).toEqual([[50, 94, 149, 109, 0.65]]);
            // The other take's veil, and the same veil on the strip under it.
            expect(rects_in(rects, palette.lane.rgba, 0.6).map(box_of)).toEqual([
                [150, 78, 249, 93, 0.6],
                [150, 93, 249, 94, 0.6],
            ]);
            expect(rects_in(rects, chosen.line.rgba, 1).map(box_of)).toEqual(slot(50, 149, 94, 15, true, 1).slice(1));
            expect(rects_in(rects, other.line.rgba, 1).map(box_of)).toEqual(slot(150, 249, 78, 15, false, 1).slice(1));
        });

        it('inks a take with no clip id from the clip drawn under it', async () => {
            applyShippedTheme('dark');
            const clip = { ...clip_at('white', 0, 16), color: '#ffffff' };
            const tracks = [{ ...track_of('t', 0, [clip]), color: '#336699', height: 64 }];
            mocks.takeLanes = {
                lanes: [
                    {
                        id: 'lane-t',
                        trackId: 't',
                        takes: [
                            { id: 'take', clipId: 'missing', name: 'Take', startBeat: 0, endBeat: 4, selected: true },
                        ],
                        activeCompRegions: [],
                    },
                ],
            };

            const { rects } = await render(tracks, 160);

            const palette = readTimelinePalette();
            const overClip = palette.takeInk('#336699', [['#ffffff']], true);
            const withoutClip = palette.takeInk('#336699', [], true);
            expect(overClip.fill.rgba).not.toEqual(withoutClip.fill.rgba);
            expect(rects_in(rects, overClip.fill.rgba, overClip.fillAlpha)).toHaveLength(1);
            expect(rects_in(rects, withoutClip.fill.rgba, withoutClip.fillAlpha)).toEqual([]);
        });

        it('inks a take across an offered clip and an arbitrary clip as their drawn stack', async () => {
            applyShippedTheme('dark');
            const offered = 'oklch(0.40 0.08 250)';
            const clips = [
                { ...clip_at('offered', 0, 16), color: offered },
                { ...clip_at('bright', 0, 16), color: '#ffffff' },
            ];
            const tracks = [{ ...track_of('t', 0, clips), color: '#ef4444', height: 64 }];
            mocks.takeLanes = {
                lanes: [
                    {
                        id: 'lane-t',
                        trackId: 't',
                        takes: [
                            { id: 'take', clipId: 'missing', name: 'Take', startBeat: 0, endBeat: 4, selected: true },
                        ],
                        activeCompRegions: [],
                    },
                ],
            };

            const { rects } = await render(tracks, 160);

            const palette = readTimelinePalette();
            const stack = palette.takeInk('#ef4444', [[offered, '#ffffff']], true);
            const offeredOnly = palette.takeInk('#ef4444', [[offered]], true);
            expect(stack.fill.rgba).not.toEqual(offeredOnly.fill.rgba);
            expect(rects_in(rects, stack.fill.rgba, stack.fillAlpha)).toHaveLength(1);
            expect(rects_in(rects, offeredOnly.fill.rgba, offeredOnly.fillAlpha)).toEqual([]);
        });

        it.each(['dark', 'light'] as const)(
            'draws a take over a 4-deep overlapping clip stack in the %s theme',
            async (theme) => {
                applyShippedTheme(theme);
                const trackColor = 'oklch(0.40 0.08 250)';
                const colors = TRACK_COLOR_PALETTE.slice(0, 4);
                const clips = colors.map((color, index) => ({
                    ...clip_at(`clip-${index}`, 0, 16),
                    color,
                }));
                const tracks = [{ ...track_of('t', 0, clips), color: trackColor, height: 64 }];
                mocks.takeLanes = {
                    lanes: [
                        {
                            id: 'lane-t',
                            trackId: 't',
                            takes: [
                                {
                                    id: 'take',
                                    clipId: 'missing',
                                    name: 'Take',
                                    startBeat: 0,
                                    endBeat: 4,
                                    selected: true,
                                },
                            ],
                            activeCompRegions: [],
                        },
                    ],
                };

                const { rects } = await render(tracks, 160);

                const palette = readTimelinePalette();
                const expected = palette.takeInk(trackColor, [colors], true);
                expect(rects_in(rects, expected.fill.rgba, expected.fillAlpha)).toHaveLength(1);
                expect(rects_in(rects, expected.line.rgba, 1)).toHaveLength(4);
            }
        );

        it('draws a selected take at the name cap accumulated across all its clip stacks', async () => {
            applyShippedTheme('light');
            const stacks = [
                [
                    'oklch(0.60 0.25 300)',
                    'oklch(0.65 0.20 10)',
                    'oklch(0.88 0.10 230)',
                    'oklch(0.85 0.12 50)',
                    'oklch(0.90 0.15 320)',
                    'oklch(0.90 0.15 165)',
                    'oklch(0.85 0.12 50)',
                    'oklch(0.95 0.05 180)',
                ],
                [
                    'oklch(0.88 0.10 230)',
                    'oklch(0.90 0.15 90)',
                    'oklch(0.50 0.20 100)',
                    'oklch(0.75 0.18 260)',
                    'oklch(0.85 0.12 50)',
                    'oklch(0.55 0.22 200)',
                    'oklch(0.75 0.18 260)',
                    'oklch(0.90 0.15 165)',
                ],
                [
                    'oklch(0.92 0.08 70)',
                    'oklch(0.60 0.25 300)',
                    'oklch(0.92 0.08 70)',
                    'oklch(0.80 0.20 20)',
                    'oklch(0.92 0.08 70)',
                    'oklch(0.80 0.20 20)',
                    'oklch(0.85 0.12 50)',
                    'oklch(0.90 0.15 320)',
                ],
            ];
            const clips = stacks.flatMap((colors, group) =>
                colors.map((color, index) => ({
                    ...clip_at(`clip-${group}-${index}`, group * 8, group * 8 + 8),
                    color,
                }))
            );
            mocks.takeLanes = {
                lanes: [
                    {
                        id: 'lane-t',
                        trackId: 't',
                        takes: [take('Take', 0, 24, true)],
                        activeCompRegions: [],
                    },
                ],
            };

            const { rects } = await render([{ ...track_of('t', 0, clips), height: 64 }], 160);

            // The per-stack frontiers total 1676, above the accumulated cap; the capped boxes emit this fill.
            expect(rects_in(rects, parseCssColor('rgb(97, 151, 206)')!, 0.65)).toHaveLength(1);
        });

        // Takes 1 and 2 of three each veil the strip down to the take below, as wide as their own box,
        // wherever the rows leave a whole pixel there. Take 0 has none.
        it.each([
            { height: 40, dpr: 1, strips: [[75, 72, 124, 73]] },
            {
                height: 40,
                dpr: 1.5,
                strips: [
                    [225, 118, 373, 119],
                    [113, 108, 186, 109],
                ],
            },
            {
                height: 40,
                dpr: 2,
                strips: [
                    [300, 156, 498, 159],
                    [150, 143, 248, 145],
                ],
            },
            { height: 64, dpr: 1, strips: [[75, 80, 124, 81]] },
            {
                height: 64,
                dpr: 1.5,
                strips: [
                    [225, 142, 373, 143],
                    [113, 120, 186, 121],
                ],
            },
            {
                height: 64,
                dpr: 2,
                strips: [
                    [300, 188, 498, 191],
                    [150, 159, 248, 161],
                ],
            },
        ])('veils the strips between takes on a $height px row at ratio $dpr', async ({ height, dpr, strips }) => {
            Object.defineProperty(window, 'devicePixelRatio', { configurable: true, value: dpr });
            // All chosen, so that only a strip is drawn in the veil of a take that is not.
            const takes = [take('Take A', 2, 6, true), take('Take B', 6, 10, true), take('Take C', 3, 5, true)];
            mocks.takeLanes = { lanes: [{ id: 'lane-t', trackId: 't', takes, activeCompRegions: [] }] };

            const { rects } = await render([track_of('above', 0, []), { ...track_of('t', 1, []), height }], 400);

            const veil = take_ink(false, []);
            expect(veil.fill.rgba).not.toEqual(take_ink(true, []).fill.rgba);
            const veiled = rects_in(rects, veil.fill.rgba, veil.fillAlpha);
            expect(veiled.map(({ x1, y1, x2, y2 }) => [x1, y1, x2, y2])).toEqual(strips);
            const chosen = rects_in(rects, take_ink(true, []).fill.rgba, take_ink(true, []).fillAlpha);
            expect(chosen).toHaveLength(3);
            for (const box of chosen) {
                for (const strip of veiled) {
                    const apart = strip.y2 <= box.y1 || strip.y1 >= box.y2 || strip.x2 <= box.x1 || strip.x1 >= box.x2;
                    expect(apart).toBe(true);
                }
            }
        });

        it('draws no strip under a single take', async () => {
            mocks.takeLanes = {
                lanes: [{ id: 'lane-t', trackId: 't', takes: [take('Take A', 2, 6, true)], activeCompRegions: [] }],
            };

            const { rects } = await render([track_of('above', 0, []), { ...track_of('t', 1, []), height: 64 }], 160);

            expect(rects_in(rects, take_ink(false, []).fill.rgba, take_ink(false, []).fillAlpha)).toEqual([]);
        });

        describe.each([1, 1.5, 2])('a shortened take name at ratio %d', (dpr) => {
            it.each([19, 37.3, 64])(
                'keeps one label texture through fractional scrolls at %d px a beat',
                async (pixelsPerBeat) => {
                    Object.defineProperty(window, 'devicePixelRatio', { configurable: true, value: dpr });
                    // No spaces, so that no cut is trimmed back and each px of room is a letter.
                    const name = 'Vocal_comp_pass_'.repeat(30);
                    mocks.takeLanes = {
                        lanes: [
                            { id: 'lane-t', trackId: 't', takes: [take(name, 3, 4.2, false)], activeCompRegions: [] },
                        ],
                    };
                    const canvas = document.createElement('canvas');
                    canvas.width = 1600;
                    canvas.height = 160;
                    const handles = install_webgpu_mocks(canvas);
                    const renderer = await createWebGpuRenderer(canvas);
                    if (!renderer) {
                        throw new Error('expected WebGPU renderer');
                    }
                    label_metrics.per_char_css_px = 1;

                    try {
                        for (let step = 0; step < 50; step += 1) {
                            const viewportStartBeat = (step * 0.29) / pixelsPerBeat;
                            renderer.render({
                                ...create_test_model(),
                                tracks: [{ ...track_of('t', 0, []), height: 64 }],
                                pixelsPerBeat,
                                viewportStartBeat,
                            });
                        }
                    } finally {
                        label_metrics.per_char_css_px = 0;
                    }

                    // The take's beats, short of the shared gap and of the 4 px held at the end of a name.
                    const gap = Math.max(1, Math.round(dpr)) / dpr;
                    const room = Math.floor((4.2 - 3) * pixelsPerBeat - gap - CLIP_LABEL_INSET_CSS_PX - 4);
                    const rasters = handles.labelFillText.mock.calls
                        .map(([text]) => String(text))
                        .filter((text) => text.startsWith('Vocal'));
                    expect(rasters).toEqual([`${name.slice(0, room - 1)}\u2026`]);
                }
            );
        });

        it('ends a long take name inside its box', async () => {
            const name = 'Vocal_comp_pass_'.repeat(30);
            mocks.takeLanes = {
                lanes: [{ id: 'lane-t', trackId: 't', takes: [take(name, 3, 7.3, false)], activeCompRegions: [] }],
            };
            label_metrics.per_char_css_px = 1;

            try {
                const track = { ...track_of('t', 0, []), height: 64 };
                const { handles, rects } = await render([track], 96, { pixelsPerBeat: 37.3 });

                // The take's name is the only label, so the only quad.
                const quad = handles.textQuadWrites.at(-1)!;
                expect(quad).toHaveLength(24);
                const xs = Array.from({ length: 6 }, (_unused, vertex) => ((quad[vertex * 4]! + 1) / 2) * 1600);
                const boxLeft = Math.min(...take_quads(rects, false, []).map((rect) => rect.x1));
                const boxRight = Math.max(...take_quads(rects, false, []).map((rect) => rect.x2));
                expect(Math.min(...xs)).toBeGreaterThan(boxLeft);
                expect(Math.max(...xs)).toBeLessThanOrEqual(boxRight);
            } finally {
                label_metrics.per_char_css_px = 0;
            }
        });

        it.each([1, 1.5, 2])('ends a take where its clip ends at ratio %d', async (dpr) => {
            Object.defineProperty(window, 'devicePixelRatio', { configurable: true, value: dpr });
            mocks.takeLanes = {
                lanes: [{ id: 'lane-t', trackId: 't', takes: [take('Take A', 2, 6, true)], activeCompRegions: [] }],
            };

            const track = { ...track_of('t', 0, [clip_at('c', 2, 6)]), height: 64 };
            const { rects } = await render([track], 96 * dpr);

            // The clip's body starts on beat 2 at the head of the row; its top line stops short for the corner.
            const atHead = rects.filter((rect) => rect.x1 === Math.round(2 * 25 * dpr) && rect.y1 < 4 * dpr);
            const clipRight = Math.max(...atHead.map((rect) => rect.x2));
            // Beat 6 at 25 px a beat, short by the gap of at least one device px.
            expect(clipRight).toBe(Math.round(6 * 25 * dpr) - Math.max(1, Math.round(dpr)));
            expect(Math.max(...take_quads(rects, true).map((rect) => rect.x2))).toBe(clipRight);
        });

        it('lays a take on whole device pixels after the scroll', async () => {
            Object.defineProperty(window, 'devicePixelRatio', { configurable: true, value: 1.5 });
            mocks.takeLanes = {
                lanes: [{ id: 'lane-t', trackId: 't', takes: [take('Take A', 0, 4, false)], activeCompRegions: [] }],
            };
            const track = { ...track_of('t', 0, []), height: 40 };

            const { rects } = await render([track], 180, { scrollY: 1 });

            const [fill] = take_quads(rects, false, []);
            // createCanvasRenderer.spec pins the same box for this row, ratio and scroll.
            expect([fill!.y1, fill!.y2]).toEqual([32, 55]);
        });

        it.each([1, 2])('draws a take with no width yet as one line from its start at ratio %d', async (dpr) => {
            Object.defineProperty(window, 'devicePixelRatio', { configurable: true, value: dpr });
            mocks.takeLanes = {
                lanes: [{ id: 'lane-t', trackId: 't', takes: [take('Take A', 2, 2, true)], activeCompRegions: [] }],
            };

            const { rects } = await render(tracks(), 160 * dpr);

            const marks = rects_in(rects, take_ink(true).line.rgba, 1);
            expect(marks.map((rect) => [rect.x1, rect.x2])).toEqual([[50 * dpr, 50 * dpr + dpr]]);
        });

        it('asks for each take name once a frame and draws what it was given', async () => {
            mocks.takeLanes = { lanes: [lane_on('t')] };
            mocks.acquired.length = 0;

            const { handles } = await render(tracks(), 160);

            expect(mocks.acquired.filter((text) => text.startsWith('Take '))).toEqual(['Take A', 'Take B']);
            expect(handles.labelFillText.mock.calls.map(([text]) => text)).toEqual(
                expect.arrayContaining(['Take A', 'Take B'])
            );
            // The empty row's hint, the clip's name and the two takes', each drawn.
            expect(new Set(handles.boundTextureIds).size).toBe(4);
        });

        it('gives the hint to the next empty row when the first one holds takes', async () => {
            mocks.takeLanes = { lanes: [lane_on('above')] };

            const { handles } = await render([track_of('above', 0, []), track_of('below', 1, [])], 96);

            const texts = handles.labelFillText.mock.calls.map(([text]) => String(text));
            expect(texts.filter((text) => text.startsWith('Drop audio'))).toHaveLength(1);
            // The first label drawn is the hint, its baseline 4 px under the middle of the second row.
            const top = handles.textQuadWrites.at(-1)![1]!;
            expect(Math.round(((1 - top) / 2) * 96)).toBe(48 + 48 / 2 + 4 - CLIP_LABEL_ASCENT_CSS_PX);
        });

        // The strips each row leaves room for, by take count.
        describe.each([
            { height: 25, strips: { 1: 0, 3: 2, 12: 0 } },
            { height: 40, strips: { 1: 0, 3: 1, 12: 7 } },
            { height: 80, strips: { 1: 0, 3: 2, 12: 11 } },
        ])('on a $height px lane', ({ height, strips }) => {
            it.each([1, 3, 12] as const)(
                'keeps all %d takes inside it, and names them only where one fits',
                async (count) => {
                    const takes = Array.from({ length: count }, (_unused, index) => take(`Take ${index}`, 2, 6, false));
                    mocks.takeLanes = { lanes: [{ id: 'lane-t', trackId: 't', takes, activeCompRegions: [] }] };

                    const { handles, rects } = await render(
                        [track_of('above', 0, []), { ...track_of('t', 1, []), height }],
                        160
                    );

                    // A fill and four border lines a take, and the strips, on a lane that starts below a
                    // 48 px track.
                    const drawn = take_quads(rects, false, []);
                    expect(drawn).toHaveLength(count * 5 + strips[count]);
                    expect(Math.min(...drawn.map((rect) => rect.y1))).toBeGreaterThanOrEqual(48);
                    expect(Math.max(...drawn.map((rect) => rect.y2))).toBeLessThanOrEqual(48 + height);
                    expect(drawn.every((rect) => rect.y2 > rect.y1)).toBe(true);
                    const named = handles.labelFillText.mock.calls.filter(([text]) => String(text).startsWith('Take '));
                    // Takes share the lane under the 18 px of the clip's name; a name needs 14 px.
                    const rowHeight = Math.min(16, Math.max(6, height - 20) / count);
                    expect(named).toHaveLength(rowHeight >= 14 ? count : 0);
                }
            );
        });

        describe.each([1, 1.5, 2])('with 100 takes at DPR %s', (dpr) => {
            it.each([18.75, 40])('draws every take a device pixel or more, inside a %d px lane', async (height) => {
                Object.defineProperty(window, 'devicePixelRatio', { configurable: true, value: dpr });
                const takes = Array.from({ length: 100 }, (_unused, index) => take(`Take ${index}`, 2, 6, false));
                mocks.takeLanes = { lanes: [{ id: 'lane-t', trackId: 't', takes, activeCompRegions: [] }] };

                const { rects } = await render([track_of('above', 0, []), { ...track_of('t', 1, []), height }], 400);

                const drawn = take_quads(rects, false, []);
                expect(drawn).toHaveLength(500);
                // The decoded positions are rounded to a thousandth of a pixel.
                const slack = 2e-3;
                expect(Math.min(...drawn.map((rect) => rect.y2 - rect.y1))).toBeGreaterThanOrEqual(1 - slack);
                expect(Math.min(...drawn.map((rect) => rect.y1))).toBeGreaterThanOrEqual(48 * dpr - slack);
                expect(Math.max(...drawn.map((rect) => rect.y2))).toBeLessThanOrEqual((48 + height) * dpr + slack);
            });
        });

        it('draws an active comp region in the comp ink over its beats, after the clips', async () => {
            mocks.takeLanes = { lanes: [lane_on('t')] };

            const { rects } = await render(tracks(), 160);

            const palette = readTimelinePalette();
            const comp = rects_in(rects, palette.comp.rgba);
            expect(comp.map(box_of)).toEqual([[75, 48, 200, 112, COMP_REGION_ALPHA]]);
            const body = rects.indexOf(rects_in(rects, palette.clipInk('#336699', 'rest').edge.rgba)[0]!);
            expect(rects.indexOf(comp[0]!)).toBeGreaterThan(body);
        });

        it('draws nothing for a lane whose track is not in the model', async () => {
            mocks.takeLanes = { lanes: [lane_on('gone')] };

            const { handles, rects } = await render(tracks(), 160);

            const palette = readTimelinePalette();
            expect([...take_quads(rects, true), ...take_quads(rects)]).toEqual([]);
            expect(rects_in(rects, palette.comp.rgba)).toEqual([]);
            const names = handles.labelFillText.mock.calls.map(([text]) => text);
            expect(names).not.toContain('Take A');
            expect(names).not.toContain('Take B');
        });

        const over = (ink: Rgba, alpha: number, ground: Rgba): Rgba => {
            const share = ink[3] * alpha;
            const mix = (channel: 0 | 1 | 2) => ink[channel] * share + ground[channel] * (1 - share);
            return [mix(0), mix(1), mix(2), 1];
        };

        const luminance = ([red, green, blue]: Rgba) => {
            const linear = (value: number) => (value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
            return 0.2126 * linear(red) + 0.7152 * linear(green) + 0.0722 * linear(blue);
        };

        const contrast = (first: Rgba, second: Rgba) => {
            const [low, high] = [luminance(first), luminance(second)].sort((a, b) => a - b);
            return (high! + 0.05) / (low! + 0.05);
        };

        const rgba_of = (rect: DecodedRect): Rgba => [rect.rgb[0]! / 255, rect.rgb[1]! / 255, rect.rgb[2]! / 255, 1];

        /** A clip's bodies, its content at drawn strength, and its thinned content behind a take's name. */
        const clip_grounds = (color: string): { bodies: Rgba[]; underName: Rgba[]; outline: Rgba[] } => {
            const palette = readTimelinePalette();
            const lane = palette.lane.rgba;
            const looks = [
                { muted: false, selected: false, ghost: false },
                { muted: false, selected: false, ghost: true },
                { muted: false, selected: true, ghost: false },
                { muted: false, selected: true, ghost: true },
                { muted: true, selected: false, ghost: false },
                { muted: true, selected: true, ghost: false },
            ];
            const bodies: Rgba[] = [];
            const underName: Rgba[] = [];
            const outline: Rgba[] = [];
            for (const look of looks) {
                const ink = palette.clipInk(color, clipInkVariant(look));
                const fade = clipFade(look);
                for (const paint of [ink.bodyTop, ink.bodyBottom]) {
                    const body = over(paint.rgba, fade.body, lane);
                    bodies.push(body);
                    outline.push(body, over(ink.content.rgba, fade.content, body), over(ink.content.rgba, 1, body));
                    underName.push(
                        body,
                        over(ink.content.rgba, fade.content * CONTENT_SHARE_BEHIND_TAKE_NAME, body),
                        over(ink.content.rgba, CONTENT_SHARE_BEHIND_TAKE_NAME, body)
                    );
                }
            }
            return { bodies, underName, outline };
        };

        describe.each(['dark', 'light'] as const)('take ink over a custom clip in the %s theme', (theme) => {
            beforeEach(() => applyShippedTheme(theme));

            it('keeps the outline and name of chosen and other takes over a custom white clip', async () => {
                const trackColor = TRACK_COLOR_PALETTE[0];
                const trackHeight = 64;
                const white_clip = () => ({ ...clip_at('c', 0, 12), color: '#ffffff' });
                const tracks = [
                    { ...track_of('chosen', 0, [white_clip()]), color: trackColor, height: trackHeight },
                    { ...track_of('other', 1, [white_clip()]), color: trackColor, height: trackHeight },
                ];
                mocks.takeLanes = {
                    lanes: [
                        {
                            id: 'lane-chosen',
                            trackId: 'chosen',
                            takes: [take('Take A', 2, 6, true)],
                            activeCompRegions: [],
                        },
                        {
                            id: 'lane-other',
                            trackId: 'other',
                            takes: [take('Take B', 2, 6, false)],
                            activeCompRegions: [],
                        },
                    ],
                };

                const { handles, rects } = await render(tracks, 160);

                const palette = readTimelinePalette();
                const grounds = clip_grounds('#ffffff');
                const nameInk = palette[TAKE_NAME_INK].rgba;
                const names = handles.labelFillText.mock.calls.map(([text]) => text);
                expect(names).toEqual(expect.arrayContaining(['Take A', 'Take B']));

                const tints = [
                    (colour: Rgba) => colour,
                    (colour: Rgba) => over(palette.comp.rgba, COMP_REGION_ALPHA, colour),
                ];
                for (const [index, selected] of [
                    [0, true],
                    [1, false],
                ] as const) {
                    const box = takeBox(
                        { startBeat: 2, endBeat: 6 },
                        { viewportStartBeat: 0, pixelsPerBeat: 25, dpr: 1 },
                        { laneBottom: (index + 1) * trackHeight, rowHeight: takeRowHeight(trackHeight, 1) },
                        0
                    );
                    const line = takeLinePixels(selected, 1);
                    const fill = rects.find(
                        (rect) =>
                            rect.x1 === box.left &&
                            rect.y1 === box.top &&
                            rect.x2 === box.right &&
                            rect.y2 === box.bottom
                    );
                    const outline = rects.find(
                        (rect) =>
                            rect.x1 === box.left &&
                            rect.y1 === box.top &&
                            rect.x2 === box.right &&
                            rect.y2 === box.top + line
                    );
                    expect(fill).toBeDefined();
                    expect(outline).toBeDefined();
                    const fillInk = rgba_of(fill!);
                    const lineInk = rgba_of(outline!);
                    const lanes = [palette.lane.rgba, palette.folderRow.rgba, palette.folderLane.rgba];
                    const filled = grounds.outline.map((ground) => over(fillInk, fill!.alpha, ground));
                    const laneFilled = lanes.map((lane) => over(fillInk, fill!.alpha, lane));
                    let lineGrounds: Rgba[];
                    if (selected) {
                        lineGrounds = [...grounds.bodies, ...filled, ...lanes, ...laneFilled];
                    } else {
                        lineGrounds = [palette.lane.rgba, ...filled];
                    }
                    const nameGrounds = [...grounds.underName, ...lanes].map((behind) =>
                        over(fillInk, fill!.alpha, behind)
                    );

                    for (const tint of tints) {
                        for (const body of lineGrounds) {
                            const drawnLine = over(lineInk, outline!.alpha, body);
                            expect(contrast(tint(drawnLine), tint(body))).toBeGreaterThanOrEqual(3);
                        }
                        for (const behind of nameGrounds) {
                            expect(contrast(nameInk, tint(behind))).toBeGreaterThanOrEqual(4.5);
                        }
                    }
                }
            });
        });
    });
});

/** A clip that starts on beat 0 and spans the 16 beats on screen. */
const full_width_clip = (id: string, changes: Partial<ClipRenderModel> = {}): ClipRenderModel => ({
    id,
    startBeat: 0,
    endBeat: 16,
    name: id,
    color: '#336699',
    type: 'audio',
    muted: false,
    midiNotes: [],
    audioBufferId: 'buf-1',
    fadeInBeats: 0,
    fadeOutBeats: 0,
    ...changes,
});

const one_clip_track = (index: number, height: number, clip: ClipRenderModel): TrackRenderModel => ({
    id: `row-${index}`,
    name: `row-${index}`,
    index,
    kind: clip.type === 'midi' ? 'midi' : 'audio',
    color: '#336699',
    muted: false,
    soloed: false,
    height,
    automationMode: 'read',
    clips: [clip],
});

/** Every buffer has a non-silent peak in every bin asked for. */
function load_audible_audio(): void {
    mocks.getCachedAudioBuffer.mockReturnValue(create_test_audio_buffer(48_000, 480_000));
    mocks.getCachedAudioBufferWaveformPeaks.mockImplementation(({ numBins }) => new Float32Array(numBins).fill(0.6));
}

const set_device_pixel_ratio = (value: number): void => {
    Object.defineProperty(window, 'devicePixelRatio', { configurable: true, value });
};

describe('createWebGpuRenderer frames that outgrow the first vertex buffer', () => {
    beforeEach(load_audible_audio);

    it.each([
        { rows: 24, height: 40, width: 1728, dpr: 1 },
        { rows: 20, height: 64, width: 2560, dpr: 1 },
        { rows: 20, height: 64, width: 2560, dpr: 2 },
    ])(
        'keeps every clip whole across $rows rows of loaded audio $width px wide at dpr $dpr',
        async ({ rows, height, width, dpr }) => {
            set_device_pixel_ratio(dpr);
            const inline_row = rows - 2;
            const faded_row = rows - 1;
            const tracks = Array.from({ length: rows }, (_, row) => {
                if (row === inline_row) {
                    return one_clip_track(
                        row,
                        height,
                        full_width_clip('inline', {
                            type: 'midi',
                            color: '#446688',
                            audioBufferId: undefined,
                            isInlineEditing: true,
                            midiNotes: [
                                { id: 'a', pitch: 60, velocity: 100, startBeat: 0, duration: 1 },
                                { id: 'b', pitch: 62, velocity: 100, startBeat: 2, duration: 1 },
                            ],
                        })
                    );
                }
                const fade = row === faded_row ? { fadeInBeats: 2 } : {};
                return one_clip_track(row, height, full_width_clip(`clip-${row}`, fade));
            });
            const canvas = document.createElement('canvas');
            canvas.width = width * dpr;
            canvas.height = rows * height * dpr;
            const handles = install_webgpu_mocks(canvas);
            const renderer = await createWebGpuRenderer(canvas);
            if (!renderer) {
                throw new Error('expected WebGPU renderer');
            }

            renderer.render({ ...create_test_model(), tracks, pixelsPerBeat: width / 16 });

            const rects = decode_rects(handles, canvas);
            const in_row = (row: number, color: string) =>
                rects_in(rects, content_ink(color), 1).filter(
                    (rect) => rect.y1 >= row * height * dpr && rect.y2 <= (row + 1) * height * dpr
                );
            // One waveform quad per peak bin, at most 2000 bins to a clip.
            // A clip is drawn 1 px short of its end.
            const waveform_quads = Math.min(width - 1, 2000) - 4;
            const short_rows = tracks
                .map((_, row) => row)
                .filter((row) => row !== inline_row && in_row(row, '#336699').length < waveform_quads);
            expect(short_rows).toEqual([]);
            // And no clip is cut into more bins than the cap, however wide it is.
            const most = Math.max(...tracks.map((_, row) => (row === inline_row ? 0 : in_row(row, '#336699').length)));
            expect(most).toBeLessThanOrEqual(2000);
            expect(in_row(inline_row, '#446688').filter((rect) => rect.upright)).toHaveLength(2);
            expect(in_row(faded_row, '#336699').filter((rect) => !rect.upright)).toHaveLength(1);
        }
    );
});

describe('createWebGpuRenderer vertex budget', () => {
    beforeEach(load_audible_audio);
    afterEach(() => {
        mocks.takeLanes = { lanes: [] };
    });

    const renderer_on = async (width: number, height: number, ceiling?: number) => {
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const handles = install_webgpu_mocks(canvas, ceiling === undefined ? undefined : ceiling * BYTES_PER_QUAD);
        const renderer = await createWebGpuRenderer(canvas);
        if (!renderer) {
            throw new Error('expected WebGPU renderer');
        }
        const draw = (tracks: TrackRenderModel[], view: Partial<TimelineRenderModel> = {}) => {
            renderer.render({ ...create_test_model(), tracks, ...view });
            return decode_rects(handles, canvas);
        };
        return { renderer, handles, draw };
    };
    const audio_rows = (rows: number) =>
        Array.from({ length: rows }, (_, row) => one_clip_track(row, 40, full_width_clip(`clip-${row}`)));

    it('grows the vertex buffer once, keeps it, and destroys the one it replaces', async () => {
        const { renderer, handles, draw } = await renderer_on(1728, 960);
        const tracks = audio_rows(24);

        draw(tracks, { pixelsPerBeat: 108 });
        draw(tracks, { pixelsPerBeat: 108 });

        expect(handles.createBuffer).toHaveBeenCalledTimes(3);
        const [first, , grown] = handles.createBuffer.mock.results.map((result) => result.value);
        expect(grown.size).toBe(2 * first.size);
        expect(first.destroy).toHaveBeenCalledTimes(1);
        expect(grown.destroy).not.toHaveBeenCalled();
        renderer.dispose();
        expect(grown.destroy).toHaveBeenCalledTimes(1);
    });

    it('keeps its first buffer for a frame that fits it', async () => {
        const { handles, draw } = await renderer_on(400, 80);

        draw(audio_rows(2));
        draw(audio_rows(2));

        expect(handles.createBuffer).toHaveBeenCalledTimes(2);
    });

    it('doubles the bins to a waveform quad past its share of the ceiling, without flickering', async () => {
        // Two rows of 16 beats at 100 px want 3200 bins; the share of 4096 quads is 3072.
        const { draw } = await renderer_on(1600, 80, 4096);
        const tracks = audio_rows(2);
        /** Waveform quads of the first row per bin on screen, 1 or a half. */
        const quads_per_bin = (viewportStartBeat: number): number => {
            const rects = draw(tracks, {
                pixelsPerBeat: 100,
                viewportStartBeat,
                viewportEndBeat: viewportStartBeat + 16,
            });
            const quads = rects_in(rects, content_ink('#336699'), 1).filter((rect) => rect.y2 <= 40);
            return Math.round((quads.length / (1600 - viewportStartBeat * 100)) * 10) / 10;
        };

        expect(quads_per_bin(0)).toBe(0.5);
        // Scrolled to 3000 bins: under the share, but too close to it to refine.
        expect(quads_per_bin(1)).toBe(0.5);
        expect(quads_per_bin(0)).toBe(0.5);
        expect(quads_per_bin(4)).toBe(1);
        expect(quads_per_bin(1)).toBe(1);
        expect(quads_per_bin(0)).toBe(0.5);
    });

    // Rows: two of loaded audio, the second faded in; preview notes; placeholder bars; and 32 clips
    // too small for any content, whose bodies take quads that cannot be given up.
    const mixed_rows = (): TrackRenderModel[] => {
        const notes = Array.from({ length: 10 }, (_, index) => ({
            id: `note-${index}`,
            pitch: 60 + index,
            velocity: 100,
            startBeat: index,
            duration: 0.5,
        }));
        const small = Array.from({ length: 32 }, (_, index) =>
            full_width_clip(`small-${index}`, {
                startBeat: index / 2,
                endBeat: index / 2 + 0.5,
                audioBufferId: undefined,
            })
        );
        return [
            one_clip_track(0, 40, full_width_clip('first')),
            one_clip_track(1, 40, full_width_clip('second', { fadeInBeats: 2 })),
            one_clip_track(
                2,
                40,
                full_width_clip('notes', { type: 'midi', audioBufferId: undefined, midiNotes: notes })
            ),
            one_clip_track(3, 40, full_width_clip('unloaded', { audioBufferId: undefined })),
            { ...one_clip_track(4, 40, small[0]!), clips: small },
        ];
    };

    // `quads` is the whole frame: all of it when it fits, else exactly the ceiling, since what does
    // not fit is cut where the room ends.
    it.each([
        { ceiling: 1000, first: 198, second: 198, notes: 10, hints: 80, quads: 631 },
        { ceiling: 407, first: 100, second: 100, notes: 10, hints: 52, quads: 407 },
        { ceiling: 307, first: 100, second: 52, notes: 10, hints: 0, quads: 307 },
        { ceiling: 182, first: 27, second: 0, notes: 10, hints: 0, quads: 182 },
        { ceiling: 152, first: 0, second: 0, notes: 7, hints: 0, quads: 152 },
    ])(
        'under a ceiling of $ceiling quads cuts placeholder bars first, then waveforms, then notes',
        async ({ ceiling, first, second, notes, hints, quads }) => {
            const { draw } = await renderer_on(400, 200, ceiling);

            const rects = draw(mixed_rows());

            const content = rects_in(rects, content_ink('#336699'));
            const in_row = (row: number, alpha: number) =>
                content.filter(
                    (rect) =>
                        rect.upright &&
                        Math.abs(rect.alpha - alpha) < 1e-6 &&
                        rect.y1 >= row * 40 &&
                        rect.y2 <= (row + 1) * 40
                );
            expect(rects).toHaveLength(quads);
            expect(in_row(0, 1)).toHaveLength(first);
            expect(in_row(1, 1)).toHaveLength(second);
            expect(in_row(2, 1)).toHaveLength(notes);
            expect(in_row(3, HINT_BAR_ALPHA)).toHaveLength(hints);
            // Kept however little room there is: every body and the fade.
            const edge = readTimelinePalette().clipInk('#336699', 'rest').edge.rgba;
            expect(rects_in(rects, edge)).toHaveLength(36);
            expect(content.filter((rect) => !rect.upright)).toHaveLength(1);
        }
    );

    it('reserves nothing for takes on a row that is off the canvas', async () => {
        const takes = Array.from({ length: 200 }, (_, index) => ({
            id: `take-${index}`,
            clipId: 'c',
            name: `take-${index}`,
            startBeat: 0,
            endBeat: 4,
            selected: false,
        }));
        mocks.takeLanes = { lanes: [{ id: 'lane', trackId: 'row-5', takes, activeCompRegions: [] }] };
        const { draw } = await renderer_on(400, 200, 1000);

        const rects = draw([...mixed_rows(), one_clip_track(5, 40, full_width_clip('below'))]);

        const bars = rects_in(rects, content_ink('#336699'), HINT_BAR_ALPHA);
        expect(bars).toHaveLength(80);
    });

    it('keeps the takes of a visible row and the playhead past the ceiling', async () => {
        const takes = [0, 1, 2].map((index) => ({
            id: `take-${index}`,
            clipId: 'c',
            name: `take-${index}`,
            startBeat: 0,
            endBeat: 4,
            selected: false,
        }));
        mocks.takeLanes = { lanes: [{ id: 'lane', trackId: 'row-0', takes, activeCompRegions: [] }] };
        const { draw } = await renderer_on(400, 200, 300);

        const rects = draw(mixed_rows());

        const { fill, fillAlpha } = readTimelinePalette().takeInk('#336699', [['#336699']], false);
        // Three fills and the one strip this row has room for.
        expect(rects_in(rects, fill.rgba, fillAlpha)).toHaveLength(4);
        // The playhead line.
        expect(rects_in(rects, readTimelinePalette().playhead.rgba, 1)).toHaveLength(1);
    });

    const text_quads = (handles: WebGpuMockHandles): number => (handles.textQuadWrites.at(-1)?.length ?? 0) / 24;

    it('draws each clip name once past the ceiling, as under it', async () => {
        const roomy = await renderer_on(400, 200);
        roomy.draw(mixed_rows());
        const names = text_quads(roomy.handles);

        const tight = await renderer_on(400, 200, 175);
        tight.draw(mixed_rows());

        expect(names).toBeGreaterThanOrEqual(4);
        expect(text_quads(tight.handles)).toBe(names);
    });

    it('rings the selected clip past the ceiling', async () => {
        const { draw } = await renderer_on(400, 200, 175);

        const rects = draw(mixed_rows(), { selectedClipIds: ['first'] });

        const ring = rects_in(rects, readTimelinePalette().lit.rgba, 1);
        expect(ring).toContainEqual(expect.objectContaining({ x1: 0, y1: 2, x2: 399, y2: 2.5 }));
    });

    it('draws from the buffer it last wrote once a frame outgrows the first', async () => {
        const { handles, draw } = await renderer_on(1728, 960);

        draw(audio_rows(24), { pixelsPerBeat: 108 });

        const written = handles.writeBuffer.mock.calls
            .map((call: unknown[]) => call[0] as { bufferIndex: number })
            .findLast((buffer) => buffer.bufferIndex !== 1)!;
        const rectBinds = handles.passLog.filter((step) => step[0] === 'buffer' && step[1] !== 1);
        expect(written.bufferIndex).toBeGreaterThan(1);
        expect(rectBinds.length).toBeGreaterThan(0);
        expect(rectBinds.every((step) => step[1] === written.bufferIndex)).toBe(true);
    });

    it('gives lane text slots of its own, so clip names keep all 512', async () => {
        const { handles, draw } = await renderer_on(1600, 640);
        const clips = Array.from({ length: 520 }, (_, index) => {
            const startBeat = (index % 40) * 0.4;
            return full_width_clip(`name-${index}`, { startBeat, endBeat: startBeat + 0.4, audioBufferId: undefined });
        });
        const named = Array.from({ length: 13 }, (_, row) => ({
            ...one_clip_track(row, 40, clips[0]!),
            clips: clips.slice(row * 40, (row + 1) * 40),
        }));
        const empty = [13, 14].map((row) => ({ ...one_clip_track(row, 40, clips[0]!), clips: [] }));

        draw([...named, ...empty], { pixelsPerBeat: 100 });

        // One hint for both empty rows, then 512 of the 520 names.
        expect(text_quads(handles)).toBe(1 + 512);
    });
});

describe('createWebGpuRenderer rows, outlines and playhead', () => {
    afterEach(removeShippedTheme);

    const frame = async (tracks: TrackRenderModel[], view: Partial<TimelineRenderModel> = {}) => {
        const canvas = document.createElement('canvas');
        canvas.width = 400;
        canvas.height = 120;
        const handles = install_webgpu_mocks(canvas);
        const inks: { text: string; color: string }[] = [];
        handles.labelFillText.mockImplementation(function (this: { fillStyle: string }, text: string) {
            inks.push({ text, color: this.fillStyle });
        });
        const renderer = await createWebGpuRenderer(canvas);
        if (!renderer) {
            throw new Error('expected WebGPU renderer');
        }
        renderer.render({ ...create_test_model(), tracks, pixelsPerBeat: 25, ...view });
        return { rects: decode_rects(handles, canvas), inks };
    };
    const lit = () => readTimelinePalette().lit.rgba;

    /** The quads that span a clip from `left` to `right`, give or take its corners, as [x1, y1, x2, y2]. */
    const clip_rows = (rects: DecodedRect[], left: number, right: number, corner: number): number[][] =>
        rects
            .filter(
                (rect) => rect.x1 >= left && rect.x1 <= left + corner && rect.x2 <= right && rect.x2 >= right - corner
            )
            .map((rect) => [rect.x1, rect.y1, rect.x2, rect.y2]);

    // Beats 2 to 6 at 25 px a beat on a 40 px row: the body is x 50 to 149, its end less the gap, y 1 to 38.
    const rounded_rows = [
        {
            dpr: 1,
            box: { left: 50, right: 149 },
            top: [[51, 1, 148, 2]],
            middle: [50, 2, 149, 36],
            bottom: [[51, 36, 148, 37]],
        },
        {
            dpr: 2,
            box: { left: 100, right: 298 },
            top: [
                [102, 2, 296, 3],
                [101, 3, 297, 4],
            ],
            middle: [100, 4, 298, 72],
            bottom: [
                [101, 72, 297, 73],
                [102, 73, 296, 74],
            ],
        },
    ];

    it.each(rounded_rows)(
        'rounds the top line and the body by the same rows at dpr $dpr',
        async ({ dpr, box, top, middle, bottom }) => {
            set_device_pixel_ratio(dpr);
            try {
                const clip = full_width_clip('c', { startBeat: 2, endBeat: 6, audioBufferId: undefined });

                const { rects } = await frame([one_clip_track(0, 40, clip)]);

                expect(clip_rows(rects, box.left, box.right, 2 * dpr)).toEqual([...top, middle, ...bottom]);
                const edge = readTimelinePalette().clipInk('#336699', 'rest').edge.rgba;
                expect(clip_rows(rects_in(rects, edge), box.left, box.right, 2 * dpr)).toEqual(top);
            } finally {
                set_device_pixel_ratio(original_device_pixel_ratio);
            }
        }
    );

    it.each(rounded_rows)('rounds a generating body the same way at dpr $dpr', async ({ dpr, box, top, bottom }) => {
        set_device_pixel_ratio(dpr);
        try {
            const clip = full_width_clip('c', { startBeat: 2, endBeat: 6, generating: true });

            const { rects } = await frame([one_clip_track(0, 40, clip)]);

            const middle = [box.left, top.at(-1)![3]!, box.right, bottom[0]![1]!];
            const rows = clip_rows(rects, box.left, box.right, 2 * dpr).filter((row) => row[1]! >= dpr);
            expect(rows).toEqual([...top, middle, ...bottom]);
        } finally {
            set_device_pixel_ratio(original_device_pixel_ratio);
        }
    });

    it.each([1, 2])("ends the lowest preview note 3 px above the clip's bottom at dpr %d", async (dpr) => {
        set_device_pixel_ratio(dpr);
        try {
            const clip = full_width_clip('c', {
                startBeat: 2,
                endBeat: 6,
                type: 'midi',
                audioBufferId: undefined,
                midiNotes: [
                    { id: 'lo', pitch: 60, velocity: 100, startBeat: 0, duration: 1 },
                    { id: 'hi', pitch: 64, velocity: 100, startBeat: 2, duration: 1 },
                ],
            });

            const { rects } = await frame([one_clip_track(0, 40, clip)]);

            const notes = rects_in(rects, content_ink('#336699'), 1);
            expect(notes).toHaveLength(2);
            // The clip ends at 37 CSS px.
            expect(Math.max(...notes.map((note) => note.y2))).toBeCloseTo((37 - 3) * dpr, 3);
        } finally {
            set_device_pixel_ratio(original_device_pixel_ratio);
        }
    });

    it.each([
        { isInlineEditing: false, bottom: 37 },
        { isInlineEditing: true, bottom: 38 },
    ])('ends the body of a 40 px row at $bottom, inline $isInlineEditing', async ({ isInlineEditing, bottom }) => {
        const clip = full_width_clip('c', {
            startBeat: 2,
            endBeat: 6,
            type: 'midi',
            audioBufferId: undefined,
            isInlineEditing,
        });

        const { rects } = await frame([one_clip_track(0, 40, clip)]);

        expect(Math.max(...clip_rows(rects, 50, 149, 2).map((row) => row[3]!))).toBe(bottom);
    });

    it('draws the notes of a clip in a variation lane at 1.8 device px to one', async () => {
        set_device_pixel_ratio(1.8);
        try {
            const clip = full_width_clip('v', {
                startBeat: 2,
                endBeat: 6,
                type: 'midi',
                audioBufferId: undefined,
                midiNotes: [
                    { id: 'lo', pitch: 60, velocity: 100, startBeat: 0, duration: 1 },
                    { id: 'hi', pitch: 64, velocity: 100, startBeat: 2, duration: 1 },
                ],
            });
            const track = one_clip_track(0, 40, full_width_clip('main', { startBeat: 8, endBeat: 9 }));

            const { rects } = await frame([{ ...track, variationLanes: [{ id: 'v', name: 'V', clips: [clip] }] }]);

            expect(rects_in(rects, content_ink('#336699'), 1)).toHaveLength(2);
        } finally {
            set_device_pixel_ratio(original_device_pixel_ratio);
        }
    });

    it('leaves a clip no wider than two corner radii square', async () => {
        // 0.2 beats at 25 px a beat, less the 1 px gap: the clip spans x 50 to 54.
        const clip = full_width_clip('c', { startBeat: 2, endBeat: 2.2, audioBufferId: undefined });

        const { rects } = await frame([one_clip_track(0, 40, clip)]);

        expect(clip_rows(rects, 50, 54, 0)).toEqual([
            [50, 1, 54, 2],
            [50, 2, 54, 37],
        ]);
    });

    const empty_row = (index: number, changes: Partial<TrackRenderModel>): TrackRenderModel => ({
        ...one_clip_track(index, 40, full_width_clip('unused')),
        clips: [],
        ...changes,
    });

    it('writes only the hint, once, on the first empty row whose clips play, and nothing on a folder', async () => {
        const { inks } = await frame([
            empty_row(0, { name: 'Drums', kind: 'folder', muted: true }),
            empty_row(1, { name: 'Group', kind: 'bus' }),
            empty_row(2, { name: 'Keys' }),
            empty_row(3, { name: 'Bass', kind: 'midi' }),
        ]);

        const palette = readTimelinePalette();
        expect(inks).toEqual([{ text: 'Drop audio/MIDI here or use Draw tool', color: palette.textTertiary.css }]);
    });

    it.each([{ isGhost: true }, { isLinkedInstance: true }, { generating: true }])(
        'rings a selected clip and keeps the dashes of %o inside the ring',
        async (kind) => {
            const clip = full_width_clip('c', { startBeat: 2, endBeat: 6, audioBufferId: undefined, ...kind });

            const { rects } = await frame([one_clip_track(0, 40, clip)], { selectedClipIds: ['c'] });

            // The body is x 50 to 149, y 1 to 37; the ring is 1.5 px of it.
            const palette = readTimelinePalette();
            let dash = 'isGhost' in kind ? palette.ghost.rgba : palette.linked.rgba;
            if ('generating' in kind) {
                dash = palette.clipInk('#336699', 'selected').edge.rgba;
            }
            // The ring follows the rounded corner: its first row starts a px in, the next at the side.
            const ring = rects_in(rects, lit(), 1);
            expect(ring).toContainEqual(expect.objectContaining({ x1: 51, y1: 1, x2: 148, y2: 2 }));
            expect(ring).toContainEqual(expect.objectContaining({ x1: 50, y1: 2, x2: 149, y2: 2.5 }));
            expect(ring.every((rect) => rect.x1 >= 50 && rect.x2 <= 149 && rect.y1 >= 1 && rect.y2 <= 37)).toBe(true);
            expect(ring.some((rect) => rect.x1 === 50 && (rect.y1 === 1 || rect.y2 === 37))).toBe(false);
            const dashes = rects_in(rects, dash, 1).filter((rect) => rect.y2 - rect.y1 <= 4 || rect.x2 - rect.x1 <= 4);
            expect(dashes.length).toBeGreaterThan(0);
            for (const rect of dashes) {
                expect(rect.x1).toBeGreaterThanOrEqual(51.5);
                expect(rect.x2).toBeLessThanOrEqual(147.5);
                expect(rect.y1).toBeGreaterThanOrEqual(2.5);
                expect(rect.y2).toBeLessThanOrEqual(35.5);
            }
        }
    );

    it('rings all four sides of a selected clip and draws both resize handles', async () => {
        const clip = full_width_clip('c', { startBeat: 2, endBeat: 6, audioBufferId: undefined });

        const { rects } = await frame([one_clip_track(0, 40, clip)], { selectedClipIds: ['c'] });

        // The body is x 50 to 149, y 1 to 37; the ring is 1.5 px of it, and follows the corner rows.
        const shape = ({ x1, y1, x2, y2 }: DecodedRect) => [x1, y1, x2, y2];
        expect(rects_in(rects, lit(), 1).map(shape)).toEqual(
            expect.arrayContaining([
                [51, 1, 148, 2],
                [50, 2, 149, 2.5],
                [50, 35.5, 149, 36],
                [51, 36, 148, 37],
                [50, 2.5, 51.5, 35.5],
                [147.5, 2.5, 149, 35.5],
            ])
        );
        // Each handle is 4 px wide, two fifths of the body tall, 1 px in from its end.
        expect(rects_in(rects, lit(), 0.8).map(shape)).toEqual([
            [51, 11.8, 55, 26.2],
            [144, 11.8, 148, 26.2],
        ]);
    });

    // A dark theme's ring is the lit light brought down, or back towards it on a body as bright as this.
    it('rings a selected white clip in its own ring ink, not the lit light, in the dark theme', async () => {
        applyShippedTheme('dark');
        const clip = full_width_clip('c', { startBeat: 2, endBeat: 6, audioBufferId: undefined, color: '#ffffff' });

        const { rects } = await frame([one_clip_track(0, 40, clip)], { selectedClipIds: ['c'] });

        const { ring } = readTimelinePalette().clipInk('#ffffff', 'selected');
        expect(ring.rgba).not.toEqual(lit());
        expect(rects_in(rects, ring.rgba, 1)).toContainEqual(expect.objectContaining({ x1: 50, y1: 2, x2: 149 }));
        expect(rects_in(rects, lit())).toEqual([]);
    });

    it('keeps the pulse and dashes of a generating clip in their own ink in the dark theme', async () => {
        applyShippedTheme('dark');
        const clip = full_width_clip('c', { startBeat: 2, endBeat: 6, audioBufferId: undefined, generating: true });

        const { rects } = await frame([one_clip_track(0, 40, clip)], {});

        const { mark, edge } = readTimelinePalette().clipInk('#336699', 'rest');
        expect(mark.rgba).not.toEqual(edge.rgba);
        expect(rects_in(rects, mark.rgba).length).toBeGreaterThan(4);
        expect(rects_in(rects, edge.rgba)).toEqual([]);
    });

    it('marches the dashes of a generating clip around it, as the dashed path of Canvas runs', async () => {
        const clip = full_width_clip('c', { startBeat: 2, endBeat: 6, audioBufferId: undefined, generating: true });
        const clock = vi.spyOn(performance, 'now');
        const dashes_at = async (now: number) => {
            clock.mockReturnValue(now);
            const { rects } = await frame([one_clip_track(0, 40, clip)], {});
            const ink = rects_in(rects, readTimelinePalette().clipInk('#336699', 'rest').edge.rgba, 1);
            const whole = (length: number) => Math.abs(length - 4) < 1e-3;
            return {
                top: ink.filter((r) => r.y1 === 1 && whole(r.x2 - r.x1)).map((r) => r.x1),
                bottom: ink.filter((r) => r.y2 === 37 && whole(r.x2 - r.x1)).map((r) => r.x1),
                right: ink.filter((r) => r.x2 === 149 && whole(r.y2 - r.y1)).map((r) => r.y1),
                left: ink.filter((r) => r.x1 === 50 && whole(r.y2 - r.y1)).map((r) => r.y1),
            };
        };

        // 100 ms at 20 px a second.
        const before = await dashes_at(1000);
        const after = await dashes_at(1100);
        clock.mockRestore();

        // One pattern runs round the 99 by 36 px outline: 4 px dashes every 8 px, 20 px along at 1 s,
        // carried over each corner.
        const every8 = (first: number, count: number, step = 8) =>
            Array.from({ length: count }, (_unused, index) => first + index * step);
        const sorted = (values: number[]) => [...values].sort((a, b) => a - b);
        expect(sorted(before.top)).toEqual(every8(54, 12));
        expect(sorted(before.right)).toEqual(every8(2, 4));
        expect(sorted(before.bottom)).toEqual(every8(52, 12));
        expect(sorted(before.left)).toEqual(every8(7, 4));

        for (const [side, step] of [
            ['top', 2],
            ['right', 2],
            ['bottom', -2],
            ['left', -2],
        ] as const) {
            const moved = before[side].map((at) => at + step);
            expect(moved.filter((at) => after[side].includes(at)).length, side).toBeGreaterThan(0);
            expect(after[side], side).not.toEqual(before[side]);
        }
    });

    it.each([
        // 32 px a beat on a 400 px canvas. Seams 16 px apart: 24 of them, six dashes down 36 px.
        { loopLength: 0.5, alpha: 1, height: 3, quads: 24 * 6 },
        // Seams 8 px apart: 49 of them, each one solid quad.
        { loopLength: 0.25, alpha: 0.5, height: 36, quads: 49 },
    ])(
        'draws loop seams $loopLength beats apart at alpha $alpha, $height px to a quad',
        async ({ loopLength, alpha, height, quads }) => {
            const clip = full_width_clip('c', { audioBufferId: undefined, loopEnabled: true, loopLength });
            const view = { pixelsPerBeat: 32 };

            const { rects } = await frame([one_clip_track(0, 40, clip)], view);

            const seams = rects_in(rects, content_ink('#336699'), alpha).filter(
                (rect) => rect.upright && Math.abs(rect.x2 - rect.x1 - 1) < 1e-3
            );
            expect(seams).toHaveLength(quads);
            expect(Math.max(...seams.map((rect) => rect.y2 - rect.y1))).toBeCloseTo(height, 3);
        }
    );

    it.each([{ isGhost: true }, { isLinkedInstance: true }, { generating: true }])(
        'draws only the ring on a selected 2 px clip with %o',
        async (kind) => {
            // 0.12 beats at 25 px a beat, less the 1 px gap: the clip spans x 50 to 52.
            const clip = full_width_clip('c', { startBeat: 2, endBeat: 2.12, audioBufferId: undefined, ...kind });

            const { rects } = await frame([one_clip_track(0, 40, clip)], { selectedClipIds: ['c'] });

            const palette = readTimelinePalette();
            let dash = 'isGhost' in kind ? palette.ghost.rgba : palette.linked.rgba;
            if ('generating' in kind) {
                dash = palette.clipInk('#336699', 'selected').edge.rgba;
            }
            expect(rects_in(rects, dash, 1)).toEqual([]);
            expect(rects_in(rects, lit(), 1)).toContainEqual(expect.objectContaining({ x1: 50, x2: 52, y1: 1 }));
        }
    );

    it('writes the generating name of a muted track in the unfaded name ink', async () => {
        const clip = full_width_clip('c', { generating: true });

        const { inks } = await frame([{ ...one_clip_track(0, 40, clip), muted: true }]);

        const ink = readTimelinePalette().clipName.css;
        expect(inks).toContainEqual({ text: 'Generating...', color: ink });
    });

    // 25 px a beat on a 400 px canvas, with a line 1 px wide.
    it.each([
        { playheadPosition: 0, shown: true },
        { playheadPosition: -0.04, shown: false },
        { playheadPosition: 15.96, shown: true },
        { playheadPosition: 16, shown: false },
    ])('draws the playhead line alone while it is on canvas: $playheadPosition', async (scene) => {
        const { rects } = await frame([], { playheadPosition: scene.playheadPosition });

        expect(rects_in(rects, readTimelinePalette().playhead.rgba, 1)).toHaveLength(scene.shown ? 1 : 0);
    });

    it.each([1, 2])('lays the glow columns beside the playhead line, under it, at %d device px to one', async (dpr) => {
        set_device_pixel_ratio(dpr);

        const { rects } = await frame([], { playheadPosition: 4 });

        const { playhead, playheadGlow } = readTimelinePalette();
        const { thickness, glow } = getPlayheadShape(dpr);
        const left = 100 * dpr;
        const columns = rects_in(rects, playheadGlow.rgba);
        expect(columns.map((rect) => [rect.x1, rect.x2])).toEqual(
            glow.flatMap((_alpha, column) => [
                [left - column - 1, left - column].map((x) => expect.closeTo(x, 3)),
                [left + thickness + column, left + thickness + column + 1].map((x) => expect.closeTo(x, 3)),
            ])
        );
        // The strength is the token's alpha, shaped by the shared table.
        for (const [index, rect] of columns.entries()) {
            expect(rect.alpha).toBeCloseTo(0.45 * glow[Math.floor(index / 2)]!, 6);
        }
        expect(rects.at(-1)).toEqual(rects_in(rects, playhead.rgba, 1)[0]);
        set_device_pixel_ratio(original_device_pixel_ratio);
    });
});

describe('createWebGpuRenderer clips overlapping in a row', () => {
    const clip_at = (name: string, startBeat: number, endBeat: number, changes: Partial<ClipRenderModel> = {}) =>
        full_width_clip(name, { startBeat, endBeat, audioBufferId: undefined, ...changes });

    /** Draw one 40 px row of clips at 25 px a beat on a 400 px canvas. */
    const draw_row = async (clips: ClipRenderModel[], drawnClips?: ClipRenderModel[]) => {
        const canvas = document.createElement('canvas');
        canvas.width = 400;
        canvas.height = 80;
        const handles = install_webgpu_mocks(canvas);
        const renderer = await createWebGpuRenderer(canvas);
        if (!renderer) {
            throw new Error('expected WebGPU renderer');
        }
        renderer.render({
            ...create_test_model(),
            tracks: [one_clip_track(0, 40, clips[0]!)].map((track) => ({ ...track, clips, drawnClips })),
        });
        return { handles, rects: decode_rects(handles, canvas) };
    };

    /** The body quads between the top line and the foot, as x range and alpha. */
    const bodies_of = (rects: DecodedRect[], clip = '#336699') => {
        const top = readTimelinePalette().clipInk(clip, 'rest').bodyTop.rgba;
        return rects_in(rects, top)
            .filter((rect) => rect.y1 === 2 && rect.y2 === 36)
            .map(({ x1, x2, alpha }) => [x1, x2, Math.round(alpha * 100) / 100]);
    };

    const slopes = (rects: DecodedRect[]) => rects_in(rects, content_ink('#336699'), 1).filter((rect) => !rect.upright);

    it('draws both fade lines of a crossfade, the later body see-through over the earlier fade-out', async () => {
        const { rects } = await draw_row([
            clip_at('a', 0, 5, { fadeOutBeats: 1 }),
            clip_at('b', 4, 8, { fadeInBeats: 1 }),
        ]);

        expect(slopes(rects)).toHaveLength(2);
        expect(bodies_of(rects).filter(([x1]) => x1! >= 100)).toEqual([
            [100, 125, 0.55],
            [125, 199, 1],
        ]);
    });

    it('takes a clip inside another down to 55% over its whole length, with no gap at its end', async () => {
        const { rects } = await draw_row([clip_at('outer', 0, 8), clip_at('inner', 2, 4)]);

        expect(bodies_of(rects)).toEqual([
            [0, 199, 1],
            [50, 100, 0.55],
        ]);
    });

    it('covers each of three clips on one spot once', async () => {
        const { rects } = await draw_row([clip_at('a', 0, 4), clip_at('b', 0, 4), clip_at('c', 0, 4)]);

        expect(bodies_of(rects)).toEqual([
            [0, 99, 1],
            [0, 99, 0.55],
            [0, 99, 0.55],
        ]);
    });

    it('draws a clip that lies on a folder row, as Canvas does', async () => {
        const canvas = document.createElement('canvas');
        canvas.width = 400;
        canvas.height = 80;
        const handles = install_webgpu_mocks(canvas);
        const renderer = await createWebGpuRenderer(canvas);
        if (!renderer) {
            throw new Error('expected WebGPU renderer');
        }
        const track = one_clip_track(0, 40, clip_at('on folder', 2, 6));

        renderer.render({ ...create_test_model(), tracks: [{ ...track, kind: 'folder' }] });

        expect(bodies_of(decode_rects(handles, canvas))).toEqual([[50, 149, 1]]);
    });

    it('draws a dragged clip after the clip it lies on, see-through over it', async () => {
        const dragged = clip_at('dragged', 2, 6);
        const under = clip_at('under', 0, 5);

        const { handles, rects } = await draw_row([dragged, under], [under, dragged]);

        expect(bodies_of(rects)).toEqual([
            // No gap after 'under': the dragged clip covers its end.
            [0, 125, 1],
            [50, 125, 0.55],
            [125, 149, 1],
        ]);
        expect(handles.labelFillText.mock.calls.map((call) => call[0])).toEqual(['under', 'dragged']);
    });

    it('splits the body on one whole device pixel and lays the top line solid across it', async () => {
        set_device_pixel_ratio(1.25);
        const { rects } = await draw_row([clip_at('a', 0, 4.2), clip_at('b', 1.1, 8)]);
        const palette = readTimelinePalette().clipInk('#336699', 'rest');

        const later = rects_in(rects, palette.bodyTop.rgba).filter((rect) => rect.x1 >= 34);
        const seam = later.filter((rect) => Math.abs(rect.alpha - 0.55) < 1e-6).map((rect) => rect.x2);
        expect(Math.max(...seam)).toBe(131);
        expect(later.some((rect) => rect.x1 === 131 && rect.alpha === 1)).toBe(true);
        const line = rects_in(rects, palette.edge.rgba).filter((rect) => rect.x2 > 200);
        expect(line.every((rect) => rect.alpha === 1)).toBe(true);
        // The later clip's own line, from its start at device x 34, over the covered part too.
        const over = rects_in(rects, palette.edge.rgba).filter((rect) => rect.x1 >= 34);
        expect(over.length).toBeGreaterThan(0);
        expect(over.every((rect) => rect.alpha === 1)).toBe(true);
        set_device_pixel_ratio(1);
    });

    it('fits a covered name before the clip above, and drops one whose start is covered', async () => {
        // 6 px a character, so the covered name is longer than the 38 px left to it.
        label_metrics.per_char_css_px = 6;
        const { handles } = await draw_row([clip_at('covered long name', 0, 8), clip_at('above', 2, 4)]);
        const rasterised = () => handles.labelFillText.mock.calls.map((call) => call[0] as string);

        expect(rasterised()).toEqual(['cover…', 'above']);
        expect(handles.labelFillText.mock.calls[0]![3]).toBeLessThanOrEqual(38);

        const hidden = await draw_row([clip_at('hidden', 2, 8), clip_at('cover', 1, 4)]);
        expect(hidden.handles.labelFillText.mock.calls.map((call) => call[0])).toEqual(['cover']);
        label_metrics.per_char_css_px = 0;
    });
});

describe('createWebGpuRenderer cuts down the sides of a covering clip', () => {
    const clip_at = (name: string, startBeat: number, endBeat: number, changes: Partial<ClipRenderModel> = {}) =>
        full_width_clip(name, { startBeat, endBeat, audioBufferId: undefined, ...changes });

    afterEach(() => set_device_pixel_ratio(1));

    const draw = async (track: TrackRenderModel, changes: Partial<TimelineRenderModel> = {}) => {
        const canvas = document.createElement('canvas');
        canvas.width = 800;
        canvas.height = 160;
        const handles = install_webgpu_mocks(canvas);
        const renderer = await createWebGpuRenderer(canvas);
        if (!renderer) {
            throw new Error('expected WebGPU renderer');
        }
        renderer.render({ ...create_test_model(), tracks: [track], ...changes });
        return decode_rects(handles, canvas);
    };

    const row_of = (clips: ClipRenderModel[], drawnClips?: ClipRenderModel[]): TrackRenderModel => ({
        ...one_clip_track(0, 40, clips[0]!),
        clips,
        drawnClips,
    });

    /** The quads in this ground that stand the height of a clip body, as [left, width, alpha]. */
    const cuts_in = (rects: DecodedRect[], dpr = 1, ground: Rgba = readTimelinePalette().lane.rgba) =>
        rects_in(rects, ground)
            .filter((rect) => rect.y1 === dpr && rect.y2 === 37 * dpr)
            .map((rect) => [rect.x1, device_px(rect.x2 - rect.x1), rect.alpha]);

    it.each([
        {
            case: 'a short clip inside a long one',
            spans: [
                [0, 8],
                [2, 4],
            ],
            cuts: [
                [50, 1, 1],
                [99, 1, 1],
            ],
        },
        {
            case: 'a crossing pair',
            spans: [
                [0, 5],
                [4, 8],
            ],
            cuts: [[100, 1, 1]],
        },
        {
            case: 'neighbours',
            spans: [
                [0, 4],
                [4, 8],
            ],
            cuts: [],
        },
        {
            case: 'three on one spot',
            spans: [
                [0, 4],
                [0, 4],
                [0, 4],
            ],
            cuts: [
                [0, 1, 1],
                [0, 1, 1],
            ],
        },
        {
            case: 'a clip ending with the one under it',
            spans: [
                [0, 4],
                [2, 4],
            ],
            cuts: [[50, 1, 1]],
        },
        {
            case: 'a clip starting with the longer one under it',
            spans: [
                [0, 8],
                [0, 4],
            ],
            cuts: [
                [0, 1, 1],
                [99, 1, 1],
            ],
        },
        {
            case: 'a longer clip drawn over a shorter one',
            spans: [
                [2, 4],
                [0, 8],
            ],
            cuts: [],
        },
        {
            case: 'a clip under 4 CSS px wide',
            spans: [
                [0, 8],
                [2, 2.12],
            ],
            cuts: [[50, 1, 1]],
        },
    ])('cuts $case only over the clips drawn before', async ({ spans, cuts }) => {
        const clips = spans.map(([start, end], index) => clip_at(`c${index}`, start!, end!));

        expect(cuts_in(await draw(row_of(clips)))).toEqual(cuts);
    });

    it.each([
        { case: 'just under', dpr: 1, endBeat: 2.04, cuts: [] },
        { case: 'exactly', dpr: 1, endBeat: 2.08, cuts: [[50, 1, 1]] },
        { case: 'just under', dpr: 2, endBeat: 2.06, cuts: [] },
        { case: 'exactly', dpr: 2, endBeat: 2.08, cuts: [[100, 2, 1]] },
    ])('cuts the left side only from a clip 2 CSS px wide: $case at ratio $dpr', async ({ dpr, endBeat, cuts }) => {
        set_device_pixel_ratio(dpr);

        const rects = await draw(row_of([clip_at('under', 0, 8), clip_at('narrow', 2, endBeat)]));

        expect(cuts_in(rects, dpr)).toEqual(cuts);
    });

    it.each([
        {
            dpr: 1,
            cuts: [
                [37, 1, 1],
                [72, 1, 1],
            ],
        },
        {
            dpr: 2,
            cuts: [
                [74, 2, 1],
                [145, 2, 1],
            ],
        },
    ])('lays each cut on whole device pixels inside the clip at ratio $dpr', async ({ dpr, cuts }) => {
        set_device_pixel_ratio(dpr);
        const clips = [clip_at('outer', 0, 8), clip_at('inner', 1.37, 2.7)];

        const rects = await draw(row_of(clips), { pixelsPerBeat: 27.3, viewportStartBeat: 0.013 });

        expect(cuts_in(rects, dpr)).toEqual(cuts);
    });

    it('keeps the cut of a muted selected clip opaque, under its selection ring', async () => {
        const rects = await draw(row_of([clip_at('a', 0, 8), clip_at('b', 2, 4, { muted: true })]), {
            selectedClipIds: ['b'],
        });
        const { lane, lit } = readTimelinePalette();

        expect(cuts_in(rects)).toEqual([
            [50, 1, 1],
            [99, 1, 1],
        ]);
        const lastCut = rects.indexOf(rects_in(rects, lane.rgba).at(-1)!);
        expect(rects.indexOf(rects_in(rects, lit.rgba)[0]!)).toBeGreaterThan(lastCut);
    });

    it('takes the cut of a dragged clip along', async () => {
        const dragged = clip_at('dragged', 2, 4);
        const under = clip_at('under', 0, 8);

        const rects = await draw(row_of([dragged, under], [under, dragged]));

        expect(cuts_in(rects)).toEqual([
            [50, 1, 1],
            [99, 1, 1],
        ]);
    });

    it('takes the cut along on a generating clip', async () => {
        const rects = await draw(row_of([clip_at('a', 0, 5), clip_at('b', 4, 8, { generating: true })]));

        expect(cuts_in(rects)).toEqual([[100, 1, 1]]);
    });

    it('cuts in the ground of a folder row and of a variation row', async () => {
        const clips = [clip_at('a', 0, 5), clip_at('b', 4, 8)];
        const { folderLane, folderRow } = readTimelinePalette();

        const folder = await draw({ ...row_of(clips), kind: 'folder' });
        const variation = await draw({
            ...row_of([clip_at('main', 0, 1)]),
            variationLanes: [{ id: 'v', name: 'V', clips }],
        });

        expect(cuts_in(folder, 1, folderLane.rgba)).toEqual([[100, 1, 1]]);
        // The 24 px variation row starts under the 40 px track.
        const inRow = rects_in(variation, folderRow.rgba).filter((rect) => rect.x2 - rect.x1 === 1);
        expect(inRow.map((rect) => [rect.x1, rect.y1, rect.y2])).toEqual([[100, 41, 61]]);
    });
});

describe('createWebGpuRenderer waveform under a name in a short row', () => {
    beforeEach(load_audible_audio);

    /** The alpha of each waveform column by its left edge, on a 400 px wide row. */
    const columns_of = async (rowHeight: number) => {
        const canvas = document.createElement('canvas');
        canvas.width = 400;
        canvas.height = 80;
        const handles = install_webgpu_mocks(canvas);
        const renderer = await createWebGpuRenderer(canvas);
        if (!renderer) {
            throw new Error('expected WebGPU renderer');
        }
        renderer.render({ ...create_test_model(), tracks: [one_clip_track(0, rowHeight, full_width_clip('c'))] });
        const rects = rects_in(decode_rects(handles, canvas), content_ink('#336699'));
        return (from: number, to: number) =>
            rects.filter((rect) => rect.x1 >= from && rect.x2 <= to).map((rect) => Math.round(rect.alpha * 100) / 100);
    };

    it('thins the columns behind the name and leaves the others whole', async () => {
        // A 10 px name from x 6: the box ends at 19, fading over its last 6 px.
        const alphas = await columns_of(24);

        expect(new Set(alphas(2, 13))).toEqual(new Set([0.38]));
        expect(alphas(13, 19).every((alpha) => alpha > 0.38 && alpha < 1)).toBe(true);
        expect(new Set(alphas(20, 400))).toEqual(new Set([1]));
    });

    it('draws every column whole in a 30 px row', async () => {
        const alphas = await columns_of(30);

        expect(new Set(alphas(0, 400))).toEqual(new Set([1]));
    });
});

describe('createWebGpuRenderer content behind the name of a take', () => {
    beforeEach(load_audible_audio);
    afterEach(() => {
        mocks.takeLanes = { lanes: [] };
        set_device_pixel_ratio(1);
    });

    const take = (startBeat: number, endBeat: number) => ({
        id: 'take',
        clipId: 'c',
        name: 'Take A',
        startBeat,
        endBeat,
        selected: false,
    });

    /**
     * A 64 px row holding one clip under takes of beats 2 to 6. The first take's box is x 50 to 150,
     * y 46 to 61, and a second stands over it at y 30 to 45.
     */
    const draw = async (changes: Partial<ClipRenderModel> = {}, height = 64, dpr = 1, count = 1) => {
        set_device_pixel_ratio(dpr);
        const takes = Array.from({ length: count }, () => take(2, 6));
        mocks.takeLanes = { lanes: [{ id: 'lane', trackId: 'row-0', takes, activeCompRegions: [] }] };
        const canvas = document.createElement('canvas');
        canvas.width = 400 * dpr;
        canvas.height = 80 * dpr;
        const handles = install_webgpu_mocks(canvas);
        const renderer = await createWebGpuRenderer(canvas);
        if (!renderer) {
            throw new Error('expected WebGPU renderer');
        }
        const clip = full_width_clip('c', changes);
        renderer.render({ ...create_test_model(), tracks: [one_clip_track(0, height, clip)] });
        const variant = changes.muted ? 'muted' : 'rest';
        const ink = readTimelinePalette().clipInk('#336699', variant).content.rgba;
        return { handles, canvas, rects: rects_in(decode_rects(handles, canvas), ink) };
    };

    const alphas_at = (rects: DecodedRect[], x: number, y: number) =>
        rects
            .filter((rect) => rect.x1 <= x && rect.x2 > x && rect.y1 <= y && rect.y2 > y)
            .map((rect) => Math.round(rect.alpha * 100) / 100);

    const note = { id: 'n', startBeat: 0, duration: 16, pitch: 60, velocity: 100 };

    it.each([
        { kind: 'the waveform', changes: {}, whole: 1, thinned: 0.12 },
        { kind: 'a muted waveform', changes: { muted: true }, whole: 1, thinned: 0.12 },
        { kind: 'a ghost waveform', changes: { isGhost: true }, whole: 0.8, thinned: 0.1 },
    ])('thins $kind inside the box behind the name and nowhere else', async ({ changes, whole, thinned }) => {
        const { rects } = await draw(changes);

        // The 10 px name ends at x 66; the box behind it at 69, returning over its last 6 px.
        const midY = 46;
        expect(alphas_at(rects, 40.5, midY)).toEqual([whole]);
        expect(alphas_at(rects, 55.5, midY)).toEqual([thinned]);
        expect(alphas_at(rects, 66.5, midY)[0]).toBeGreaterThan(thinned);
        expect(alphas_at(rects, 66.5, midY)[0]).toBeLessThan(whole);
        expect(alphas_at(rects, 70.5, midY)).toEqual([whole]);
        // The same column stays whole above the take's box.
        expect(alphas_at(rects, 55.5, 45)).toEqual([whole]);
    });

    it('draws the notes of a muted clip once faded, by their ink', async () => {
        const { rects } = await draw({ type: 'midi', midiNotes: [note], audioBufferId: undefined, muted: true });

        expect(rects.length).toBeGreaterThan(0);
        expect(alphas_at(rects, 200.5, Math.max(...rects.map((rect) => rect.y2)) - 0.5)).toEqual([1]);
    });

    it('thins the notes behind the name, cutting a long one where the box starts and ends', async () => {
        // The higher note stretches the pitch window, so the other stands at the foot, behind the name.
        const high = { ...note, id: 'high', pitch: 84 };
        const { rects } = await draw({ type: 'midi', midiNotes: [note, high], audioBufferId: undefined });
        const foot = Math.max(...rects.map((rect) => rect.y2));
        const y = foot - 0.5;

        expect(y).toBeGreaterThan(46);
        expect(y).toBeLessThan(61);
        expect(alphas_at(rects, 40.5, y)).toEqual([1]);
        expect(alphas_at(rects, 55.5, y)).toEqual([0.12]);
        expect(alphas_at(rects, 200.5, y)).toEqual([1]);
    });

    it('thins behind each of two stacked names and not between their boxes', async () => {
        const { rects } = await draw({}, 64, 1, 2);

        expect(alphas_at(rects, 55.5, 50)).toEqual([0.12]);
        expect(alphas_at(rects, 55.5, 40)).toEqual([0.12]);
        expect(alphas_at(rects, 55.5, 45.5)).toEqual([1]);
    });

    it('thins the loading bars behind the name', async () => {
        mocks.getCachedAudioBuffer.mockReturnValue(null);

        const { rects } = await draw();
        // The bars from the box's left side to where it starts to return them.
        const under = rects.filter((rect) => rect.x1 >= 50 && rect.x2 <= 63);
        const bars = under.filter((rect) => rect.y1 < 46 && rect.y2 > 46);
        const above = under.filter((rect) => rect.y2 <= 46);
        const inBox = under.filter((rect) => rect.y1 >= 46);
        const alphas = (quads: DecodedRect[]) => new Set(quads.map((rect) => Math.round(rect.alpha * 1000) / 1000));

        // Every bar that reaches the box is cut at its top edge.
        expect(bars).toEqual([]);
        expect(inBox.length).toBeGreaterThan(0);
        expect(alphas(inBox)).toEqual(new Set([0.042]));
        expect(alphas(above)).toEqual(new Set([0.35]));
    });

    it('dims nothing of the notes under inline editing', async () => {
        const midiNotes = Array.from({ length: 24 }, (_unused, index) => ({
            ...note,
            id: `n${index}`,
            pitch: 60 + index,
        }));

        const { rects } = await draw({ type: 'midi', midiNotes, audioBufferId: undefined, isInlineEditing: true });

        // Notes lie where the name's box is, x 50 to 89 and y 46 to 61.
        expect(rects.some((rect) => rect.x1 < 89 && rect.y1 < 61 && rect.y2 > 46)).toBe(true);
        expect(new Set(rects.map((rect) => Math.round(rect.alpha * 100) / 100))).toEqual(new Set([1]));
    });

    it('dims nothing in a row too low to name the take', async () => {
        const { rects } = await draw({}, 30);

        expect(new Set(rects.map((rect) => Math.round(rect.alpha * 100) / 100))).toEqual(new Set([1]));
    });

    it.each([1, 2])('starts a take name where a clip name starts at ratio %d', async (dpr) => {
        const { handles, canvas } = await draw({ startBeat: 2, endBeat: 6 }, 64, dpr);

        const quads = handles.textQuadWrites.at(-1)!;
        const lefts = [0, 24].map((at) => Math.round(((quads[at]! + 1) / 2) * canvas.width));
        expect(lefts).toEqual([56 * dpr, 56 * dpr]);
    });
});

describe('createWebGpuRenderer automation line', () => {
    afterEach(() => {
        set_device_pixel_ratio(1);
    });

    it('keeps the envelope 2 CSS px thick however steep it is, as Canvas strokes it', async () => {
        set_device_pixel_ratio(2);
        const canvas = document.createElement('canvas');
        canvas.width = 800;
        canvas.height = 320;
        const handles = install_webgpu_mocks(canvas);
        const renderer = await createWebGpuRenderer(canvas);
        if (!renderer) {
            throw new Error('expected WebGPU renderer');
        }
        const track: TrackRenderModel = {
            ...one_clip_track(0, 80, full_width_clip('c', { startBeat: 2, endBeat: 6 })),
            automationLanes: [
                {
                    id: 'pan',
                    trackId: 'row-0',
                    parameterId: 'pan',
                    parameterName: 'Pan',
                    minValue: 0,
                    maxValue: 1,
                    color: '#428391',
                    // A near-vertical step at beat 4, flat either side.
                    valueAtBeat: (beat) => (beat < 4 ? 0 : 1),
                },
            ],
        };

        renderer.render({ ...create_test_model(), tracks: [track] });

        const envelope = decode_rects(handles, canvas).filter((rect) => rect.rgb.join() === '66,131,145');
        const rise = envelope.map(({ corners }) => Math.abs(corners[1]![1] - corners[0]![1]));
        expect(Math.max(...rise)).toBeGreaterThan(20);
        for (const { corners } of envelope) {
            // The distance between the two long edges, across the line.
            const [from, to, under] = corners;
            const along = [to![0] - from![0], to![1] - from![1]];
            const across = [under![0] - from![0], under![1] - from![1]];
            const length = Math.hypot(along[0]!, along[1]!);
            expect(Math.abs(along[0]! * across[1]! - along[1]! * across[0]!) / length).toBeCloseTo(4, 2);
        }
    });
});

describe('createWebGpuRenderer thin marks below 100% UI scale', () => {
    afterEach(() => {
        set_device_pixel_ratio(1);
        mocks.takeLanes = { lanes: [] };
    });

    it('places grid lines on whole device pixels, 1 wide, on a scrolled view at ratio 0.8', async () => {
        set_device_pixel_ratio(0.8);
        const canvas = document.createElement('canvas');
        canvas.width = 320;
        canvas.height = 160;
        const handles = install_webgpu_mocks(canvas);
        const renderer = await createWebGpuRenderer(canvas);
        if (!renderer) {
            throw new Error('expected WebGPU renderer');
        }

        renderer.render({ ...create_test_model(), viewportStartBeat: 0.32, playheadPosition: 9999 });

        // 20 device px a beat: beats 1, 2 and 3 fall at 13.6, 33.6 and 53.6.
        const lines = rects_in(decode_rects(handles, canvas), readTimelinePalette().gridBeat.rgba);
        expect(lines.slice(0, 3).map((rect) => [rect.x1, rect.x2 - rect.x1])).toEqual([
            [14, 1],
            [34, 1],
            [54, 1],
        ]);
    });

    it('draws every line and bar at least a device px thick at ratio 0.8', async () => {
        set_device_pixel_ratio(0.8);
        mocks.getCachedAudioBuffer.mockReturnValue(null);
        // Placeholder bars, loop seams with their icon, and a fade line, over a take lane and an envelope.
        const clip = full_width_clip('c', {
            startBeat: 0,
            endBeat: 12,
            loopEnabled: true,
            loopLength: 4,
            fadeOutBeats: 2,
        });
        const track: TrackRenderModel = {
            ...one_clip_track(0, 80, clip),
            automationLanes: [
                {
                    id: 'pan',
                    trackId: 'row-0',
                    parameterId: 'pan',
                    parameterName: 'Pan',
                    minValue: -1,
                    maxValue: 1,
                    valueAtBeat: () => 0,
                },
            ],
        };
        const take = { id: 't', clipId: 'c', name: 'Take', startBeat: 1, endBeat: 5, selected: false };
        mocks.takeLanes = { lanes: [{ id: 'lane', trackId: 'row-0', takes: [take], activeCompRegions: [] }] };
        const canvas = document.createElement('canvas');
        canvas.width = 320;
        canvas.height = 160;
        const handles = install_webgpu_mocks(canvas);
        const renderer = await createWebGpuRenderer(canvas);
        if (!renderer) {
            throw new Error('expected WebGPU renderer');
        }

        renderer.render({ ...create_test_model(), tracks: [track] });
        const rects = decode_rects(handles, canvas);

        const palette = readTimelinePalette();
        const content = rects_in(rects, content_ink('#336699'));
        // Bars and seams stand upright, so their thickness is across.
        const upright = content.filter((rect) => rect.upright);
        expect(upright.length).toBeGreaterThan(0);
        expect(Math.min(...upright.map((rect) => rect.x2 - rect.x1))).toBeGreaterThanOrEqual(1 - 2e-3);
        const marks = {
            'row line': rects_in(rects, palette.rowLine.rgba),
            'top line': rects_in(rects, palette.clipInk('#336699', 'rest').edge.rgba),
            'take border': rects_in(rects, palette.takeInk('#336699', [['#336699']], false).line.rgba, 1),
        };
        for (const [name, drawn] of Object.entries(marks)) {
            expect(drawn.length, name).toBeGreaterThan(0);
            for (const rect of drawn) {
                expect(Math.min(rect.x2 - rect.x1, rect.y2 - rect.y1), name).toBeGreaterThanOrEqual(1 - 2e-3);
            }
        }
        // Fade line and loop icon: a stroke's thickness lies between its first and third corner.
        const strokes = content.filter((rect) => !rect.upright);
        expect(strokes.length).toBeGreaterThan(0);
        for (const { corners } of strokes) {
            const [from, , to] = corners;
            expect(Math.hypot(to![0] - from![0], to![1] - from![1])).toBeGreaterThanOrEqual(1 - 2e-3);
        }
    });
});

describe('createWebGpuRenderer inline MIDI take-name contrast', () => {
    const luminance = ([red, green, blue]: Rgba) => {
        const linear = (value: number) => (value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
        return 0.2126 * linear(red) + 0.7152 * linear(green) + 0.0722 * linear(blue);
    };

    const contrast = (first: Rgba, second: Rgba) => {
        const [low, high] = [luminance(first), luminance(second)].sort((a, b) => a - b);
        return (high! + 0.05) / (low! + 0.05);
    };

    const makeNotes = () =>
        Array.from({ length: 24 }, (_unused, index) => ({
            id: `n-${index}`,
            startBeat: 0,
            duration: 16,
            pitch: 60 + index,
            velocity: 100,
        }));

    beforeEach(() => {
        applyShippedTheme('light');
        mocks.takeLanes = { lanes: [] };
        set_device_pixel_ratio(1);
    });

    afterEach(() => {
        removeShippedTheme();
        mocks.takeLanes = { lanes: [] };
        set_device_pixel_ratio(1);
    });

    const matchingIndices = <T>(items: readonly T[], matches: (item: T) => boolean): number[] => {
        const indices: number[] = [];
        for (const [index, item] of items.entries()) {
            if (matches(item)) {
                indices.push(index);
            }
        }
        return indices;
    };

    const decodeTextQuads = (handles: WebGpuMockHandles, canvas: HTMLCanvasElement) => {
        const data = handles.textQuadWrites.at(-1);
        if (!data) {
            return [];
        }
        const floatsPerQuad = 24;
        const quads: { x1: number; y1: number; x2: number; y2: number }[] = [];
        for (let offset = 0; offset < data.length; offset += floatsPerQuad) {
            quads.push({
                x1: Math.round(((data[offset]! + 1) / 2) * canvas.width),
                y1: Math.round(((1 - data[offset + 1]!) / 2) * canvas.height),
                x2: Math.round(((data[offset + 4]! + 1) / 2) * canvas.width),
                y2: Math.round(((1 - data[offset + 9]!) / 2) * canvas.height),
            });
        }
        return quads;
    };

    it.each([false, true])('backs an inline MIDI take name over notes in light mode, comp %s', async (comp) => {
        const canvas = document.createElement('canvas');
        canvas.width = 400;
        canvas.height = 120;
        const handles = install_webgpu_mocks(canvas);
        const renderedLabelInks: string[] = [];
        handles.labelFillText.mockImplementation(function (this: { fillStyle: string }, text: string) {
            if (text === 'Take 0') {
                renderedLabelInks.push(this.fillStyle);
            }
        });
        const renderer = await createWebGpuRenderer(canvas);
        if (!renderer) {
            throw new Error('expected WebGPU renderer');
        }
        const palette = readTimelinePalette();
        const noteInk = palette.clipInk('#336699', 'rest').content.rgba;
        const clip = full_width_clip('midi-1', {
            type: 'midi',
            startBeat: 0,
            endBeat: 8,
            audioBufferId: undefined,
            isInlineEditing: true,
            midiNotes: makeNotes(),
        });

        const renderWithTake = (startBeat: number, endBeat: number) => {
            handles.passLog.length = 0;
            handles.startFrameRecording();
            mocks.takeLanes = {
                lanes: [
                    {
                        id: 'lane',
                        trackId: 'row-0',
                        takes: [{ id: 'take-0', clipId: 'midi-1', name: 'Take 0', startBeat, endBeat, selected: true }],
                        activeCompRegions: comp ? [{ startBeat: 0, endBeat: 12, takeId: 'take-0' }] : [],
                    },
                ],
            };
            renderer.render({ ...create_test_model(), tracks: [one_clip_track(0, 64, clip)] });
        };

        renderWithTake(2, 6);

        const rects = decode_rects(handles, canvas);
        const textQuads = decodeTextQuads(handles, canvas);
        expect(textQuads).toHaveLength(1);
        const label = textQuads[0]!;

        const box = takeBox(
            { startBeat: 2, endBeat: 6 },
            { viewportStartBeat: 0, pixelsPerBeat: 25, dpr: 1 },
            { laneBottom: 64, rowHeight: takeRowHeight(64, 1) },
            0
        );
        const line = takeLinePixels(true, 1);

        const noteRgb = channels_of(noteInk).join();
        const noteIndices = matchingIndices(
            rects,
            (rect) =>
                rect.rgb.join() === noteRgb &&
                Math.abs(rect.alpha - 1) < 1e-6 &&
                rect.x1 < label.x2 &&
                rect.x2 > label.x1 &&
                rect.y1 < box.bottom &&
                rect.y2 > box.top
        );
        expect(noteIndices.length).toBeGreaterThan(0);
        const lastNoteIndex = Math.max(...noteIndices);

        const compRgb = channels_of(palette.comp.rgba).join();
        const compIndices = matchingIndices(
            rects,
            (rect) => rect.rgb.join() === compRgb && Math.abs(rect.alpha - COMP_REGION_ALPHA) < 1e-6
        );
        expect(compIndices.length > 0).toBe(comp);

        const laneRgb = channels_of(palette.lane.rgba).join();
        const backingIndices = matchingIndices(
            rects,
            (rect) =>
                rect.rgb.join() === laneRgb &&
                Math.abs(rect.alpha - 1) < 1e-6 &&
                rect.x2 - rect.x1 < 400 &&
                rect.y1 === box.top + line &&
                rect.y2 === box.bottom - line
        );
        expect(backingIndices).toHaveLength(1);
        const backingIndex = backingIndices[0]!;
        const backing = rects[backingIndex]!;

        expect(backingIndex).toBeGreaterThan(lastNoteIndex);
        expect(compIndices.every((index) => backingIndex > index)).toBe(true);

        // Verify the backing quad's rect draw executes before the take label's text draw in passLog.
        let pipeline = '';
        let backingDrawStep = -1;
        let textDrawStep = -1;
        for (const [stepIndex, step] of handles.passLog.entries()) {
            if (step[0] === 'pipeline') {
                pipeline = step[1];
            } else if (step[0] === 'draw') {
                const firstQuad = step[2] / 6;
                const quadCount = step[1] / 6;
                if (pipeline === 'rects' && backingIndex >= firstQuad && backingIndex < firstQuad + quadCount) {
                    backingDrawStep = stepIndex;
                }
                if (pipeline === 'text') {
                    textDrawStep = stepIndex;
                }
            }
        }
        expect(backingDrawStep).toBeGreaterThan(-1);
        expect(textDrawStep).toBeGreaterThan(backingDrawStep);

        expect(backing.x1).toBeLessThanOrEqual(label.x1);
        expect(backing.x2).toBeGreaterThanOrEqual(label.x2);
        expect(backing.y1).toBe(box.top + line);
        expect(backing.y2).toBe(box.bottom - line);
        expect(renderedLabelInks).toHaveLength(1);
        const labelRgba = clampRgba(parseCssColor(renderedLabelInks[0]!)!);
        const [backingRed, backingGreen, backingBlue] = backing.rgb;
        const backingRgba: Rgba = [backingRed! / 255, backingGreen! / 255, backingBlue! / 255, backing.alpha];
        expect(contrast(labelRgba, backingRgba)).toBeGreaterThanOrEqual(4.5);

        // Disjoint control: moving the take to beats [12, 16] draws no backing plate while notes stay full-strength.
        renderWithTake(12, 16);
        const disjointRects = decode_rects(handles, canvas);
        const disjointBackings = disjointRects.filter(
            (rect) =>
                rect.rgb.join() === laneRgb &&
                Math.abs(rect.alpha - 1) < 1e-6 &&
                rect.x2 - rect.x1 < 400 &&
                rect.y1 >= box.top &&
                rect.y2 <= box.bottom
        );
        expect(disjointBackings).toEqual([]);
        const isOpaqueNote = (rect: DecodedRect) => rect.rgb.join() === noteRgb && Math.abs(rect.alpha - 1) < 1e-6;
        expect(disjointRects.filter(isOpaqueNote).length).toBeGreaterThan(0);
    });

    it('keeps smallest-row (14 px) take backing plates inside each take outline and disjoint across rows', async () => {
        const canvas = document.createElement('canvas');
        canvas.width = 400;
        canvas.height = 120;
        const handles = install_webgpu_mocks(canvas);
        const renderer = await createWebGpuRenderer(canvas);
        if (!renderer) {
            throw new Error('expected WebGPU renderer');
        }
        const palette = readTimelinePalette();
        const laneRgb = channels_of(palette.lane.rgba).join();
        const clip = full_width_clip('midi-1', {
            type: 'midi',
            startBeat: 0,
            endBeat: 8,
            audioBufferId: undefined,
            isInlineEditing: true,
            midiNotes: makeNotes(),
        });

        mocks.takeLanes = {
            lanes: [
                {
                    id: 'lane',
                    trackId: 'row-0',
                    takes: [
                        { id: 'take-0', clipId: 'midi-1', name: 'Take 0', startBeat: 1, endBeat: 5, selected: false },
                        { id: 'take-1', clipId: 'midi-1', name: 'Take 1', startBeat: 1, endBeat: 5, selected: true },
                    ],
                    activeCompRegions: [],
                },
            ],
        };
        renderer.render({ ...create_test_model(), tracks: [one_clip_track(0, 48, clip)] });

        const rowHeight = takeRowHeight(48, 2);
        expect(rowHeight).toBe(14);
        const view = { viewportStartBeat: 0, pixelsPerBeat: 25, dpr: 1 };
        const box0 = takeBox({ startBeat: 1, endBeat: 5 }, view, { laneBottom: 48, rowHeight }, 0);
        const box1 = takeBox({ startBeat: 1, endBeat: 5 }, view, { laneBottom: 48, rowHeight }, 1);
        const line0 = takeLinePixels(false, 1);
        const line1 = takeLinePixels(true, 1);

        const rects = decode_rects(handles, canvas);
        const backings = rects.filter(
            (rect) =>
                rect.rgb.join() === laneRgb &&
                Math.abs(rect.alpha - 1) < 1e-6 &&
                rect.x2 - rect.x1 < 400 &&
                rect.y1 >= box1.top &&
                rect.y2 <= box0.bottom
        );
        const row0Bounds = [box0.top + line0, box0.bottom - line0];
        const row1Bounds = [box1.top + line1, box1.bottom - line1];
        expect(backings.map((rect) => [rect.y1, rect.y2])).toEqual([row0Bounds, row1Bounds]);
        expect(backings[0]!.x1).toBeGreaterThanOrEqual(box0.left + line0);
        expect(backings[0]!.x2).toBeLessThanOrEqual(box0.right - line0);
        expect(backings[1]!.x1).toBeGreaterThanOrEqual(box1.left + line1);
        expect(backings[1]!.x2).toBeLessThanOrEqual(box1.right - line1);
        expect(backings[1]!.y2).toBeLessThan(box0.top);

        const textQuads = decodeTextQuads(handles, canvas);
        expect(textQuads).toHaveLength(2);
        expect(textQuads[0]!.y1).toBe(box0.top);
        expect(textQuads[1]!.y1).toBe(box1.top);
    });
});
