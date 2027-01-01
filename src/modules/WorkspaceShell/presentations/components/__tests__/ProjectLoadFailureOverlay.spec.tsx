import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { isModalSurfaceOpen } from '#/utils/UI/modalSurfaces';

import { ProjectLoadFailureOverlay } from '../ProjectLoadFailureOverlay';

const MESSAGE = 'Your previous session was closed to open this project, and the project failed to open.';

const renderOverlay = () =>
    render(
        <ProjectLoadFailureOverlay
            message={MESSAGE}
            projectName="Night Shift"
            onReload={vi.fn()}
            titleStrip={
                <div data-testid="title-strip">
                    <button type="button">Minimize window</button>
                    <button type="button">Close window</button>
                </div>
            }
        />
    );

describe('ProjectLoadFailureOverlay', () => {
    it('is named by the project and described by the reason it did not open', () => {
        renderOverlay();

        const dialog = screen.getByRole('alertdialog', { name: 'Could not open “Night Shift”' });
        expect(dialog).toHaveAccessibleDescription(MESSAGE);
    });

    it('carries the strip that moves the window', () => {
        renderOverlay();

        expect(screen.getByRole('alertdialog')).toContainElement(screen.getByTestId('title-strip'));
    });

    it('offers Reload at the size of a full-screen failure key', () => {
        renderOverlay();

        expect(screen.getByRole('button', { name: 'Reload' })).toHaveAttribute('data-size', 'lg');
    });

    it('takes Tab and Shift+Tab round the window buttons and Reload', () => {
        renderOverlay();
        const dialog = screen.getByRole('alertdialog');
        const minimize = screen.getByRole('button', { name: 'Minimize window' });
        const close = screen.getByRole('button', { name: 'Close window' });
        const reload = screen.getByRole('button', { name: 'Reload' });
        expect(reload).toHaveFocus();

        expect(fireEvent.keyDown(dialog, { key: 'Tab' })).toBe(false);
        expect(minimize).toHaveFocus();

        fireEvent.keyDown(dialog, { key: 'Tab' });
        expect(close).toHaveFocus();

        expect(fireEvent.keyDown(dialog, { key: 'Tab', shiftKey: true })).toBe(false);
        expect(minimize).toHaveFocus();

        fireEvent.keyDown(dialog, { key: 'Tab', shiftKey: true });
        expect(reload).toHaveFocus();
    });

    it('counts as an open modal surface for as long as it is on screen', () => {
        const { unmount } = renderOverlay();
        expect(isModalSurfaceOpen()).toBe(true);

        unmount();

        expect(isModalSurfaceOpen()).toBe(false);
    });
});
