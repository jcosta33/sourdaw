import { type ComponentProps } from 'react';

import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { resetResolvedTokenCache } from '#/utils/UI/resolveToken';

import { DEFAULT_PATCH } from '../../../models/FermenterPatch';
import { SignalFlowView } from '../SignalFlowView';

import type { FermenterPatch } from '../../../models/FermenterPatch';

function patch(overrides: Partial<FermenterPatch> = {}): FermenterPatch {
    return { ...DEFAULT_PATCH, ...overrides };
}

type Props = ComponentProps<typeof SignalFlowView>;

function defaultProps(overrides: Partial<Props> = {}): Props {
    return {
        patch: patch(),
        numLayers: 1,
        activeLayer: 0,
        onSelectSection: vi.fn(),
        ...overrides,
    };
}

// Build a recording 2d context that captures fillText calls and drawing style
// state so we can assert node labels, subtitles, contrast alpha, and borders.
type RecordedText = {
    text: string;
    x: number;
    y: number;
    alpha: number;
    fillStyle: string;
};

type RecordedStroke = {
    alpha: number;
    strokeStyle: string;
    lineDash: number[];
    lineWidth: number;
    lastPoint: { x: number; y: number } | null;
};

type RecordingContext = CanvasRenderingContext2D & {
    texts: RecordedText[];
    strokes: RecordedStroke[];
};

function recordingContext(): RecordingContext {
    const texts: RecordedText[] = [];
    const strokes: RecordedStroke[] = [];
    let currentDash: number[] = [];
    let lastPoint: { x: number; y: number } | null = null;
    const grad = { addColorStop: () => {} };
    const ctx = {
        texts,
        strokes,
        canvas: {},
        scale: () => {},
        clearRect: () => {},
        fillRect: () => {},
        strokeRect: () => {},
        fillText(this: RecordingContext, text: string, x: number, y: number) {
            texts.push({
                text,
                x,
                y,
                alpha: this.globalAlpha,
                fillStyle: typeof this.fillStyle === 'string' ? this.fillStyle : '',
            });
        },
        strokeText: () => {},
        beginPath: () => {
            lastPoint = null;
        },
        moveTo: (x: number, y: number) => {
            lastPoint = { x, y };
        },
        lineTo: (x: number, y: number) => {
            lastPoint = { x, y };
        },
        closePath: () => {},
        fill: () => {},
        stroke(this: RecordingContext) {
            strokes.push({
                alpha: this.globalAlpha,
                strokeStyle: typeof this.strokeStyle === 'string' ? this.strokeStyle : '',
                lineDash: [...currentDash],
                lineWidth: this.lineWidth,
                lastPoint,
            });
        },
        arc: () => {},
        translate: () => {},
        rotate: () => {},
        rect: () => {},
        clip: () => {},
        quadraticCurveTo: () => {},
        bezierCurveTo: () => {},
        arcTo: () => {},
        ellipse: () => {},
        roundRect: () => {},
        resetTransform: () => {},
        setLineDash: (segments: number[]) => {
            currentDash = [...segments];
        },
        getLineDash: () => [...currentDash],
        createLinearGradient: () => grad,
        measureText: () => ({ width: 0 }),
        fillStyle: '',
        strokeStyle: '',
        lineWidth: 1,
        lineCap: 'butt',
        lineJoin: 'miter',
        miterLimit: 10,
        font: '',
        textAlign: 'start',
        textBaseline: 'alphabetic',
        direction: 'inherit',
        globalAlpha: 1,
        globalCompositeOperation: 'source-over',
        imageSmoothingEnabled: true,
        lineDashOffset: 0,
        shadowBlur: 0,
        shadowColor: '',
        shadowOffsetX: 0,
        shadowOffsetY: 0,
    } as unknown as RecordingContext;
    return ctx;
}

describe('SignalFlowView', () => {
    let originalGetContext: typeof HTMLCanvasElement.prototype.getContext;

    beforeEach(() => {
        originalGetContext = HTMLCanvasElement.prototype.getContext;
    });

    afterEach(() => {
        cleanup();
        HTMLCanvasElement.prototype.getContext = originalGetContext;
        document.documentElement.style.removeProperty('--color-text-primary');
        document.documentElement.style.removeProperty('--color-text-secondary');
        document.documentElement.style.removeProperty('--color-control-rail-edge');
        document.documentElement.classList.remove('light');
        resetResolvedTokenCache();
    });

    function renderWithRecording(props: Props): {
        texts: string[];
        recordedTexts: RecordedText[];
        recordedStrokes: RecordedStroke[];
        canvas: HTMLCanvasElement;
        container: HTMLElement;
        ctx: RecordingContext;
    } {
        const ctx = recordingContext();
        // @ts-expect-error — jsdom stub covers only the '2d' path; overloaded return type intentionally incomplete (mirrors setupTests.ts)
        HTMLCanvasElement.prototype.getContext = function getContext(this: HTMLCanvasElement, id: string) {
            if (id === '2d') {
                (ctx as { canvas: HTMLCanvasElement }).canvas = this;
                return ctx;
            }
            return null;
        };
        const { container } = render(<SignalFlowView {...props} />);
        const canvas = container.querySelector('canvas')!;
        return {
            texts: ctx.texts.map((t) => t.text),
            recordedTexts: ctx.texts,
            recordedStrokes: ctx.strokes,
            canvas,
            container,
            ctx,
        };
    }

    describe('computed node labels and subtitles', () => {
        it('renders the active layer with its engine subtitle and inactive layers with "—"', () => {
            // 2 layers, active = 1, engine = FM (2)
            const { texts } = renderWithRecording(
                defaultProps({ patch: patch({ oscEngine: 2 }), numLayers: 2, activeLayer: 1 })
            );
            // Layer 1 (inactive) subtitle is "—"; Layer 2 (active) subtitle is "FM"
            expect(texts).toContain('Layer 1');
            expect(texts).toContain('—');
            expect(texts).toContain('FM');
        });

        it('shows "WT" fallback subtitle when oscEngine is out of range', () => {
            // oscEngine 99 → ENGINE_NAMES[99] is undefined → fallback 'WT'
            const { texts } = renderWithRecording(defaultProps({ patch: patch({ oscEngine: 99 }) }));
            expect(texts).toContain('WT');
        });

        it('shows the Warp node as "Off" when warpMode/amount are inactive', () => {
            const { texts } = renderWithRecording(defaultProps({ patch: patch({ warpMode: 0, warpAmount: 0 }) }));
            expect(texts).toContain('Warp');
            expect(texts).toContain('Off');
        });

        it('shows the Warp node with its mode name when active', () => {
            // warpMode 2 → 'Quantize'; amount > 0.001 activates it
            const { texts } = renderWithRecording(defaultProps({ patch: patch({ warpMode: 2, warpAmount: 0.5 }) }));
            expect(texts).toContain('Quantize');
        });

        it('shows the Filter node with the resolved filter model name', () => {
            // filterModel 1 → 'Moog (Warm)'; default falls back to 'SVF'
            const warm = renderWithRecording(defaultProps({ patch: patch({ filterModel: 1 }) }));
            expect(warm.texts).toContain('Moog (Warm)');

            const svf = renderWithRecording(defaultProps({ patch: patch({ filterModel: 0 }) }));
            expect(svf.texts).toContain('SVF (Clean)');
        });

        it('shows Voice FX drive value when active, else Off', () => {
            const off = renderWithRecording(defaultProps({ patch: patch({ voiceDrive: 0 }) }));
            expect(off.texts).toContain('Off');

            const on = renderWithRecording(defaultProps({ patch: patch({ voiceDrive: 0.5 }) }));
            expect(on.texts).toContain('Drive 0.5');
        });

        it('shows Distortion mix percentage when active, else Off', () => {
            const off = renderWithRecording(defaultProps({ patch: patch({ distMix: 0 }) }));
            expect(off.texts).toContain('Off');

            const on = renderWithRecording(defaultProps({ patch: patch({ distMix: 0.25 }) }));
            expect(on.texts).toContain('25%');
        });

        it('shows Compressor ratio when active, else Off', () => {
            const off = renderWithRecording(defaultProps({ patch: patch({ compMix: 0 }) }));
            expect(off.texts).toContain('Off');

            const on = renderWithRecording(defaultProps({ patch: patch({ compMix: 0.5, compRatio: 7 }) }));
            expect(on.texts).toContain('7:1');
        });

        it('renders the Plate vs FDN reverb label depending on reverbType', () => {
            const plate = renderWithRecording(defaultProps({ patch: patch({ reverbType: 0 }) }));
            expect(plate.texts).toContain('Plate Rev');

            const fdn = renderWithRecording(defaultProps({ patch: patch({ reverbType: 1 }) }));
            expect(fdn.texts).toContain('FDN Rev');
        });

        it('shows the reverb mix percentage when active, else Off', () => {
            const off = renderWithRecording(defaultProps({ patch: patch({ reverbMix: 0 }) }));
            expect(off.texts).toContain('Off');

            // default reverbMix 0.2 → 20%
            const on = renderWithRecording(defaultProps());
            expect(on.texts).toContain('20%');
        });

        it('shows EQ as "3-Band" when any band gain is non-trivial, else Flat', () => {
            const flat = renderWithRecording(
                defaultProps({ patch: patch({ eqLowGain: 0, eqMidGain: 0, eqHighGain: 0 }) })
            );
            expect(flat.texts).toContain('Flat');

            const active = renderWithRecording(defaultProps({ patch: patch({ eqHighGain: 3 }) }));
            expect(active.texts).toContain('3-Band');
        });

        it('shows Delay time in ms when active, else Off', () => {
            const off = renderWithRecording(defaultProps({ patch: patch({ delayMix: 0 }) }));
            expect(off.texts).toContain('Off');

            const on = renderWithRecording(defaultProps({ patch: patch({ delayMix: 0.5, delayTime: 420 }) }));
            expect(on.texts).toContain('420ms');
        });

        it('shows Chorus and Phaser mix percentages when active, else Off', () => {
            const off = renderWithRecording(defaultProps({ patch: patch({ chorusMix: 0, phaserMix: 0 }) }));
            // both Off — at least two "Off" subtitles exist; assert presence
            expect(off.texts.filter((t) => t === 'Off').length).toBeGreaterThanOrEqual(2);

            const on = renderWithRecording(defaultProps({ patch: patch({ chorusMix: 0.4, phaserMix: 0.6 }) }));
            expect(on.texts).toContain('40%');
            expect(on.texts).toContain('60%');
        });

        it('shows Width as a rounded percentage and Master as the gain percentage', () => {
            const { texts } = renderWithRecording(
                defaultProps({ patch: patch({ stereoWidth: 1.5, masterGain: 0.8 }) })
            );
            expect(texts).toContain('150%');
            expect(texts).toContain('80%');
        });
    });

    describe('node hit-testing → onSelectSection mapping', () => {
        it('maps the oscillator node click to the "osc" section', () => {
            const onSelectSection = vi.fn();
            const { canvas } = renderWithRecording(defaultProps({ onSelectSection }));
            // Layer 1 node: x=10..100, y=10..38 → click its centre
            fireEvent.click(canvas, { clientX: 55, clientY: 24 });
            expect(onSelectSection).toHaveBeenCalledWith('osc');
        });

        it('maps the Warp node click to the "osc" section (shares the oscillator section)', () => {
            const onSelectSection = vi.fn();
            const { canvas } = renderWithRecording(defaultProps({ onSelectSection }));
            // Warp node x = 10 + 90 + 16 = 116..206, y=10..38
            fireEvent.click(canvas, { clientX: 160, clientY: 24 });
            expect(onSelectSection).toHaveBeenCalledWith('osc');
        });

        it('maps the Filter node click to the "filter" section', () => {
            const onSelectSection = vi.fn();
            const { canvas } = renderWithRecording(defaultProps({ onSelectSection }));
            // Filter x = 116 + 90 + 16 = 222..312, y=10..38
            fireEvent.click(canvas, { clientX: 267, clientY: 24 });
            expect(onSelectSection).toHaveBeenCalledWith('filter');
        });

        it('maps effect nodes (Distortion/Reverb/EQ/Delay/etc.) to the "fx" section', () => {
            const onSelectSection = vi.fn();
            const { canvas } = renderWithRecording(defaultProps({ onSelectSection }));
            // Distortion x = 222 + 90 + 16 = 328..418 (after Voice FX), y=10..38.
            // Voice FX is at 328..418; Distortion at 434..524.
            fireEvent.click(canvas, { clientX: 480, clientY: 24 });
            expect(onSelectSection).toHaveBeenCalledWith('fx');
        });

        it('does not call onSelectSection when clicking empty space', () => {
            const onSelectSection = vi.fn();
            const { canvas } = renderWithRecording(defaultProps({ onSelectSection }));
            // Click far outside any node
            fireEvent.click(canvas, { clientX: 5, clientY: 5 });
            expect(onSelectSection).not.toHaveBeenCalled();
        });

        it('maps Master and Delay node clicks in the compact 2-row/branch layout to "fx"', () => {
            const onSelectSection = vi.fn();
            const { canvas } = renderWithRecording(defaultProps({ onSelectSection }));
            // Master: row 2 col 4 → x=434..524, y=68..102
            fireEvent.click(canvas, { clientX: 479, clientY: 85 });
            expect(onSelectSection).toHaveBeenLastCalledWith('fx');
            // Delay: row 3 col 0 → x=10..100, y=120..148
            fireEvent.click(canvas, { clientX: 55, clientY: 134 });
            expect(onSelectSection).toHaveBeenLastCalledWith('fx');
            expect(onSelectSection).toHaveBeenCalledTimes(2);
        });
    });

    describe('legibility, compact layout, theming, and overflow discoverability', () => {
        it('draws all node text at full opacity and distinguishes inactive nodes with dashed borders and secondary text token', () => {
            document.documentElement.style.setProperty('--color-text-primary', 'rgb(240, 238, 234)');
            document.documentElement.style.setProperty('--color-text-secondary', 'rgb(160, 155, 150)');
            resetResolvedTokenCache();

            const { recordedTexts, recordedStrokes } = renderWithRecording(
                defaultProps({
                    patch: patch({
                        warpMode: 0,
                        warpAmount: 0,
                        voiceDrive: 0,
                        distMix: 0,
                        compMix: 0,
                        reverbMix: 0,
                        eqLowGain: 0,
                        eqMidGain: 0,
                        eqHighGain: 0,
                        delayMix: 0,
                        chorusMix: 0,
                        phaserMix: 0,
                        stereoWidth: 1,
                    }),
                })
            );

            expect(recordedTexts.length).toBeGreaterThan(0);
            expect(recordedTexts.every((entry) => entry.alpha === 1)).toBe(true);

            const masterLabel = recordedTexts.find((entry) => entry.text === 'Master');
            const warpLabel = recordedTexts.find((entry) => entry.text === 'Warp');
            expect(masterLabel?.fillStyle).toBe('rgb(240, 238, 234)');
            expect(warpLabel?.fillStyle).toBe('rgb(160, 155, 150)');

            expect(recordedStrokes.some((s) => s.lineDash.length > 0)).toBe(true);
            expect(recordedStrokes.some((s) => s.lineDash.length === 0)).toBe(true);
        });

        it('uses --color-text-secondary for active borders and edges and keeps active Warp entry edge on top', () => {
            document.documentElement.style.setProperty('--color-text-secondary', 'rgb(160, 155, 150)');
            document.documentElement.style.setProperty('--color-control-rail-edge', 'rgb(95, 90, 85)');
            resetResolvedTokenCache();

            const { recordedStrokes } = renderWithRecording(defaultProps({ numLayers: 2, activeLayer: 0 }));

            const activeSolidStrokes = recordedStrokes.filter(
                (s) => s.lineDash.length === 0 && s.strokeStyle === 'rgb(160, 155, 150)'
            );
            const inactiveDashedStrokes = recordedStrokes.filter(
                (s) => s.lineDash.length > 0 && s.strokeStyle === 'rgb(95, 90, 85)'
            );
            expect(activeSolidStrokes.length).toBeGreaterThan(0);
            expect(inactiveDashedStrokes.length).toBeGreaterThan(0);

            // Warp entry tip is exact (colX(1), PAD_Y + NODE_H / 2) = (116, 27)
            const warpEntryStrokes = recordedStrokes.filter((s) => s.lastPoint?.x === 116 && s.lastPoint?.y === 27);
            expect(warpEntryStrokes.length).toBe(2);
            const lastWarpEntry = warpEntryStrokes[warpEntryStrokes.length - 1];
            expect(lastWarpEntry?.lineDash).toEqual([]);
            expect(lastWarpEntry?.strokeStyle).toBe('rgb(160, 155, 150)');
        });

        it('fits the full chain inside 540px width and grows height so Layer 4 stays inside canvas bounds', () => {
            const single = renderWithRecording(defaultProps({ numLayers: 1 }));
            expect(single.canvas.style.width).toBe('540px');
            expect(single.canvas.style.height).toBe('158px');

            const four = renderWithRecording(defaultProps({ numLayers: 4 }));
            expect(four.canvas.style.width).toBe('540px');
            expect(four.canvas.style.height).toBe('278px');

            const layer4 = four.recordedTexts.find((entry) => entry.text === 'Layer 4');
            expect(layer4).toBeDefined();
            expect(layer4!.y).toBeLessThan(278);
        });

        it('redraws with updated tokens when the root theme class changes', async () => {
            document.documentElement.style.setProperty('--color-text-primary', 'rgb(230, 230, 230)');
            resetResolvedTokenCache();

            const { ctx } = renderWithRecording(defaultProps());
            const initialMaster = ctx.texts.find((entry) => entry.text === 'Master');
            expect(initialMaster?.fillStyle).toBe('rgb(230, 230, 230)');

            ctx.texts.length = 0;
            await act(async () => {
                document.documentElement.style.setProperty('--color-text-primary', 'rgb(20, 20, 24)');
                document.documentElement.classList.add('light');
                await Promise.resolve();
            });

            await vi.waitFor(() => {
                const updatedMaster = ctx.texts.find((entry) => entry.text === 'Master');
                expect(updatedMaster?.fillStyle).toBe('rgb(20, 20, 24)');
            });
        });

        it('exposes accessible img semantics on the canvas and shows scroll buttons only when overflowing', () => {
            const { canvas, container } = renderWithRecording(defaultProps());
            expect(canvas.getAttribute('role')).toBe('img');
            expect(canvas.getAttribute('aria-label')).toBeTruthy();

            expect(container.querySelector('button[aria-label="Scroll signal flow left"]')).toBeNull();
            expect(container.querySelector('button[aria-label="Scroll signal flow right"]')).toBeNull();

            const scroller = canvas.parentElement!;
            const scrollBy = vi.fn();
            Object.defineProperty(scroller, 'scrollWidth', { configurable: true, value: 540 });
            Object.defineProperty(scroller, 'clientWidth', { configurable: true, value: 300 });
            Object.defineProperty(scroller, 'scrollLeft', { configurable: true, value: 0, writable: true });
            scroller.scrollBy = scrollBy;

            fireEvent.scroll(scroller);

            const leftBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Scroll signal flow left"]');
            const rightBtn = container.querySelector<HTMLButtonElement>(
                'button[aria-label="Scroll signal flow right"]'
            );
            expect(leftBtn).not.toBeNull();
            expect(rightBtn).not.toBeNull();
            expect(leftBtn?.disabled).toBe(true);
            expect(rightBtn?.disabled).toBe(false);

            fireEvent.click(rightBtn!);
            expect(scrollBy).toHaveBeenCalledWith({ left: 220, behavior: 'smooth' });

            Object.defineProperty(scroller, 'scrollLeft', { configurable: true, value: 220, writable: true });
            fireEvent.scroll(scroller);
            expect(leftBtn?.disabled).toBe(false);

            fireEvent.click(leftBtn!);
            expect(scrollBy).toHaveBeenLastCalledWith({ left: -220, behavior: 'smooth' });
        });
    });
});
