import * as Automerge from '@automerge/automerge';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { TooltipProvider } from '#/components/ui/tooltip';
import { Container } from '#/infra/di/Container';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { clearHandlerRegistry, registerHandlerMap, undoStore } from '#/modules/Command/stores';
import { clearUndoHistory, redo, undo } from '#/modules/Command/useCases';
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

vi.unmock('#/components/ui/tooltip');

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

function renderEditor(): void {
    render(
        <TooltipProvider>
            <TempoEditor />
            <button type="button">Elsewhere</button>
        </TooltipProvider>
    );
}

function openTempo(): void {
    fireEvent.click(screen.getByTestId('transport-tempo'));
}

describe('typed tempo entry', () => {
    beforeEach(() => {
        dispatched.length = 0;
        askedFor.length = 0;
        fillCommandRegisteredPorts();
        Container.clear();
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('typed tempo entry');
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

    function beginEntry(): HTMLInputElement {
        renderEditor();
        openTempo();
        const field = screen.getByRole('spinbutton', { name: 'Tempo BPM' });
        act(() => field.focus());
        expect(field).toHaveFocus();
        fireEvent.keyDown(field, { key: '1' });
        const input = screen.getByRole('spinbutton', { name: 'Tempo BPM' });
        expect(input).toBeInstanceOf(HTMLInputElement);
        if (!(input instanceof HTMLInputElement)) {
            throw new TypeError('Expected a tempo entry input');
        }
        expect(input).toHaveFocus();
        expect(input).toHaveValue(1);
        return input;
    }

    it('commits a typed decimal once and restores it through public undo and redo', async () => {
        const input = beginEntry();
        fireEvent.change(input, { target: { value: '12' } });
        expect(input).toHaveValue(12);
        fireEvent.change(input, { target: { value: '128' } });
        expect(input).toHaveValue(128);
        fireEvent.change(input, { target: { value: '128.5' } });
        expect(input).toHaveValue(128.5);
        fireEvent.change(input, { target: { value: '128.55' } });
        fireEvent.keyDown(input, { key: 'Enter' });
        fireEvent.blur(input);
        await settleWrites();
        expect(askedFor).toEqual([{ type: 'setTempo', payload: { bpm: 128.55 } }]);
        expect(transportStore.value?.tempo).toBe(128.55);
        expect(getCrdtDoc('root')).toMatchObject({ transport: { tempo: 128.55 } });
        expect(undoStore.value?.past).toHaveLength(1);
        await act(async () => {
            await undo();
        });
        flushAutomergeStorageWrites();
        expect(transportStore.value?.tempo).toBe(120);
        expect(getCrdtDoc('root')).toMatchObject({ transport: { tempo: 120 } });
        await act(async () => {
            await redo();
        });
        flushAutomergeStorageWrites();
        expect(transportStore.value?.tempo).toBe(128.55);
        expect(getCrdtDoc('root')).toMatchObject({ transport: { tempo: 128.55 } });
    });

    it('cancels entry without closing the editor or writing', async () => {
        const input = beginEntry();
        const before = documentHeads();
        fireEvent.change(input, { target: { value: '155' } });
        fireEvent.keyDown(input, { key: 'Escape' });
        await settleWrites();
        expect(screen.getByRole('dialog', { name: 'Tempo' })).toBeInTheDocument();
        expect(askedFor).toEqual([]);
        await expectNothingWritten(before);
    });

    it.each(['120', '', '9999', 'not a number'])('does not write %s on blur', async (value) => {
        const input = beginEntry();
        const before = documentHeads();
        fireEvent.change(input, { target: { value } });
        fireEvent.blur(input);
        await settleWrites();
        expect(askedFor).toEqual([]);
        await expectNothingWritten(before);
    });
});
