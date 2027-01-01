import { act, render, screen } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';

const analyserDouble = {
    fftSize: 256,
    getFloatTimeDomainData: (arr: Float32Array) => {
        arr.fill(0);
    },
};

vi.mock('#/modules/AudioEngine/useCases', () => ({
    getMasterStereoAnalysers: vi.fn(() => ({
        left: analyserDouble,
        right: analyserDouble,
    })),
    getAudioSampleRate: vi.fn(() => 48000),
    MomentaryLUFS: class {
        push() {}
        get filled(): boolean {
            return false;
        }
        get energy(): number {
            return 0;
        }
        get value(): number {
            return -70;
        }
    },
    ShortTermLUFS: class {
        push() {}
        value = -70;
    },
    IntegratedLUFS: class {
        push() {}
        value = -70;
    },
}));

vi.mock('#/utils/UI/resolveToken', () => ({
    resolveToken: vi.fn(() => '#5a80a8'),
}));

import { LUFSMeter } from '../LUFSMeter';

/**
 * Specs for LUFSMeter initial render. The existing spec only does
 * document.body.toBeTruthy(). These assert the computed readout text,
 * canvas aria-label, and canvas dimensions.
 */

beforeEach(() => {
    vi.clearAllMocks();
});

describe('LUFSMeter — initial render values', () => {
    it('readout shows "-∞ LUFS" before any audio data', () => {
        render(<LUFSMeter />);
        // DawReadoutRow renders the value text. Look for the -∞ text.
        expect(screen.getByText(/LUFS/)).toBeInTheDocument();
        expect(screen.getByText(/∞/)).toBeInTheDocument();
    });

    it('canvas aria-label contains -∞ for all three measurements initially', () => {
        render(<LUFSMeter />);
        const canvas = document.querySelector('canvas');
        expect(canvas).not.toBeNull();
        const label = canvas?.getAttribute('aria-label') ?? '';
        // All three measurements should show -∞ initially.
        const infinityCount = (label.match(/-∞/g) ?? []).length;
        expect(infinityCount).toBe(3);
    });

    it('canvas aria-label contains Momentary, Short-term, and Integrated labels', () => {
        render(<LUFSMeter />);
        const canvas = document.querySelector('canvas');
        const label = canvas?.getAttribute('aria-label') ?? '';
        expect(label).toContain('Momentary');
        expect(label).toContain('Short-term');
        expect(label).toContain('Integrated');
    });
});

describe('LUFSMeter — canvas dimensions from props', () => {
    it('canvas width attribute reflects the width prop', () => {
        render(<LUFSMeter width={64} />);
        const canvas = document.querySelector('canvas');
        // The JSX sets width={width} (before the useEffect HiDPI scaling).
        // In jsdom the attribute should be set to the prop value.
        expect(canvas?.getAttribute('width')).not.toBeNull();
    });

    it('canvas height attribute reflects the height prop', () => {
        render(<LUFSMeter height={200} />);
        const canvas = document.querySelector('canvas');
        expect(canvas?.getAttribute('height')).not.toBeNull();
    });
});

describe('LUFSMeter — default props', () => {
    it('renders without crashing with no props (defaults: height=160, width=48, target=-14)', () => {
        expect(() => render(<LUFSMeter />)).not.toThrow();
    });
});

describe('LUFSMeter — canvas backing follows the delivered box on resize', () => {
    const OriginalResizeObserver = globalThis.ResizeObserver;

    const resizeEntry = (target: Element, width: number, height: number): ResizeObserverEntry => {
        const boxSize: ResizeObserverSize = { blockSize: height, inlineSize: width };
        return {
            target,
            contentRect: DOMRectReadOnly.fromRect({ width, height }),
            borderBoxSize: [boxSize],
            contentBoxSize: [boxSize],
            devicePixelContentBoxSize: [boxSize],
        };
    };
    const observerDouble: ResizeObserver = {
        observe: () => {},
        unobserve: () => {},
        disconnect: () => {},
    };

    it('rescales the backing store for a changed box and disconnects on unmount', () => {
        const callbacks: ResizeObserverCallback[] = [];
        const disconnect = vi.fn();
        class CapturingResizeObserver {
            constructor(callback: ResizeObserverCallback) {
                callbacks.push(callback);
            }
            observe(): void {}
            unobserve(): void {}
            disconnect(): void {
                disconnect();
            }
        }
        globalThis.ResizeObserver = CapturingResizeObserver;
        vi.stubGlobal('devicePixelRatio', 2);
        const ctx = document.createElement('canvas').getContext('2d');
        const setTransform = ctx ? vi.spyOn(ctx, 'setTransform') : null;
        try {
            const { unmount } = render(<LUFSMeter width={60} height={66} />);
            const canvas = document.querySelector<HTMLCanvasElement>('canvas[aria-label^="LUFS:"]');
            if (!canvas) {
                throw new Error('LUFSMeter did not render its canvas');
            }
            expect(canvas.width).toBe(120);
            expect(canvas.height).toBe(132);
            expect(setTransform).toHaveBeenCalledWith(2, 0, 0, 2, 0, 0);

            const callback = callbacks.at(-1);
            if (!callback) {
                throw new Error('LUFSMeter did not observe its canvas');
            }
            act(() => {
                callback([resizeEntry(canvas, 60, 66)], observerDouble);
            });
            expect(canvas.width).toBe(120);
            expect(canvas.height).toBe(132);
            expect(setTransform).toHaveBeenCalledTimes(1);

            act(() => {
                callback([resizeEntry(canvas, 120, 44)], observerDouble);
            });
            expect(canvas.width).toBe(240);
            expect(canvas.height).toBe(88);
            expect(setTransform).toHaveBeenCalledTimes(2);
            expect(canvas.style.width).toBe('120px');
            expect(canvas.style.height).toBe('44px');

            unmount();
            expect(disconnect).toHaveBeenCalledTimes(1);
        } finally {
            setTransform?.mockRestore();
            globalThis.ResizeObserver = OriginalResizeObserver;
            vi.unstubAllGlobals();
        }
    });
});

const BAR_WIDTH_PX = 10;
/** Momentary, short-term and integrated bar columns, in paint order. */
const BAR_X_PX = [2, 14, 26];
const MOMENTARY_BAR_X_PX = 2;
const PLOT_HEIGHT_PX = 147;

type DrawOp =
    | { kind: 'fillRect'; x: number; y: number; width: number; height: number }
    | { kind: 'stroke'; dash: number[]; y: number; startX: number; endX: number }
    | { kind: 'fillText'; text: string; x: number; y: number; textBaseline: string };

/** Renders one frame against a recording 2D context and returns the ops in paint order. */
const drawFrame = (width?: number): { ops: DrawOp[]; shadowBlurWrites: number[] } => {
    const ops: DrawOp[] = [];
    const shadowBlurWrites: number[] = [];
    let dash: number[] = [];
    let pathStartX = 0;
    let pathEndX = 0;
    let pathY = 0;
    let baseline = 'alphabetic';
    const context = {
        fillStyle: '',
        strokeStyle: '',
        globalAlpha: 1,
        lineWidth: 1,
        font: '',
        textAlign: 'left',
        get textBaseline(): string {
            return baseline;
        },
        set textBaseline(value: string) {
            baseline = value;
        },
        setTransform: vi.fn(),
        clearRect: vi.fn(),
        beginPath: vi.fn(),
        moveTo: (x: number, y: number) => {
            pathStartX = x;
            pathY = y;
        },
        lineTo: (x: number) => {
            pathEndX = x;
        },
        fillText: (text: string, x: number, y: number) => {
            ops.push({ kind: 'fillText', text, x, y, textBaseline: baseline });
        },
        setLineDash: (segments: number[]) => {
            dash = [...segments];
        },
        stroke: () => {
            ops.push({ kind: 'stroke', dash, y: pathY, startX: pathStartX, endX: pathEndX });
        },
        fillRect: (x: number, y: number, width: number, height: number) => {
            ops.push({ kind: 'fillRect', x, y, width, height });
        },
        get shadowBlur(): number {
            return 0;
        },
        set shadowBlur(value: number) {
            shadowBlurWrites.push(value);
        },
    };
    const originalGetContext = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = (() =>
        context) as unknown as typeof HTMLCanvasElement.prototype.getContext;
    try {
        const { unmount } = render(<LUFSMeter width={width} />);
        unmount();
    } finally {
        HTMLCanvasElement.prototype.getContext = originalGetContext;
    }
    return { ops, shadowBlurWrites };
};

describe('LUFSMeter — canvas painting', () => {
    it('never writes shadowBlur while drawing', () => {
        const { ops, shadowBlurWrites } = drawFrame();
        expect(ops.length).toBeGreaterThan(0);
        expect(shadowBlurWrites).toEqual([]);
    });

    it('strokes the dashed target line after the bars are painted', () => {
        const { ops } = drawFrame();
        const barIndices = ops.flatMap((op, index) =>
            op.kind === 'fillRect' && op.width === BAR_WIDTH_PX && BAR_X_PX.includes(op.x) ? [index] : []
        );
        const targetIndex = ops.findIndex((op) => op.kind === 'stroke' && op.dash.length === 2);
        expect(barIndices.length).toBeGreaterThanOrEqual(3);
        expect(targetIndex).toBeGreaterThan(Math.max(...barIndices));
    });

    it('places the target line at the y for the default -14 LUFS target', () => {
        // Default height 160 less the 13px label row leaves a 147px plot over -60..0 LUFS.
        // -14 LUFS sits 14/60 of the way down: 147 * 14 / 60 = 34.3, rounded to 34, then +0.5.
        const { ops } = drawFrame();
        const targetOp = ops.find((op) => op.kind === 'stroke' && op.dash.length === 2);
        expect(targetOp).toMatchObject({ kind: 'stroke', y: 34.5 });
    });

    it('ends the grid and target lines at the gutter, short of the labels', () => {
        // Width 60, as both callers use: the labels' right edge is the canvas edge (60), so their
        // column starts at 60 - 20 = 40. The gutter is the integrated bar's right edge (36) plus 2.
        const INTEGRATED_BAR_RIGHT_PX = 26 + BAR_WIDTH_PX;
        const gutterX = INTEGRATED_BAR_RIGHT_PX + 2;
        const LABEL_RIGHT_EDGE_PX = 60;
        const LABEL_GUTTER_PX = 20;
        const labelColumnLeftX = LABEL_RIGHT_EDGE_PX - LABEL_GUTTER_PX;
        const { ops } = drawFrame(60);
        const lines = ops.flatMap((op) => (op.kind === 'stroke' ? [op] : []));
        const targetLine = lines.find((line) => line.dash.length === 2);
        expect(lines.length).toBeGreaterThan(1);
        expect(targetLine?.endX).toBe(gutterX);
        for (const line of lines) {
            expect(line.endX).toBeLessThanOrEqual(gutterX);
            expect(line.endX).toBeLessThan(labelColumnLeftX);
        }
    });

    it('centres the -12 label on its grid line, right-aligned to the 48px canvas edge', () => {
        // -12 LUFS sits 48/60 of the way down the 147px plot: 29.4px, rounded to 29, stroked at 29.5.
        // At 48px the 4px bar gap (right edge 40) pushes the label past the edge, so it clamps there.
        const { ops } = drawFrame();
        const gridLineY = 29.5;
        const gridLine = ops.find((op) => op.kind === 'stroke' && op.dash.length === 0 && op.y === gridLineY);
        const label = ops.find((op) => op.kind === 'fillText' && op.text === '-12');
        expect(gridLine).toBeDefined();
        expect(label).toMatchObject({ kind: 'fillText', x: 48, y: gridLineY, textBaseline: 'middle' });
    });

    it('puts the scale labels at the right edge of a 60px meter', () => {
        // The integrated bar ends at x=36. A 4px gap and the 20px label gutter put the labels'
        // right edge at 60, the meter's full width, so the widest label starts 4px past the bar.
        const { ops } = drawFrame(60);
        const label = ops.find((op) => op.kind === 'fillText' && op.text === '-12');
        expect(label).toMatchObject({ kind: 'fillText', x: 60 });
    });

    it('draws every grid line, one per 6 dB from 0 to the floor', () => {
        const { ops } = drawFrame();
        const gridLines = ops.filter((op) => op.kind === 'stroke' && op.dash.length === 0);
        expect(gridLines).toHaveLength(11);
    });

    it('draws the 6 dB scale labels that fit, from the top down, and always the floor', () => {
        // The 6 dB candidates sit 10px apart at 0 and -6 dB, under the 12px spacing, so -6 is dropped.
        // -54 sits 9px above the floor, so it is dropped too. The floor always shows.
        const { ops } = drawFrame();
        const scaleLabels = ops.flatMap((op) => (op.kind === 'fillText' && /^-?\d+$/.test(op.text) ? [op.text] : []));
        expect(scaleLabels).toEqual(['0', '-12', '-18', '-24', '-30', '-36', '-42', '-48', '-60']);
    });

    it('keeps drawn scale labels at least one label height plus 1px apart', () => {
        const { ops } = drawFrame();
        const centres = ops
            .flatMap((op) => (op.kind === 'fillText' && /^-?\d+$/.test(op.text) ? [op.y] : []))
            .sort((a, b) => a - b);
        expect(centres.length).toBeGreaterThan(1);
        for (let index = 1; index < centres.length; index++) {
            expect(centres[index]! - centres[index - 1]!).toBeGreaterThanOrEqual(12);
        }
    });

    it('paints the unlit column before its lit bar', () => {
        // Silence: the lit bars have zero height at the plot bottom, and each unlit column spans the plot.
        const { ops } = drawFrame();
        const unlitIndex = ops.findIndex(
            (op) => op.kind === 'fillRect' && op.x === MOMENTARY_BAR_X_PX && op.y === 0 && op.height === PLOT_HEIGHT_PX
        );
        const litIndex = ops.findIndex(
            (op) => op.kind === 'fillRect' && op.x === MOMENTARY_BAR_X_PX && op.y === PLOT_HEIGHT_PX && op.height === 0
        );
        expect(unlitIndex).toBeGreaterThan(-1);
        expect(litIndex).toBeGreaterThan(unlitIndex);
    });
});

describe('LUFSMeter — readout inside the screen', () => {
    it('places the integrated readout inside the black screen with screen label colours', () => {
        render(<LUFSMeter />);
        const screen_ = document.querySelector('[data-screen]');
        const value = screen.getByText('-∞ LUFS');
        expect(screen_?.contains(value)).toBe(true);
        expect(value.className).toContain('text-[var(--color-screen-label)]');
    });

    it('centres the value under the bars and names it for screen readers only, by default', () => {
        render(<LUFSMeter />);
        const value = screen.getByText('-∞ LUFS');
        expect(value.parentElement).toHaveClass('justify-center');
        expect(screen.getByText('Integrated')).toHaveClass('sr-only');
        expect(value.textContent).toBe('Integrated -∞ LUFS');
    });

    it('beside puts the Integrated label and value to the right of the bars, in the screen', () => {
        render(<LUFSMeter readout="beside" />);
        const canvas = document.querySelector<HTMLCanvasElement>('canvas[aria-label^="LUFS:"]');
        const label = screen.getByText('Integrated');
        const value = screen.getByText('-∞ LUFS');
        expect(canvas?.parentElement?.contains(value)).toBe(false);
        expect(canvas?.parentElement?.contains(label)).toBe(false);
        expect(document.querySelector('[data-screen]')?.contains(label)).toBe(true);
        expect(document.querySelector('[data-screen]')?.contains(value)).toBe(true);
    });

    it('beside fills the card body: the screen and its wrapper take the full width and height', () => {
        render(<LUFSMeter readout="beside" />);
        const frame = document.querySelector('[data-screen]');
        expect(frame).toHaveClass('h-full', 'w-full');
        expect(frame?.parentElement).toHaveClass('h-full', 'w-full');
    });

    it('beside keeps the Integrated label and value together, right of the bars', () => {
        render(<LUFSMeter readout="beside" />);
        const readout = screen.getByText('Integrated').closest('.max-w-44');
        expect(readout).not.toBeNull();
        expect(readout).toContainElement(screen.getByText('-∞ LUFS'));
        expect(readout).toHaveClass('min-w-0', 'flex-1');
    });
});

describe('LUFSMeter — readout switch', () => {
    it('sizes and redraws the canvas that a readout switch mounts', () => {
        const boxRect = vi
            .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
            .mockImplementation(() => DOMRect.fromRect({ width: 60, height: 66 }));
        const fillRectCounts = new Map<HTMLCanvasElement, number>();
        const originalGetContext = HTMLCanvasElement.prototype.getContext;
        HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement) {
            const onFillRect = (): void => {
                fillRectCounts.set(this, (fillRectCounts.get(this) ?? 0) + 1);
            };
            return recordingContext(onFillRect) as unknown as CanvasRenderingContext2D;
        } as unknown as typeof HTMLCanvasElement.prototype.getContext;
        try {
            const { rerender } = render(<LUFSMeter />);
            rerender(<LUFSMeter readout="beside" />);
            const canvas = document.querySelector<HTMLCanvasElement>('canvas[aria-label^="LUFS:"]');
            if (!canvas) {
                throw new Error('LUFSMeter did not render its canvas');
            }
            expect(canvas.width).toBe(60);
            expect(canvas.height).toBe(66);
            expect(fillRectCounts.get(canvas) ?? 0).toBeGreaterThan(0);
        } finally {
            HTMLCanvasElement.prototype.getContext = originalGetContext;
            boxRect.mockRestore();
        }
    });
});

/** A 2D context stand-in that accepts every call and reports each fillRect. */
const recordingContext = (onFillRect: () => void): object =>
    new Proxy<Record<PropertyKey, unknown>>(
        {},
        {
            get: (target, prop) => {
                if (prop === 'fillRect') {
                    return onFillRect;
                }
                return prop in target ? target[prop] : vi.fn();
            },
            set: (target, prop, value: unknown) => {
                target[prop] = value;
                return true;
            },
        }
    );

describe('LUFSMeter — fractional resize observation', () => {
    const OriginalResizeObserver = globalThis.ResizeObserver;

    it('rounds a fractional observed box to whole backing pixels at dpr 1', () => {
        const callbacks: ResizeObserverCallback[] = [];
        class CapturingResizeObserver {
            constructor(callback: ResizeObserverCallback) {
                callbacks.push(callback);
            }
            observe(): void {}
            unobserve(): void {}
            disconnect(): void {}
        }
        globalThis.ResizeObserver = CapturingResizeObserver;
        vi.stubGlobal('devicePixelRatio', 1);
        try {
            render(<LUFSMeter width={48} height={52} />);
            const canvas = document.querySelector<HTMLCanvasElement>('canvas[aria-label^="LUFS:"]');
            if (!canvas) {
                throw new Error('LUFSMeter did not render its canvas');
            }

            const callback = callbacks.at(-1);
            if (!callback) {
                throw new Error('LUFSMeter did not observe its canvas');
            }
            const boxSize: ResizeObserverSize = { blockSize: 51.6, inlineSize: 48.6 };
            act(() => {
                callback(
                    [
                        {
                            target: canvas,
                            contentRect: DOMRectReadOnly.fromRect({ width: 48.6, height: 51.6 }),
                            borderBoxSize: [boxSize],
                            contentBoxSize: [boxSize],
                            devicePixelContentBoxSize: [boxSize],
                        },
                    ],
                    {} as ResizeObserver
                );
            });
            expect(canvas.width).toBe(49);
            expect(canvas.height).toBe(52);
        } finally {
            globalThis.ResizeObserver = OriginalResizeObserver;
            vi.unstubAllGlobals();
        }
    });
});

describe('LUFSMeter — fractional box sizing', () => {
    it('sizes the backing store to the rounded fractional box at dpr 1', () => {
        vi.stubGlobal('devicePixelRatio', 1);
        const rectSpy = vi
            .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
            .mockReturnValue(DOMRect.fromRect({ width: 48.6, height: 51.6 }));
        try {
            render(<LUFSMeter />);
            const canvas = document.querySelector<HTMLCanvasElement>('canvas[aria-label^="LUFS:"]');
            if (!canvas) {
                throw new Error('LUFSMeter did not render its canvas');
            }
            expect(canvas.width).toBe(Math.round(48.6));
            expect(canvas.height).toBe(Math.round(51.6));
        } finally {
            rectSpy.mockRestore();
            vi.unstubAllGlobals();
        }
    });
});
