import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
    clampBoundsToVisibleDisplays,
    computeDisplayTopologyKey,
    createDetachedPanelBoundsStore,
    DETACHED_PANEL_DEFAULTS,
    DETACHED_PANEL_IDS,
    parseDetachedPanelFrameName,
    resolveInitialDetachedBounds,
    type DisplayWorkArea,
    type WindowBounds,
} from '../detachedPanelBounds.js';
import { createDetachedPanelWindowManager, type DetachedChildWindowLike } from '../detachedPanelWindows.js';

import type { Timers } from '../timers.js';

const PRIMARY_DISPLAY: DisplayWorkArea = {
    id: 1,
    workArea: { x: 0, y: 25, width: 1920, height: 1055 },
    scaleFactor: 2,
};

const SECONDARY_DISPLAY: DisplayWorkArea = {
    id: 2,
    workArea: { x: 1920, y: 0, width: 1440, height: 900 },
    scaleFactor: 1,
};

const tempDirs: string[] = [];

const makeTempDir = (): string => {
    const dir = mkdtempSync(join(tmpdir(), 'sourdaw-detached-panels-'));
    tempDirs.push(dir);
    return dir;
};

afterEach(() => {
    while (tempDirs.length > 0) {
        const dir = tempDirs.pop();
        if (dir !== undefined) {
            rmSync(dir, { recursive: true, force: true });
        }
    }
});

const createFakeTimers = (): {
    readonly timers: Timers;
    readonly flushAll: () => void;
    readonly pendingCount: () => number;
} => {
    let nextId = 1;
    const callbacks = new Map<number, () => void>();
    return {
        timers: {
            setTimer: (callback) => {
                const id = nextId;
                nextId += 1;
                callbacks.set(id, callback);
                return {
                    cancel: () => {
                        callbacks.delete(id);
                    },
                };
            },
        },
        flushAll: () => {
            const entries = [...callbacks.entries()];
            callbacks.clear();
            for (const [, cb] of entries) {
                cb();
            }
        },
        pendingCount: () => callbacks.size,
    };
};

type FakeChildWindow = DetachedChildWindowLike & {
    readonly emit: (event: string, ...args: unknown[]) => void;
    readonly triggerWillNavigate: (url: string) => { readonly defaultPrevented: boolean };
    readonly triggerWindowOpen: (url: string) => { readonly action: 'deny' } | undefined;
    readonly setCurrentBounds: (bounds: WindowBounds) => void;
    readonly markDestroyed: () => void;
    readonly setMinimized: (minimized: boolean) => void;
    readonly restoreSpy: ReturnType<typeof vi.fn>;
    readonly showSpy: ReturnType<typeof vi.fn>;
    readonly focusSpy: ReturnType<typeof vi.fn>;
    readonly closeSpy: ReturnType<typeof vi.fn>;
    readonly destroySpy: ReturnType<typeof vi.fn>;
    readonly setBoundsSpy: ReturnType<typeof vi.fn>;
    readonly setTitleSpy: ReturnType<typeof vi.fn>;
};

const createFakeChildWindow = (initialBounds: WindowBounds): FakeChildWindow => {
    let currentBounds = initialBounds;
    let destroyed = false;
    let minimized = false;
    const windowListeners = new Map<string, (() => void)[]>();
    let willNavigateListener: ((event: { preventDefault: () => void }, url: string) => void) | undefined;
    let windowOpenHandler: ((details: { readonly url: string }) => { readonly action: 'deny' }) | undefined;

    const restoreSpy = vi.fn(() => {
        minimized = false;
    });
    const showSpy = vi.fn();
    const focusSpy = vi.fn();
    const destroySpy = vi.fn(() => {
        destroyed = true;
    });
    const setBoundsSpy = vi.fn((next: WindowBounds) => {
        currentBounds = next;
    });
    const setTitleSpy = vi.fn();

    const emit = (event: string): void => {
        for (const listener of windowListeners.get(event) ?? []) {
            listener();
        }
    };

    const closeSpy = vi.fn(() => {
        if (destroyed) {
            return;
        }
        emit('close');
        destroyed = true;
        emit('closed');
    });

    const childWindow: FakeChildWindow = {
        isDestroyed: () => destroyed,
        isMinimized: () => minimized,
        restore: restoreSpy,
        show: showSpy,
        focus: focusSpy,
        close: closeSpy,
        destroy: destroySpy,
        getBounds: () => ({
            x: currentBounds.x,
            y: currentBounds.y,
            width: currentBounds.width,
            height: currentBounds.height,
        }),
        setBounds: setBoundsSpy,
        setTitle: setTitleSpy,
        on: (event: string, listener: () => void) => {
            const list = windowListeners.get(event) ?? [];
            windowListeners.set(event, [...list, listener]);
            return childWindow;
        },
        webContents: {
            on: (_event, listener) => {
                willNavigateListener = listener;
                return childWindow.webContents;
            },
            setWindowOpenHandler: (handler) => {
                windowOpenHandler = handler;
            },
        },
        emit,
        triggerWillNavigate: (url) => {
            let defaultPrevented = false;
            willNavigateListener?.(
                {
                    preventDefault: () => {
                        defaultPrevented = true;
                    },
                },
                url
            );
            return { defaultPrevented };
        },
        triggerWindowOpen: (url) => windowOpenHandler?.({ url }),
        setCurrentBounds: (next) => {
            currentBounds = next;
        },
        markDestroyed: () => {
            destroyed = true;
        },
        setMinimized: (value) => {
            minimized = value;
        },
        restoreSpy,
        showSpy,
        focusSpy,
        closeSpy,
        destroySpy,
        setBoundsSpy,
        setTitleSpy,
    };

    return childWindow;
};

describe('parseDetachedPanelFrameName', () => {
    it('admits only the exact allowlisted panel frame names', () => {
        expect(parseDetachedPanelFrameName('sourdaw-panel:mixer')).toBe('mixer');
        expect(parseDetachedPanelFrameName('sourdaw-panel:editor')).toBe('editor');
        expect(parseDetachedPanelFrameName('sourdaw-panel:device')).toBe('device');
    });

    it.each([
        '',
        'mixer',
        'sourdaw-panel:',
        'sourdaw-panel:other',
        'sourdaw-panel:Mixer',
        'sourdaw-panel:MIXER',
        'sourdaw-panel:mixer ',
        ' sourdaw-panel:mixer',
        'sourdaw-panel:mixer:extra',
        'sourdaw-panel:editor\n',
    ])('rejects invalid frame name %j', (frameName) => {
        expect(parseDetachedPanelFrameName(frameName)).toBeNull();
    });
});

describe('computeDisplayTopologyKey', () => {
    it('returns default for an empty display list', () => {
        expect(computeDisplayTopologyKey([])).toBe('default');
    });

    it('produces the same key regardless of display ordering', () => {
        const keyAB = computeDisplayTopologyKey([PRIMARY_DISPLAY, SECONDARY_DISPLAY]);
        const keyBA = computeDisplayTopologyKey([SECONDARY_DISPLAY, PRIMARY_DISPLAY]);
        expect(keyAB).toBe(keyBA);
        expect(keyAB).not.toBe('default');
    });

    it('changes when a monitor is added, removed, or rearranged', () => {
        const single = computeDisplayTopologyKey([PRIMARY_DISPLAY]);
        const dual = computeDisplayTopologyKey([PRIMARY_DISPLAY, SECONDARY_DISPLAY]);
        const movedSecondary = computeDisplayTopologyKey([
            PRIMARY_DISPLAY,
            { ...SECONDARY_DISPLAY, workArea: { x: -1440, y: 0, width: 1440, height: 900 } },
        ]);
        const scaledPrimary = computeDisplayTopologyKey([{ ...PRIMARY_DISPLAY, scaleFactor: 1 }]);

        expect(new Set([single, dual, movedSecondary, scaledPrimary]).size).toBe(4);
    });
});

describe('clampBoundsToVisibleDisplays and resolveInitialDetachedBounds', () => {
    it('restores saved bounds for a matching display topology', () => {
        const displays = [PRIMARY_DISPLAY, SECONDARY_DISPLAY];
        const key = computeDisplayTopologyKey(displays);
        const savedBounds: WindowBounds = { x: 2050, y: 80, width: 960, height: 480 };

        const resolved = resolveInitialDetachedBounds('editor', { [key]: { editor: savedBounds } }, displays);

        expect(resolved).toEqual(savedBounds);
    });

    it('clamps off-screen bounds back onto visible workArea when a monitor is disconnected', () => {
        const offScreenBounds = { x: 2500, y: 1200, width: 1120, height: 420 };
        const clamped = clampBoundsToVisibleDisplays(offScreenBounds, [PRIMARY_DISPLAY], { width: 520, height: 280 });

        expect(clamped).toEqual({
            x: PRIMARY_DISPLAY.workArea.x + PRIMARY_DISPLAY.workArea.width - 1120,
            y: PRIMARY_DISPLAY.workArea.y + PRIMARY_DISPLAY.workArea.height - 420,
            width: 1120,
            height: 420,
        });
    });

    it('clamps oversized windows down to the target display workArea', () => {
        const oversizedBounds = { x: -100, y: -50, width: 3000, height: 2000 };
        const clamped = clampBoundsToVisibleDisplays(oversizedBounds, [PRIMARY_DISPLAY], { width: 520, height: 280 });

        expect(clamped).toEqual(PRIMARY_DISPLAY.workArea);
    });

    it('centers defaults on the primary display when no saved bounds exist', () => {
        const resolved = resolveInitialDetachedBounds('mixer', {}, [PRIMARY_DISPLAY]);
        const defaults = DETACHED_PANEL_DEFAULTS.mixer;

        expect(resolved).toEqual({
            x: Math.round(PRIMARY_DISPLAY.workArea.x + (PRIMARY_DISPLAY.workArea.width - defaults.width) / 2),
            y: Math.round(PRIMARY_DISPLAY.workArea.y + (PRIMARY_DISPLAY.workArea.height - defaults.height) / 2),
            width: defaults.width,
            height: defaults.height,
        });
    });

    it('rounds bounds cleanly when no displays are reported', () => {
        const rawBounds = { x: 10.6, y: -4.2, width: 200, height: 100 };
        const clamped = clampBoundsToVisibleDisplays(rawBounds, [], { width: 520, height: 280 });

        expect(clamped).toEqual({ x: 11, y: -4, width: 520, height: 280 });
    });
});

describe('createDetachedPanelBoundsStore', () => {
    it('persists and reloads bounds across store instances', () => {
        const filePath = join(makeTempDir(), 'nested', 'detached-panel-bounds.json');
        const store = createDetachedPanelBoundsStore({ filePath });
        const bounds: WindowBounds = { x: 100, y: 120, width: 900, height: 450 };

        store.record('topo-1', 'mixer', bounds);

        const reloaded = createDetachedPanelBoundsStore({ filePath });
        expect(reloaded.getAll()).toEqual({ 'topo-1': { mixer: bounds } });
    });

    it('tolerates corrupt JSON without throwing', () => {
        const filePath = join(makeTempDir(), 'detached-panel-bounds.json');
        writeFileSync(filePath, '{not valid json', 'utf8');

        const store = createDetachedPanelBoundsStore({ filePath });
        expect(store.getAll()).toEqual({});
    });

    it('ignores invalid persisted bounds entries while keeping valid ones', () => {
        const filePath = join(makeTempDir(), 'detached-panel-bounds.json');
        writeFileSync(
            filePath,
            JSON.stringify({
                'topo-valid': {
                    mixer: { x: 10, y: 20, width: 600, height: 300 },
                    editor: { x: 10, y: 20, width: -5, height: 300 },
                },
                'topo-bad': {
                    device: { x: 'nope', y: 0, width: 500, height: 400 },
                },
            }),
            'utf8'
        );

        const store = createDetachedPanelBoundsStore({ filePath });
        expect(store.getAll()).toEqual({
            'topo-valid': { mixer: { x: 10, y: 20, width: 600, height: 300 } },
        });
    });

    it('evicts the oldest topology when maxTopologies is exceeded', () => {
        const filePath = join(makeTempDir(), 'detached-panel-bounds.json');
        const store = createDetachedPanelBoundsStore({ filePath, maxTopologies: 3 });

        store.record('topo-1', 'mixer', { x: 10, y: 10, width: 600, height: 300 });
        store.record('topo-2', 'mixer', { x: 20, y: 20, width: 600, height: 300 });
        store.record('topo-3', 'mixer', { x: 30, y: 30, width: 600, height: 300 });
        store.record('topo-4', 'mixer', { x: 40, y: 40, width: 600, height: 300 });

        const all = store.getAll();
        expect(Object.keys(all)).toEqual(['topo-2', 'topo-3', 'topo-4']);
        const persisted: unknown = JSON.parse(readFileSync(filePath, 'utf8'));
        expect(persisted).toEqual({
            'topo-2': { mixer: { x: 20, y: 20, width: 600, height: 300 } },
            'topo-3': { mixer: { x: 30, y: 30, width: 600, height: 300 } },
            'topo-4': { mixer: { x: 40, y: 40, width: 600, height: 300 } },
        });
    });
});

describe('createDetachedPanelWindowManager', () => {
    it('builds hardened BrowserWindow options for every detached panel id', () => {
        const filePath = join(makeTempDir(), 'bounds.json');
        const boundsStore = createDetachedPanelBoundsStore({ filePath });
        const manager = createDetachedPanelWindowManager({ getDisplays: () => [PRIMARY_DISPLAY], boundsStore });

        for (const panelId of DETACHED_PANEL_IDS) {
            const options = manager.getWindowOpenOptions(panelId);
            expect(options).toMatchObject({
                minWidth: DETACHED_PANEL_DEFAULTS[panelId].minWidth,
                minHeight: DETACHED_PANEL_DEFAULTS[panelId].minHeight,
                title: DETACHED_PANEL_DEFAULTS[panelId].title,
                backgroundColor: '#0a0a0a',
                autoHideMenuBar: true,
                webPreferences: {
                    sandbox: true,
                    contextIsolation: true,
                    nodeIntegration: false,
                    backgroundThrottling: false,
                },
            });
        }
    });

    it('installs navigation and window-open lockdowns on registered child windows', () => {
        const boundsStore = createDetachedPanelBoundsStore({ filePath: '' });
        const manager = createDetachedPanelWindowManager({ getDisplays: () => [PRIMARY_DISPLAY], boundsStore });
        const child = createFakeChildWindow({ x: 100, y: 100, width: 800, height: 400 });

        manager.registerChildWindow('mixer', child);

        expect(child.triggerWillNavigate('https://evil.example/').defaultPrevented).toBe(true);
        expect(child.triggerWindowOpen('https://evil.example/')).toEqual({ action: 'deny' });
    });

    it('debounces move/resize persistence, flushes on close, and cleans up on closed', () => {
        const filePath = join(makeTempDir(), 'bounds.json');
        const boundsStore = createDetachedPanelBoundsStore({ filePath });
        const fakeTimers = createFakeTimers();
        const displays = [PRIMARY_DISPLAY];
        const topologyKey = computeDisplayTopologyKey(displays);

        const manager = createDetachedPanelWindowManager({
            getDisplays: () => displays,
            boundsStore,
            timers: fakeTimers.timers,
            persistDebounceMs: 150,
        });
        const child = createFakeChildWindow({ x: 100, y: 100, width: 800, height: 400 });
        manager.registerChildWindow('editor', child);

        child.setCurrentBounds({ x: 150, y: 140, width: 850, height: 420 });
        child.emit('move');
        expect(boundsStore.getAll()).toEqual({});
        expect(fakeTimers.pendingCount()).toBe(1);

        child.setCurrentBounds({ x: 150, y: 140, width: 920, height: 460 });
        child.emit('resize');
        expect(fakeTimers.pendingCount()).toBe(1);

        fakeTimers.flushAll();
        expect(boundsStore.getAll()[topologyKey]?.editor).toEqual({ x: 150, y: 140, width: 920, height: 460 });

        child.setCurrentBounds({ x: 200, y: 160, width: 940, height: 480 });
        child.emit('move');
        expect(fakeTimers.pendingCount()).toBe(1);

        child.emit('close');
        expect(fakeTimers.pendingCount()).toBe(0);
        expect(boundsStore.getAll()[topologyKey]?.editor).toEqual({ x: 200, y: 160, width: 940, height: 480 });

        child.emit('closed');
        expect(manager.isDetachedWindow(child)).toBe(false);
        expect(manager.getDetachedWebContents(child)).toBeUndefined();
    });

    it('supports focus, setTitle, close, closeAll, and window tracking', () => {
        const boundsStore = createDetachedPanelBoundsStore({ filePath: '' });
        const manager = createDetachedPanelWindowManager({ getDisplays: () => [PRIMARY_DISPLAY], boundsStore });
        const mixer = createFakeChildWindow({ x: 100, y: 100, width: 800, height: 400 });
        const device = createFakeChildWindow({ x: 200, y: 120, width: 900, height: 500 });

        expect(manager.focus('mixer')).toBe(false);
        expect(manager.close('mixer')).toBe(false);
        expect(manager.setTitle('mixer', 'Mixer — Track 1')).toBe(false);

        manager.registerChildWindow('mixer', mixer);
        manager.registerChildWindow('device', device);

        expect(manager.isDetachedWindow(mixer)).toBe(true);
        expect(manager.getDetachedWebContents(mixer)).toBe(mixer.webContents);
        expect(manager.isDetachedWindow({})).toBe(false);
        expect(manager.getDetachedWebContents({})).toBeUndefined();

        mixer.setMinimized(true);
        expect(manager.focus('mixer')).toBe(true);
        expect(mixer.restoreSpy).toHaveBeenCalledOnce();
        expect(mixer.showSpy).toHaveBeenCalledOnce();
        expect(mixer.focusSpy).toHaveBeenCalledOnce();

        expect(manager.setTitle('mixer', 'Sourdaw — Mixer (Track 1)')).toBe(true);
        expect(mixer.setTitleSpy).toHaveBeenCalledWith('Sourdaw — Mixer (Track 1)');

        expect(manager.close('mixer')).toBe(true);
        expect(mixer.closeSpy).toHaveBeenCalledOnce();
        expect(manager.isDetachedWindow(mixer)).toBe(false);

        manager.closeAll();
        expect(device.closeSpy).toHaveBeenCalledOnce();
        expect(manager.isDetachedWindow(device)).toBe(false);
    });

    it('closes the previous child window and cancels its pending timer when re-registering a panelId', () => {
        const fakeTimers = createFakeTimers();
        const boundsStore = createDetachedPanelBoundsStore({ filePath: '' });
        const manager = createDetachedPanelWindowManager({
            getDisplays: () => [PRIMARY_DISPLAY],
            boundsStore,
            timers: fakeTimers.timers,
            persistDebounceMs: 150,
        });

        const first = createFakeChildWindow({ x: 100, y: 100, width: 800, height: 400 });
        const second = createFakeChildWindow({ x: 200, y: 150, width: 900, height: 450 });

        manager.registerChildWindow('mixer', first);
        first.emit('move');
        expect(fakeTimers.pendingCount()).toBe(1);

        manager.registerChildWindow('mixer', second);

        expect(first.closeSpy).toHaveBeenCalledOnce();
        expect(fakeTimers.pendingCount()).toBe(0);
        expect(manager.isDetachedWindow(first)).toBe(false);
        expect(manager.isDetachedWindow(second)).toBe(true);
        expect(manager.getDetachedWebContents(second)).toBe(second.webContents);

        expect(manager.setTitle('mixer', 'Mixer — New')).toBe(true);
        expect(second.setTitleSpy).toHaveBeenCalledWith('Mixer — New');
        expect(first.setTitleSpy).not.toHaveBeenCalled();
    });

    it('reclamps off-screen open windows back onto visible displays', () => {
        let displays: DisplayWorkArea[] = [PRIMARY_DISPLAY, SECONDARY_DISPLAY];
        const boundsStore = createDetachedPanelBoundsStore({ filePath: '' });
        const manager = createDetachedPanelWindowManager({ getDisplays: () => displays, boundsStore });

        const offScreenEditor = createFakeChildWindow({ x: 2100, y: 100, width: 1080, height: 560 });
        const onScreenMixer = createFakeChildWindow({ x: 120, y: 120, width: 900, height: 400 });
        manager.registerChildWindow('editor', offScreenEditor);
        manager.registerChildWindow('mixer', onScreenMixer);

        displays = [PRIMARY_DISPLAY];
        manager.reclampAllToVisibleDisplays();

        expect(offScreenEditor.setBoundsSpy).toHaveBeenCalledWith({
            x: PRIMARY_DISPLAY.workArea.x + PRIMARY_DISPLAY.workArea.width - 1080,
            y: 100,
            width: 1080,
            height: 560,
        });
        expect(onScreenMixer.setBoundsSpy).not.toHaveBeenCalled();
    });
});
