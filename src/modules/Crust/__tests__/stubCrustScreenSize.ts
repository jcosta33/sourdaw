import { vi } from 'vitest';

/** Gives every screen a size of its own, which jsdom lays nothing out to measure. */
export function stubCrustScreenSize(size: { width: number; height: number }): void {
    class ResizeObserverStub {
        constructor(private readonly report: (entries: { contentRect: { width: number; height: number } }[]) => void) {}
        observe(): void {
            this.report([{ contentRect: size }]);
        }
        disconnect(): void {}
    }

    vi.stubGlobal('ResizeObserver', ResizeObserverStub);
}
