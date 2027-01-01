/**
 * The whole roll with the real stores, grid renderer and frame scheduler. Zoom 1 draws a beat 40px wide.
 */
import { act, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { type Clip, defaultTrackState, trackStore } from '#/modules/Arrangement/stores';
import { createTrack } from '#/modules/Arrangement/useCases';
import { defaultTransportState, playheadPositionRef, transportStore } from '#/modules/Transport/stores';

import { bareClipEditor } from '../../../../../__tests__/pianoRollEditor';
import { PianoRoll } from '../../PianoRoll';

const toolbar = vi.hoisted((): { changeZoom: ((zoom: number) => void) | null } => ({ changeZoom: null }));

vi.mock('../../PianoRollToolbar', () => ({
    PianoRollToolbar: ({ onZoomChange }: { onZoomChange: (zoom: number) => void }) => {
        toolbar.changeZoom = onZoomChange;
        return <div />;
    },
}));

vi.mock('../../../../hooks/usePianoRollInteractions', () => ({
    usePianoRollInteractions: vi.fn(() => ({
        handleMouseDown: vi.fn(),
        handleMouseMove: vi.fn(),
        handleMouseUp: vi.fn(),
        handleDoubleClick: vi.fn(),
        handleKeyDown: vi.fn(),
        handleContextMenu: vi.fn(),
        ctxMenu: null,
        setCtxMenu: vi.fn(),
        hoverCursor: 'crosshair',
    })),
}));

let frames: FrameRequestCallback[] = [];

function runFrame(): void {
    const due = frames;
    frames = [];
    act(() => {
        for (const frame of due) {
            frame(0);
        }
    });
}

function makeClip(overrides: Partial<Clip>): Clip {
    return {
        id: 'clip-1',
        trackId: 'track-1',
        name: 'Clip 1',
        type: 'midi',
        startBeat: 8,
        endBeat: 24,
        fadeInBeats: 0,
        fadeOutBeats: 0,
        gain: 1,
        color: '#00aaff',
        locked: false,
        muted: false,
        ...overrides,
    };
}

function seedClips(...clips: Clip[]): void {
    const track = createTrack({ id: 'track-1', name: 'Track 1', kind: 'midi', withoutDefaultDevice: true });
    trackStore.set({ ...defaultTrackState, tracks: [{ ...track, clips }] });
}

function stopAt(playheadPosition: number): void {
    act(() => {
        transportStore.set({ ...defaultTransportState, isPlaying: false, playheadPosition });
    });
}

function renderRoll(openedClipIds?: string[]) {
    const view = render(
        <PianoRoll
            editor={bareClipEditor}
            clipId="clip-1"
            trackId="track-1"
            openedClipIds={openedClipIds}
            selectedNoteIds={new Set<string>()}
            onSelectedNoteIdsChange={vi.fn()}
        />
    );
    const line = view.container.querySelector('[data-song-playhead]');
    if (!(line instanceof HTMLElement)) {
        throw new TypeError('piano roll playhead not rendered');
    }
    return { ...view, line };
}

function lineX(line: HTMLElement): number {
    const match = /translate3d\((-?[\d.]+)px/.exec(line.style.transform);
    return Number(match?.[1]);
}

describe('PianoRoll playhead', () => {
    beforeEach(() => {
        frames = [];
        toolbar.changeZoom = null;
        vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback): number => frames.push(callback));
        vi.stubGlobal('cancelAnimationFrame', vi.fn());
        vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(800);
        playheadPositionRef.current = 0;
        transportStore.set(defaultTransportState);
        seedClips(makeClip({}));
    });

    afterEach(() => {
        trackStore.set(defaultTrackState);
        transportStore.set(defaultTransportState);
        playheadPositionRef.current = 0;
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
    });

    it("stands at the clip's own beat for a clip that starts later in the song", () => {
        stopAt(10);

        const { line } = renderRoll();

        expect(line).toBeVisible();
        expect(lineX(line)).toBe(80);
    });

    it('counts the trimmed head of a clip', () => {
        seedClips(makeClip({ midiOffsetBeats: 3 }));
        stopAt(10);

        const { line } = renderRoll();

        expect(lineX(line)).toBe(200);
    });

    it('jumps back with the sound in the second pass of a looped clip', () => {
        seedClips(makeClip({ loopEnabled: true, loopLength: 4 }));
        stopAt(13);

        const { line } = renderRoll();

        expect(lineX(line)).toBe(40);
    });

    it.each([4, 24])("is hidden at song beat %s, outside the clip's span", (songBeat) => {
        stopAt(songBeat);

        const { line } = renderRoll();

        expect(line).not.toBeVisible();
    });

    it('aligns with the negative-beat audible origin on a whole-loop trimmed clip', () => {
        seedClips(makeClip({ startBeat: 4, endBeat: 12, loopEnabled: true, loopLength: 4, loopOriginBeat: 0 }));
        stopAt(4.5);

        const { line } = renderRoll();

        expect(line).toBeVisible();
        expect(lineX(line)).toBe(20);
    });

    it('follows the main clip when another clip is listed and opened ahead of it', () => {
        seedClips(makeClip({ id: 'clip-2', startBeat: 0 }), makeClip({}));
        stopAt(10);

        const { line } = renderRoll(['clip-2', 'clip-1']);

        expect(lineX(line)).toBe(80);
    });

    it('follows the clip the roll is changed to while stopped', () => {
        seedClips(makeClip({}), makeClip({ id: 'clip-2', startBeat: 0 }));
        stopAt(10);
        const { line, rerender } = renderRoll();

        rerender(
            <PianoRoll
                editor={bareClipEditor}
                clipId="clip-2"
                trackId="track-1"
                selectedNoteIds={new Set<string>()}
                onSelectedNoteIdsChange={vi.fn()}
            />
        );

        expect(lineX(line)).toBe(400);
    });

    it('hides when its clip is deleted while stopped', () => {
        stopAt(10);
        const { line } = renderRoll();
        expect(line).toBeVisible();

        act(() => {
            seedClips();
        });

        expect(line).not.toBeVisible();
    });

    it('follows a clip that is moved while stopped', () => {
        stopAt(10);
        const { line } = renderRoll();

        act(() => {
            seedClips(makeClip({ startBeat: 9, endBeat: 25 }));
        });

        expect(lineX(line)).toBe(40);
    });

    it('follows zoom while stopped', () => {
        stopAt(10);
        const { line } = renderRoll();

        act(() => {
            toolbar.changeZoom?.(2);
        });

        expect(lineX(line)).toBe(160);
    });

    it('moves during playback without the grid or ruler being drawn again', () => {
        const context = document.createElement('canvas').getContext('2d');
        if (!context) {
            throw new TypeError('2d canvas context stub missing');
        }
        const draws = [
            vi.spyOn(context, 'drawImage'),
            vi.spyOn(context, 'fillRect'),
            vi.spyOn(context, 'fillText'),
            vi.spyOn(context, 'stroke'),
        ];
        const countDraws = (): number => draws.reduce((total, draw) => total + draw.mock.calls.length, 0);
        stopAt(8);
        const { line } = renderRoll();
        runFrame();
        runFrame();
        const drawnBeforePlayback = countDraws();
        expect(drawnBeforePlayback).toBeGreaterThan(0);

        act(() => {
            transportStore.set({ ...defaultTransportState, isPlaying: true, playheadPosition: 8 });
        });
        playheadPositionRef.current = 10;
        runFrame();
        expect(lineX(line)).toBe(80);
        playheadPositionRef.current = 11;
        runFrame();
        expect(lineX(line)).toBe(120);

        expect(countDraws()).toBe(drawnBeforePlayback);
    });
});
