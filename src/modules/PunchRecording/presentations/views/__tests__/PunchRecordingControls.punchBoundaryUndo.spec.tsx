import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { Container } from '#/infra/di/Container';
import { createEventBus } from '#/infra/events/createEventBus';
import { configureAutomergeStoragePort } from '#/infra/store/storage/createAutomergeStorage';
import { clearHandlerRegistry, registerHandlerMap, undoStore } from '#/modules/Command/stores';
import { clearUndoHistory, redo, undo } from '#/modules/Command/useCases';
import { agentProjectRepairStateStore } from '#/modules/CrdtDocument/stores';
import { defaultTransportState, transportStore } from '#/modules/Transport/stores';
import { getTransportHandlers } from '#/modules/Transport/useCases';
import {
    type ConfirmPayload,
    type NotifyPayload,
    type PromptPayload,
    setNotificationEventBus,
} from '#/utils/Notification/notificationEventBus';

import { PunchRecordingControls } from '../PunchRecordingControls';

type NotificationEvents = {
    'ui.notify': NotifyPayload;
    'ui.confirm': ConfirmPayload;
    'ui.prompt': PromptPayload;
};

let notifications: NotifyPayload[] = [];
let unsubscribeFromNotifications: () => void = () => undefined;

function getPunchRegion(): { punchInBeat: number; punchOutBeat: number } {
    const state = transportStore.value;
    if (!state) {
        throw new Error('Expected Transport state');
    }
    return { punchInBeat: state.punchInBeat, punchOutBeat: state.punchOutBeat };
}

function renderControls(): void {
    render(<PunchRecordingControls />);
}

describe('PunchRecordingControls punch boundary undo/redo integration', () => {
    beforeEach(() => {
        fillActionDispatchRegisteredPorts();
        Container.clear();
        configureAutomergeStoragePort(null);
        clearHandlerRegistry();
        registerHandlerMap(getTransportHandlers());

        const notificationEventBus = createEventBus<NotificationEvents>();
        notifications = [];
        unsubscribeFromNotifications = notificationEventBus.on('ui.notify', (notification) => {
            notifications.push(notification);
        });
        setNotificationEventBus(notificationEventBus);

        agentProjectRepairStateStore.set(null);
        clearUndoHistory();
        transportStore.set({ ...defaultTransportState, punchInBeat: 4, punchOutBeat: 16 });
    });

    afterEach(() => {
        agentProjectRepairStateStore.set(null);
        clearUndoHistory();
        clearHandlerRegistry();
        unsubscribeFromNotifications();
        Container.clear();
        configureAutomergeStoragePort(null);
    });

    it('records 1 undo entry and supports undo/redo when editing Punch-in beat and blurring', async () => {
        renderControls();
        const input = screen.getByLabelText('Punch-in beat') as HTMLInputElement;

        fireEvent.change(input, { target: { value: '8.5' } });
        fireEvent.blur(input);

        await waitFor(() => {
            expect(getPunchRegion()).toEqual({ punchInBeat: 8.5, punchOutBeat: 16 });
            expect(undoStore.value?.past).toHaveLength(1);
        });

        expect(undoStore.value?.past[0]?.label).toBe('Set punch in at beat 8.5');
        expect(undoStore.value?.future).toHaveLength(0);
        expect(notifications).toEqual([]);

        await undo();
        expect(getPunchRegion()).toEqual({ punchInBeat: 4, punchOutBeat: 16 });
        expect(undoStore.value?.past).toHaveLength(0);
        expect(undoStore.value?.future).toHaveLength(1);

        await redo();
        expect(getPunchRegion()).toEqual({ punchInBeat: 8.5, punchOutBeat: 16 });
        expect(undoStore.value?.past).toHaveLength(1);
        expect(undoStore.value?.future).toHaveLength(0);
    });

    it('records 1 undo entry and supports undo/redo when editing Punch-out beat and pressing Enter', async () => {
        renderControls();
        const input = screen.getByLabelText('Punch-out beat') as HTMLInputElement;

        fireEvent.change(input, { target: { value: '24' } });
        fireEvent.keyDown(input, { key: 'Enter' });

        await waitFor(() => {
            expect(getPunchRegion()).toEqual({ punchInBeat: 4, punchOutBeat: 24 });
            expect(undoStore.value?.past).toHaveLength(1);
        });

        expect(undoStore.value?.past[0]?.label).toBe('Set punch out at beat 24');
        expect(notifications).toEqual([]);

        await undo();
        expect(getPunchRegion()).toEqual({ punchInBeat: 4, punchOutBeat: 16 });

        await redo();
        expect(getPunchRegion()).toEqual({ punchInBeat: 4, punchOutBeat: 24 });
    });

    it('couples crossing Punch-in beat (4 -> 20 with Out = 16) in 1 undo entry', async () => {
        renderControls();
        const input = screen.getByLabelText('Punch-in beat') as HTMLInputElement;

        fireEvent.change(input, { target: { value: '20' } });
        fireEvent.blur(input);

        await waitFor(() => {
            expect(getPunchRegion()).toEqual({ punchInBeat: 20, punchOutBeat: 21 });
            expect(undoStore.value?.past).toHaveLength(1);
        });

        await undo();
        expect(getPunchRegion()).toEqual({ punchInBeat: 4, punchOutBeat: 16 });

        await redo();
        expect(getPunchRegion()).toEqual({ punchInBeat: 20, punchOutBeat: 21 });
    });

    it('couples crossing Punch-out beat (16 -> 2 with In = 4) in 1 undo entry', async () => {
        renderControls();
        const input = screen.getByLabelText('Punch-out beat') as HTMLInputElement;

        fireEvent.change(input, { target: { value: '2' } });
        fireEvent.keyDown(input, { key: 'Enter' });

        await waitFor(() => {
            expect(getPunchRegion()).toEqual({ punchInBeat: 1, punchOutBeat: 2 });
            expect(undoStore.value?.past).toHaveLength(1);
        });

        await undo();
        expect(getPunchRegion()).toEqual({ punchInBeat: 4, punchOutBeat: 16 });

        await redo();
        expect(getPunchRegion()).toEqual({ punchInBeat: 1, punchOutBeat: 2 });
    });

    it('does not push undo history for no-op edits on In or Out', async () => {
        renderControls();
        const inInput = screen.getByLabelText('Punch-in beat') as HTMLInputElement;
        const outInput = screen.getByLabelText('Punch-out beat') as HTMLInputElement;

        fireEvent.change(inInput, { target: { value: '4' } });
        fireEvent.blur(inInput);
        fireEvent.change(outInput, { target: { value: '16' } });
        fireEvent.keyDown(outInput, { key: 'Enter' });

        expect(getPunchRegion()).toEqual({ punchInBeat: 4, punchOutBeat: 16 });
        expect(undoStore.value?.past).toHaveLength(0);

        fireEvent.change(inInput, { target: { value: '8.5' } });
        fireEvent.blur(inInput);

        await waitFor(() => {
            expect(getPunchRegion()).toEqual({ punchInBeat: 8.5, punchOutBeat: 16 });
            expect(undoStore.value?.past).toHaveLength(1);
        });
        expect(undoStore.value?.past[0]?.label).toBe('Set punch in at beat 8.5');
    });

    it('clamps below-min (-10) to 0 and non-numeric (abc) to 0 with exact undo/redo', async () => {
        renderControls();
        const inInput = screen.getByLabelText('Punch-in beat') as HTMLInputElement;

        fireEvent.change(inInput, { target: { value: '-10' } });
        fireEvent.blur(inInput);

        await waitFor(() => {
            expect(getPunchRegion()).toEqual({ punchInBeat: 0, punchOutBeat: 16 });
            expect(undoStore.value?.past).toHaveLength(1);
        });

        await undo();
        expect(getPunchRegion()).toEqual({ punchInBeat: 4, punchOutBeat: 16 });

        fireEvent.change(inInput, { target: { value: 'abc' } });
        fireEvent.blur(inInput);

        await waitFor(() => {
            expect(getPunchRegion()).toEqual({ punchInBeat: 0, punchOutBeat: 16 });
            expect(undoStore.value?.past).toHaveLength(1);
        });

        await undo();
        expect(getPunchRegion()).toEqual({ punchInBeat: 4, punchOutBeat: 16 });
    });

    it('does not commit or push history on IME composition Enter', async () => {
        renderControls();
        const outInput = screen.getByLabelText('Punch-out beat') as HTMLInputElement;

        fireEvent.change(outInput, { target: { value: '24' } });
        fireEvent.keyDown(outInput, { key: 'Enter', isComposing: true });

        expect(getPunchRegion()).toEqual({ punchInBeat: 4, punchOutBeat: 16 });
        expect(undoStore.value?.past).toHaveLength(0);

        fireEvent.change(outInput, { target: { value: '20' } });
        fireEvent.keyDown(outInput, { key: 'Enter' });

        await waitFor(() => {
            expect(getPunchRegion()).toEqual({ punchInBeat: 4, punchOutBeat: 20 });
            expect(undoStore.value?.past).toHaveLength(1);
        });
        expect(undoStore.value?.past[0]?.label).toBe('Set punch out at beat 20');
    });

    it('emits a warning notification and leaves transportStore and undoStore unchanged on admission refusal', async () => {
        agentProjectRepairStateStore.set({
            audioGraphValid: false,
            detectedRevision: 'repair-revision',
            inspectionAvailable: true,
            projectInvariantsValid: true,
            rawProjectRetained: true,
            repairCandidates: [],
            status: 'repair-required',
        });

        renderControls();
        const inInput = screen.getByLabelText('Punch-in beat') as HTMLInputElement;

        fireEvent.change(inInput, { target: { value: '8.5' } });
        fireEvent.blur(inInput);

        await waitFor(() => {
            expect(notifications).toHaveLength(1);
            expect(inInput).toHaveValue(4);
        });

        expect(notifications[0]?.level).toBe('warning');
        expect(getPunchRegion()).toEqual({ punchInBeat: 4, punchOutBeat: 16 });
        expect(undoStore.value?.past).toHaveLength(0);
    });
});
