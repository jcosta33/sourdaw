import { type ReactElement, useRef } from 'react';

import { act, render, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { resetResolvedTokenCache } from '#/utils/UI/resolveToken';

import { buildWaveformTimeline } from '../../../../helpers/waveformTimeline';
import { useWaveformEditorRenderer } from '../useWaveformEditorRenderer';

const FIRST_SANS = "'First Sans', sans-serif";
const LATER_SANS = "'Later Sans', sans-serif";

type GetContext2d = (contextId: '2d', options?: CanvasRenderingContext2DSettings) => CanvasRenderingContext2D | null;

const setSansToken = (value: string): void => {
    document.documentElement.style.setProperty('--font-sans', value);
    resetResolvedTokenCache();
};

const stubFonts = (): EventTarget => {
    const fonts = Object.assign(new EventTarget(), { status: 'loaded', ready: Promise.resolve() });
    Object.defineProperty(document, 'fonts', { configurable: true, value: fonts });
    return fonts;
};

const originalClientWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientWidth');
const originalClientHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientHeight');

const restoreSize = (property: 'clientWidth' | 'clientHeight', descriptor: PropertyDescriptor | undefined): void => {
    if (descriptor) {
        Object.defineProperty(HTMLElement.prototype, property, descriptor);
        return;
    }
    Reflect.deleteProperty(HTMLElement.prototype, property);
};

const warpState = {
    enabled: true,
    markers: [{ id: 'm1', originalBeat: 2, warpedBeat: 2 }],
    stretchMode: 'repitch' as const,
    originalTempo: null,
};

const timeline = buildWaveformTimeline({
    clip: null,
    warpState,
    sourceDurationSeconds: null,
    clock: { tempo: 120, changes: [] },
});

function WaveformHost(): ReactElement {
    const canvasRef = useRef<HTMLCanvasElement>(null);
    const scrollerRef = useRef<HTMLDivElement>(null);
    const leftBeatRef = useRef(0);
    const layerRef = useRef<HTMLDivElement>(null);
    useWaveformEditorRenderer({
        clipId: 'clip-1',
        canvasRef,
        scrollerRef,
        leftBeatRef,
        layerRef,
        scene: {
            timeline,
            clip: null,
            audio: null,
            envelope: undefined,
            warpState,
            color: '#5a9673',
            formatPosition: () => '1.3.1',
        },
        beatWidth: 40,
        shiftBeats: 0,
    });
    return (
        <div ref={scrollerRef}>
            <canvas ref={canvasRef} />
        </div>
    );
}

describe('useWaveformEditorRenderer fonts', () => {
    afterEach(() => {
        document.documentElement.style.removeProperty('--font-sans');
        document.documentElement.style.removeProperty('--color-piano-roll-row-shaded');
        document.documentElement.classList.remove('light');
        resetResolvedTokenCache();
        Reflect.deleteProperty(document, 'fonts');
        restoreSize('clientWidth', originalClientWidth);
        restoreSize('clientHeight', originalClientHeight);
        vi.restoreAllMocks();
    });

    it('repaints its marker labels in the app sans font once fonts finish loading', () => {
        setSansToken(FIRST_SANS);
        const fonts = stubFonts();
        Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, get: () => 400 });
        Object.defineProperty(HTMLElement.prototype, 'clientHeight', { configurable: true, get: () => 200 });
        const ctx = document.createElement('canvas').getContext('2d');
        if (!ctx) {
            throw new Error('expected the 2d canvas stub');
        }
        const proto: { getContext: GetContext2d } = HTMLCanvasElement.prototype;
        vi.spyOn(proto, 'getContext').mockReturnValue(ctx);
        // The ruler sets a font after the markers, so the one in force for the label is taken as it is filled.
        const labelFonts: string[] = [];
        vi.spyOn(ctx, 'fillText').mockImplementation((text) => {
            if (text === '1.3.1') {
                labelFonts.push(ctx.font);
            }
        });
        render(<WaveformHost />);
        expect(labelFonts.at(-1)).toContain('First Sans');

        setSansToken(LATER_SANS);
        labelFonts.length = 0;
        act(() => {
            fonts.dispatchEvent(new Event('loadingdone'));
        });

        expect(labelFonts.at(-1)).toContain('Later Sans');
    });

    it('repaints when the document theme changes', async () => {
        Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, get: () => 400 });
        Object.defineProperty(HTMLElement.prototype, 'clientHeight', { configurable: true, get: () => 200 });
        const ctx = document.createElement('canvas').getContext('2d');
        if (!ctx) {
            throw new Error('expected the 2d canvas stub');
        }
        const proto: { getContext: GetContext2d } = HTMLCanvasElement.prototype;
        vi.spyOn(proto, 'getContext').mockReturnValue(ctx);
        // With no clip, one rectangle over the whole canvas carries the shaded row colour.
        const grounds: CanvasRenderingContext2D['fillStyle'][] = [];
        vi.spyOn(ctx, 'fillRect').mockImplementation((x, y, width, height) => {
            if (x === 0 && y === 0 && width === 400 && height === 200) {
                grounds.push(ctx.fillStyle);
            }
        });
        document.documentElement.style.setProperty('--color-piano-roll-row-shaded', '#060505');
        render(<WaveformHost />);
        expect(grounds.at(-1)).toBe('#060505');

        // The stylesheet is not loaded here, so the theme's colour is set along with its class.
        document.documentElement.style.setProperty('--color-piano-roll-row-shaded', '#bbb5ac');
        document.documentElement.classList.add('light');

        await waitFor(() => expect(grounds.at(-1)).toBe('#bbb5ac'));
    });
});
