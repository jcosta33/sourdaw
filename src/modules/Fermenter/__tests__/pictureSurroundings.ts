import { act } from '@testing-library/react';
import { vi } from 'vitest';

import { resetResolvedTokenCache } from '#/utils/UI/resolveToken';

/** A canvas picture's size and surroundings, which jsdom does not have, on fake frames and timers. */
export function stubPictureSurroundings() {
    const surroundings = {
        onScreen: true,
        forcedColors: false,
        resizeObservers: new Set<() => void>(),
    };

    class ResizeObserverStub {
        constructor(private readonly callback: () => void) {}
        observe(): void {
            surroundings.resizeObservers.add(this.callback);
        }
        unobserve(): void {}
        disconnect(): void {
            surroundings.resizeObservers.delete(this.callback);
        }
    }

    class IntersectionObserverStub {
        constructor(private readonly callback: (entries: { isIntersecting: boolean }[]) => void) {}
        observe(): void {
            this.callback([{ isIntersecting: surroundings.onScreen }]);
        }
        disconnect(): void {}
    }

    vi.useFakeTimers({
        toFake: [
            'setTimeout',
            'clearTimeout',
            'setInterval',
            'clearInterval',
            'requestAnimationFrame',
            'cancelAnimationFrame',
        ],
    });
    vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(700);
    vi.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(260);
    vi.stubGlobal('ResizeObserver', ResizeObserverStub);
    vi.stubGlobal('IntersectionObserver', IntersectionObserverStub);
    vi.stubGlobal('matchMedia', (query: string) => ({
        media: query,
        matches: query === '(forced-colors: active)' && surroundings.forcedColors,
        addEventListener: () => {},
        removeEventListener: () => {},
    }));
    resetResolvedTokenCache();

    return surroundings;
}

export function advance(milliseconds: number): void {
    act(() => {
        vi.advanceTimersByTime(milliseconds);
    });
}
