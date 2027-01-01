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

function addRowBeat(): HTMLElement {
    return screen.getByRole('spinbutton', { name: 'New tempo change beat' });
}

function addRowBpm(): HTMLElement {
    return screen.getByRole('spinbutton', { name: 'New tempo change BPM' });
}

async function pressAdd(): Promise<void> {
    fireEvent.click(screen.getByRole('button', { name: 'Add tempo change' }));
    await settleWrites();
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

    it('keeps an occupied ramp and raw document heads when the add offer is untouched', async () => {
        const changes = [
            { id: 'ramp', beat: 0, tempo: 100, curve: 'linear' as const },
            { id: 'end', beat: 16, tempo: 140, curve: 'instant' as const },
        ];
        tempoMapStore.set({ changes });
        const headsBefore = documentHeads();
        renderEditor();
        openTempo();
        expect(screen.getByRole('combobox', { name: 'New tempo change curve type' })).toHaveValue('linear');
        await pressAdd();
        await expectNothingWritten(headsBefore);
        expect(tempoMapStore.value?.changes).toEqual(changes);
    });

    it('preserves the occupied curve when BPM is typed and resets explicit curve choice on reopen', async () => {
        tempoMapStore.set({
            changes: [
                { id: 'ramp', beat: 0, tempo: 100, curve: 'linear' },
                { id: 'end', beat: 16, tempo: 140, curve: 'instant' },
            ],
        });
        flushAutomergeStorageWrites();
        expect(getCrdtDoc('root')).toMatchObject({ tempoMap: tempoMapStore.value });
        renderEditor();
        openTempo();
        fireEvent.change(addRowBpm(), { target: { value: '110' } });
        await pressAdd();
        expect(tempoMapStore.value?.changes[0]).toMatchObject({ tempo: 110, curve: 'linear' });
        flushAutomergeStorageWrites();
        expect(getCrdtDoc('root')).toMatchObject({
            tempoMap: {
                changes: [
                    { id: 'ramp', beat: 0, tempo: 110, curve: 'linear' },
                    { id: 'end', beat: 16, tempo: 140, curve: 'instant' },
                ],
            },
        });
        expect(undoStore.value?.past).toHaveLength(1);
        fireEvent.change(addRowBeat(), { target: { value: '0' } });
        expect(screen.getByRole('combobox', { name: 'New tempo change curve type' })).toHaveValue('linear');
        fireEvent.change(screen.getByRole('combobox', { name: 'New tempo change curve type' }), {
            target: { value: 'instant' },
        });
        expect(screen.getByRole('combobox', { name: 'New tempo change curve type' })).toHaveValue('instant');
        await pressOutsideUntilClosed('Tempo');
        openTempo();
        expect(screen.getByRole('combobox', { name: 'New tempo change curve type' })).toHaveValue('linear');
    });

    it('leaves the song tempo as it is when the untouched add row is added at beat 0', async () => {
        transportStore.set({ ...defaultTransportState, tempo: 93, playheadPosition: 0 });
        flushAutomergeStorageWrites();
        renderEditor();
        openTempo();

        expect(addRowBpm()).toHaveValue(93);
        await pressAdd();

        expect(askedFor).toEqual([
            { type: 'editTempoMap', payload: { edit: { type: 'add', beat: 0, tempo: 93, curve: 'instant' } } },
        ]);
        expect(tempoMapStore.value?.changes).toMatchObject([{ beat: 0, tempo: 93 }]);
        expect(screen.getByTestId('transport-tempo')).toHaveAccessibleName('Tempo: 93 BPM. Click to edit.');
        expect(undoStore.value?.past).toHaveLength(1);
    });

    it('offers the tempo in force at the beat in the add row, or at the playhead without one', () => {
        tempoMapStore.set({
            changes: [
                { id: 'c1', beat: 4, tempo: 140, curve: 'instant' },
                { id: 'c2', beat: 8, tempo: 160, curve: 'instant' },
            ],
        });
        transportStore.set({ ...defaultTransportState, tempo: 120, playheadPosition: 8 });
        renderEditor();
        openTempo();

        expect(addRowBpm()).toHaveValue(160);

        fireEvent.change(addRowBeat(), { target: { value: '5' } });
        expect(addRowBpm()).toHaveValue(140);

        fireEvent.change(addRowBeat(), { target: { value: '' } });
        expect(addRowBpm()).toHaveValue(160);
    });

    it('adds the BPM the user typed, wherever the beat moves afterwards', async () => {
        renderEditor();
        openTempo();

        fireEvent.change(addRowBpm(), { target: { value: '150' } });
        fireEvent.change(addRowBeat(), { target: { value: '8' } });

        expect(addRowBpm()).toHaveValue(150);
        await pressAdd();

        expect(askedFor).toEqual([
            { type: 'editTempoMap', payload: { edit: { type: 'add', beat: 8, tempo: 150, curve: 'instant' } } },
        ]);
    });

    it('keeps an emptied BPM field empty and adds nothing from it', async () => {
        const headsBefore = documentHeads();
        renderEditor();
        openTempo();

        fireEvent.change(addRowBpm(), { target: { value: '' } });
        expect(addRowBpm()).toHaveValue(null);
        await pressAdd();

        expect(dispatched).toHaveLength(0);
        await expectNothingWritten(headsBefore);
    });

    it('adds an untouched offer unrounded, while the fields show two decimals', async () => {
        const tempoAtBeat1 = 120 + (130 - 120) * (1 / 3);
        tempoMapStore.set({
            changes: [
                { id: 'c1', beat: 0, tempo: 120, curve: 'linear' },
                { id: 'c2', beat: 3, tempo: 130, curve: 'instant' },
            ],
        });
        flushAutomergeStorageWrites();
        renderEditor();
        openTempo();

        fireEvent.change(addRowBeat(), { target: { value: '1' } });
        expect(addRowBpm()).toHaveValue(123.33);
        await pressAdd();

        expect(askedFor).toEqual([
            {
                type: 'editTempoMap',
                payload: { edit: { type: 'add', beat: 1, tempo: tempoAtBeat1, curve: 'instant' } },
            },
        ]);
        expect(screen.getByRole('button', { name: '123.33 BPM at beat 1. Click to edit.' })).toHaveTextContent(
            /^123\.33$/
        );
    });

    it('writes nothing for a tempo change with more than two decimals opened and left', async () => {
        tempoMapStore.set({ changes: [{ id: 'c1', beat: 4, tempo: 380 / 3, curve: 'instant' }] });
        const headsBefore = documentHeads();
        renderEditor();
        openTempo();

        fireEvent.click(screen.getByRole('button', { name: '126.67 BPM at beat 4. Click to edit.' }));
        expect(screen.getByRole('spinbutton', { name: 'Edit tempo at beat 4' })).toHaveValue(126.67);
        await pressOutsideUntilClosed('Tempo');

        expect(dispatched).toHaveLength(0);
        expect(tempoMapStore.value?.changes).toMatchObject([{ id: 'c1', tempo: 380 / 3 }]);
        await expectNothingWritten(headsBefore);
    });

    it('moves the add row four beats on from the playhead without binary noise', async () => {
        transportStore.set({ ...defaultTransportState, tempo: 120, playheadPosition: 0.56 });
        flushAutomergeStorageWrites();
        renderEditor();
        openTempo();

        await pressAdd();
        expect(addRowBeat()).toHaveDisplayValue('4.56');
        await pressAdd();

        expect(askedFor).toMatchObject([{ payload: { edit: { beat: 0.56 } } }, { payload: { edit: { beat: 4.56 } } }]);
    });

    it('keeps the decimals of a typed beat when it moves the add row on', async () => {
        renderEditor();
        openTempo();

        fireEvent.change(addRowBeat(), { target: { value: '2.345' } });
        await pressAdd();

        expect(addRowBeat()).toHaveDisplayValue('6.345');
    });

    it('moves an untouched offer with the song tempo while the popover is open', () => {
        renderEditor();
        openTempo();
        expect(addRowBpm()).toHaveValue(120);

        act(() => {
            transportStore.set({ ...defaultTransportState, tempo: 104, playheadPosition: 0 });
        });

        expect(addRowBpm()).toHaveValue(104);
    });

    it('offers the tempo in force again when the popover is reopened', async () => {
        renderEditor();
        openTempo();
        fireEvent.change(addRowBpm(), { target: { value: '150' } });

        await pressOutsideUntilClosed('Tempo');
        openTempo();

        expect(addRowBpm()).toHaveValue(120);
    });
});
