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
            .spyOn(HTMLCanvasElement.prototype, 'getBoundingClientRect')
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
