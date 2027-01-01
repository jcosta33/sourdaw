import { act, fireEvent, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi, type MockInstance } from 'vitest';

import { resetResolvedTokenCache } from '#/utils/UI/resolveToken';

import { DEFAULT_PATCH, type ProofPatch, type ProofPatchEdit } from '../../../models/ProofPatch';
import {
    EQ_HIGH_PASS,
    EQ_PEAK,
    clampEqFreq,
    clampEqGain,
    computeEqScaleRange,
    eqBandHandleDb,
    eqFreqToX,
    eqGainToY,
    eqXToFreq,
    eqYToGain,
} from '../../helpers/proofEqResponseMath';
import { ProofEqTabPicture } from '../ProofEqTabPicture';

const WIDTH = 880;
const HEIGHT = 420;
const DEFAULT_FULL_RANGE = computeEqScaleRange(DEFAULT_PATCH.eqBands).full;

type PointerCaptureSpy = {
    capturedPointerId: number | null;
    events: string[];
};

const installPointerCaptureSpy = (element: HTMLElement): PointerCaptureSpy => {
    const state: PointerCaptureSpy = { capturedPointerId: null, events: [] };
    Object.defineProperty(element, 'setPointerCapture', {
        configurable: true,
        value: vi.fn((pointerId: number) => {
            state.capturedPointerId = pointerId;
            state.events.push(`set:${pointerId}`);
        }),
    });
    Object.defineProperty(element, 'releasePointerCapture', {
        configurable: true,
        value: vi.fn((pointerId: number) => {
            if (state.capturedPointerId === pointerId) {
                state.capturedPointerId = null;
            }
            state.events.push(`release:${pointerId}`);
        }),
    });
    return state;
};

const getCanvas = (container: HTMLElement): HTMLCanvasElement => {
    const canvas = container.querySelector('canvas');
    if (!(canvas instanceof HTMLCanvasElement)) {
        throw new TypeError('Expected a ProofEqTabPicture canvas');
    }
    installPointerCaptureSpy(canvas);
    return canvas;
};

const setDocumentVisibility = (state: DocumentVisibilityState): void => {
    Object.defineProperty(document, 'visibilityState', {
        configurable: true,
        value: state,
    });
};

const asEqBandsEdit = (edit: ProofPatchEdit | undefined): Extract<ProofPatchEdit, { key: 'eqBands' }> => {
    if (!edit || edit.key !== 'eqBands') {
        throw new TypeError('Expected an eqBands edit');
    }
    return edit;
};

const getSliderAt = (sliders: readonly HTMLElement[], index: number): HTMLElement => {
    const slider = sliders[index];
    if (!slider) {
        throw new Error(`Expected slider at index ${index}`);
    }
    return slider;
};

describe('ProofEqTabPicture — font after fonts load', () => {
    afterEach(() => {
        document.documentElement.style.removeProperty('--font-sans');
        resetResolvedTokenCache();
        Reflect.deleteProperty(document, 'fonts');
    });

    it('repaints its frequency labels in the app font once fonts finish loading', () => {
        document.documentElement.style.setProperty('--font-sans', 'Made Up Sans');
        resetResolvedTokenCache();
        const fonts = Object.assign(new EventTarget(), { status: 'loaded', ready: Promise.resolve() });
        Object.defineProperty(document, 'fonts', { configurable: true, value: fonts });
        const ctx = document.createElement('canvas').getContext('2d');
        if (!ctx) {
            throw new Error('expected the 2d canvas stub');
        }
        render(
            <ProofEqTabPicture
                patch={DEFAULT_PATCH}
                selectedBandIndex={2}
                width={WIDTH}
                height={HEIGHT}
                gestureOwner={0}
                onPatchChange={vi.fn()}
                onSelectBand={vi.fn()}
            />
        );
        expect(ctx.font).toContain('Made Up Sans');

        document.documentElement.style.setProperty('--font-sans', 'Later Sans');
        resetResolvedTokenCache();
        ctx.font = '';
        act(() => {
            fonts.dispatchEvent(new Event('loadingdone'));
        });

        expect(ctx.font).toContain('Later Sans');
    });
});

describe('ProofEqTabPicture', () => {
    it('should render', () => {
        const { container } = render(
            <ProofEqTabPicture
                patch={DEFAULT_PATCH}
                selectedBandIndex={2}
                width={WIDTH}
                height={HEIGHT}
                gestureOwner={0}
                onPatchChange={vi.fn()}
                onSelectBand={vi.fn()}
            />
        );
        expect(container.querySelector('canvas')).toBeTruthy();
    });

    describe('vertical drag on HP/LP bands', () => {
        const hpBand: ProofPatch['eqBands'][number] = {
            enabled: true,
            type: EQ_HIGH_PASS,
            channel: 0,
            freq: 30,
            gain: 0,
            q: 0.707,
        };
        const hpPatch: ProofPatch = {
            ...DEFAULT_PATCH,
            eqBands: DEFAULT_PATCH.eqBands.map((band, index) => (index === 0 ? hpBand : band)),
        };
        const hpFullRange = computeEqScaleRange(hpPatch.eqBands).full;
        const dotX = eqFreqToX(hpBand.freq, WIDTH);
        const dotY = eqGainToY(eqBandHandleDb(hpBand), HEIGHT, hpFullRange);

        const renderHp = () => {
            const onPatchChange = vi.fn<(edit: ProofPatchEdit) => void>();
            const { container } = render(
                <ProofEqTabPicture
                    patch={hpPatch}
                    selectedBandIndex={0}
                    width={WIDTH}
                    height={HEIGHT}
                    gestureOwner={0}
                    onPatchChange={onPatchChange}
                    onSelectBand={vi.fn()}
                />
            );
            const canvas = getCanvas(container);
            return { canvas, onPatchChange };
        };

        it('does not emit an edit when an HP band is dragged only vertically', () => {
            const { canvas, onPatchChange } = renderHp();

            fireEvent.pointerDown(canvas, { button: 0, clientX: dotX, clientY: dotY, pointerId: 1 });
            fireEvent.pointerMove(canvas, { clientX: dotX, clientY: HEIGHT - 60, pointerId: 1 });

            expect(onPatchChange).not.toHaveBeenCalled();
        });

        it('still writes gain when a peak/shelf band is dragged vertically', () => {
            const onPatchChange = vi.fn<(edit: ProofPatchEdit) => void>();
            const { container } = render(
                <ProofEqTabPicture
                    patch={DEFAULT_PATCH}
                    selectedBandIndex={2}
                    width={WIDTH}
                    height={HEIGHT}
                    gestureOwner={0}
                    onPatchChange={onPatchChange}
                    onSelectBand={vi.fn()}
                />
            );
            const canvas = getCanvas(container);
            expect(DEFAULT_PATCH.eqBands[2]?.type).toBe(EQ_PEAK);

            const peakX = eqFreqToX(250, WIDTH);
            const peakY = eqGainToY(0, HEIGHT, DEFAULT_FULL_RANGE);
            fireEvent.pointerDown(canvas, { button: 0, clientX: peakX, clientY: peakY, pointerId: 2 });
            fireEvent.pointerMove(canvas, { clientX: peakX, clientY: peakY - 40, pointerId: 2 });

            const lastEdit = asEqBandsEdit(onPatchChange.mock.calls.at(-1)?.[0]);
            expect(lastEdit.value[2]?.gain).toBeGreaterThan(0);
        });

        it('emits exact transient domain params during drag and one persistence-only commit', () => {
            const onPatchChange = vi.fn<(edit: ProofPatchEdit) => void>();
            const { container } = render(
                <ProofEqTabPicture
                    patch={DEFAULT_PATCH}
                    selectedBandIndex={2}
                    width={WIDTH}
                    height={HEIGHT}
                    gestureOwner={0}
                    onPatchChange={onPatchChange}
                    onSelectBand={vi.fn()}
                />
            );
            const canvas = getCanvas(container);
            const peakX = eqFreqToX(250, WIDTH);
            const peakY = eqGainToY(0, HEIGHT, DEFAULT_FULL_RANGE);

            fireEvent.pointerDown(canvas, { button: 0, clientX: peakX, clientY: peakY, pointerId: 3 });
            fireEvent.pointerMove(canvas, { clientX: peakX + 20, clientY: peakY - 40, pointerId: 3 });
            fireEvent.pointerUp(canvas, { pointerId: 3 });

            expect(onPatchChange).toHaveBeenCalledTimes(2);
            expect(onPatchChange.mock.calls[0]?.[0]).toMatchObject({
                key: 'eqBands',
                isTransient: true,
                changedParams: [
                    { bandIndex: 2, field: 'freq' },
                    { bandIndex: 2, field: 'gain' },
                ],
            });
            expect(onPatchChange.mock.calls[1]?.[0]).toMatchObject({
                key: 'eqBands',
                isTransient: false,
                changedParams: [
                    { bandIndex: 2, field: 'freq' },
                    { bandIndex: 2, field: 'gain' },
                ],
            });
        });

        it('finalizes an accepted transient drag when unmounted', () => {
            const onPatchChange = vi.fn<(edit: ProofPatchEdit) => void>();
            const { container, unmount } = render(
                <ProofEqTabPicture
                    patch={DEFAULT_PATCH}
                    selectedBandIndex={2}
                    width={WIDTH}
                    height={HEIGHT}
                    gestureOwner={0}
                    onPatchChange={onPatchChange}
                    onSelectBand={vi.fn()}
                />
            );
            const canvas = getCanvas(container);
            const peakX = eqFreqToX(250, WIDTH);
            const peakY = eqGainToY(0, HEIGHT, DEFAULT_FULL_RANGE);

            fireEvent.pointerDown(canvas, { button: 0, clientX: peakX, clientY: peakY, pointerId: 10 });
            fireEvent.pointerMove(canvas, { clientX: peakX + 20, clientY: peakY - 40, pointerId: 10 });

            const transientEdit = asEqBandsEdit(onPatchChange.mock.calls.at(-1)?.[0]);
            expect(transientEdit.isTransient).toBe(true);

            unmount();

            expect(onPatchChange.mock.calls).toHaveLength(2);
            expect(onPatchChange.mock.calls[1]?.[0]).toMatchObject({
                key: 'eqBands',
                value: transientEdit.value,
                changedParams: [
                    { bandIndex: 2, field: 'freq' },
                    { bandIndex: 2, field: 'gain' },
                ],
                isTransient: false,
            });
        });

        it('uses the latest owner callback and accepted edit during teardown', () => {
            const initialOnPatchChange = vi.fn<(edit: ProofPatchEdit) => void>();
            const latestOnPatchChange = vi.fn<(edit: ProofPatchEdit) => void>();
            const { container, rerender, unmount } = render(
                <ProofEqTabPicture
                    patch={DEFAULT_PATCH}
                    selectedBandIndex={2}
                    width={WIDTH}
                    height={HEIGHT}
                    gestureOwner={0}
                    onPatchChange={initialOnPatchChange}
                    onSelectBand={vi.fn()}
                />
            );
            const canvas = getCanvas(container);
            const peakX = eqFreqToX(250, WIDTH);
            const peakY = eqGainToY(0, HEIGHT, DEFAULT_FULL_RANGE);

            fireEvent.pointerDown(canvas, { button: 0, clientX: peakX, clientY: peakY, pointerId: 11 });
            fireEvent.pointerMove(canvas, { clientX: peakX + 10, clientY: peakY - 25, pointerId: 11 });
            fireEvent.pointerMove(canvas, { clientX: peakX + 25, clientY: peakY - 50, pointerId: 11 });

            const latestTransientEdit = asEqBandsEdit(initialOnPatchChange.mock.calls.at(-1)?.[0]);
            rerender(
                <ProofEqTabPicture
                    patch={{
                        ...DEFAULT_PATCH,
                        eqBands: latestTransientEdit.value,
                    }}
                    selectedBandIndex={2}
                    width={WIDTH}
                    height={HEIGHT}
                    gestureOwner={0}
                    onPatchChange={latestOnPatchChange}
                    onSelectBand={vi.fn()}
                />
            );

            unmount();

            expect(initialOnPatchChange).toHaveBeenCalledTimes(2);
            expect(latestOnPatchChange).toHaveBeenCalledWith({
                key: 'eqBands',
                value: latestTransientEdit.value,
                changedParams: [
                    { bandIndex: 2, field: 'freq' },
                    { bandIndex: 2, field: 'gain' },
                ],
                isTransient: false,
            });
        });

        it('does not finalize twice when pointerup precedes unmount', () => {
            const onPatchChange = vi.fn<(edit: ProofPatchEdit) => void>();
            const { container, unmount } = render(
                <ProofEqTabPicture
                    patch={DEFAULT_PATCH}
                    selectedBandIndex={2}
                    width={WIDTH}
                    height={HEIGHT}
                    gestureOwner={0}
                    onPatchChange={onPatchChange}
                    onSelectBand={vi.fn()}
                />
            );
            const canvas = getCanvas(container);
            const peakX = eqFreqToX(250, WIDTH);
            const peakY = eqGainToY(0, HEIGHT, DEFAULT_FULL_RANGE);

            fireEvent.pointerDown(canvas, { button: 0, clientX: peakX, clientY: peakY, pointerId: 12 });
            fireEvent.pointerMove(canvas, { clientX: peakX + 20, clientY: peakY - 40, pointerId: 12 });
            fireEvent.pointerUp(canvas, { pointerId: 12 });
            unmount();

            const edits = onPatchChange.mock.calls.map(([edit]) => edit);
            expect(edits.map((edit) => edit.isTransient)).toEqual([true, false]);
        });

        it('finalizes on lost pointer capture and ignores a later pointerup', () => {
            const onPatchChange = vi.fn<(edit: ProofPatchEdit) => void>();
            const { container, unmount } = render(
                <ProofEqTabPicture
                    patch={DEFAULT_PATCH}
                    selectedBandIndex={2}
                    width={WIDTH}
                    height={HEIGHT}
                    gestureOwner={0}
                    onPatchChange={onPatchChange}
                    onSelectBand={vi.fn()}
                />
            );
            const canvas = getCanvas(container);
            const peakX = eqFreqToX(250, WIDTH);
            const peakY = eqGainToY(0, HEIGHT, DEFAULT_FULL_RANGE);
            const capture = installPointerCaptureSpy(canvas);

            fireEvent.pointerDown(canvas, { button: 0, clientX: peakX, clientY: peakY, pointerId: 13 });
            fireEvent.pointerMove(canvas, { clientX: peakX + 20, clientY: peakY - 40, pointerId: 13 });
            capture.events.push('lost');
            fireEvent.lostPointerCapture(canvas, { pointerId: 13 });
            capture.events.push('pointerup');
            fireEvent.pointerUp(canvas, { pointerId: 13 });
            unmount();

            const edits = onPatchChange.mock.calls.map(([edit]) => edit);
            expect(edits.map((edit) => edit.isTransient)).toEqual([true, false]);
            expect(capture.events).toEqual(['set:13', 'lost', 'release:13', 'pointerup']);
        });

        it.each(['window blur', 'canvas blur', 'hidden document'])(
            'finalizes a drag on %s and allows a new gesture',
            (source) => {
                const onPatchChange = vi.fn<(edit: ProofPatchEdit) => void>();
                const { container, unmount } = render(
                    <ProofEqTabPicture
                        patch={DEFAULT_PATCH}
                        selectedBandIndex={2}
                        width={WIDTH}
                        height={HEIGHT}
                        gestureOwner={0}
                        onPatchChange={onPatchChange}
                        onSelectBand={vi.fn()}
                    />
                );
                const canvas = getCanvas(container);
                const capture = installPointerCaptureSpy(canvas);
                const peakX = eqFreqToX(250, WIDTH);
                const peakY = eqGainToY(0, HEIGHT, DEFAULT_FULL_RANGE);

                fireEvent.pointerDown(canvas, { button: 0, clientX: peakX, clientY: peakY, pointerId: 17 });
                fireEvent.pointerMove(canvas, { clientX: peakX + 20, clientY: peakY - 40, pointerId: 17 });
                const firstTransientEdit = asEqBandsEdit(onPatchChange.mock.calls.at(-1)?.[0]);

                const previousVisibility = document.visibilityState;
                if (source === 'window blur') {
                    fireEvent.blur(window);
                } else if (source === 'canvas blur') {
                    fireEvent.blur(canvas);
                } else {
                    setDocumentVisibility('hidden');
                    document.dispatchEvent(new Event('visibilitychange'));
                }
                setDocumentVisibility(previousVisibility);

                expect(onPatchChange.mock.calls).toHaveLength(2);
                expect(onPatchChange.mock.calls[1]?.[0]).toMatchObject({
                    value: firstTransientEdit.value,
                    isTransient: false,
                });
                expect(capture.events).toEqual(['set:17', 'release:17']);

                fireEvent.lostPointerCapture(canvas, { pointerId: 17 });
                fireEvent.pointerUp(canvas, { pointerId: 17 });

                fireEvent.pointerDown(canvas, { button: 0, clientX: peakX, clientY: peakY, pointerId: 18 });
                fireEvent.pointerMove(canvas, { clientX: peakX + 30, clientY: peakY - 40, pointerId: 18 });
                const secondTransientEdit = asEqBandsEdit(onPatchChange.mock.calls.at(-1)?.[0]);
                fireEvent.pointerUp(canvas, { pointerId: 18 });
                unmount();

                expect(onPatchChange.mock.calls.map(([edit]) => edit.isTransient)).toEqual([
                    true,
                    false,
                    true,
                    false,
                ]);
                expect(onPatchChange.mock.calls[3]?.[0]).toMatchObject({
                    value: secondTransientEdit.value,
                    isTransient: false,
                });
                expect(capture.events).toEqual(['set:17', 'release:17', 'set:18', 'release:18']);
            }
        );

        it.each([
            ['pointerup', (canvas: HTMLCanvasElement) => fireEvent.pointerUp(canvas, { pointerId: 15 })],
            ['pointercancel', (canvas: HTMLCanvasElement) => fireEvent.pointerCancel(canvas, { pointerId: 15 })],
            [
                'lost pointer capture',
                (canvas: HTMLCanvasElement) => fireEvent.lostPointerCapture(canvas, { pointerId: 15 }),
            ],
            ['unmount', (_canvas: HTMLCanvasElement, unmount: () => void) => unmount()],
        ])('cancels a stale finalizer after authoritative replacement via %s', (_end, endGesture) => {
            const onPatchChange = vi.fn<(edit: ProofPatchEdit) => void>();
            const { container, rerender, unmount } = render(
                <ProofEqTabPicture
                    patch={DEFAULT_PATCH}
                    selectedBandIndex={2}
                    width={WIDTH}
                    height={HEIGHT}
                    gestureOwner={0}
                    onPatchChange={onPatchChange}
                    onSelectBand={vi.fn()}
                />
            );
            const canvas = getCanvas(container);
            const peakX = eqFreqToX(250, WIDTH);
            const peakY = eqGainToY(0, HEIGHT, DEFAULT_FULL_RANGE);

            fireEvent.pointerDown(canvas, { button: 0, clientX: peakX, clientY: peakY, pointerId: 15 });
            fireEvent.pointerMove(canvas, { clientX: peakX + 20, clientY: peakY - 40, pointerId: 15 });

            const authoritativePatch: ProofPatch = {
                ...DEFAULT_PATCH,
                name: 'Streaming Master',
                presetId: 'streaming',
                eqBands: DEFAULT_PATCH.eqBands.map((band, index) =>
                    index === 2 ? { ...band, freq: 400, gain: -3 } : band
                ),
            };
            rerender(
                <ProofEqTabPicture
                    patch={authoritativePatch}
                    selectedBandIndex={2}
                    width={WIDTH}
                    height={HEIGHT}
                    gestureOwner={1}
                    onPatchChange={onPatchChange}
                    onSelectBand={vi.fn()}
                />
            );

            endGesture(canvas, unmount);

            expect(onPatchChange).toHaveBeenCalledTimes(1);
            expect(onPatchChange.mock.calls[0]?.[0]).toMatchObject({ isTransient: true });
        });

        it('settles back to the starting values when a dragged band returns to its starting position', () => {
            const onPatchChange = vi.fn<(edit: ProofPatchEdit) => void>();
            const { container } = render(
                <ProofEqTabPicture
                    patch={DEFAULT_PATCH}
                    selectedBandIndex={2}
                    width={WIDTH}
                    height={HEIGHT}
                    gestureOwner={0}
                    onPatchChange={onPatchChange}
                    onSelectBand={vi.fn()}
                />
            );
            const canvas = getCanvas(container);
            const peakX = eqFreqToX(250, WIDTH);
            const peakY = eqGainToY(0, HEIGHT, DEFAULT_FULL_RANGE);

            fireEvent.pointerDown(canvas, { button: 0, clientX: peakX, clientY: peakY, pointerId: 4 });
            fireEvent.pointerMove(canvas, { clientX: peakX + 20, clientY: peakY - 40, pointerId: 4 });
            fireEvent.pointerMove(canvas, { clientX: peakX, clientY: peakY, pointerId: 4 });
            fireEvent.pointerUp(canvas, { pointerId: 4 });

            const edits = onPatchChange.mock.calls.map(([edit]) => asEqBandsEdit(edit));
            expect(edits.map((edit) => edit.isTransient)).toEqual([true, true, false]);
            expect(edits[2]?.value[2]).toMatchObject({ freq: 250, gain: 0 });
        });

        it('does not emit an edit when released without dragging', () => {
            const onPatchChange = vi.fn<(edit: ProofPatchEdit) => void>();
            const { container } = render(
                <ProofEqTabPicture
                    patch={DEFAULT_PATCH}
                    selectedBandIndex={2}
                    width={WIDTH}
                    height={HEIGHT}
                    gestureOwner={0}
                    onPatchChange={onPatchChange}
                    onSelectBand={vi.fn()}
                />
            );
            const canvas = getCanvas(container);
            const peakX = eqFreqToX(250, WIDTH);
            const peakY = eqGainToY(0, HEIGHT, DEFAULT_FULL_RANGE);

            fireEvent.pointerDown(canvas, { button: 0, clientX: peakX, clientY: peakY, pointerId: 14 });
            fireEvent.pointerUp(canvas, { pointerId: 14 });

            expect(onPatchChange).not.toHaveBeenCalled();
        });

        it('keeps the first pointer as drag owner when another pointer cancels', () => {
            const onPatchChange = vi.fn<(edit: ProofPatchEdit) => void>();
            const { container } = render(
                <ProofEqTabPicture
                    patch={DEFAULT_PATCH}
                    selectedBandIndex={2}
                    width={WIDTH}
                    height={HEIGHT}
                    gestureOwner={0}
                    onPatchChange={onPatchChange}
                    onSelectBand={vi.fn()}
                />
            );
            const canvas = getCanvas(container);
            const firstBandX = eqFreqToX(250, WIDTH);
            const secondBandX = eqFreqToX(800, WIDTH);
            const zeroY = eqGainToY(0, HEIGHT, DEFAULT_FULL_RANGE);

            fireEvent.pointerDown(canvas, { button: 0, clientX: firstBandX, clientY: zeroY, pointerId: 5 });
            fireEvent.pointerMove(canvas, { clientX: firstBandX + 10, clientY: zeroY - 25, pointerId: 5 });
            fireEvent.pointerDown(canvas, { button: 0, clientX: secondBandX, clientY: zeroY, pointerId: 6 });
            fireEvent.pointerCancel(canvas, { pointerId: 6 });
            fireEvent.pointerMove(canvas, { clientX: firstBandX + 20, clientY: zeroY - 40, pointerId: 5 });
            fireEvent.pointerUp(canvas, { pointerId: 5 });

            const edits = onPatchChange.mock.calls.map(([edit]) => edit);
            expect(edits).toHaveLength(3);
            expect(edits.map((edit) => edit.isTransient)).toEqual([true, true, false]);
            expect(edits[2]).toMatchObject({ key: 'eqBands', value: edits[1]?.value });
        });
    });

    describe('pointer mapping under display scale', () => {
        const DISPLAY_SCALE = 2;
        const DRAG_DX_LAYOUT_PX = 20;
        const DRAG_UP_LAYOUT_PX = 40;

        let rectSpy: MockInstance | undefined;

        afterEach(() => {
            rectSpy?.mockRestore();
        });

        it('drags a band when the canvas renders at twice its layout size', () => {
            rectSpy = vi
                .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
                .mockReturnValue(new DOMRect(0, 0, WIDTH * DISPLAY_SCALE, HEIGHT * DISPLAY_SCALE));

            const onPatchChange = vi.fn<(edit: ProofPatchEdit) => void>();
            const { container } = render(
                <ProofEqTabPicture
                    patch={DEFAULT_PATCH}
                    selectedBandIndex={2}
                    width={WIDTH}
                    height={HEIGHT}
                    gestureOwner={0}
                    onPatchChange={onPatchChange}
                    onSelectBand={vi.fn()}
                />
            );
            const canvas = getCanvas(container);

            const dotX = eqFreqToX(250, WIDTH);
            const dotY = eqGainToY(0, HEIGHT, DEFAULT_FULL_RANGE);
            const toVisual = (x: number, y: number): { clientX: number; clientY: number } => ({
                clientX: x * DISPLAY_SCALE,
                clientY: y * DISPLAY_SCALE,
            });

            fireEvent.pointerDown(canvas, { button: 0, pointerId: 21, ...toVisual(dotX, dotY) });
            fireEvent.pointerMove(canvas, {
                pointerId: 21,
                ...toVisual(dotX + DRAG_DX_LAYOUT_PX, dotY - DRAG_UP_LAYOUT_PX),
            });
            fireEvent.pointerUp(canvas, { pointerId: 21 });

            const expectedFreq = clampEqFreq(eqXToFreq(dotX + DRAG_DX_LAYOUT_PX, WIDTH));
            const expectedGain = clampEqGain(eqYToGain(dotY - DRAG_UP_LAYOUT_PX, HEIGHT, DEFAULT_FULL_RANGE));

            expect(onPatchChange).toHaveBeenCalledTimes(2);
            const transientEdit = asEqBandsEdit(onPatchChange.mock.calls[0]?.[0]);
            expect(transientEdit.isTransient).toBe(true);
            expect(transientEdit.value[2]).toMatchObject({ freq: expectedFreq, gain: expectedGain });
        });
    });

    describe('keyboard band handles', () => {
        const getBandSliders = (container: HTMLElement): HTMLElement[] =>
            Array.from(container.querySelectorAll('[role="slider"]'));

        it('exposes one focusable slider per EQ band', () => {
            const { container } = render(
                <ProofEqTabPicture
                    patch={DEFAULT_PATCH}
                    selectedBandIndex={2}
                    width={WIDTH}
                    height={HEIGHT}
                    gestureOwner={0}
                    onPatchChange={vi.fn()}
                    onSelectBand={vi.fn()}
                />
            );
            const sliders = getBandSliders(container);
            expect(sliders).toHaveLength(DEFAULT_PATCH.eqBands.length);
            expect(sliders.every((slider) => slider.getAttribute('tabindex') === '0')).toBe(true);
        });

        it('nudges frequency right on ArrowRight and commits a non-transient edit', () => {
            const onPatchChange = vi.fn<(edit: ProofPatchEdit) => void>();
            const onSelectBand = vi.fn<(bandIndex: number) => void>();
            const { container } = render(
                <ProofEqTabPicture
                    patch={DEFAULT_PATCH}
                    selectedBandIndex={2}
                    width={WIDTH}
                    height={HEIGHT}
                    gestureOwner={0}
                    onPatchChange={onPatchChange}
                    onSelectBand={onSelectBand}
                />
            );
            fireEvent.keyDown(getSliderAt(getBandSliders(container), 2), { key: 'ArrowRight' });

            expect(onSelectBand).toHaveBeenCalledWith(2);
            expect(onPatchChange).toHaveBeenCalledTimes(1);
            const edit = asEqBandsEdit(onPatchChange.mock.calls[0]?.[0]);
            expect(edit).toMatchObject({
                key: 'eqBands',
                isTransient: false,
                changedParams: [{ bandIndex: 2, field: 'freq' }],
            });
            expect(edit.value[2]).toMatchObject({ freq: 263, gain: 0 });
        });

        it('nudges gain up on ArrowUp for a peak band', () => {
            const onPatchChange = vi.fn<(edit: ProofPatchEdit) => void>();
            const { container } = render(
                <ProofEqTabPicture
                    patch={DEFAULT_PATCH}
                    selectedBandIndex={2}
                    width={WIDTH}
                    height={HEIGHT}
                    gestureOwner={0}
                    onPatchChange={onPatchChange}
                    onSelectBand={vi.fn()}
                />
            );
            fireEvent.keyDown(getSliderAt(getBandSliders(container), 2), { key: 'ArrowUp' });

            expect(onPatchChange).toHaveBeenCalledTimes(1);
            const edit = asEqBandsEdit(onPatchChange.mock.calls[0]?.[0]);
            expect(edit).toMatchObject({
                key: 'eqBands',
                isTransient: false,
                changedParams: [{ bandIndex: 2, field: 'gain' }],
            });
            expect(edit.value[2]).toMatchObject({ freq: 250, gain: 0.5 });
        });

        it('ignores vertical arrow keys on HP/LP bands (no gain axis)', () => {
            const onPatchChange = vi.fn<(edit: ProofPatchEdit) => void>();
            const { container } = render(
                <ProofEqTabPicture
                    patch={DEFAULT_PATCH}
                    selectedBandIndex={0}
                    width={WIDTH}
                    height={HEIGHT}
                    gestureOwner={0}
                    onPatchChange={onPatchChange}
                    onSelectBand={vi.fn()}
                />
            );
            expect(DEFAULT_PATCH.eqBands[0]?.type).toBe(EQ_HIGH_PASS);
            fireEvent.keyDown(getSliderAt(getBandSliders(container), 0), { key: 'ArrowUp' });
            expect(onPatchChange).not.toHaveBeenCalled();
        });

        it('keeps every handle pointer-transparent so canvas drag still receives clicks', () => {
            const { container } = render(
                <ProofEqTabPicture
                    patch={DEFAULT_PATCH}
                    selectedBandIndex={2}
                    width={WIDTH}
                    height={HEIGHT}
                    gestureOwner={0}
                    onPatchChange={vi.fn()}
                    onSelectBand={vi.fn()}
                />
            );
            const sliders = getBandSliders(container);
            expect(sliders).toHaveLength(DEFAULT_PATCH.eqBands.length);
            expect(sliders.every((slider) => slider.classList.contains('pointer-events-none'))).toBe(true);
            expect(sliders.some((slider) => slider.classList.contains('pointer-events-auto'))).toBe(false);
        });
    });
});
