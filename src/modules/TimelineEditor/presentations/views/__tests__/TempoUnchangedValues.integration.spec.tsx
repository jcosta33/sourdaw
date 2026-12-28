import * as Automerge from '@automerge/automerge';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { TooltipProvider } from '#/components/ui/tooltip';
import { Container } from '#/infra/di/Container';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { clearHandlerRegistry, registerHandlerMap, undoStore } from '#/modules/Command/stores';
import { clearUndoHistory } from '#/modules/Command/useCases';
import {
    createCrdtDoc,
    getCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import { tempoMapStore, transportStore } from '#/modules/Transport/stores';
import { defaultTransportState, getTransportHandlers } from '#/modules/Transport/useCases';

import { TempoEditor } from '../TempoEditor';

/** Every write the editor asked for, so that "nothing was written" is read after they have all finished. */
const dispatched = vi.hoisted((): Promise<unknown>[] => []);
const askedFor = vi.hoisted((): unknown[] => []);

vi.mock('#/modules/Command/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/Command/useCases')>();
    return {
        ...actual,
        executeUserAppAction: (...args: Parameters<typeof actual.executeUserAppAction>) => {
            const run = actual.executeUserAppAction(...args);
            dispatched.push(run);
            askedFor.push(args[0]);
            return run;
        },
    };
});

function documentHeads(): string[] {
    flushAutomergeStorageWrites();
    const document = getCrdtDoc('root');
    return document ? Automerge.getHeads(document) : [];
}

async function settleWrites(): Promise<void> {
    await act(async () => {
        await Promise.all(dispatched);
    });
}

async function expectNothingWritten(headsBefore: string[]): Promise<void> {
    await settleWrites();
    expect(undoStore.value?.past).toHaveLength(0);
    expect(documentHeads()).toEqual(headsBefore);
}

/** A popover answers an outside press on its click, and starts listening a task after it mounts. */
async function pressOutsideUntilClosed(name: string): Promise<void> {
    await waitFor(() => {
        fireEvent.pointerDown(document.body, { button: 0 });
        fireEvent.click(document.body);
        expect(screen.queryByRole('dialog', { name })).not.toBeInTheDocument();
    });
}

function renderEditor(): void {
    render(
        <TooltipProvider>
            <TempoEditor />
            <button type="button">Elsewhere</button>
        </TooltipProvider>
    );
}

function moveFocusTo(element: HTMLElement): void {
    act(() => element.focus());
}

function openTimeSignature(): void {
    fireEvent.click(screen.getByTestId('transport-time-signature'));
}

function openTempo(): void {
    fireEvent.click(screen.getByTestId('transport-tempo'));
}

describe('leaving a tempo control with its value unchanged', () => {
    beforeEach(() => {
        dispatched.length = 0;
        askedFor.length = 0;
        fillCommandRegisteredPorts();
        Container.clear();
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('unchanged tempo values');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        clearHandlerRegistry();
        registerHandlerMap(getTransportHandlers());
        clearUndoHistory();
        transportStore.set({ ...defaultTransportState, tempo: 120, playheadPosition: 0 });
        tempoMapStore.set({ changes: [] });
        flushAutomergeStorageWrites();
    });

    afterEach(() => {
        cleanup();
        clearUndoHistory();
        clearHandlerRegistry();
        Container.clear();
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
        tempoMapStore.set({ changes: [] });
        transportStore.set(structuredClone(defaultTransportState));
    });

    it('writes a changed time signature, which the cases below must not', async () => {
        const headsBefore = documentHeads();
        renderEditor();
        openTimeSignature();

        fireEvent.change(screen.getByLabelText('Time signature numerator'), { target: { value: '7' } });
        await pressOutsideUntilClosed('Time signature');
        await settleWrites();

        expect(askedFor).toEqual([{ type: 'setTimeSignature', payload: { numerator: 7, denominator: 4 } }]);
        expect(undoStore.value?.past).toHaveLength(1);
        expect(documentHeads()).not.toEqual(headsBefore);
    });

    it('writes a changed tempo once, which the tempo cases below must not', async () => {
        const headsBefore = documentHeads();
        renderEditor();
        openTempo();

        fireEvent.keyDown(screen.getByRole('spinbutton', { name: 'Tempo BPM' }), { key: 'ArrowUp' });
        await pressOutsideUntilClosed('Tempo');
        await settleWrites();

        expect(askedFor).toEqual([{ type: 'setTempo', payload: { bpm: 121 } }]);
        expect(undoStore.value?.past).toHaveLength(1);
        expect(documentHeads()).not.toEqual(headsBefore);
    });

    it('writes a changed tempo change once', async () => {
        tempoMapStore.set({ changes: [{ id: 'c1', beat: 4, tempo: 140, curve: 'instant' }] });
        const headsBefore = documentHeads();
        renderEditor();
        openTempo();

        fireEvent.click(screen.getByRole('button', { name: '140 BPM at beat 4. Click to edit.' }));
        fireEvent.change(screen.getByRole('spinbutton', { name: 'Edit tempo at beat 4' }), {
            target: { value: '150' },
        });
        await pressOutsideUntilClosed('Tempo');
        await settleWrites();

        expect(askedFor).toEqual([
            { type: 'editTempoMap', payload: { edit: { type: 'update', id: 'c1', tempo: 150 } } },
        ]);
        expect(undoStore.value?.past).toHaveLength(1);
        expect(documentHeads()).not.toEqual(headsBefore);
    });

    it('writes nothing for a press outside the time signature', async () => {
        const headsBefore = documentHeads();
        renderEditor();
        openTimeSignature();

        await pressOutsideUntilClosed('Time signature');

        expect(dispatched).toHaveLength(0);
        await expectNothingWritten(headsBefore);
    });

    it('writes nothing when focus moves on out of the time signature', async () => {
        const headsBefore = documentHeads();
        renderEditor();
        openTimeSignature();

        moveFocusTo(screen.getByLabelText('Time signature denominator'));
        moveFocusTo(screen.getByRole('button', { name: 'Elsewhere' }));

        await waitFor(() => {
            expect(screen.queryByRole('dialog', { name: 'Time signature' })).not.toBeInTheDocument();
        });
        expect(dispatched).toHaveLength(0);
        await expectNothingWritten(headsBefore);
    });

    it('writes nothing for the tempo field entered, left and reset to the tempo it holds', async () => {
        const headsBefore = documentHeads();
        renderEditor();
        openTempo();
        const field = screen.getByRole('spinbutton', { name: 'Tempo BPM' });

        moveFocusTo(field);
        moveFocusTo(screen.getByRole('button', { name: 'Tap tempo' }));
        fireEvent.doubleClick(field);
        await pressOutsideUntilClosed('Tempo');

        expect(dispatched.length).toBeGreaterThan(0);
        await expectNothingWritten(headsBefore);
    });

    it('writes nothing for a tempo change opened and left', async () => {
        tempoMapStore.set({ changes: [{ id: 'c1', beat: 4, tempo: 140, curve: 'instant' }] });
        const headsBefore = documentHeads();
        renderEditor();
        openTempo();

        fireEvent.click(screen.getByRole('button', { name: '140 BPM at beat 4. Click to edit.' }));
        moveFocusTo(screen.getByRole('button', { name: 'Tap tempo' }));
        fireEvent.click(screen.getByRole('button', { name: '140 BPM at beat 4. Click to edit.' }));
        await pressOutsideUntilClosed('Tempo');

        expect(dispatched).toHaveLength(0);
        await expectNothingWritten(headsBefore);
    });
});
