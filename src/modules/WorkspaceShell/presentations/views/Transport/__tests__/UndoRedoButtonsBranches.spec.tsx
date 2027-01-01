import { render, screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('#/modules/Command/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Command/useCases')>()),
    executeUserAppAction: vi.fn(),
    executeUserUndo: vi.fn(),
    executeUserRedo: vi.fn(),
}));

import { executeUserRedo, executeUserUndo } from '#/modules/Command/useCases';

import { UndoRedoButtons } from '../UndoRedoButtons';

const mockedExecuteUserUndo = vi.mocked(executeUserUndo);
const mockedExecuteUserRedo = vi.mocked(executeUserRedo);

beforeEach(() => {
    vi.clearAllMocks();
});

describe('UndoRedoButtons — group structure', () => {
    it('renders a group with aria-label "Undo/Redo"', () => {
        render(<UndoRedoButtons canUndo canRedo />);
        expect(screen.getByRole('group')).toHaveAttribute('aria-label', 'Undo/Redo');
    });

    it('renders exactly 2 buttons', () => {
        render(<UndoRedoButtons canUndo canRedo />);
        expect(screen.getAllByRole('button')).toHaveLength(2);
    });

    it('draws two normal keys with 16px icons and no well around them', () => {
        const { container } = render(<UndoRedoButtons canUndo canRedo />);

        expect(container.querySelector('.daw-control-strip, .daw-readout-well')).toBeNull();
        for (const key of screen.getAllByRole('button')) {
            expect(key).toHaveAttribute('data-variant', 'default');
            expect(key).toHaveAttribute('data-size', 'icon-wide');
            expect(key.querySelector('svg')).toHaveClass('size-4');
        }
        expect(screen.getByRole('group').className).not.toMatch(/daw-control-strip|daw-readout-well/u);
    });
});

describe('UndoRedoButtons — disabled states', () => {
    it('disables Undo button when canUndo is false', () => {
        render(<UndoRedoButtons canUndo={false} canRedo />);
        expect(screen.getByRole('button', { name: 'Undo' })).toBeDisabled();
    });

    it('enables Undo button when canUndo is true', () => {
        render(<UndoRedoButtons canUndo canRedo />);
        expect(screen.getByRole('button', { name: 'Undo' })).toBeEnabled();
    });

    it('disables Redo button when canRedo is false', () => {
        render(<UndoRedoButtons canUndo canRedo={false} />);
        expect(screen.getByRole('button', { name: 'Redo' })).toBeDisabled();
    });

    it('enables Redo button when canRedo is true', () => {
        render(<UndoRedoButtons canUndo canRedo />);
        expect(screen.getByRole('button', { name: 'Redo' })).toBeEnabled();
    });
});

describe('UndoRedoButtons — click wiring', () => {
    it('calls executeUserUndo() when Undo button clicked', () => {
        render(<UndoRedoButtons canUndo canRedo />);
        fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
        expect(mockedExecuteUserUndo).toHaveBeenCalledTimes(1);
    });

    it('calls executeUserRedo() when Redo button clicked', () => {
        render(<UndoRedoButtons canUndo canRedo />);
        fireEvent.click(screen.getByRole('button', { name: 'Redo' }));
        expect(mockedExecuteUserRedo).toHaveBeenCalledTimes(1);
    });

    it('does not call executeUserUndo when Undo is disabled and clicked', () => {
        render(<UndoRedoButtons canUndo={false} canRedo />);
        // fireEvent.click on a disabled button is a no-op in testing-library
        fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
        expect(mockedExecuteUserUndo).not.toHaveBeenCalled();
    });
});
