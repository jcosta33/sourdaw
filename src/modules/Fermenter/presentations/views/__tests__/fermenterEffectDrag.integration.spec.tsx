/**
 * A drag on an effect's picture through the panel, called off after the store has moved on: what goes back is
 * only what the store still holds from the drag.
 */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { type Track, trackStore } from '#/modules/Arrangement/stores';
import { undoStore } from '#/modules/Command/stores';
import { getCrdtDoc, mutateCrdtDoc } from '#/modules/CrdtDocument/useCases';

import { createPatchWriteHarness } from '../../../__tests__/patchWriteHarness';
import { getFermenterState } from '../../../stores/fermenterStore';
import { setFermenterParamWithAudio } from '../../../useCases/fermenterParamBridge/setFermenterParamWithAudio';
import { readFermenterPatchOwner } from '../../../useCases/readFermenterPatchOwner';
import { FermenterPanel } from '../FermenterPanel';

const drive = () => getFermenterState('d1').patch.distDrive;

describe('Fermenter effect picture drag', () => {
    const harness = createPatchWriteHarness();
    let originalScrollIntoView: PropertyDescriptor | undefined;

    beforeEach(async () => {
        originalScrollIntoView = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollIntoView');
        Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
            configurable: true,
            writable: true,
            value: vi.fn(),
        });
        fillActionDispatchRegisteredPorts();
        await harness.setup();
    });

    afterEach(() => {
        cleanup();
        harness.teardown();
        if (originalScrollIntoView) {
            Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', originalScrollIntoView);
        } else {
            Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView');
        }
    });

    /** Drags the distortion drive up from the default patch's zero. */
    function startDrag(): HTMLElement {
        const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
        render(
            <QueryClientProvider client={client}>
                <FermenterPanel deviceId="d1" />
            </QueryClientProvider>
        );
        fireEvent.click(screen.getByRole('tab', { name: 'Effects' }));
        const picture = screen.getByRole('img', { name: /^Distortion curve/u });
        picture.getBoundingClientRect = () => new DOMRect(0, 0, 500, 200);
        fireEvent.pointerDown(picture, { clientX: 250, clientY: 150, pointerId: 1 });
        fireEvent.pointerMove(picture, { clientX: 250, clientY: 100, pointerId: 1 });
        return picture;
    }

    it.each([
        ['Escape', () => fireEvent.keyDown(window, { key: 'Escape' })],
        ['a cancelled pointer', (picture: HTMLElement) => fireEvent.pointerCancel(picture, { pointerId: 1 })],
    ])('leaves a value changed elsewhere since the drag wrote it, on %s', async (_how, end) => {
        const picture = startDrag();
        expect(drive()).toBeGreaterThan(0);
        act(() => setFermenterParamWithAudio('d1', 'distDrive', 9));

        end(picture);
        await act(() => harness.frame());

        expect(drive()).toBe(9);
        expect(harness.patch().distDrive).toBe(9);
    });

    it.each([
        ['eqMidGain', 9, 'eqMidFreq', 1000],
        ['eqMidFreq', 3000, 'eqMidGain', 0],
    ] as const)(
        'leaves %s changed elsewhere at %s on Escape and puts %s back to %s',
        async (changed, elsewhere, other, held) => {
            const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
            render(
                <QueryClientProvider client={client}>
                    <FermenterPanel deviceId="d1" />
                </QueryClientProvider>
            );
            fireEvent.click(screen.getByRole('tab', { name: 'Effects' }));
            fireEvent.click(screen.getByRole('button', { name: /^EQ,/u }));
            const picture = screen.getByRole('img', { name: /^EQ curve/u });
            picture.getBoundingClientRect = () => new DOMRect(0, 0, 500, 200);
            // A press at this point takes the Mid band, and the move changes its frequency and its gain.
            fireEvent.pointerDown(picture, { clientX: 283, clientY: 100, pointerId: 1 });
            fireEvent.pointerMove(picture, { clientX: 333, clientY: 60, pointerId: 1 });
            expect(getFermenterState('d1').patch.eqMidFreq).toBeGreaterThan(1000);
            expect(getFermenterState('d1').patch.eqMidGain).toBeGreaterThan(0);
            act(() => setFermenterParamWithAudio('d1', changed, elsewhere));

            fireEvent.keyDown(window, { key: 'Escape' });
            await act(() => harness.frame());

            expect(getFermenterState('d1').patch[changed]).toBe(elsewhere);
            expect(getFermenterState('d1').patch[other]).toBe(held);
            expect(harness.patch()[changed]).toBe(elsewhere);
            expect(harness.patch()[other]).toBe(held);
        }
    );

    it('puts the drive back on an Escape that comes before the last move is rendered', async () => {
        const picture = startDrag();

        act(() => {
            fireEvent.pointerMove(picture, { clientX: 250, clientY: 60, pointerId: 1 });
            fireEvent.keyDown(window, { key: 'Escape' });
        });
        await act(() => harness.frame());

        expect(drive()).toBe(0);
        expect(harness.patch().distDrive).toBe(0);
    });

    /** Moves the dragged device's track to the other end of the list. */
    function moveTrack(): void {
        const first = getCrdtDoc<{ tracks: { tracks: Track[] } }>('root')?.tracks.tracks[0];
        if (!first) {
            throw new Error('Expected a track row');
        }
        // A row already in a document cannot be inserted again, so the move inserts a copy.
        const row = structuredClone(first);
        mutateCrdtDoc<{ tracks: { tracks: Track[] } }>({
            id: 'root',
            changeFn: (doc) => {
                doc.tracks.tracks.splice(0, 1);
                doc.tracks.tracks.push(row);
            },
        });
        trackStore.hydrate();
    }

    it('goes on writing after its track is moved, without an undo entry', async () => {
        const historyDepth = undoStore.value?.past.length ?? 0;
        const picture = startDrag();
        await act(() => harness.frame());
        const before = drive();
        const owner = readFermenterPatchOwner('d1');

        act(moveTrack);
        expect(readFermenterPatchOwner('d1')).not.toBe(owner);
        fireEvent.pointerMove(picture, { clientX: 250, clientY: 60, pointerId: 1 });
        await act(() => harness.frame());

        expect(drive()).toBeGreaterThan(before);
        expect(harness.patch().distDrive).toBe(drive());
        fireEvent.pointerUp(picture, { clientX: 250, clientY: 60, pointerId: 1 });
        expect(undoStore.value?.past.length ?? 0).toBe(historyDepth);
    });

    it('puts the press value back on Escape after the track is moved', async () => {
        startDrag();
        await act(() => harness.frame());
        expect(harness.patch().distDrive).toBeGreaterThan(0);

        act(moveTrack);
        fireEvent.keyDown(window, { key: 'Escape' });
        await act(() => harness.frame());

        expect(drive()).toBe(0);
        expect(harness.patch().distDrive).toBe(0);
    });

    it('goes on writing an EQ band after its track is moved, and Escape puts its press values back', async () => {
        const historyDepth = undoStore.value?.past.length ?? 0;
        const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
        render(
            <QueryClientProvider client={client}>
                <FermenterPanel deviceId="d1" />
            </QueryClientProvider>
        );
        fireEvent.click(screen.getByRole('tab', { name: 'Effects' }));
        fireEvent.click(screen.getByRole('button', { name: /^EQ,/u }));
        const picture = screen.getByRole('img', { name: /^EQ curve/u });
        picture.getBoundingClientRect = () => new DOMRect(0, 0, 500, 200);
        const band = () => {
            const { eqMidFreq, eqMidGain } = getFermenterState('d1').patch;
            return { eqMidFreq, eqMidGain };
        };
        const pressed = band();
        fireEvent.pointerDown(picture, { clientX: 283, clientY: 100, pointerId: 1 });
        fireEvent.pointerMove(picture, { clientX: 333, clientY: 60, pointerId: 1 });
        await act(() => harness.frame());
        const before = band();

        act(moveTrack);
        fireEvent.pointerMove(picture, { clientX: 383, clientY: 40, pointerId: 1 });
        await act(() => harness.frame());

        expect(band().eqMidFreq).toBeGreaterThan(before.eqMidFreq);
        expect(band().eqMidGain).toBeGreaterThan(before.eqMidGain);
        expect(harness.patch()).toMatchObject(band());
        expect(undoStore.value?.past.length ?? 0).toBe(historyDepth);

        fireEvent.keyDown(window, { key: 'Escape' });
        await act(() => harness.frame());

        expect(band()).toEqual(pressed);
        expect(harness.patch()).toMatchObject(pressed);
        expect(undoStore.value?.past.length ?? 0).toBe(historyDepth);
    });
});
