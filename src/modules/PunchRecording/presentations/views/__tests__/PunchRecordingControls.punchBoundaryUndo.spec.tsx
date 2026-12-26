import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { Container } from '#/infra/di/Container';
import { createEventBus } from '#/infra/events/createEventBus';
import { configureAutomergeStoragePort } from '#/infra/store/storage/createAutomergeStorage';
import { clearHandlerRegistry, registerHandlerMap, undoStore } from '#/modules/Command/stores';
import { clearUndoHistory, redo, undo } from '#/modules/Command/useCases';
import { agentProjectRepairStateStore } from '#/modules/CrdtDocument/stores';
import { defaultTransportState, timeSignatureMapStore, transportStore } from '#/modules/Transport/stores';
import { getTransportHandlers } from '#/modules/Transport/useCases';
import {
    type ConfirmPayload,
    type NotifyPayload,
    type PromptPayload,
    setNotificationEventBus,
} from '#/utils/Notification/notificationEventBus';

import { punchRecordingStore } from '../../../stores/punchRecordingStore';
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

const punchInField = (): HTMLElement => screen.getByLabelText('Punch-in position in bars and beats');
const punchOutField = (): HTMLElement => screen.getByLabelText('Punch-out position in bars and beats');

const type = (field: HTMLElement, value: string): void => {
    fireEvent.change(field, { target: { value } });
};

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
        timeSignatureMapStore.set({ changes: [] });
        transportStore.set({ ...defaultTransportState, punchInBeat: 4, punchOutBeat: 16 });
    });

    afterEach(() => {
        agentProjectRepairStateStore.set(null);
        clearUndoHistory();
        clearHandlerRegistry();
        unsubscribeFromNotifications();
        Container.clear();
        timeSignatureMapStore.set({ changes: [] });
        configureAutomergeStoragePort(null);
    });

    it('records 1 undo entry and supports undo/redo when editing Punch-in and blurring', async () => {
        renderControls();

        type(punchInField(), '3.2');
        fireEvent.blur(punchInField());

        await waitFor(() => {
            expect(getPunchRegion()).toEqual({ punchInBeat: 9, punchOutBeat: 16 });
            expect(undoStore.value?.past).toHaveLength(1);
        });

        expect(undoStore.value?.past[0]?.label).toBe('Set punch in at beat 9');
        expect(undoStore.value?.future).toHaveLength(0);
        expect(notifications).toEqual([]);

        await undo();
        expect(getPunchRegion()).toEqual({ punchInBeat: 4, punchOutBeat: 16 });
        expect(undoStore.value?.past).toHaveLength(0);
        expect(undoStore.value?.future).toHaveLength(1);

        await redo();
        expect(getPunchRegion()).toEqual({ punchInBeat: 9, punchOutBeat: 16 });
        expect(undoStore.value?.past).toHaveLength(1);
        expect(undoStore.value?.future).toHaveLength(0);
    });

    it('records 1 undo entry and supports undo/redo when editing Punch-out and pressing Enter', async () => {
        renderControls();

        type(punchOutField(), '7.1');
        fireEvent.keyDown(punchOutField(), { key: 'Enter' });
        fireEvent.blur(punchOutField());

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

    it('couples crossing Punch-in (2.1 -> 6.1 with Out = 5.1) in 1 undo entry', async () => {
        renderControls();

        type(punchInField(), '6.1');
        fireEvent.blur(punchInField());

        await waitFor(() => {
            expect(getPunchRegion()).toEqual({ punchInBeat: 20, punchOutBeat: 21 });
            expect(undoStore.value?.past).toHaveLength(1);
        });

        await undo();
        expect(getPunchRegion()).toEqual({ punchInBeat: 4, punchOutBeat: 16 });

        await redo();
        expect(getPunchRegion()).toEqual({ punchInBeat: 20, punchOutBeat: 21 });
    });

    it('couples crossing Punch-out (5.1 -> 1.3 with In = 2.1) in 1 undo entry', async () => {
        renderControls();

        type(punchOutField(), '1.3');
        fireEvent.keyDown(punchOutField(), { key: 'Enter' });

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

        type(punchInField(), '2.1');
        fireEvent.blur(punchInField());
        type(punchOutField(), '5.1');
        fireEvent.keyDown(punchOutField(), { key: 'Enter' });

        expect(getPunchRegion()).toEqual({ punchInBeat: 4, punchOutBeat: 16 });
        expect(undoStore.value?.past).toHaveLength(0);

        type(punchInField(), '3.2');
        fireEvent.blur(punchInField());

        await waitFor(() => {
            expect(getPunchRegion()).toEqual({ punchInBeat: 9, punchOutBeat: 16 });
            expect(undoStore.value?.past).toHaveLength(1);
        });
        expect(undoStore.value?.past[0]?.label).toBe('Set punch in at beat 9');
    });

    it('keeps a stored position off the shown step through a meter change until its field is edited', async () => {
        transportStore.set({ ...defaultTransportState, punchInBeat: 33.37, punchOutBeat: 60 });
        renderControls();

        // Two bars of 4/4, then 7/8 from beat 8: 33.37 lies 355 ticks into the second eighth of bar 10.
        act(() => {
            timeSignatureMapStore.set({ changes: [{ id: 'seven-eight', beat: 8, numerator: 7, denominator: 8 }] });
        });
        expect(punchInField()).toHaveValue('10.2.355');

        fireEvent.focus(punchInField());
        fireEvent.keyDown(punchInField(), { key: 'Enter' });
        fireEvent.blur(punchInField());
        type(punchInField(), '10.3');
        type(punchInField(), '10.2.355');
        fireEvent.blur(punchInField());
        // A seven-eighth bar has no eighth beat, so the text names no position.
        type(punchInField(), '10.8');
        fireEvent.blur(punchInField());

        expect(getPunchRegion()).toEqual({ punchInBeat: 33.37, punchOutBeat: 60 });
        expect(undoStore.value?.past).toHaveLength(0);
        expect(punchInField()).toHaveValue('10.2.355');

        type(punchInField(), '10.3');
        fireEvent.keyDown(punchInField(), { key: 'Enter' });
        fireEvent.blur(punchInField());

        await waitFor(() => {
            expect(getPunchRegion()).toEqual({ punchInBeat: 33.5, punchOutBeat: 60 });
            expect(undoStore.value?.past).toHaveLength(1);
        });
    });

    it.each([
        { meter: '4/4', changes: [], typed: '4.3.240', beat: 14.5 },
        {
            // Two bars of 4/4, then 7/8 from beat 8: bar 10 opens on beat 32.5.
            meter: '7/8',
            changes: [{ id: 'seven-eight', beat: 8, numerator: 7, denominator: 8 }],
            typed: '10.2.100',
            beat: 33 + (100 / 480) * 0.5,
        },
    ])('writes and shows the off-beat position typed as $typed in $meter', async ({ changes, typed, beat }) => {
        timeSignatureMapStore.set({ changes });
        renderControls();

        type(punchOutField(), typed);
        fireEvent.keyDown(punchOutField(), { key: 'Enter' });

        await waitFor(() => {
            expect(undoStore.value?.past).toHaveLength(1);
        });
        expect(getPunchRegion().punchOutBeat).toBeCloseTo(beat, 9);
        expect(punchOutField()).toHaveValue(typed);
        expect(punchOutField()).toHaveAttribute('title', typed);
    });

    it('writes nothing for a tick beyond its beat', async () => {
        renderControls();

        type(punchOutField(), '4.3.480');
        fireEvent.keyDown(punchOutField(), { key: 'Enter' });
        expect(punchOutField()).toHaveValue('5.1');
        // Writes land in order, so this later edit arriving means the refused one never will.
        type(punchInField(), '2.3');
        fireEvent.keyDown(punchInField(), { key: 'Enter' });

        await waitFor(() => {
            expect(getPunchRegion().punchInBeat).toBe(6);
        });
        expect(getPunchRegion().punchOutBeat).toBe(16);
        expect(undoStore.value?.past).toHaveLength(1);
    });

    it('writes nothing for a negative or non-numeric In', async () => {
        renderControls();

        for (const text of ['-10', 'abc']) {
            type(punchInField(), text);
            fireEvent.blur(punchInField());
            expect(punchInField()).toHaveValue('2.1');
        }
        // Writes land in order, so this later edit arriving means the refused ones never will.
        type(punchOutField(), '6.1');
        fireEvent.keyDown(punchOutField(), { key: 'Enter' });

        await waitFor(() => {
            expect(getPunchRegion().punchOutBeat).toBe(20);
        });
        expect(getPunchRegion().punchInBeat).toBe(4);
        expect(undoStore.value?.past).toHaveLength(1);
    });

    it('does not commit or push history on IME composition Enter', async () => {
        renderControls();

        type(punchOutField(), '7.1');
        fireEvent.keyDown(punchOutField(), { key: 'Enter', isComposing: true });
        // Writes land in order, so this later edit arriving means the composing Enter wrote nothing.
        type(punchInField(), '2.3');
        fireEvent.keyDown(punchInField(), { key: 'Enter' });

        await waitFor(() => {
            expect(getPunchRegion().punchInBeat).toBe(6);
        });
        expect(getPunchRegion().punchOutBeat).toBe(16);
        expect(undoStore.value?.past).toHaveLength(1);

        type(punchOutField(), '6.1');
        fireEvent.keyDown(punchOutField(), { key: 'Enter' });

        await waitFor(() => {
            expect(getPunchRegion()).toEqual({ punchInBeat: 6, punchOutBeat: 20 });
            expect(undoStore.value?.past).toHaveLength(2);
        });
        expect(undoStore.value?.past[1]?.label).toBe('Set punch out at beat 20');
    });

    it.each([
        { state: 'typed back to its value', typed: ['2.12', '2.1'] },
        { state: 'edited', typed: ['4.1'] },
    ])('shows a new In and writes nothing on leaving a field $state', async ({ typed }) => {
        renderControls();
        for (const text of typed) {
            type(punchInField(), text);
        }

        act(() => {
            transportStore.set({ ...defaultTransportState, punchInBeat: 8, punchOutBeat: 16 });
        });
        expect(punchInField()).toHaveValue('3.1');
        fireEvent.blur(punchInField());
        // Writes land in order, so this later edit arriving means leaving wrote nothing.
        type(punchOutField(), '6.1');
        fireEvent.keyDown(punchOutField(), { key: 'Enter' });

        await waitFor(() => {
            expect(getPunchRegion().punchOutBeat).toBe(20);
        });
        expect(getPunchRegion().punchInBeat).toBe(8);
        expect(undoStore.value?.past).toHaveLength(1);
    });

    it.each([
        { state: 'typed back to its value', typed: ['5.12', '5.1'] },
        { state: 'edited', typed: ['7.1'] },
    ])('shows a new Out and writes nothing on leaving a field $state', async ({ typed }) => {
        renderControls();
        for (const text of typed) {
            type(punchOutField(), text);
        }

        act(() => {
            transportStore.set({ ...defaultTransportState, punchInBeat: 4, punchOutBeat: 20 });
        });
        expect(punchOutField()).toHaveValue('6.1');
        fireEvent.keyDown(punchOutField(), { key: 'Enter' });
        fireEvent.blur(punchOutField());
        type(punchInField(), '2.3');
        fireEvent.keyDown(punchInField(), { key: 'Enter' });

        await waitFor(() => {
            expect(getPunchRegion().punchInBeat).toBe(6);
        });
        expect(getPunchRegion().punchOutBeat).toBe(20);
        expect(undoStore.value?.past).toHaveLength(1);
    });

    it.each([
        { roll: 'Pre', key: 'defaultPreRoll', before: 4, after: 6, typed: ['43', '4'] },
        { roll: 'Pre', key: 'defaultPreRoll', before: 4, after: 6, typed: ['8'] },
        { roll: 'Post', key: 'defaultPostRoll', before: 2, after: 3, typed: ['23', '2'] },
        { roll: 'Post', key: 'defaultPostRoll', before: 2, after: 3, typed: ['8'] },
    ] as const)(
        'shows a new $roll-roll and writes nothing on leaving a field holding $typed',
        ({ roll, key, before, after, typed }) => {
            const state = { captures: [], defaultPreRoll: 4, defaultPostRoll: 2, defaultCrossfade: 0.25 };
            punchRecordingStore.set({ ...state, enabled: false });
            renderControls();
            const field = screen.getByLabelText(`${roll}-roll in beats`);
            expect(field).toHaveValue(before);
            for (const text of typed) {
                type(field, text);
            }

            act(() => {
                punchRecordingStore.set({ ...state, enabled: false, [key]: after });
            });
            expect(field).toHaveValue(after);
            fireEvent.blur(field);

            expect(punchRecordingStore.value?.[key]).toBe(after);
        }
    );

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

        type(punchInField(), '3.2');
        fireEvent.blur(punchInField());

        await waitFor(() => {
            expect(notifications).toHaveLength(1);
            expect(punchInField()).toHaveValue('2.1');
        });

        expect(notifications[0]?.level).toBe('warning');
        expect(getPunchRegion()).toEqual({ punchInBeat: 4, punchOutBeat: 16 });
        expect(undoStore.value?.past).toHaveLength(0);
    });
});
