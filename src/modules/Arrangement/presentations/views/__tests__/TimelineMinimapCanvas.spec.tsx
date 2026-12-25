import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { applyDocumentTheme } from '#/utils/UI/applyDocumentTheme';
import { resetResolvedTokenCache, resolveToken } from '#/utils/UI/resolveToken';
import { liftSignalColor } from '#/utils/UI/signalInk';

import { type ArrangementSection } from '../../../models/Marker';
import { timelineGestureCancelerRef } from '../../../stores/timelineGestureCancelerRef';
import { TimelineMinimap } from '../TimelineMinimap';
import { TIMELINE_OVERVIEW_PAINT } from '../timelineOverviewPaint';
import { getBusyTrackSteps } from '../timelineOverviewShape';

const stores = vi.hoisted(() => ({
    trackStore: { kind: 'tracks' },
    markerStore: { kind: 'markers' },
    timelineViewStore: { kind: 'view' },
    markers: { markers: [], sections: [] as ArrangementSection[] },
    tracks: {
        tracks: [
            {
                id: 'track-1',
                color: '#112233',
                clips: [{ id: 'clip-1', startBeat: 8, endBeat: 24, color: '#445566' }],
            },
        ],
        selectedTrackId: null,
    },
    view: { scrollX: 48, scrollY: 0, pixelsPerBeat: 12, autoScrollEnabled: true, viewportWidth: 0 },
}));

vi.mock('#/infra/store/useStore', () => ({
    useStore: vi.fn((store: unknown, fallback: unknown) => {
        if (store === stores.trackStore) {
            return stores.tracks;
        }
        if (store === stores.markerStore) {
            return stores.markers;
        }
        if (store === stores.timelineViewStore) {
            return stores.view;
        }
        return fallback;
    }),
}));

// The real colour law, wrapped so a case can count how often a colour is parsed.
vi.mock('#/utils/UI/signalInk', async (importOriginal) => {
    const original = await importOriginal<typeof import('#/utils/UI/signalInk')>();
    return { ...original, liftSignalColor: vi.fn(original.liftSignalColor) };
});

// The real shape, wrapped so a case can count how often it is computed.
vi.mock('../timelineOverviewShape', async (importOriginal) => {
    const original = await importOriginal<typeof import('../timelineOverviewShape')>();
    return { ...original, getBusyTrackSteps: vi.fn(original.getBusyTrackSteps) };
});

vi.mock('#/modules/Transport/stores', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Transport/stores')>()),
    transportStore: { value: { isPlaying: false } },
}));

vi.mock('../../../stores/trackStore', () => ({ trackStore: stores.trackStore }));
vi.mock('../../../stores/markerStore', () => ({
    markerStore: stores.markerStore,
    defaultMarkerStoreState: { markers: [], sections: [] },
}));
vi.mock('../../../stores/timelineViewStore', () => ({ timelineViewStore: stores.timelineViewStore }));
vi.mock('../../../useCases/setTimelineMinimapScrollX', () => ({ setTimelineMinimapScrollX: vi.fn() }));
vi.mock('../../../useCases/setTimelineMinimapAutoScroll', () => ({ setTimelineMinimapAutoScroll: vi.fn() }));
vi.mock('../TimelineChromeSurface', () => ({
    TimelineChromeSurface: ({ children, ...props }: React.HTMLAttributes<HTMLDivElement>) => (
        <div {...props}>{children}</div>
    ),
}));

const PRIMARY = { pointerId: 1, isPrimary: true, button: 0, buttons: 1 };

type ResizeObserverHarness = {
    callback: ResizeObserverCallback | null;
};

const resizeObserverHarness: ResizeObserverHarness = { callback: null };

type DensityObserverHarness = {
    query: MediaQueryList | null;
};

const densityObserverHarness: DensityObserverHarness = { query: null };

class MockResizeObserver {
    private readonly callback: ResizeObserverCallback;

    constructor(callback: ResizeObserverCallback) {
        resizeObserverHarness.callback = callback;
        this.callback = callback;
    }
    observe(): void {
        this.callback([], this);
    }
    unobserve(): void {}
    disconnect(): void {}
}

const context = {
    setTransform: vi.fn(),
    scale: vi.fn(),
    clearRect: vi.fn(),
    createLinearGradient: vi.fn(() => ({ addColorStop: vi.fn() })),
    fillRect: vi.fn(),
    strokeRect: vi.fn(),
    beginPath: vi.fn(),
    roundRect: vi.fn(),
    fill: vi.fn(),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    stroke: vi.fn(),
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1,
    globalAlpha: 1,
    font: '',
    textBaseline: '',
    fillText: vi.fn(),
    measureText: vi.fn(),
};

const labelFillStyles: string[] = [];
const measuredLabelFonts: string[] = [];

describe('TimelineMinimap canvas sizing and drawing', () => {
    let cssWidth = 200;

    beforeEach(() => {
        vi.clearAllMocks();
        resetResolvedTokenCache();
        document.documentElement.style.removeProperty('--color-text-primary');
        labelFillStyles.length = 0;
        measuredLabelFonts.length = 0;
        context.fillStyle = '';
        context.font = '10px sans-serif';
        context.fillText.mockImplementation(() => {
            labelFillStyles.push(context.fillStyle);
        });
        context.measureText.mockImplementation((text: string) => {
            measuredLabelFonts.push(context.font);
            return { width: text.length * 5 };
        });
        stores.markers = { markers: [], sections: [] };
        stores.view = { scrollX: 48, scrollY: 0, pixelsPerBeat: 12, autoScrollEnabled: true, viewportWidth: 0 };
        resizeObserverHarness.callback = null;
        densityObserverHarness.query = null;
        cssWidth = 200;
        global.ResizeObserver = MockResizeObserver;
        vi.stubGlobal(
            'matchMedia',
            vi.fn((query: string) => {
                const mediaQueryList = {
                    matches: true,
                    media: query,
                    onchange: null,
                    addEventListener: vi.fn(),
                    removeEventListener: vi.fn(),
                    addListener: vi.fn(),
                    removeListener: vi.fn(),
                    dispatchEvent: vi.fn(),
                };
                densityObserverHarness.query = mediaQueryList;
                return densityObserverHarness.query;
            })
        );
        vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(
            () => new DOMRect(0, 0, cssWidth, 160)
        );
        vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (contextId: string) {
            if (contextId === '2d') {
                return context as unknown as CanvasRenderingContext2D;
            }
            return null;
        } as typeof HTMLCanvasElement.prototype.getContext);
        Object.defineProperty(window, 'devicePixelRatio', { configurable: true, value: 1.5 });
    });

    afterEach(() => {
        cleanup();
        document.documentElement.style.removeProperty('--color-text-primary');
        document.documentElement.style.removeProperty('--font-sans');
        resetResolvedTokenCache();
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
    });

    it('rounds backing dimensions from live CSS size and DPR and resets the transform before drawing', () => {
        const { container } = render(<TimelineMinimap height={160} />);
        const canvas = container.querySelector('canvas');

        expect(canvas).toHaveAttribute('width', '300');
        expect(canvas).toHaveAttribute('height', '240');
        expect(context.setTransform).toHaveBeenCalledWith(1, 0, 0, 1, 0, 0);
        expect(context.setTransform).toHaveBeenCalledWith(1.5, 0, 0, 1.5, 0, 0);
        expect(context.clearRect).toHaveBeenCalledWith(0, 0, 200, 160);
    });

    it('redraws after width and height changes without cumulative scaling', () => {
        const { container, rerender } = render(<TimelineMinimap height={28} />);
        const canvas = container.querySelector('canvas');

        cssWidth = 120;
        act(() => {
            resizeObserverHarness.callback?.(
                [{ contentRect: new DOMRectReadOnly(0, 0, 120, 80) } as ResizeObserverEntry],
                {} as ResizeObserver
            );
        });
        rerender(<TimelineMinimap height={80} />);

        expect(canvas).toHaveAttribute('width', '180');
        expect(canvas).toHaveAttribute('height', '120');
        expect(context.scale).not.toHaveBeenCalled();
        expect(context.setTransform).toHaveBeenLastCalledWith(1.5, 0, 0, 1.5, 0, 0);
    });

    it('redraws for a DPR-only change without a geometry or window resize signal', () => {
        const { container } = render(<TimelineMinimap height={160} />);
        const canvas = container.querySelector('canvas');

        expect(canvas).toHaveAttribute('width', '300');
        expect(canvas).toHaveAttribute('height', '240');

        Object.defineProperty(window, 'devicePixelRatio', { configurable: true, value: 2.25 });
        act(() => {
            densityObserverHarness.query?.onchange?.({} as MediaQueryListEvent);
        });

        expect(canvas).toHaveAttribute('width', '450');
        expect(canvas).toHaveAttribute('height', '360');
        expect(context.setTransform).toHaveBeenLastCalledWith(2.25, 0, 0, 2.25, 0, 0);
    });

    it('uses added height for track density while preserving horizontal clip mapping', () => {
        const { rerender } = render(<TimelineMinimap height={29} />);
        const compactClip = context.roundRect.mock.calls.at(-1);
        if (!compactClip) {
            throw new Error('Expected a compact-height clip draw');
        }

        rerender(<TimelineMinimap height={160} />);
        const expandedClip = context.roundRect.mock.calls.at(-1);
        if (!expandedClip) {
            throw new Error('Expected an expanded-height clip draw');
        }

        expect(expandedClip[0]).toBe(compactClip[0]);
        expect(expandedClip[2]).toBe(compactClip[2]);
        expect(Number(expandedClip[3])).toBeGreaterThan(Number(compactClip[3]));
        for (const value of expandedClip.slice(0, 4)) {
            expect(Number.isFinite(Number(value))).toBe(true);
        }
    });

    it('gives a VCA track no lane, so the clips keep their height', () => {
        const original = stores.tracks;
        const second = {
            id: 'track-2',
            color: '#aabbcc',
            clips: [{ id: 'clip-2', startBeat: 32, endBeat: 48, color: '#ddeeff' }],
        };
        try {
            stores.tracks = { ...original, tracks: [...original.tracks, second] };
            const { rerender } = render(<TimelineMinimap height={160} />);
            const withoutVca = context.roundRect.mock.calls.slice(-2);
            const drawsBefore = context.roundRect.mock.calls.length;

            // The VCA stands above the second track, which keeps the lane right under the first.
            const vca = { id: 'vca-1', kind: 'vca', color: '#778899', clips: [] };
            stores.tracks = { ...original, tracks: [...original.tracks, vca, second] };
            rerender(<TimelineMinimap height={160} />);

            expect(context.roundRect.mock.calls.length).toBeGreaterThan(drawsBefore);
            expect(context.roundRect.mock.calls.slice(-2)).toEqual(withoutVca);
        } finally {
            stores.tracks = original;
        }
    });

    it('draws sparse section labels above clips and keeps the viewport overlay last', () => {
        stores.markers.sections = [
            { id: 'intro', name: 'Intro', startBeat: 0, endBeat: 16, color: '#aa3300' },
            { id: 'verse', name: 'Verse', startBeat: 16, endBeat: 32, color: '#00aa33' },
        ];
        // Over the 256-beat range a 16-beat section is narrow; the strip is wide enough for its name.
        cssWidth = 800;

        render(<TimelineMinimap height={29} />);

        expect(context.fillText.mock.calls.map(([text]) => text)).toEqual(['Intro', 'Verse']);
        const clip = context.roundRect.mock.calls[0];
        if (!clip) {
            throw new Error('Expected the clip to be drawn');
        }
        expect(Number(clip[1])).toBeGreaterThanOrEqual(13);
        expect(context.strokeRect).toHaveBeenCalledTimes(1);
        expect(context.strokeRect.mock.invocationCallOrder[0]).toBeGreaterThan(
            context.fillText.mock.invocationCallOrder.at(-1)!
        );
    });

    describe('the frame round the visible range', () => {
        const { rest, bright, ground } = TIMELINE_OVERVIEW_PAINT.frame;
        const COLORS = { [rest]: '#111111', [bright]: '#eeeeee', [ground]: '#222222' };
        const lines: string[] = [];
        const lastLine = () => lines.at(-1);
        const strip = () => screen.getByTestId('timeline-minimap');

        beforeEach(() => {
            lines.length = 0;
            // jsdom has no pointer capture.
            Element.prototype.setPointerCapture = vi.fn();
            Element.prototype.hasPointerCapture = () => false;
            for (const [token, color] of Object.entries(COLORS)) {
                document.documentElement.style.setProperty(token, color);
            }
            context.strokeRect.mockImplementation(() => {
                lines.push(context.strokeStyle);
            });
        });

        afterEach(() => {
            context.strokeRect.mockReset();
            for (const token of Object.keys(COLORS)) {
                document.documentElement.style.removeProperty(token);
            }
        });

        it.each([18, 64])('paints its ground under the song and its line over it, %spx high', (height) => {
            const paints: string[] = [];
            context.fillRect.mockImplementation(() => paints.push(context.fillStyle));
            context.fill.mockImplementation(() => paints.push('song'));
            context.strokeRect.mockImplementation(() => paints.push(context.strokeStyle));

            try {
                render(<TimelineMinimap height={height} />);

                expect(paints[1]).toBe('#222222');
                expect(paints.indexOf('song')).toBeGreaterThan(1);
                expect(paints.at(-1)).toBe('#111111');
            } finally {
                context.fillRect.mockReset();
                context.fill.mockReset();
            }
        });

        it('rings the focused strip in the focus colour at full strength', () => {
            render(<TimelineMinimap height={29} />);

            expect(screen.getByTestId('timeline-minimap-focus-outline')).toHaveClass('ring-1', 'ring-ring');
        });

        it.each([18, 64])('is bright while the pointer is over the strip, %spx high', (height) => {
            render(<TimelineMinimap height={height} />);
            expect(lastLine()).toBe('#111111');

            fireEvent.pointerEnter(strip());
            expect(lastLine()).toBe('#eeeeee');

            fireEvent.pointerLeave(strip());
            expect(lastLine()).toBe('#111111');
        });

        it('stays bright while dragged off the strip, until the button is released there', () => {
            render(<TimelineMinimap height={18} />);
            fireEvent.pointerEnter(strip());
            fireEvent.pointerDown(strip(), { ...PRIMARY, clientX: 10 });

            fireEvent.pointerLeave(strip());
            expect(lastLine()).toBe('#eeeeee');

            // The capture brings the release home from wherever the pointer is.
            fireEvent.pointerUp(strip(), PRIMARY);
            expect(lastLine()).toBe('#111111');
        });

        it('is bright for a press that arrives without the pointer having entered', () => {
            render(<TimelineMinimap height={18} />);
            fireEvent.pointerDown(strip(), { ...PRIMARY, clientX: 10 });
            expect(lastLine()).toBe('#eeeeee');

            fireEvent.pointerUp(strip(), PRIMARY);
            expect(lastLine()).toBe('#111111');
        });

        it('detaches a live drag when it unmounts, so a later release paints nothing', () => {
            const cancelers = timelineGestureCancelerRef.current.size;
            const { unmount } = render(<TimelineMinimap height={18} />);
            const stripElement = strip();
            fireEvent.pointerDown(stripElement, { ...PRIMARY, clientX: 10 });
            expect(timelineGestureCancelerRef.current.size).toBe(cancelers + 1);
            const removed = vi.spyOn(window, 'removeEventListener');

            unmount();
            const painted = lines.length;
            fireEvent.pointerUp(stripElement, PRIMARY);

            expect(removed.mock.calls.map(([type]) => type)).toEqual(expect.arrayContaining(['keydown', 'blur']));
            expect(timelineGestureCancelerRef.current.size).toBe(cancelers);
            expect(lines).toHaveLength(painted);
        });
    });

    it('draws the viewport highlight over the timeline span, not the minimap width', () => {
        cssWidth = 400;
        stores.view = { ...stores.view, viewportWidth: 240 };

        render(<TimelineMinimap height={28} />);

        // 256-beat scroll range over 400 px is 1.5625 px per beat. The timeline shows 240 px at
        // 12 px/beat = 20 beats, so the highlight is 31.25 px wide, starting at beat 4 (6.25 px).
        // It snaps to whole pixels (6 to 38), and strokeRect insets the 1 px border by half a pixel.
        expect(context.strokeRect).toHaveBeenCalledTimes(1);
        const [x, , width] = context.strokeRect.mock.calls[0] ?? [];
        expect(x).toBeCloseTo(6.5, 6);
        expect(width).toBeCloseTo(31, 6);
    });

    describe('at the compact height', () => {
        it('draws only the ground, the shape of the busy tracks and the frame', () => {
            stores.markers.sections = [{ id: 'intro', name: 'Intro', startBeat: 0, endBeat: 16, color: '#aa3300' }];
            cssWidth = 256;

            render(<TimelineMinimap height={18} />);

            expect(context.roundRect).not.toHaveBeenCalled();
            expect(context.fillText).not.toHaveBeenCalled();
            expect(context.stroke).not.toHaveBeenCalled();
            // One beat per pixel. The one track is busy from beat 8 to 24, 12px of the 18px strip high.
            expect(context.lineTo.mock.calls).toEqual([
                [8, 18],
                [8, 6],
                [24, 6],
                [24, 18],
            ]);
            expect(context.fill).toHaveBeenCalledTimes(1);
            expect(context.strokeRect).toHaveBeenCalledTimes(1);
        });

        it('counts the shape again only when the tracks change, never on a scroll', () => {
            const original = stores.tracks;
            const { rerender } = render(<TimelineMinimap height={18} />);
            const framesBefore = context.strokeRect.mock.calls.length;
            stores.view = { ...stores.view, scrollX: 96 };
            rerender(<TimelineMinimap height={18} />);

            expect(context.strokeRect.mock.calls.length).toBeGreaterThan(framesBefore);
            expect(getBusyTrackSteps).toHaveBeenCalledTimes(1);

            stores.tracks = { ...original, tracks: [...original.tracks] };
            rerender(<TimelineMinimap height={18} />);
            stores.tracks = original;

            expect(getBusyTrackSteps).toHaveBeenCalledTimes(2);
        });
    });

    it('resolves label color from the theme and sets the font before every measurement', () => {
        document.documentElement.style.setProperty('--color-text-primary', '#123456');
        document.documentElement.style.setProperty('--font-sans', '"Token Sans", sans-serif');
        stores.markers.sections = [
            { id: 'intro', name: 'Intro', startBeat: 0, endBeat: 16, color: '#aa3300' },
            { id: 'verse', name: 'Verse', startBeat: 16, endBeat: 32, color: '#00aa33' },
        ];
        cssWidth = 800;

        render(<TimelineMinimap height={29} />);

        expect(labelFillStyles).toEqual(['#123456', '#123456']);
        const labelFont = '500 11px "Token Sans", sans-serif';
        expect(measuredLabelFonts).toEqual([labelFont, labelFont]);
    });

    it('draws the section labels again when a font finishes loading', () => {
        const fonts = Object.assign(new EventTarget(), { status: 'loaded', ready: Promise.resolve() });
        Object.defineProperty(document, 'fonts', { configurable: true, value: fonts });
        stores.markers.sections = [{ id: 'intro', name: 'Intro', startBeat: 0, endBeat: 16, color: '#aa3300' }];
        cssWidth = 800;

        try {
            render(<TimelineMinimap height={29} />);
            expect(context.fillText).toHaveBeenCalledTimes(1);

            act(() => {
                fonts.dispatchEvent(new Event('loadingdone'));
            });

            expect(context.fillText).toHaveBeenCalledTimes(2);
        } finally {
            Reflect.deleteProperty(document, 'fonts');
        }
    });

    it('repaints section labels on a document theme change without resizing', async () => {
        const root = document.documentElement;
        const originalClass = root.className;
        const originalStyle = root.getAttribute('style');
        const themeColor = document.querySelector('meta[name="theme-color"]');
        const originalThemeColor = themeColor?.getAttribute('content');
        const style = document.createElement('style');
        style.textContent =
            ':root.dark { --color-text-primary: #eeeeee; } :root.light { --color-text-primary: #111111; }';
        let unmount = (): void => {};

        try {
            document.head.append(style);
            applyDocumentTheme('dark');
            stores.markers.sections = [{ id: 'intro', name: 'Intro', startBeat: 0, endBeat: 16, color: '#aa3300' }];
            cssWidth = 800;
            const view = render(<TimelineMinimap height={29} />);
            unmount = view.unmount;
            expect(labelFillStyles.at(-1)).toBe('#eeeeee');

            await act(async () => {
                await new Promise<void>((resolve) => {
                    const observer = new MutationObserver(() => {
                        observer.disconnect();
                        resolve();
                    });
                    observer.observe(root, { attributes: true, attributeFilter: ['class'] });
                    applyDocumentTheme('light');
                });
            });

            expect(resolveToken('--color-text-primary', 'missing')).toBe('#111111');
            expect(labelFillStyles.at(-1)).toBe('#111111');

            cssWidth = 801;
            act(() => {
                resizeObserverHarness.callback?.([], {} as ResizeObserver);
            });
            expect(labelFillStyles.at(-1)).toBe('#111111');
        } finally {
            unmount();
            style.remove();
            root.className = originalClass;
            if (originalStyle === null) {
                root.removeAttribute('style');
            } else {
                root.setAttribute('style', originalStyle);
            }
            if (themeColor) {
                if (originalThemeColor === null) {
                    themeColor.removeAttribute('content');
                } else if (originalThemeColor !== undefined) {
                    themeColor.setAttribute('content', originalThemeColor);
                }
            }
            resetResolvedTokenCache();
        }
    });

    it('suppresses labels at dense landmark spacing without dropping boundaries or the viewport', () => {
        stores.markers.sections = Array.from({ length: 24 }, (_, index) => ({
            id: `section-${index}`,
            name: `Section ${index}`,
            startBeat: index * 2,
            endBeat: index * 2 + 2,
            color: '#778899',
        }));

        render(<TimelineMinimap height={29} />);

        expect(context.fillText).not.toHaveBeenCalled();
        // Two boundaries per section; the view frame is the one strokeRect below.
        expect(context.moveTo).toHaveBeenCalledTimes(48);
        expect(context.strokeRect).toHaveBeenCalledTimes(1);
    });

    it('redraws labels from the current section snapshot after an edit', () => {
        stores.markers.sections = [{ id: 'intro', name: 'Intro', startBeat: 0, endBeat: 16, color: '#aa3300' }];
        cssWidth = 800;
        const { rerender } = render(<TimelineMinimap height={29} />);
        expect(context.fillText).toHaveBeenCalledWith('Intro', expect.any(Number), expect.any(Number));

        stores.markers.sections = [{ id: 'intro', name: 'Opening', startBeat: 0, endBeat: 16, color: '#aa3300' }];
        rerender(<TimelineMinimap height={29} />);

        expect(context.fillText).toHaveBeenCalledWith('Opening', expect.any(Number), expect.any(Number));
    });

    it('lifts each distinct colour once across scroll redraws, and again after the tracks change', () => {
        const original = stores.tracks;
        const clips = [
            { id: 'clip-1', startBeat: 0, endBeat: 8, color: '#445566' },
            { id: 'clip-2', startBeat: 8, endBeat: 16, color: '#445566' },
        ];
        stores.tracks = { tracks: [{ id: 'track-1', color: '#112233', clips }], selectedTrackId: null };

        try {
            cssWidth = 800;
            const { rerender } = render(<TimelineMinimap height={29} />);
            const drawnBefore = context.roundRect.mock.calls.length;
            stores.view = { ...stores.view, scrollX: 96 };
            rerender(<TimelineMinimap height={29} />);

            expect(context.roundRect.mock.calls.length).toBeGreaterThan(drawnBefore);
            expect(vi.mocked(liftSignalColor).mock.calls).toEqual([['#445566']]);

            stores.tracks = { ...stores.tracks, tracks: [...stores.tracks.tracks] };
            rerender(<TimelineMinimap height={29} />);

            expect(vi.mocked(liftSignalColor).mock.calls).toEqual([['#445566'], ['#445566']]);
        } finally {
            stores.tracks = original;
        }
    });

    it('survives a zero-to-positive width transition with finite geometry', () => {
        cssWidth = 0;
        const { container } = render(<TimelineMinimap height={64} />);
        const canvas = container.querySelector('canvas');
        expect(canvas).toHaveAttribute('width', '0');

        cssWidth = 90;
        act(() => {
            resizeObserverHarness.callback?.(
                [{ contentRect: new DOMRectReadOnly(0, 0, 90, 64) } as ResizeObserverEntry],
                {} as ResizeObserver
            );
        });

        expect(canvas).toHaveAttribute('width', '135');
        const drawArguments = [...context.fillRect.mock.calls, ...context.strokeRect.mock.calls].flat();
        for (const value of drawArguments) {
            expect(Number.isFinite(Number(value))).toBe(true);
        }
    });
});
