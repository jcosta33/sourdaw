import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { registerProjectSlotProjections } from '#/app/registerProjectSlotProjections';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { type Clip, trackStore } from '#/modules/Arrangement/stores';
import { createTrack } from '#/modules/Arrangement/useCases';
import { clearUndoHistory, redo, undo } from '#/modules/Command/useCases';
import {
    createCrdtDoc,
    projectCrdtToStores,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
    setupProjectionBridge,
} from '#/modules/CrdtDocument/useCases';
import { defaultMidiStoreState, midiStore } from '#/modules/MIDI/stores';

import { CCLane } from '../CCLane';
import { PitchBendLane } from '../PitchBendLane';

const TRACK_ID = 'track-1';
const CLIP_ID = 'clip-1';
const BEAT_WIDTH = 40;

type ClipOverrides = Partial<Clip> & Pick<Clip, 'startBeat' | 'endBeat'>;

function makeClip(overrides: ClipOverrides): Clip {
    return {
        id: CLIP_ID,
        trackId: TRACK_ID,
        name: 'Clip 1',
        type: 'midi',
        fadeInBeats: 0,
        fadeOutBeats: 0,
        gain: 1,
        color: '#00aaff',
        locked: false,
        muted: false,
        ...overrides,
    };
}

function seedClip(clipOverrides: ClipOverrides): void {
    const track = {
        ...createTrack({ id: TRACK_ID, name: 'MIDI', kind: 'midi', withoutDefaultDevice: true }),
        clips: [makeClip(clipOverrides)],
    };
    act(() => {
        trackStore.set({ tracks: [track], selectedTrackId: TRACK_ID, ghostClips: [] });
        flushAutomergeStorageWrites();
    });
}

function makeScrollRef(): { current: HTMLDivElement } {
    return { current: document.createElement('div') };
}

describe('trimmed-loop CC and pitch-bend lanes', () => {
    let stopProjectionBridge: () => void;

    beforeEach(() => {
        fillActionDispatchRegisteredPorts();
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('trimmed-loop-control-points');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        registerProjectSlotProjections();
        stopProjectionBridge = setupProjectionBridge();
        projectCrdtToStores({ resetProjections: true });
        clearUndoHistory();
        vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 800, 148));
    });

    afterEach(() => {
        cleanup();
        flushAutomergeStorageWrites();
        stopProjectionBridge();
        clearUndoHistory();
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
        vi.restoreAllMocks();
    });

    describe.each([
        {
            kind: 'CCLane' as const,
            selector: '[data-cc-point="true"]',
            seedPoint: (beat: number) => {
                act(() => {
                    midiStore.set({
                        ...defaultMidiStoreState,
                        ccByClipId: {
                            [CLIP_ID]: [{ id: 'pt-1', controller: 1, value: 64, beat, channel: 0 }],
                        },
                    });
                    flushAutomergeStorageWrites();
                });
            },
            readPoints: () => midiStore.value?.ccByClipId[CLIP_ID] ?? [],
            renderLane: (scrollRef: { current: HTMLDivElement }) =>
                render(<CCLane clipId={CLIP_ID} controller={1} beatWidth={BEAT_WIDTH} contentWidth={800} scrollRef={scrollRef} />),
        },
        {
            kind: 'PitchBendLane' as const,
            selector: '[data-pb-point="true"]',
            seedPoint: (beat: number) => {
                act(() => {
                    midiStore.set({
                        ...defaultMidiStoreState,
                        pitchBendByClipId: {
                            [CLIP_ID]: [{ id: 'pt-1', value: 0, beat, channel: 0 }],
                        },
                    });
                    flushAutomergeStorageWrites();
                });
            },
            readPoints: () => midiStore.value?.pitchBendByClipId[CLIP_ID] ?? [],
            renderLane: (scrollRef: { current: HTMLDivElement }) =>
                render(<PitchBendLane clipId={CLIP_ID} beatWidth={BEAT_WIDTH} contentWidth={800} scrollRef={scrollRef} />),
        },
    ])('$kind', ({ selector, seedPoint, readPoints, renderLane }) => {
        it('renders a point at -3.5 at left 20px for a whole-loop trimmed clip', () => {
            seedClip({
                startBeat: 4,
                endBeat: 12,
                loopEnabled: true,
                loopOriginBeat: 0,
                loopLength: 4,
                midiOffsetBeats: 0,
            });
            seedPoint(-3.5);

            const { container } = renderLane(makeScrollRef());
            const handle = container.querySelector<HTMLElement>(selector);
            expect(handle?.style.left).toBe('20px');
        });

        it('inserts at -3.5 on click at x=20 and at -4 on click at x=0', () => {
            seedClip({
                startBeat: 4,
                endBeat: 12,
                loopEnabled: true,
                loopOriginBeat: 0,
                loopLength: 4,
                midiOffsetBeats: 0,
            });

            renderLane(makeScrollRef());
            const toolbar = screen.getByRole('toolbar');

            fireEvent.click(toolbar, { clientX: 20, clientY: 80 });
            act(() => flushAutomergeStorageWrites());
            expect(readPoints().map((point) => point.beat)).toEqual([-3.5]);

            fireEvent.click(toolbar, { clientX: 0, clientY: 80 });
            act(() => flushAutomergeStorageWrites());
            expect(readPoints().map((point) => point.beat)).toEqual([-3.5, -4]);
        });

        it('drags point -3.5 right by 40px to -2.5 with identity-preserving undo/redo and clamps left drags to -4', async () => {
            seedClip({
                startBeat: 4,
                endBeat: 12,
                loopEnabled: true,
                loopOriginBeat: 0,
                loopLength: 4,
                midiOffsetBeats: 0,
            });
            seedPoint(-3.5);

            const { container } = renderLane(makeScrollRef());
            const getHandle = (): HTMLElement => {
                const handle = container.querySelector<HTMLElement>(selector);
                if (!handle) {
                    throw new Error(`Expected point handle matching ${selector}`);
                }
                return handle;
            };

            fireEvent.pointerDown(getHandle(), { pointerId: 1, button: 0, clientX: 20, clientY: 80 });
            fireEvent.pointerMove(getHandle(), { pointerId: 1, clientX: 60, clientY: 80 });
            fireEvent.pointerUp(getHandle(), { pointerId: 1, clientX: 60, clientY: 80 });
            act(() => flushAutomergeStorageWrites());

            expect(readPoints()).toHaveLength(1);
            expect(readPoints()[0]?.id).toBe('pt-1');
            expect(readPoints()[0]?.beat).toBe(-2.5);
            expect(getHandle().style.left).toBe('60px');

            await act(async () => {
                await expect(undo()).resolves.toEqual({ headConsumed: true });
                flushAutomergeStorageWrites();
            });
            expect(readPoints()[0]?.id).toBe('pt-1');
            expect(readPoints()[0]?.beat).toBe(-3.5);
            expect(getHandle().style.left).toBe('20px');

            await act(async () => {
                await redo();
                flushAutomergeStorageWrites();
            });
            expect(readPoints()[0]?.id).toBe('pt-1');
            expect(readPoints()[0]?.beat).toBe(-2.5);
            expect(getHandle().style.left).toBe('60px');

            fireEvent.pointerDown(getHandle(), { pointerId: 2, button: 0, clientX: 60, clientY: 80 });
            fireEvent.pointerMove(getHandle(), { pointerId: 2, clientX: -200, clientY: 80 });
            fireEvent.pointerUp(getHandle(), { pointerId: 2, clientX: -200, clientY: 80 });
            act(() => flushAutomergeStorageWrites());

            expect(readPoints()[0]?.beat).toBe(-4);
            expect(getHandle().style.left).toBe('0px');
        });

        it('keeps originBeat = -4 and paints -3.5 at left 20px for a whole-loop + fractional trim', () => {
            seedClip({
                startBeat: 5,
                endBeat: 12,
                loopEnabled: true,
                loopOriginBeat: 0,
                loopLength: 4,
                midiOffsetBeats: 1,
            });
            seedPoint(-3.5);

            const { container } = renderLane(makeScrollRef());
            expect(container.querySelector<HTMLElement>(selector)?.style.left).toBe('20px');
        });

        it('keeps originBeat = 0, paints 0.5 at left 20px, and clamps click at x=0 to 0 for a sub-loop fractional trim', () => {
            seedClip({
                startBeat: 1,
                endBeat: 12,
                loopEnabled: true,
                loopOriginBeat: 0,
                loopLength: 4,
                midiOffsetBeats: 1,
            });
            seedPoint(0.5);

            const { container } = renderLane(makeScrollRef());
            expect(container.querySelector<HTMLElement>(selector)?.style.left).toBe('20px');

            fireEvent.click(screen.getByRole('toolbar'), { clientX: 0, clientY: 80 });
            act(() => flushAutomergeStorageWrites());
            expect(readPoints().map((point) => point.beat)).toContain(0);
        });
    });
});
