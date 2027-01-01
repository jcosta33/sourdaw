import * as Automerge from '@automerge/automerge';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { TooltipProvider } from '#/components/ui/tooltip';
import { Container } from '#/infra/di/Container';
import { createEventBus } from '#/infra/events/createEventBus';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { clearHandlerRegistry, registerHandlerMap, undoHistoryStore } from '#/modules/Command/stores';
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
import {
    type ConfirmPayload,
    type NotifyPayload,
    type PromptPayload,
    setNotificationEventBus,
} from '#/utils/Notification/notificationEventBus';

import { TempoEditor } from '../TempoEditor';

// The suite stubs tooltips out; here they take focus and Escape as they do in the app.
vi.unmock('#/components/ui/tooltip');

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

function renderTempoEditor(): void {
    render(
        <TooltipProvider>
            <TempoEditor />
        </TooltipProvider>
    );
}

function openTempoPopover(): HTMLElement {
    renderTempoEditor();
    fireEvent.click(screen.getByTestId('transport-tempo'));
    return screen.getByRole('spinbutton', { name: 'Tempo BPM' });
}

function getTempoInput(): HTMLInputElement {
    const control = screen.getByRole('spinbutton', { name: 'Tempo BPM' });
    if (!(control instanceof HTMLInputElement)) {
        throw new TypeError('Expected Tempo BPM number input');
    }
    return control;
}

describe('typed tempo entry', () => {
    beforeEach(() => {
        dispatched.length = 0;
        askedFor.length = 0;
        fillActionDispatchRegisteredPorts();
        Container.clear();
        setNotificationEventBus(
            createEventBus<{ 'ui.notify': NotifyPayload; 'ui.confirm': ConfirmPayload; 'ui.prompt': PromptPayload }>()
        );
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('typed tempo entry');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        clearHandlerRegistry();
        registerHandlerMap(getTransportHandlers());
        clearUndoHistory();
        sessionStorage.removeItem('sourdaw-undo-session');
        transportStore.set({ ...defaultTransportState, tempo: 120, playheadPosition: 0 });
        tempoMapStore.set({ changes: [] });
        flushAutomergeStorageWrites();
    });

    afterEach(() => {
        cleanup();
        clearUndoHistory();
        clearHandlerRegistry();
        tempoMapStore.set({ changes: [] });
        transportStore.set(structuredClone(defaultTransportState));
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
        Container.clear();
    });

    it('commits a typed decimal once and restores it through public undo and redo', async () => {
        const field = openTempoPopover();
        act(() => field.focus());

        fireEvent.keyDown(field, { key: '1' });
        const input = getTempoInput();
        expect(input).toHaveFocus();
        expect(input).toHaveValue(1);

        fireEvent.change(input, { target: { value: '128.55' } });
        fireEvent.keyDown(input, { key: 'Enter' });
        fireEvent.blur(input);

        await settleWrites();
        expect(askedFor).toEqual([{ type: 'setTempo', payload: { bpm: 128.55 } }]);
        expect(transportStore.value?.tempo).toBe(128.55);
        expect(undoHistoryStore.value?.past).toHaveLength(1);
        flushAutomergeStorageWrites();
        expect(getCrdtDoc('root')).toMatchObject({ transport: { tempo: 128.55 } });

        const settledField = screen.getByRole('spinbutton', { name: 'Tempo BPM' });
        expect(settledField).not.toBeInstanceOf(HTMLInputElement);
        expect(settledField).toHaveFocus();

        expect((await undo()).headConsumed).toBe(true);
        flushAutomergeStorageWrites();
        expect(transportStore.value?.tempo).toBe(120);
        expect(getCrdtDoc('root')).toMatchObject({ transport: { tempo: 120 } });

        await redo();
        flushAutomergeStorageWrites();
        expect(transportStore.value?.tempo).toBe(128.55);
        expect(getCrdtDoc('root')).toMatchObject({ transport: { tempo: 128.55 } });
    });

    it('cancels entry without closing the editor or writing', async () => {
        const headsBefore = documentHeads();
        const field = openTempoPopover();
        act(() => field.focus());

        fireEvent.keyDown(field, { key: '1' });
        const input = getTempoInput();
        fireEvent.change(input, { target: { value: '145' } });
        fireEvent.keyDown(input, { key: 'Escape' });

        await settleWrites();
        expect(askedFor).toEqual([]);
        expect(screen.getByRole('dialog', { name: 'Tempo' })).toBeInTheDocument();
        const settledField = screen.getByRole('spinbutton', { name: 'Tempo BPM' });
        expect(settledField).not.toBeInstanceOf(HTMLInputElement);
        expect(settledField).toHaveFocus();
        expect(settledField).toHaveTextContent('120 BPM');
        expect(undoHistoryStore.value?.past).toHaveLength(0);
        expect(transportStore.value?.tempo).toBe(120);
        expect(documentHeads()).toEqual(headsBefore);
    });

    it.each(['120', '', '19', '301', '9999', 'not a number'])('does not write %s on blur', async (typed) => {
        const headsBefore = documentHeads();
        const field = openTempoPopover();
        act(() => field.focus());

        fireEvent.keyDown(field, { key: 'Enter' });
        const input = getTempoInput();
        fireEvent.change(input, { target: { value: typed } });
        fireEvent.blur(input);

        await settleWrites();
        expect(askedFor).toEqual([]);
        expect(screen.getByRole('spinbutton', { name: 'Tempo BPM' })).not.toBeInstanceOf(HTMLInputElement);
        expect(undoHistoryStore.value?.past).toHaveLength(0);
        expect(transportStore.value?.tempo).toBe(120);
        expect(documentHeads()).toEqual(headsBefore);
    });

    it('focuses the tempo field on click so typing a number and pressing Enter commits once', async () => {
        const field = openTempoPopover();
        fireEvent.click(field);
        expect(field).toHaveFocus();

        fireEvent.keyDown(field, { key: '1' });
        const input = getTempoInput();
        expect(input).toHaveValue(1);

        fireEvent.change(input, { target: { value: '136' } });
        fireEvent.keyDown(input, { key: 'Enter' });

        await settleWrites();
        expect(askedFor).toEqual([{ type: 'setTempo', payload: { bpm: 136 } }]);
        expect(transportStore.value?.tempo).toBe(136);
        expect(undoHistoryStore.value?.past).toHaveLength(1);
    });

    it('does not open typed entry and keeps the lock reason readable while locked on a linear tempo ramp', () => {
        tempoMapStore.set({
            changes: [
                { id: 'ramp-1', beat: 0, tempo: 100, curve: 'linear' },
                { id: 'ramp-2', beat: 8, tempo: 140, curve: 'instant' },
            ],
        });
        transportStore.set({ ...defaultTransportState, tempo: 120, playheadPosition: 4 });
        flushAutomergeStorageWrites();
        const headsBefore = documentHeads();

        const field = openTempoPopover();
        expect(field).toHaveAttribute('aria-readonly', 'true');
        expect(screen.getByTestId('tempo-lock-reason')).toHaveTextContent('Ramp');
        expect(field).toHaveAttribute('aria-describedby', 'tempo-field-description');
        expect(field).toHaveAccessibleDescription(
            'The playhead is inside a tempo ramp. Edit its end points in the tempo map.'
        );

        act(() => field.focus());
        fireEvent.keyDown(field, { key: '1' });
        fireEvent.keyDown(field, { key: 'Enter' });
        fireEvent.keyDown(field, { key: 'F2' });
        fireEvent.doubleClick(field);

        const lockedField = screen.getByRole('spinbutton', { name: 'Tempo BPM' });
        expect(lockedField).not.toBeInstanceOf(HTMLInputElement);
        expect(screen.getByTestId('tempo-lock-reason')).toHaveTextContent('Ramp');
        expect(lockedField).toHaveAccessibleDescription(
            'The playhead is inside a tempo ramp. Edit its end points in the tempo map.'
        );
        expect(askedFor).toEqual([]);
        expect(undoHistoryStore.value?.past).toHaveLength(0);
        expect(documentHeads()).toEqual(headsBefore);
    });

    it('opens typed entry on double-click while a tempo map governs and updates that event as one undo step', async () => {
        tempoMapStore.set({
            changes: [{ id: 'c1', beat: 4, tempo: 140, curve: 'instant' }],
        });
        transportStore.set({ ...defaultTransportState, tempo: 120, playheadPosition: 4 });
        flushAutomergeStorageWrites();

        const field = openTempoPopover();
        expect(field).toHaveAttribute('aria-valuenow', '140');

        fireEvent.doubleClick(field);
        const input = getTempoInput();
        expect(input).toHaveValue(140);

        fireEvent.change(input, { target: { value: '152.25' } });
        fireEvent.keyDown(input, { key: 'Enter' });

        await settleWrites();
        expect(askedFor).toEqual([{ type: 'setTempo', payload: { bpm: 152.25, tempoChangeId: 'c1' } }]);
        expect(tempoMapStore.value?.changes[0]?.tempo).toBe(152.25);
        expect(undoHistoryStore.value?.past).toHaveLength(1);
        flushAutomergeStorageWrites();
        expect(getCrdtDoc('root')).toMatchObject({
            tempoMap: { changes: [{ id: 'c1', beat: 4, tempo: 152.25, curve: 'instant' }] },
        });

        expect((await undo()).headConsumed).toBe(true);
        flushAutomergeStorageWrites();
        expect(tempoMapStore.value?.changes[0]?.tempo).toBe(140);
    });
});
