import { type ReactElement, useRef } from 'react';

import { act, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { type Clip } from '#/modules/Arrangement/stores';
import { resetResolvedTokenCache } from '#/utils/UI/resolveToken';

import { type KneadBeatAxisSource } from '../kneadBeatAxis';
import { type KneadView } from '../kneadEditorModel';
import { useKneadEditorRenderer } from '../useKneadEditorRenderer';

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

const VIEW: KneadView = {
    width: 800,
    height: 329,
    rowHeight: 24,
    scrollLeft: 0,
    scrollTop: 1488,
    pixelsPerSecond: 300,
    window: { startSeconds: 0, endSeconds: 2 },
};

const CLIP: Clip = {
    id: 'clip-1',
    trackId: 'track-1',
    name: 'Clip',
    startBeat: 0,
    endBeat: 4,
    type: 'audio',
    audioBufferId: 'buffer-1',
    fadeInBeats: 0,
    fadeOutBeats: 0,
    gain: 1,
    color: '',
    locked: false,
    muted: false,
};

// A clip with beats, so that the ruler has numbers to set.
const BEAT_SOURCE: KneadBeatAxisSource = {
    clip: CLIP,
    warpState: { enabled: false, markers: [], originalTempo: null },
    sourceDurationSeconds: 2,
    clock: { tempo: 120, changes: [] },
};

function KneadHost(): ReactElement {
    const canvasRef = useRef<HTMLCanvasElement>(null);
    useKneadEditorRenderer({
        canvasRef,
        view: VIEW,
        blobs: [],
        color: '#5a9673',
        keyRoot: 0,
        scaleName: 'major',
        beatSource: BEAT_SOURCE,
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

    it('repaints its empty display in the app sans font once fonts finish loading', () => {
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

describe('useKneadEditorRenderer pixel ratio', () => {
    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it("repaints for each screen's pixel ratio as the window moves between them", () => {
        // A media query answers for one ratio only, so each ratio has to be watched by its own.
        const queries: EventTarget[] = [];
        const matchMedia = vi.fn(() => {
            const query = new EventTarget();
            queries.push(query);
            return query;
        });
        vi.stubGlobal('matchMedia', matchMedia);
        const { container } = render(<KneadHost />);
        const canvas = container.querySelector('canvas');
        expect(canvas?.width).toBe(800);

        for (const ratio of [2, 3]) {
            vi.stubGlobal('devicePixelRatio', ratio);
            act(() => {
                queries.at(-1)?.dispatchEvent(new Event('change'));
            });

            expect(canvas?.width).toBe(800 * ratio);
            expect(matchMedia).toHaveBeenLastCalledWith(`(resolution: ${String(ratio)}dppx)`);
        }
    });
});
