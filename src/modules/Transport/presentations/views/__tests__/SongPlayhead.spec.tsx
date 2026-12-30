import { act, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { defaultTransportState } from '../../../models/TransportState';
import { playheadPositionRef } from '../../../stores/playheadPositionRef';
import { transportStore } from '../../../stores/transportStore';
import { SongPlayhead } from '../SongPlayhead';

const scheduler = vi.hoisted(() => ({ callbacks: new Map<string, () => void>() }));

vi.mock('#/utils/DOM/AnimationScheduler', () => ({
    animationScheduler: {
        register: (id: string, callback: () => void) => {
            scheduler.callbacks.set(id, callback);
        },
        unregister: (id: string) => {
            scheduler.callbacks.delete(id);
        },
    },
}));

const PIXELS_PER_BEAT = 10;
const resolveX = (songBeat: number): number => songBeat * PIXELS_PER_BEAT;

function stopAt(playheadPosition: number): void {
    transportStore.set({ ...defaultTransportState, isPlaying: false, playheadPosition });
}

function play(): void {
    transportStore.set({ ...defaultTransportState, isPlaying: true });
}

function renderPlayhead(resolve: (songBeat: number) => number | null = resolveX) {
    const view = render(<SongPlayhead resolveX={resolve} />);
    const line = view.container.querySelector('[data-song-playhead]');
    if (!(line instanceof HTMLElement)) {
        throw new TypeError('song playhead not rendered');
    }
    return { ...view, line };
}

function lineX(line: HTMLElement): number {
    const match = /translate3d\((-?[\d.]+)px/.exec(line.style.transform);
    return Number(match?.[1]);
}

function runFrame(): void {
    for (const callback of scheduler.callbacks.values()) {
        callback();
    }
}

describe('SongPlayhead', () => {
    beforeEach(() => {
        scheduler.callbacks.clear();
        playheadPositionRef.current = 0;
        stopAt(0);
    });

    afterEach(() => {
        vi.unstubAllGlobals();
        transportStore.set(defaultTransportState);
        playheadPositionRef.current = 0;
    });

    it('stands where the stopped song stands, out of the accessibility tree', () => {
        stopAt(4);
        const { line } = renderPlayhead();

        expect(line).toBeVisible();
        expect(lineX(line)).toBe(40);
        expect(line).toHaveAttribute('aria-hidden', 'true');
    });

    it('opts the line, and the head inside it, out of forced colours', () => {
        const { line } = renderPlayhead();

        expect(line).toHaveClass('forced-color-adjust-none');
        expect(line.firstElementChild).not.toBeNull();
    });

    it('moves after a seek while stopped, before the live position is published', () => {
        stopAt(4);
        const { line } = renderPlayhead();

        act(() => {
            stopAt(12);
        });

        expect(lineX(line)).toBe(120);
    });

    it('follows the live position frame by frame while playing', () => {
        const { line } = renderPlayhead();
        act(() => {
            play();
        });

        playheadPositionRef.current = 2;
        runFrame();
        expect(lineX(line)).toBe(20);

        playheadPositionRef.current = 3;
        runFrame();
        expect(lineX(line)).toBe(30);
    });

    it('hides where there is no place for it and shows again', () => {
        const { line } = renderPlayhead((songBeat) => {
            if (songBeat >= 8) {
                return null;
            }
            return resolveX(songBeat);
        });

        act(() => {
            stopAt(9);
        });
        expect(line).not.toBeVisible();

        act(() => {
            stopAt(2);
        });
        expect(line).toBeVisible();
        expect(lineX(line)).toBe(20);
    });

    it('repaints after a render with a new mapping while stopped', () => {
        stopAt(4);
        const { line, rerender } = renderPlayhead();

        rerender(<SongPlayhead resolveX={(songBeat) => songBeat * 25} />);

        expect(lineX(line)).toBe(100);
    });

    it('runs no frame callback while stopped, after playing, or once unmounted', () => {
        const { unmount } = renderPlayhead();
        expect(scheduler.callbacks.size).toBe(0);

        act(() => {
            play();
        });
        expect(scheduler.callbacks.size).toBe(1);

        act(() => {
            stopAt(1);
        });
        expect(scheduler.callbacks.size).toBe(0);

        act(() => {
            play();
        });
        unmount();
        expect(scheduler.callbacks.size).toBe(0);
    });

    it('does not write the element again for the same device pixel', () => {
        vi.stubGlobal('devicePixelRatio', 1);
        const { line } = renderPlayhead();
        act(() => {
            play();
        });
        playheadPositionRef.current = 2;
        runFrame();
        const observer = new MutationObserver(() => undefined);
        observer.observe(line, { attributes: true });

        playheadPositionRef.current = 2.01;
        runFrame();
        expect(observer.takeRecords()).toHaveLength(0);

        playheadPositionRef.current = 2.2;
        runFrame();
        expect(observer.takeRecords()).not.toHaveLength(0);
        expect(lineX(line)).toBe(22);
        observer.disconnect();
    });

    it('rounds to half pixels on a screen with two device pixels per pixel', () => {
        vi.stubGlobal('devicePixelRatio', 2);
        stopAt(1.234);

        const { line } = renderPlayhead();

        expect(lineX(line)).toBe(12.5);
    });
});
