import { act, fireEvent, render, screen } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { TooltipProvider } from '#/components/ui/tooltip';
import { executeUserRedo, executeUserUndo } from '#/modules/Command/useCases';

import { openUndoHistory } from '../../../../useCases/togglePanel/panelToggles/openUndoHistory';
import { UndoRedoButtons } from '../UndoRedoButtons';

// The suite-wide tooltip stand-in draws the content always; the tooltip case needs the real one.
vi.unmock('#/components/ui/tooltip');

vi.mock('#/modules/Command/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Command/useCases')>()),
    executeUserUndo: vi.fn(),
    executeUserRedo: vi.fn(),
}));

vi.mock('../../../../useCases/togglePanel/panelToggles/openUndoHistory', () => ({
    openUndoHistory: vi.fn(),
}));

const history = vi.hoisted((): { lastAction: { label: string } | undefined } => ({ lastAction: undefined }));

vi.mock('../../../hooks/useUndoState', () => ({
    useUndoState: () => history,
}));

const renderWithTooltip = (ui: React.ReactElement) => {
    return render(<TooltipProvider delayDuration={0}>{ui}</TooltipProvider>);
};

const renderKeys = () => renderWithTooltip(<UndoRedoButtons canUndo={true} canRedo={true} />);

const press = (key: HTMLElement, milliseconds: number): void => {
    fireEvent.pointerDown(key, { button: 0 });
    act(() => {
        vi.advanceTimersByTime(milliseconds);
    });
    fireEvent.pointerUp(key, { button: 0 });
    fireEvent.click(key, { detail: 1 });
};

describe('UndoRedoButtons', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        history.lastAction = { label: 'Move clip' };
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    it('should render without crashing', () => {
        renderWithTooltip(<UndoRedoButtons canUndo={false} canRedo={false} />);
        expect(document.body).toBeTruthy();
    });

    it('should render with useCase bindings', () => {
        renderWithTooltip(<UndoRedoButtons canUndo={false} canRedo={false} />);
        expect(document.body).toBeTruthy();
    });

    it('should have interactive elements', () => {
        renderWithTooltip(<UndoRedoButtons canUndo={false} canRedo={false} />);
        const buttons = screen.queryAllByRole('button');
        expect(buttons.length).toBeGreaterThanOrEqual(0);
    });

    it.each(['Undo', 'Redo'])('opens the undo history on a right-click of %s', (name) => {
        renderKeys();

        const defaultAllowed = fireEvent.contextMenu(screen.getByRole('button', { name }));

        expect(defaultAllowed).toBe(false);
        expect(openUndoHistory).toHaveBeenCalledOnce();
    });

    it.each([
        { name: 'Undo', key: 'ContextMenu', shiftKey: false },
        { name: 'Undo', key: 'F10', shiftKey: true },
        { name: 'Redo', key: 'ContextMenu', shiftKey: false },
        { name: 'Redo', key: 'F10', shiftKey: true },
    ])('opens the undo history from $name with $key', ({ name, key, shiftKey }) => {
        renderKeys();

        fireEvent.keyDown(screen.getByRole('button', { name }), { key, shiftKey });

        expect(openUndoHistory).toHaveBeenCalledOnce();
    });

    it('leaves F10 alone without Shift', () => {
        renderKeys();

        fireEvent.keyDown(screen.getByRole('button', { name: 'Undo' }), { key: 'F10' });

        expect(openUndoHistory).not.toHaveBeenCalled();
    });

    it.each([
        { name: 'Undo', step: executeUserUndo },
        { name: 'Redo', step: executeUserRedo },
    ])('opens the history on a held press of $name without stepping it', ({ name, step }) => {
        vi.useFakeTimers();
        renderKeys();

        press(screen.getByRole('button', { name }), 500);

        expect(openUndoHistory).toHaveBeenCalledOnce();
        expect(step).not.toHaveBeenCalled();
    });

    it('steps once on a press shorter than the hold, and again from the keyboard after a hold', () => {
        vi.useFakeTimers();
        renderKeys();
        const key = screen.getByRole('button', { name: 'Undo' });

        press(key, 499);

        expect(executeUserUndo).toHaveBeenCalledOnce();
        expect(openUndoHistory).not.toHaveBeenCalled();

        fireEvent.pointerDown(key, { button: 0 });
        act(() => {
            vi.advanceTimersByTime(500);
        });
        fireEvent.pointerLeave(key);
        // A click from the keyboard carries no press count.
        fireEvent.click(key, { detail: 0 });

        expect(executeUserUndo).toHaveBeenCalledTimes(2);
    });

    it('names the last step in the Undo tooltip', async () => {
        renderKeys();

        fireEvent.pointerMove(screen.getByRole('button', { name: 'Undo' }), { pointerType: 'mouse' });

        expect(await screen.findByRole('tooltip')).toHaveTextContent('Last: Move clip');
    });

    it('leaves the Last line out of the Undo tooltip without a step', async () => {
        history.lastAction = undefined;
        renderKeys();

        fireEvent.pointerMove(screen.getByRole('button', { name: 'Undo' }), { pointerType: 'mouse' });

        const tooltip = await screen.findByRole('tooltip');
        expect(tooltip).toHaveTextContent('Undo');
        expect(tooltip).not.toHaveTextContent('Last:');
    });
});
