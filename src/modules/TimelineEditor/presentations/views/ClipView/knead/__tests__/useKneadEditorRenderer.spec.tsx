import { type ReactElement } from 'react';

import { act, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { defaultTransportState } from '#/modules/Transport/stores';
import { resetResolvedTokenCache } from '#/utils/UI/resolveToken';

import { type KneadEditorRenderState, useKneadEditorRenderer } from '../useKneadEditorRenderer';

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

const renderState: KneadEditorRenderState = {
    kneadState: undefined,
    zoom: 1,
    transportState: defaultTransportState,
    contour: undefined,
    hoveredBlobId: null,
    tempoChanges: [],
    clipStartBeat: 0,
    windowStartSeconds: 0,
    windowDurationSeconds: 2,
};

function KneadHost(): ReactElement {
    const canvasRef = { current: null as HTMLCanvasElement | null };
    useKneadEditorRenderer({
        canvasRef,
        hasKnead: true,
        stateRef: { current: renderState },
        dragStartRef: { current: null },
        zoom: 1,
        windowDurationSeconds: 2,
    });
    return <canvas ref={canvasRef} />;
}

describe('useKneadEditorRenderer fonts', () => {
    afterEach(() => {
        document.documentElement.style.removeProperty('--font-sans');
        resetResolvedTokenCache();
        Reflect.deleteProperty(document, 'fonts');
        vi.restoreAllMocks();
    });

    it('repaints its empty message in the app sans font once fonts finish loading', () => {
        setSansToken(FIRST_SANS);
        const fonts = stubFonts();
        const ctx = document.createElement('canvas').getContext('2d');
        if (!ctx) {
            throw new Error('expected the 2d canvas stub');
        }
        const proto: { getContext: GetContext2d } = HTMLCanvasElement.prototype;
        vi.spyOn(proto, 'getContext').mockReturnValue(ctx);
        render(<KneadHost />);
        expect(ctx.font).toContain('First Sans');

        setSansToken(LATER_SANS);
        ctx.font = '';
        act(() => {
            fonts.dispatchEvent(new Event('loadingdone'));
        });

        expect(ctx.font).toContain('Later Sans');
    });
});
