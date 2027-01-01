/** The master display as the band over the track column holds it. */

import { Profiler, type ReactElement } from 'react';

import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { TooltipProvider } from '#/components/ui/tooltip';
import { logger } from '#/infra/logger/appLogger';
import { getMasterPeakLevel, getMasterSpectrumAnalyser } from '#/modules/AudioEngine/useCases';
import { clearHandlerRegistry, registerHandlerMap } from '#/modules/Command/stores';
import { executeUserAppAction } from '#/modules/Command/useCases';
import { useGlobalKeyboardShortcuts } from '#/modules/CommandInterface/presentations/views';
import { defaultProjectStoreState, projectStore } from '#/modules/Project/stores';
import { stopPlayback } from '#/modules/Transport/useCases';
import { animationScheduler } from '#/utils/DOM/AnimationScheduler';
import { setDesktopWindowHidden } from '#/utils/DOM/windowVisibility';
import { resetResolvedTokenCache } from '#/utils/UI/resolveToken';

import { normalizeTrack, type Track } from '../../../models/Track';
import { selectTrack } from '../../../useCases/toggleTrackState/selectTrack';
import { useTracks } from '../../hooks/useTracks';
import { TrackListHeader } from '../TrackListHeader';

const scheduled = vi.hoisted(() => new Map<string, (time: number, delta: number) => void>());

vi.mock('#/utils/DOM/AnimationScheduler', () => ({
    animationScheduler: {
        register: vi.fn((id: string, callback: (time: number, delta: number) => void) => {
            scheduled.set(id, callback);
        }),
        unregister: vi.fn((id: string) => {
            scheduled.delete(id);
        }),
    },
}));

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    getMasterSpectrumAnalyser: vi.fn(),
    getMasterPeakLevel: vi.fn(),
}));
vi.mock('#/modules/Command/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Command/useCases')>()),
    executeUserAppAction: vi.fn(),
}));
vi.mock('#/modules/Transport/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Transport/useCases')>()),
    stopPlayback: vi.fn(() => Promise.resolve()),
}));

vi.mock('../../hooks/useTracks', () => ({ useTracks: vi.fn() }));
vi.mock('../../../useCases/toggleTrackState/selectTrack', () => ({ selectTrack: vi.fn() }));
vi.unmock('#/components/ui/tooltip');

// The engine's own native state, so that its rule for a whole mix is the one under test.
const { nativeLiveGraphSession } = await vi.importActual<{
    nativeLiveGraphSession: { carriedStripIds: ReadonlySet<string>; audibleCarrier: boolean };
}>('#/modules/AudioEngine/useCases/livePlayback/nativeLiveGraphSessionState');
const { nativeEnginePlayheadFeed } = await vi.importActual<{ nativeEnginePlayheadFeed: { running: boolean } }>(
    '#/modules/AudioEngine/useCases/livePlayback/nativeEnginePlayheadFeedState'
);

const carryNatively = (isCarrying: boolean): void => {
    nativeLiveGraphSession.carriedStripIds = new Set(isCarrying ? ['audio-1'] : []);
};
/** While active, the master's analyser takes in the native tracks. */
const runNativeMasterFeed = (isRunning: boolean): void => {
    nativeLiveGraphSession.audibleCarrier = isRunning;
    nativeEnginePlayheadFeed.running = isRunning;
};

/** What the engine measures and hears, set by each case. */
const output = { level: 0 as number | null, bin: 0, sampleRate: 48_000 };
const readBins = vi.fn((data: Uint8Array) => data.fill(output.bin));
const analyser = {
    frequencyBinCount: 128,
    context: {
        get sampleRate() {
            return output.sampleRate;
        },
    },
    getByteFrequencyData: readBins,
} as unknown as AnalyserNode;

/** Every clear and every bar, in the order they were drawn. */
type Painted = { left: number; top: number; width: number; height: number; style: unknown; alpha: number };
const painted: (Painted | 'clear')[] = [];
const gradient = { addColorStop: vi.fn() };

const createContext = (canvas: HTMLCanvasElement): CanvasRenderingContext2D => {
    const context = {
        canvas,
        fillStyle: '' as unknown,
        globalAlpha: 1,
        createLinearGradient: () => gradient,
        clearRect: () => {
            painted.push('clear');
        },
        fillRect: (left: number, top: number, width: number, height: number) => {
            painted.push({ left, top, width, height, style: context.fillStyle, alpha: context.globalAlpha });
        },
    };
    return context as unknown as CanvasRenderingContext2D;
};

const drawings = (): number => painted.filter((entry) => entry === 'clear').length;

/** The bars standing on the canvas now. */
const bars = (): Painted[] =>
    painted.slice(painted.lastIndexOf('clear') + 1).filter((entry): entry is Painted => entry !== 'clear');

const media = new Map<string, FakeMedia>();
class FakeMedia {
    matches = false;
    private listeners = new Set<() => void>();
    addEventListener = (_type: string, listener: () => void) => this.listeners.add(listener);
    removeEventListener = (_type: string, listener: () => void) => this.listeners.delete(listener);
    set(matches: boolean): void {
        this.matches = matches;
        for (const listener of this.listeners) {
            listener();
        }
    }
}
const mediaFor = (query: string): FakeMedia => {
    const known = media.get(query) ?? new FakeMedia();
    media.set(query, known);
    return known;
};

const resizes = new Set<() => void>();
class FakeResizeObserver {
    constructor(private readonly callback: () => void) {}
    observe(): void {
        resizes.add(this.callback);
    }
    unobserve(): void {}
    disconnect(): void {
        resizes.delete(this.callback);
    }
}

let keyLeft = 162;
let layoutReads = 0;
let isHidden = false;

const master = normalizeTrack({ id: 'master-1', name: 'Master', kind: 'master' });
const audio = normalizeTrack({ id: 'audio-1', name: 'Audio 1', kind: 'audio' });
const showTracks = (tracks: Track[], selectedTrackId: string | null = null): void => {
    vi.mocked(useTracks).mockReturnValue({ tracks, selectedTrackId });
};

const header = (height: number): ReactElement => (
    <TooltipProvider delayDuration={0}>
        <TrackListHeader height={height} />
    </TooltipProvider>
);

const key = (): HTMLElement => screen.getByRole('button', { name: 'Master' });

/** Runs the scheduler for `count` frames of a 60 Hz screen, from `start`. */
let clock = 0;
const frames = (count: number): void => {
    for (let index = 0; index < count; index += 1) {
        clock += 1000 / 60;
        act(() => {
            for (const callback of scheduled.values()) {
                callback(clock, 1000 / 60);
            }
        });
    }
};

/** Sound at the master, with every bin at `bin`. */
const sound = (bin = 255): void => {
    output.level = 0.5;
    output.bin = bin;
};
const silence = (): void => {
    output.level = 0;
    output.bin = 0;
};

const originalMatchMedia = window.matchMedia;
const originalResizeObserver = globalThis.ResizeObserver;

beforeEach(() => {
    vi.clearAllMocks();
    scheduled.clear();
    painted.length = 0;
    media.clear();
    resizes.clear();
    keyLeft = 162;
    layoutReads = 0;
    clock = 0;
    isHidden = false;
    Object.assign(output, { level: 0, bin: 0, sampleRate: 48_000 });
    carryNatively(false);
    runNativeMasterFeed(false);
    showTracks([audio, master]);
    vi.mocked(getMasterSpectrumAnalyser).mockReturnValue(analyser);
    vi.mocked(getMasterPeakLevel).mockImplementation(() => output.level);
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (this: HTMLCanvasElement) {
        return createContext(this) as never;
    });
    Object.defineProperty(HTMLElement.prototype, 'offsetLeft', {
        configurable: true,
        get() {
            layoutReads += 1;
            return keyLeft;
        },
    });
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => isHidden });
    setDesktopWindowHidden(false);
    window.matchMedia = mediaFor as unknown as typeof window.matchMedia;
    globalThis.ResizeObserver = FakeResizeObserver as unknown as typeof ResizeObserver;
});

afterEach(() => {
    window.matchMedia = originalMatchMedia;
    globalThis.ResizeObserver = originalResizeObserver;
    Reflect.deleteProperty(HTMLElement.prototype, 'offsetLeft');
    Reflect.deleteProperty(document, 'hidden');
    setDesktopWindowHidden(false);
    Reflect.deleteProperty(window, 'devicePixelRatio');
    document.documentElement.removeAttribute('style');
    resetResolvedTokenCache();
    vi.restoreAllMocks();
});

function ShortcutHost(): null {
    useGlobalKeyboardShortcuts();
    return null;
}

/** The header beside the real shortcut layer, with a project loaded and a transport to toggle. */
const renderWithShortcuts = (): void => {
    projectStore.set({ ...structuredClone(defaultProjectStoreState), loading: false, initialized: true });
    clearHandlerRegistry();
    registerHandlerMap({
        togglePlayback: {
            executionKind: 'runtime',
            undoable: false,
            execute: () => {},
            describe: () => ({ label: 'togglePlayback' }),
        },
    });
    render(
        <>
            <ShortcutHost />
            {header(62)}
        </>
    );
};

/**
 * jsdom performs no default action for a key, so this presses the focused button as a browser
 * would: Enter on keydown and Space on keyup, unless something prevented the key.
 */
const press = (button: HTMLElement, pressed: 'Enter' | ' '): void => {
    const keyDownAllowed = fireEvent.keyDown(button, { key: pressed });
    const keyUpAllowed = fireEvent.keyUp(button, { key: pressed });
    if (keyDownAllowed && (pressed === 'Enter' || keyUpAllowed)) {
        fireEvent.click(button, { detail: 0 });
    }
};

describe('the master key', () => {
    it.each([
        { selectedTrackId: null, pressed: 'false' },
        { selectedTrackId: 'audio-1', pressed: 'false' },
        { selectedTrackId: 'master-1', pressed: 'true' },
    ])(
        'is one button named Master, pressed $pressed with $selectedTrackId selected',
        ({ selectedTrackId, pressed }) => {
            showTracks([audio, master], selectedTrackId);
            render(header(62));

            expect(screen.getAllByRole('button', { name: /master/i })).toEqual([key()]);
            expect(key()).toHaveAttribute('aria-pressed', pressed);
            expect(key()).toHaveAttribute('type', 'button');
            expect(key()).not.toHaveAttribute('title');
            expect(screen.getByText('Master')).toHaveAttribute('aria-hidden', 'true');
            expect(key().querySelector('canvas')).toHaveAttribute('aria-hidden', 'true');
        }
    );

    it('comes first in the band and holds none of the keys, whose row lets other presses through', () => {
        showTracks([{ ...master, freezeState: { status: 'error', errorMessage: 'Disk full' } }]);
        render(header(62));
        const band = key().parentElement;
        const keys = ['Master track freeze failed', 'Track options', 'Inline automation', 'Add track'];

        expect(band?.firstElementChild).toBe(key());
        for (const name of keys) {
            const other = screen.getByRole('button', { name });
            expect(key()).not.toContainElement(other);
            expect(band).toContainElement(other);
            // The row lets presses through to the master and keeps those on its keys.
            expect(other.closest('.pointer-events-none')).toHaveClass('relative', '[&_button]:pointer-events-auto');
        }
    });

    it('leaves the row around the keys as it was where there is no master', () => {
        showTracks([audio]);
        render(header(62));

        expect(screen.queryByRole('button', { name: 'Master' })).not.toBeInTheDocument();
        expect(screen.getByText('Tracks')).not.toHaveAttribute('aria-hidden');
        expect(screen.getByText('Tracks')).toHaveClass('text-text-primary');
        expect(screen.getByRole('button', { name: 'Add track' }).closest('.pointer-events-none')).toBeNull();
        expect(scheduled.size).toBe(0);
    });

    it('selects the master track, among several, on a press', () => {
        render(header(62));

        fireEvent.click(key());

        expect(selectTrack).toHaveBeenCalledExactlyOnceWith('master-1');
    });

    it.each(['Enter', ' '] as const)(
        'selects on %j when focused from the keyboard, and runs no shortcut',
        (pressed) => {
            renderWithShortcuts();
            act(() => key().focus());

            press(key(), pressed);

            expect(selectTrack).toHaveBeenCalledExactlyOnceWith('master-1');
            expect(executeUserAppAction).not.toHaveBeenCalled();
            expect(stopPlayback).not.toHaveBeenCalled();
        }
    );

    it('lets Space play after a mouse press on it, without selecting again', () => {
        renderWithShortcuts();
        fireEvent.pointerDown(key());
        act(() => key().focus());
        fireEvent.click(key(), { detail: 1 });
        vi.mocked(selectTrack).mockClear();

        press(key(), ' ');

        expect(executeUserAppAction).toHaveBeenCalledExactlyOnceWith({ type: 'togglePlayback' });
        expect(selectTrack).not.toHaveBeenCalled();
    });

    it('leaves other keys to the window and selects nothing', () => {
        const reached = vi.fn();
        window.addEventListener('keydown', reached);
        render(header(62));

        fireEvent.keyDown(key(), { key: 'Escape' });
        window.removeEventListener('keydown', reached);

        expect(reached).toHaveBeenCalledOnce();
        expect(selectTrack).not.toHaveBeenCalled();
    });

    it.each([
        { name: 'a healthy master', before: master },
        {
            name: 'a master whose freeze failed',
            before: { ...master, freezeState: { status: 'error' as const, errorMessage: 'Disk full' } },
        },
    ])('takes the focus with no error description for $name', ({ before }) => {
        showTracks([before]);
        const { rerender } = render(header(62));

        act(() => key().focus());
        showTracks([master]);
        rerender(header(62));

        expect(key()).toHaveFocus();
        expect(key()).not.toHaveAttribute('aria-describedby');
        expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
    });

    it('keeps the failed freeze warning reachable beside the name, with its reason', async () => {
        showTracks([{ ...master, freezeState: { status: 'error', errorMessage: 'Disk full' } }]);
        renderWithShortcuts();
        const alert = screen.getByRole('button', { name: 'Master track freeze failed' });

        act(() => alert.focus());
        expect(fireEvent.keyDown(alert, { key: 'Enter' })).toBe(true);

        expect(await screen.findByRole('tooltip')).toHaveTextContent('Disk full');
        expect(stopPlayback).not.toHaveBeenCalled();
        expect(screen.getByText('Master').parentElement).toContainElement(alert);
    });

    it('opens Track options on a right-click', () => {
        render(header(62));

        fireEvent.contextMenu(key());

        expect(screen.getByRole('menuitem', { name: 'Add Folder' })).toBeInTheDocument();
    });

    it.each([
        { selectedTrackId: null, ink: 'text-text-secondary', filled: false },
        { selectedTrackId: 'master-1', ink: 'text-text-primary', filled: true },
    ])('writes the name in $ink and fills the band: $filled', ({ selectedTrackId, ink, filled }) => {
        showTracks([master], selectedTrackId);
        render(header(62));

        expect(screen.getByText('Master')).toHaveClass(ink);
        expect(key().className.includes('var(--color-master-corner-wash)')).toBe(filled);
    });

    it.each([
        { height: 40, atTop: true },
        { height: 39, atTop: false },
    ])('stands the name 7px from the top of a band of $height px: $atTop', ({ height, atTop }) => {
        render(header(height));
        const line = screen.getByText('Master').parentElement;

        expect(line?.classList.contains('mt-[7px]')).toBe(atTop);
        expect(line?.classList.contains('self-start')).toBe(atTop);
    });
});

describe('the master spectrum while the native engine carries tracks', () => {
    it('draws while Web Audio carries every track', () => {
        render(header(62));
        sound();

        frames(2);

        expect(bars()[0]?.height).toBe(34);
    });

    it('shows no bars and reads no analyser while native tracks are left out of it', () => {
        carryNatively(true);
        render(header(62));
        output.level = 0.5;

        frames(30);

        expect(bars()).toHaveLength(0);
        expect(readBins).not.toHaveBeenCalled();
    });

    it('draws while the native engine carries tracks and its master feed is active', () => {
        carryNatively(true);
        runNativeMasterFeed(true);
        render(header(62));
        sound();

        frames(2);

        expect(bars()[0]?.height).toBe(34);
    });

    it('brings the bars back once the native master feed becomes active', () => {
        carryNatively(true);
        render(header(62));
        sound();
        frames(5);
        expect(bars()).toHaveLength(0);

        runNativeMasterFeed(true);
        frames(20);

        expect(bars()[0]?.height).toBe(34);
    });

    it('paints nothing of a read that turns out to leave the native tracks out', () => {
        carryNatively(true);
        runNativeMasterFeed(true);
        vi.mocked(getMasterSpectrumAnalyser).mockImplementation(() => {
            runNativeMasterFeed(false);
            return analyser;
        });
        render(header(62));
        sound();

        frames(1);

        expect(readBins).toHaveBeenCalledOnce();
        expect(bars()).toHaveLength(0);
    });

    it('takes the bars away at once and brings them back once, however often a track changes engine', () => {
        render(header(62));
        sound();
        frames(2);
        const shown: boolean[] = [];
        const follow = (count: number): void => {
            for (let index = 0; index < count; index += 1) {
                frames(1);
                shown.push(bars().length > 0);
            }
        };

        carryNatively(true);
        follow(1);
        expect(shown).toEqual([false]);
        // A native track silent between its clips is still carried, while Web Audio plays on.
        follow(30);
        for (let change = 0; change < 3; change += 1) {
            carryNatively(false);
            follow(10);
            carryNatively(true);
            follow(2);
        }
        expect(shown).not.toContain(true);

        carryNatively(false);
        // 14 frames on from the last carried one is 233 ms.
        follow(14);
        expect(shown).not.toContain(true);
        follow(20);

        expect(shown.filter((visible, index) => visible !== shown[index - 1])).toEqual([false, true]);
    });

    it('stays without bars while stopped and selected, and shows them again when nothing is carried', () => {
        carryNatively(true);
        const { rerender } = render(header(62));
        frames(5);

        showTracks([master], 'master-1');
        rerender(header(62));

        expect(bars()).toHaveLength(0);
        expect(key()).toHaveAttribute('aria-pressed', 'true');

        carryNatively(false);
        frames(20);

        expect(bars()).toHaveLength(47);
    });
});

describe('the master spectrum', () => {
    it.each([
        { band: 246, left: 162, dpr: 1, count: 47, width: 2 },
        { band: 160, left: 84, dpr: 2, count: 21, width: 4 },
        { band: 136, left: 80, dpr: 2, count: 20, width: 4 },
    ])('draws $count bars from x 12 in a band of $band px', ({ left, dpr, count, width }) => {
        keyLeft = left;
        Object.defineProperty(window, 'devicePixelRatio', { configurable: true, value: dpr });
        render(header(62));
        const canvas = key().querySelector('canvas');

        sound();
        frames(1);

        expect(canvas).toHaveStyle({ left: '12px', width: `${String(count * 3 - 1)}px`, height: '34px' });
        expect(canvas?.width).toBe((count * 3 - 1) * dpr);
        expect(canvas?.height).toBe(34 * dpr);
        expect(bars()).toHaveLength(count);
        expect(bars().map((bar) => [bar.left, bar.width, bar.top, bar.height])).toEqual(
            Array.from({ length: count }, (_, index) => [index * 3 * dpr, width, 0, 34 * dpr])
        );
    });

    it('re-shapes the bars to end clear of the options key while it is in sight', () => {
        render(header(62));
        const options = screen.getByRole('button', { name: 'Track options' });
        const band = options.closest('.group\\/band');
        if (!band) {
            throw new Error('expected the band');
        }
        // The key centred in a band of 62px, left of the automation key and reaching into the bars' room.
        Object.defineProperty(key(), 'clientHeight', { configurable: true, value: 62 });
        Object.defineProperty(options, 'offsetLeft', { configurable: true, value: 120 });
        Object.defineProperty(options, 'offsetTop', { configurable: true, value: 18 });
        Object.defineProperty(options, 'offsetHeight', { configurable: true, value: 26 });
        expect(bars()).toHaveLength(47);

        fireEvent.pointerEnter(band);

        expect(bars()).toHaveLength(33);
        expect(12 + Math.max(...bars().map((bar) => bar.left + bar.width))).toBeLessThanOrEqual(120 - 8);

        fireEvent.pointerLeave(band);

        expect(bars()).toHaveLength(47);
    });

    it('takes a pixel ratio of 0 as 1', () => {
        Object.defineProperty(window, 'devicePixelRatio', { configurable: true, value: 0 });
        render(header(62));

        sound();
        frames(1);

        expect(key().querySelector('canvas')?.height).toBe(34);
        expect(bars()[0]).toMatchObject({ width: 2, height: 34 });
    });

    it.each([
        { height: 34, barHeight: 6 },
        { height: 43, barHeight: 15 },
    ])('keeps the bars $barHeight px high in a band of $height px', ({ height, barHeight }) => {
        render(header(height));

        sound();
        frames(1);

        expect(bars()[0]?.height).toBe(barHeight);
    });

    it('has no canvas in a band with no room for bars, and no frame to run', () => {
        render(header(33));

        expect(key().querySelector('canvas')).toBeNull();
        expect(scheduled.size).toBe(0);
    });

    it('makes the canvas and its bars follow the height of the band', () => {
        const canvas = (): HTMLCanvasElement | null => key().querySelector('canvas');
        const { rerender } = render(header(62));
        sound();
        frames(1);
        expect(canvas()).toMatchObject({ height: 34 });
        expect(canvas()?.style.height).toBe('34px');

        rerender(header(43));
        frames(1);
        expect(canvas()).toMatchObject({ height: 15 });
        expect(canvas()?.style.height).toBe('15px');
        expect(bars()).toHaveLength(47);
        expect(bars().every((bar) => bar.height === 15)).toBe(true);

        rerender(header(33));
        expect(canvas()).toBeNull();
        expect(scheduled.size).toBe(0);

        rerender(header(62));
        frames(1);
        expect(canvas()).toMatchObject({ height: 34 });
        expect(bars()).toHaveLength(47);
        expect(bars().every((bar) => bar.height === 34)).toBe(true);
    });

    it.each([
        { name: 'quiet', selectedTrackId: null, drawn: 30 },
        { name: 'selected', selectedTrackId: 'master-1', drawn: 60 },
    ])('draws $drawn times a second while $name', ({ selectedTrackId, drawn }) => {
        showTracks([master], selectedTrackId);
        render(header(62));
        sound();
        const before = drawings();

        frames(60);

        expect(drawings() - before).toBe(drawn);
        expect(readBins).toHaveBeenCalledTimes(drawn);
    });

    it('uses the quiet colour with its share, and the gradient while selected', () => {
        const style = document.documentElement.style;
        style.setProperty('--color-master-bar-quiet', '#112233');
        style.setProperty('--master-bar-quiet-alpha', '0.5');
        style.setProperty('--color-master-bar-top', '#445566');
        style.setProperty('--color-master-bar-low', '#778899');
        resetResolvedTokenCache();
        const { rerender } = render(header(62));
        sound();
        frames(1);
        expect(bars()[0]).toMatchObject({ style: '#112233', alpha: 0.5 });

        showTracks([master], 'master-1');
        rerender(header(62));
        frames(1);

        expect(bars()[0]).toMatchObject({ style: gradient, alpha: 1 });
        expect(gradient.addColorStop.mock.calls.slice(-2)).toEqual([
            [0, '#445566'],
            [1, '#778899'],
        ]);
    });

    it('draws in the text colour of forced colours', () => {
        mediaFor('(forced-colors: active)').matches = true;
        render(header(62));

        sound();
        frames(1);

        expect(bars()[0]).toMatchObject({ style: 'CanvasText', alpha: 1 });
    });

    it('renders React no further while it draws', () => {
        const rendered = vi.fn();
        render(
            <Profiler id="band" onRender={rendered}>
                {header(62)}
            </Profiler>
        );
        sound();
        frames(1);
        rendered.mockClear();
        const before = drawings();

        frames(30);

        expect(drawings()).toBeGreaterThan(before);
        expect(rendered).not.toHaveBeenCalled();
    });

    it('reads the level once a frame, with the time of that frame', () => {
        render(header(62));

        frames(2);

        expect(vi.mocked(getMasterPeakLevel).mock.calls).toEqual([[1000 / 60], [2000 / 60]]);
    });

    it('sleeps after silence with one drawing at rest, then reads no analyser and no layout', () => {
        render(header(62));
        sound();
        frames(2);

        silence();
        frames(2);
        const settled = { drawn: drawings(), reads: readBins.mock.calls.length, layout: layoutReads };
        expect(bars()).toHaveLength(47);
        expect(bars().every((bar) => bar.height === 2)).toBe(true);
        frames(60);

        expect({ drawn: drawings(), reads: readBins.mock.calls.length, layout: layoutReads }).toEqual(settled);
        expect(getMasterPeakLevel).toHaveBeenCalledTimes(64);
    });

    it("goes on while the analyser's smoothing runs out, and draws at rest once after it", () => {
        showTracks([master], 'master-1');
        render(header(62));
        sound();
        frames(1);
        const before = drawings();

        output.level = 0;
        output.bin = 120;
        frames(10);

        // A bin of 120 out of 255 in the 34 px of room this band leaves the bars is 16 px.
        expect(bars()).toHaveLength(47);
        expect(bars().every((bar) => bar.height === 16)).toBe(true);
        frames(90);

        // 51 frames of the falling spectrum, then the 52nd read draws the rest.
        expect(drawings() - before).toBe(52);
        expect(readBins).toHaveBeenCalledTimes(53);
        expect(bars()).toHaveLength(47);
        expect(bars().every((bar) => bar.height === 2)).toBe(true);
    });

    it('takes a level under the floor of the meters as silence', () => {
        render(header(62));
        output.level = 0.0009;
        output.bin = 120;
        const before = drawings();

        frames(5);

        expect(drawings()).toBe(before);
        expect(readBins).not.toHaveBeenCalled();
    });

    it('wakes for sound after it has slept, with the transport stopped', () => {
        render(header(62));
        sound();
        frames(1);
        silence();
        frames(10);
        const asleep = { drawn: drawings(), reads: readBins.mock.calls.length };
        frames(5);
        expect({ drawn: drawings(), reads: readBins.mock.calls.length }).toEqual(asleep);

        sound();
        frames(1);

        expect(bars()[0]?.height).toBe(34);
    });

    it('sleeps with the drawing at rest standing where nothing measures the output', () => {
        render(header(62));
        sound();
        frames(1);

        output.level = null;
        frames(1);
        const settled = drawings();
        expect(bars()).toHaveLength(47);
        expect(bars().every((bar) => bar.height === 2)).toBe(true);
        frames(10);

        expect(drawings()).toBe(settled);
        expect(readBins).toHaveBeenCalledTimes(1);
    });

    it('draws nothing and reads nothing while the document is hidden', () => {
        render(header(62));
        isHidden = true;
        sound();
        const before = drawings();

        frames(5);

        expect(drawings()).toBe(before);
        expect(getMasterPeakLevel).not.toHaveBeenCalled();
        expect(readBins).not.toHaveBeenCalled();
    });

    it('draws nothing and reads nothing while the desktop window is hidden, and resumes on show', () => {
        render(header(62));
        setDesktopWindowHidden(true);
        sound();
        const before = drawings();

        frames(5);
        expect(drawings()).toBe(before);
        expect(getMasterPeakLevel).not.toHaveBeenCalled();
        expect(readBins).not.toHaveBeenCalled();

        setDesktopWindowHidden(false);
        frames(1);
        expect(getMasterPeakLevel).toHaveBeenCalled();
        expect(readBins).toHaveBeenCalled();
    });

    it('paints nothing when mounted while the desktop window is already hidden, then paints after it is shown', () => {
        setDesktopWindowHidden(true);
        sound();
        render(header(62));
        expect(painted).toEqual([]);
        expect(getMasterPeakLevel).not.toHaveBeenCalled();
        expect(readBins).not.toHaveBeenCalled();

        frames(1);
        expect(painted).toEqual([]);
        expect(readBins).not.toHaveBeenCalled();

        setDesktopWindowHidden(false);
        frames(1);
        expect(readBins).toHaveBeenCalled();
        expect(bars().length).toBeGreaterThan(0);
    });

    it('defers a shape redraw requested while the desktop window is hidden and paints after it is shown', () => {
        render(header(62));
        setDesktopWindowHidden(true);
        painted.length = 0;

        act(() => {
            for (const callback of resizes) {
                callback();
            }
        });
        expect(painted).toEqual([]);

        setDesktopWindowHidden(false);
        frames(1);
        expect(painted.length).toBeGreaterThan(0);
    });

    it.each([
        {
            name: 'throws',
            refuse: () => {
                throw new Error('engine not ready');
            },
        },
        { name: 'returns nothing', refuse: () => undefined as unknown as AnalyserNode },
    ])('stays at rest when the analyser getter $name, and asks again after the next silence', ({ refuse }) => {
        vi.mocked(getMasterSpectrumAnalyser).mockImplementation(refuse);
        const reported = vi.spyOn(logger, 'error').mockImplementation(() => undefined);
        render(header(62));
        sound();

        frames(10);
        expect(getMasterSpectrumAnalyser).toHaveBeenCalledTimes(1);
        // Once for the refusal, however many frames it lasts.
        expect(reported).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({ message: 'Master spectrum read failed' })
        );
        expect(bars()).toHaveLength(47);
        expect(bars().every((bar) => bar.height === 2)).toBe(true);

        vi.mocked(getMasterSpectrumAnalyser).mockReturnValue(analyser);
        silence();
        frames(1);
        sound();
        frames(1);

        expect(bars()[0]?.height).toBe(34);
    });

    it('shows no bars once the level has had no frequencies for 250 ms, and brings them back with them', () => {
        showTracks([master], 'master-1');
        render(header(62));
        output.level = 0.5;

        // Frame 1 starts the wait, so frame 15 is 233 ms into it and frame 17 is 267 ms.
        frames(15);
        expect(bars()).toHaveLength(47);
        frames(2);
        expect(bars()).toHaveLength(0);

        output.level = 0;
        frames(5);
        expect(bars()).toHaveLength(0);

        sound();
        frames(1);
        expect(bars()).toHaveLength(47);
    });

    it('stays without bars at rest when it is selected while it has no frequencies', () => {
        const { rerender } = render(header(62));
        output.level = 0.5;
        frames(30);
        output.level = 0;
        frames(5);

        showTracks([master], 'master-1');
        rerender(header(62));

        expect(bars()).toHaveLength(0);
        expect(key()).toHaveAttribute('aria-pressed', 'true');
    });

    it('stands still under reduced motion until the master is selected', () => {
        mediaFor('(prefers-reduced-motion: reduce)').matches = true;
        const { rerender } = render(header(62));
        sound();
        const before = drawings();

        frames(10);
        expect(drawings()).toBe(before);

        showTracks([master], 'master-1');
        rerender(header(62));
        frames(10);

        expect(bars()[0]?.height).toBe(34);
        expect(readBins).toHaveBeenCalledTimes(10);

        showTracks([master]);
        rerender(header(62));
        frames(10);

        expect(readBins).toHaveBeenCalledTimes(10);
        expect(bars()).toHaveLength(47);
        expect(bars().every((bar) => bar.height === 2)).toBe(true);
    });

    it('follows a change of the reduced motion setting', () => {
        render(header(62));
        sound();
        frames(1);

        act(() => mediaFor('(prefers-reduced-motion: reduce)').set(true));
        frames(10);
        expect(bars()).toHaveLength(47);
        expect(bars().every((bar) => bar.height === 2)).toBe(true);
        expect(readBins).toHaveBeenCalledTimes(1);

        act(() => mediaFor('(prefers-reduced-motion: reduce)').set(false));
        frames(1);
        expect(bars()[0]?.height).toBe(34);
    });

    it('draws once again while stopped on a selection, a resize and a new pixel ratio', () => {
        const { rerender } = render(header(62));
        frames(3);
        let before = drawings();

        showTracks([master], 'master-1');
        rerender(header(62));
        expect(drawings()).toBe(before + 1);
        expect(bars()[0]).toMatchObject({ style: gradient });

        before = drawings();
        keyLeft = 84;
        act(() => {
            for (const resize of resizes) {
                resize();
            }
        });
        expect(drawings()).toBe(before + 1);
        expect(bars()).toHaveLength(21);

        before = drawings();
        Object.defineProperty(window, 'devicePixelRatio', { configurable: true, value: 2 });
        act(() => mediaFor('(resolution: 1dppx)').set(false));
        expect(drawings()).toBe(before + 1);
        expect(bars()[0]).toMatchObject({ width: 4 });
    });

    it('draws again in the new colours when the theme changes', async () => {
        render(header(62));
        frames(1);

        document.documentElement.style.setProperty('--color-master-bar-quiet', '#abcdef');

        await vi.waitFor(() => expect(bars()[0]?.style).toBe('#abcdef'));
    });

    it('leaves the scheduler on unmount', () => {
        const { unmount } = render(header(62));
        const [id] = scheduled.keys();

        unmount();

        expect(animationScheduler.unregister).toHaveBeenCalledWith(id);
        expect(scheduled.size).toBe(0);
    });
});
