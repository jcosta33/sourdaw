import { render, screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';

import { executeUserAppAction } from '#/modules/Command/useCases';

import { MacrosPanel } from '../MacrosPanel';

const panelState = {
    macros: [{ id: 'macro-1', name: 'Macro One', actions: [{ type: 'noop' }] }],
    recording: false,
    currentRecording: [],
};

vi.mock('#/infra/store/useStore', () => ({
    useStore: vi.fn(() => panelState),
}));

vi.mock('#/modules/Command/useCases', () => ({
    executeUserAppAction: vi.fn(),
    executeAppAction: vi.fn(),
    startMacroRecording: vi.fn(),
    stopMacroRecording: vi.fn(),
    pushUndoEntry: vi.fn(),
    syncActionReplayMetadata: vi.fn(),
    resetActionReplayAuthority: vi.fn(),
    REDO_NOT_APPLIED: Symbol('REDO_NOT_APPLIED'),
    isAppActionCommittedError: vi.fn(() => false),
}));

describe('MacrosPanel', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('should render without crashing', () => {
        const { container } = render(<MacrosPanel />);
        expect(document.body).toBeTruthy();
        expect(container.firstChild).toHaveClass('bg-transparent');
    });

    it('should render the recorded macros from the store', () => {
        render(<MacrosPanel />);
        expect(screen.getByText('Macro One')).toBeInTheDocument();
    });

    it('should have interactive elements', () => {
        render(<MacrosPanel />);
        const buttons = screen.queryAllByRole('button');
        expect(buttons.length).toBeGreaterThan(0);
    });

    it('plays a macro through the user dispatch wrapper', () => {
        render(<MacrosPanel />);

        fireEvent.click(screen.getByRole('button', { name: 'Play macro Macro One' }));

        expect(executeUserAppAction).toHaveBeenCalledExactlyOnceWith({
            type: 'playMacro',
            payload: { macroId: 'macro-1' },
        });
    });

    it('shows the hover keys while keyboard focus is on one of them', () => {
        render(<MacrosPanel />);

        const keys = screen.getByRole('button', { name: 'Delete macro Macro One' }).parentElement;

        expect(keys).toHaveClass('group-hover:opacity-100', 'focus-within:opacity-100');
    });

    it('deletes a macro through the user dispatch wrapper', () => {
        render(<MacrosPanel />);

        fireEvent.click(screen.getByRole('button', { name: 'Delete macro Macro One' }));

        expect(executeUserAppAction).toHaveBeenCalledExactlyOnceWith({
            type: 'deleteMacro',
            payload: { macroId: 'macro-1' },
        });
    });

    it('waits for composition to finish before committing a rename with Enter', () => {
        render(<MacrosPanel />);

        fireEvent.click(screen.getByRole('button', { name: 'Rename macro Macro One' }));
        const input = screen.getByRole('textbox');
        fireEvent.change(input, { target: { value: 'Renamed' } });
        fireEvent.keyDown(input, { key: 'Enter', isComposing: true });
        expect(executeUserAppAction).not.toHaveBeenCalled();
        expect(screen.getByRole('textbox')).toHaveValue('Renamed');

        fireEvent.keyDown(input, { key: 'Enter' });
        expect(executeUserAppAction).toHaveBeenCalledExactlyOnceWith({
            type: 'renameMacro',
            payload: { macroId: 'macro-1', name: 'Renamed' },
        });
    });

    it('commits a rename through the user dispatch wrapper', () => {
        render(<MacrosPanel />);

        fireEvent.click(screen.getByRole('button', { name: 'Rename macro Macro One' }));
        const input = screen.getByRole('textbox');
        fireEvent.change(input, { target: { value: 'Renamed' } });
        fireEvent.blur(input);

        expect(executeUserAppAction).toHaveBeenCalledExactlyOnceWith({
            type: 'renameMacro',
            payload: { macroId: 'macro-1', name: 'Renamed' },
        });
    });

    it('uses browser row hover fill on the record button, macro row, and rename button', () => {
        render(<MacrosPanel />);

        const hoverClass = 'hover:bg-[var(--color-browser-row-hover)]';
        const controls = [
            screen.getByRole('button', { name: 'Start macro recording' }),
            screen.getByText('Macro One').parentElement,
            screen.getByRole('button', { name: 'Rename macro Macro One' }),
        ];

        for (const control of controls) {
            expect(control).toHaveClass(hoverClass);
            expect(control).not.toHaveClass('hover:bg-white/5');
        }
    });
});
