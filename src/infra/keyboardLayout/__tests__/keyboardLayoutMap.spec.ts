import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const loggerWarn = vi.hoisted(() => vi.fn());

vi.mock('../../logger/appLogger', () => ({
    logger: { warn: loggerWarn },
}));

const loadModule = () => import('../keyboardLayoutMap');

function stubNavigatorKeyboard(getLayoutMap: () => Promise<Map<string, string>>): void {
    Object.defineProperty(navigator, 'keyboard', {
        configurable: true,
        value: { getLayoutMap },
    });
}

describe('keyboardLayoutMap', () => {
    beforeEach(() => {
        vi.resetModules();
        loggerWarn.mockClear();
    });

    afterEach(() => {
        Reflect.deleteProperty(navigator, 'keyboard');
    });

    it('loads the layout map, updates currentKeyboardLayoutMap, and notifies subscribers', async () => {
        const azerty = new Map([
            ['KeyQ', 'a'],
            ['Digit1', '&'],
        ]);
        stubNavigatorKeyboard(() => Promise.resolve(azerty));
        const { currentKeyboardLayoutMap, loadKeyboardLayoutMap, subscribeKeyboardLayoutMap } = await loadModule();
        const listener = vi.fn();
        subscribeKeyboardLayoutMap(listener);

        await loadKeyboardLayoutMap();

        expect(currentKeyboardLayoutMap()).toBe(azerty);
        expect(listener).toHaveBeenCalledTimes(1);
    });

    it('coalesces concurrent loadKeyboardLayoutMap calls onto a single getLayoutMap request', async () => {
        let resolveMap: (value: Map<string, string>) => void = () => undefined;
        const pending = new Promise<Map<string, string>>((resolve) => {
            resolveMap = resolve;
        });
        const getLayoutMap = vi.fn(() => pending);
        stubNavigatorKeyboard(getLayoutMap);
        const { currentKeyboardLayoutMap, loadKeyboardLayoutMap, subscribeKeyboardLayoutMap } = await loadModule();
        const listener = vi.fn();
        subscribeKeyboardLayoutMap(listener);

        const first = loadKeyboardLayoutMap();
        const second = loadKeyboardLayoutMap();

        expect(first).toBe(second);
        expect(getLayoutMap).toHaveBeenCalledTimes(1);

        const azerty = new Map([['KeyQ', 'a']]);
        resolveMap(azerty);
        await Promise.all([first, second]);

        expect(currentKeyboardLayoutMap()).toBe(azerty);
        expect(listener).toHaveBeenCalledTimes(1);
    });

    it('does not re-notify subscribers when a later load resolves to identical entries', async () => {
        const azertyEntries: [string, string][] = [
            ['KeyQ', 'a'],
            ['Digit1', '&'],
        ];
        stubNavigatorKeyboard(() => Promise.resolve(new Map(azertyEntries)));
        const { currentKeyboardLayoutMap, loadKeyboardLayoutMap, subscribeKeyboardLayoutMap } = await loadModule();
        const listener = vi.fn();
        subscribeKeyboardLayoutMap(listener);

        await loadKeyboardLayoutMap();
        expect(listener).toHaveBeenCalledTimes(1);
        const firstMap = currentKeyboardLayoutMap();

        stubNavigatorKeyboard(() => Promise.resolve(new Map(azertyEntries)));
        await loadKeyboardLayoutMap();

        expect(listener).toHaveBeenCalledTimes(1);
        expect(currentKeyboardLayoutMap()).toBe(firstMap);
    });

    it('updates currentKeyboardLayoutMap and notifies subscribers when entries change', async () => {
        stubNavigatorKeyboard(() => Promise.resolve(new Map([['KeyQ', 'a']])));
        const { currentKeyboardLayoutMap, loadKeyboardLayoutMap, subscribeKeyboardLayoutMap } = await loadModule();
        const listener = vi.fn();
        subscribeKeyboardLayoutMap(listener);

        await loadKeyboardLayoutMap();
        expect(currentKeyboardLayoutMap()?.get('KeyQ')).toBe('a');
        expect(listener).toHaveBeenCalledTimes(1);

        const qwertz = new Map([
            ['KeyQ', 'q'],
            ['KeyY', 'z'],
        ]);
        stubNavigatorKeyboard(() => Promise.resolve(qwertz));
        await loadKeyboardLayoutMap();

        expect(currentKeyboardLayoutMap()).toBe(qwertz);
        expect(listener).toHaveBeenCalledTimes(2);
    });

    it(
        'keeps the map unchanged, warns once across repeated failures, and warns again after a later success',
        async () => {
        const failure = new Error('permission denied');
        stubNavigatorKeyboard(() => Promise.reject(failure));
        const { currentKeyboardLayoutMap, loadKeyboardLayoutMap, subscribeKeyboardLayoutMap } = await loadModule();
        const listener = vi.fn();
        subscribeKeyboardLayoutMap(listener);

        await loadKeyboardLayoutMap();
        await loadKeyboardLayoutMap();

        expect(currentKeyboardLayoutMap()).toBeNull();
        expect(listener).not.toHaveBeenCalled();
        expect(loggerWarn).toHaveBeenCalledTimes(1);

        const loaded = new Map([['KeyA', 'q']]);
        stubNavigatorKeyboard(() => Promise.resolve(loaded));
        await loadKeyboardLayoutMap();

        expect(currentKeyboardLayoutMap()).toBe(loaded);
        expect(listener).toHaveBeenCalledTimes(1);

        stubNavigatorKeyboard(() => Promise.reject(failure));
        await loadKeyboardLayoutMap();

        expect(currentKeyboardLayoutMap()).toBe(loaded);
        expect(listener).toHaveBeenCalledTimes(1);
        expect(loggerWarn).toHaveBeenCalledTimes(2);
    });

    it('leaves currentKeyboardLayoutMap unchanged without throwing when navigator.keyboard is absent', async () => {
        Reflect.deleteProperty(navigator, 'keyboard');
        const { currentKeyboardLayoutMap, loadKeyboardLayoutMap, subscribeKeyboardLayoutMap } = await loadModule();
        const listener = vi.fn();
        subscribeKeyboardLayoutMap(listener);

        await expect(loadKeyboardLayoutMap()).resolves.toBeUndefined();
        expect(currentKeyboardLayoutMap()).toBeNull();
        expect(listener).not.toHaveBeenCalled();
        expect(loggerWarn).not.toHaveBeenCalled();
    });

    it('stops notifying a listener after unsubscribe is called', async () => {
        stubNavigatorKeyboard(() => Promise.resolve(new Map([['KeyQ', 'a']])));
        const { loadKeyboardLayoutMap, subscribeKeyboardLayoutMap } = await loadModule();
        const listener = vi.fn();
        const unsubscribe = subscribeKeyboardLayoutMap(listener);

        await loadKeyboardLayoutMap();
        expect(listener).toHaveBeenCalledTimes(1);

        unsubscribe();
        stubNavigatorKeyboard(() => Promise.resolve(new Map([['KeyQ', 'q']])));
        await loadKeyboardLayoutMap();

        expect(listener).toHaveBeenCalledTimes(1);
    });
});
