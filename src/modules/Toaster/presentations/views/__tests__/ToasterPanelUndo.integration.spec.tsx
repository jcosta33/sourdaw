import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { clearHandlerRegistry, registerHandlerMap } from '#/modules/Command/stores';
import { useGlobalKeyboardShortcuts } from '#/modules/CommandInterface/presentations/views';
import { defaultProjectStoreState, projectStore } from '#/modules/Project/stores';

import { registerToasterDevice, resetToasterDeviceLifecycleState, toasterStore } from '../../../stores/toasterStore';
import { ToasterPanel } from '../ToasterPanel';

const mocks = vi.hoisted(() => ({
    executeUserUndo: vi.fn<() => Promise<void>>(),
    executeUserRedo: vi.fn<() => Promise<void>>(),
    assignToasterPatternGroove: vi.fn<(input: unknown) => Promise<void>>(),
}));

vi.mock('#/modules/Command/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Command/useCases')>()),
    executeUserUndo: mocks.executeUserUndo,
    executeUserRedo: mocks.executeUserRedo,
}));
vi.mock('../../../useCases/assignToasterPatternGroove', () => ({
    assignToasterPatternGroove: mocks.assignToasterPatternGroove,
}));

const DEVICE_ID = 'toaster-undo-1';

/** The panel in what the shortcuts know as a device window, with the app's shortcuts listening. */
function DeviceWindow() {
    useGlobalKeyboardShortcuts();
    return (
        <div role="dialog" aria-label="Toaster" data-device-editor="" aria-modal="false">
            <ToasterPanel deviceId={DEVICE_ID} />
        </div>
    );
}

/** Changes the groove amount with an arrow key, which leaves the focus in its box. */
function changeGrooveAmount(): HTMLElement {
    registerToasterDevice(DEVICE_ID);
    render(<DeviceWindow />);
    const amount = screen.getByRole('spinbutton', { name: 'Pattern groove amount' });
    amount.focus();
    fireEvent.keyDown(amount, { key: 'ArrowDown' });
    fireEvent.keyUp(amount, { key: 'ArrowDown' });
    expect(mocks.assignToasterPatternGroove).toHaveBeenCalledOnce();
    return amount;
}

describe('Toaster value box and the app history keys', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.assignToasterPatternGroove.mockResolvedValue();
        toasterStore.set({});
        resetToasterDeviceLifecycleState();
        projectStore.set({ ...structuredClone(defaultProjectStoreState), loading: false, initialized: true });
        registerHandlerMap({
            togglePlayback: { undoable: false, execute: () => {}, describe: () => ({ label: 'togglePlayback' }) },
        });
    });

    afterEach(() => {
        cleanup();
        clearHandlerRegistry();
        projectStore.set(structuredClone(defaultProjectStoreState));
        toasterStore.set({});
        resetToasterDeviceLifecycleState();
    });

    it.each([
        { chord: 'Cmd+Z', shiftKey: false, expected: mocks.executeUserUndo },
        { chord: 'Cmd+Shift+Z', shiftKey: true, expected: mocks.executeUserRedo },
    ])('gives $chord in the box to the project, and not to the field as well', ({ shiftKey, expected }) => {
        const amount = changeGrooveAmount();

        const unhandled = fireEvent.keyDown(amount, { key: 'z', code: 'KeyZ', metaKey: true, shiftKey });

        expect(expected).toHaveBeenCalledOnce();
        expect(unhandled).toBe(false);
    });

    it('leaves Cmd+Z to the text while a number is being typed', () => {
        const amount = changeGrooveAmount();
        fireEvent.change(amount, { target: { value: '4' } });

        const unhandled = fireEvent.keyDown(amount, { key: 'z', code: 'KeyZ', metaKey: true });

        expect(mocks.executeUserUndo).not.toHaveBeenCalled();
        expect(unhandled).toBe(true);
    });
});
