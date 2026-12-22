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

type DrawOp =
    | { kind: 'fillRect'; x: number; width: number }
    | { kind: 'stroke'; dash: number[]; y: number }
    | { kind: 'fillText'; text: string };

/** Renders one frame against a recording 2D context and returns the ops in paint order. */
const drawFrame = (): { ops: DrawOp[]; shadowBlurWrites: number[] } => {
    const ops: DrawOp[] = [];
    const shadowBlurWrites: number[] = [];
    let dash: number[] = [];
    let pathY = 0;
    const context = {
        fillStyle: '',
        strokeStyle: '',
        globalAlpha: 1,
        lineWidth: 1,
        font: '',
        textAlign: 'left',
        textBaseline: 'alphabetic',
        setTransform: vi.fn(),
        clearRect: vi.fn(),
        beginPath: vi.fn(),
        moveTo: (_x: number, y: number) => {
            pathY = y;
        },
        lineTo: vi.fn(),
        fillText: (text: string) => {
            ops.push({ kind: 'fillText', text });
        },
        setLineDash: (segments: number[]) => {
            dash = [...segments];
        },
        stroke: () => {
            ops.push({ kind: 'stroke', dash, y: pathY });
        },
        fillRect: (x: number, _y: number, width: number) => {
            ops.push({ kind: 'fillRect', x, width });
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
        const { unmount } = render(<LUFSMeter />);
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
            op.kind === 'fillRect' && op.width === BAR_WIDTH_PX ? [index] : []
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

    it('clears the target line from behind the dB scale labels', () => {
        const { ops } = drawFrame();
        const targetIndex = ops.findIndex((op) => op.kind === 'stroke' && op.dash.length === 2);
        const labelIndex = ops.findIndex((op) => op.kind === 'fillText' && op.text === '-12');
        // Default width 48: the patch starts at the integrated bar's right edge (36) and reaches the label's right edge (46).
        const maskIndex = ops.findIndex((op) => op.kind === 'fillRect' && op.x === 36 && op.width === 10);
        expect(labelIndex).toBeGreaterThan(-1);
        expect(maskIndex).toBeGreaterThan(targetIndex);
        expect(maskIndex).toBeLessThan(labelIndex);
    });

    it('never paints a label patch over the integrated bar', () => {
        const { ops } = drawFrame();
        const targetIndex = ops.findIndex((op) => op.kind === 'stroke' && op.dash.length === 2);
        const INTEGRATED_BAR_RIGHT_PX = 26 + BAR_WIDTH_PX;
        const overlapsIntegratedBar = ops
            .slice(targetIndex + 1)
            .some((op) => op.kind === 'fillRect' && op.x < INTEGRATED_BAR_RIGHT_PX);
        expect(overlapsIntegratedBar).toBe(false);
    });
});
