import { type ReactElement } from 'react';

import { act, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { resetResolvedTokenCache } from '#/utils/UI/resolveToken';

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

function WaveformHost(): ReactElement {
    const canvasRef = { current: null as HTMLCanvasElement | null };
    const containerRef = { current: null as HTMLDivElement | null };
    useWaveformEditorRenderer({
        canvasRef,
        containerRef,
        bufferId: 'no-buffer-loaded',
        zoom: 1,
        bufferVersion: 0,
        warpState: { enabled: false, markers: [], stretchMode: 'repitch', originalTempo: null },
        beatWidth: 40,
        projectBaseTempo: 120,
    });
    return (
        <div ref={containerRef}>
            <canvas ref={canvasRef} />
        </div>
    );
}

describe('useWaveformEditorRenderer fonts', () => {
    afterEach(() => {
        document.documentElement.style.removeProperty('--font-sans');
        resetResolvedTokenCache();
        Reflect.deleteProperty(document, 'fonts');
        vi.restoreAllMocks();
    });

    it('repaints its empty-clip hint in the app sans font once fonts finish loading', () => {
        setSansToken(FIRST_SANS);
        const fonts = stubFonts();
        const ctx = document.createElement('canvas').getContext('2d');
        if (!ctx) {
            throw new Error('expected the 2d canvas stub');
        }
        const proto: { getContext: GetContext2d } = HTMLCanvasElement.prototype;
        vi.spyOn(proto, 'getContext').mockReturnValue(ctx);
        render(<WaveformHost />);
        expect(ctx.font).toContain('First Sans');

        setSansToken(LATER_SANS);
        ctx.font = '';
        act(() => {
            fonts.dispatchEvent(new Event('loadingdone'));
        });

        expect(ctx.font).toContain('Later Sans');
    });
});
