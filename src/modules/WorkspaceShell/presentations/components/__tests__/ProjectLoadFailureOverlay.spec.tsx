import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { formatBackupTimestamp } from '#/utils/formatBackupDetails';
import { isModalSurfaceOpen } from '#/utils/UI/modalSurfaces';

import { ProjectLoadFailureOverlay } from '../ProjectLoadFailureOverlay';

const MESSAGE = 'Your previous session was closed to open this project, and the project failed to open.';

const renderOverlay = (overrides: Partial<Parameters<typeof ProjectLoadFailureOverlay>[0]> = {}) =>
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
            {...overrides}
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

    it('renders Open Newest Backup as Copy with backup details when recoveryBackup is provided', () => {
        const createdAt = 1_700_000_060_000;
        const onRecoverFromBackup = vi.fn();

        renderOverlay({
            recoveryBackup: {
                createdAt,
                byteLength: 4096,
                storageLocation: 'folder',
            },
            onRecoverFromBackup,
        });

        const recoverButton = screen.getByRole('button', { name: 'Open Newest Backup as Copy' });
        const reloadButton = screen.getByRole('button', { name: 'Reload' });
        expect(recoverButton).toHaveAttribute('data-variant', 'primary');
        expect(recoverButton).toHaveAttribute('data-size', 'lg');
        expect(reloadButton).toHaveAttribute('data-variant', 'default');
        expect(reloadButton).toHaveAttribute('data-size', 'lg');
        expect(
            screen.getByText(
                `Your saved projects were not modified. A verified backup from ${formatBackupTimestamp(createdAt)} (4.0 KB, Project folder) is available.`
            )
        ).toBeInTheDocument();

        fireEvent.click(recoverButton);
        expect(onRecoverFromBackup).toHaveBeenCalledOnce();
    });

    it('cycles Tab focus across window buttons, recovery action, and Reload', () => {
        renderOverlay({
            recoveryBackup: {
                createdAt: 1_700_000_060_000,
                byteLength: 512,
                storageLocation: 'browser',
            },
            onRecoverFromBackup: vi.fn(),
        });

        const dialog = screen.getByRole('alertdialog');
        const minimize = screen.getByRole('button', { name: 'Minimize window' });
        const close = screen.getByRole('button', { name: 'Close window' });
        const recover = screen.getByRole('button', { name: 'Open Newest Backup as Copy' });
        const reload = screen.getByRole('button', { name: 'Reload' });

        expect(reload).toHaveFocus();

        fireEvent.keyDown(dialog, { key: 'Tab' });
        expect(minimize).toHaveFocus();

        fireEvent.keyDown(dialog, { key: 'Tab' });
        expect(close).toHaveFocus();

        fireEvent.keyDown(dialog, { key: 'Tab' });
        expect(recover).toHaveFocus();

        fireEvent.keyDown(dialog, { key: 'Tab' });
        expect(reload).toHaveFocus();

        fireEvent.keyDown(dialog, { key: 'Tab', shiftKey: true });
        expect(recover).toHaveFocus();
    });

    it('keeps focus with aria-disabled while recovering and displays recoveryError as an alert', () => {
        const onRecoverFromBackup = vi.fn();
        renderOverlay({
            recoveryBackup: {
                createdAt: 1_700_000_060_000,
                byteLength: 1024,
                storageLocation: 'browser',
            },
            recoveringBackup: true,
            recoveryError: 'That backup could not be verified. Reload to return to your saved projects.',
            onRecoverFromBackup,
        });

        const recoverButton = screen.getByRole('button', { name: 'Open Newest Backup as Copy' });
        recoverButton.focus();
        fireEvent.click(recoverButton);

        expect(recoverButton).not.toBeDisabled();
        expect(recoverButton).toHaveAttribute('aria-disabled', 'true');
        expect(recoverButton).toHaveAttribute('aria-busy', 'true');
        expect(recoverButton).toHaveFocus();
        expect(onRecoverFromBackup).not.toHaveBeenCalled();
        expect(screen.getByRole('alert')).toHaveTextContent(
            'That backup could not be verified. Reload to return to your saved projects.'
        );
    });

    it('renders Reconnect folder and Open browser copy in priority order and cycles Tab focus through them', () => {
        const onReconnectFolder = vi.fn();
        const onOpenBrowserCopy = vi.fn();
        const onRecoverFromBackup = vi.fn();

        renderOverlay({
            canReconnectFolder: true,
            canOpenBrowserCopy: true,
            onReconnectFolder,
            onOpenBrowserCopy,
            recoveryBackup: {
                createdAt: 1_700_000_060_000,
                byteLength: 2048,
                storageLocation: 'browser',
            },
            onRecoverFromBackup,
        });

        const dialog = screen.getByRole('alertdialog');
        const minimize = screen.getByRole('button', { name: 'Minimize window' });
        const close = screen.getByRole('button', { name: 'Close window' });
        const reconnect = screen.getByRole('button', { name: 'Reconnect folder' });
        const openBrowser = screen.getByRole('button', { name: 'Open browser copy' });
        const recoverBackup = screen.getByRole('button', { name: 'Open Newest Backup as Copy' });
        const reload = screen.getByRole('button', { name: 'Reload' });

        expect(reconnect).toHaveAttribute('data-variant', 'primary');
        expect(reconnect).toHaveAttribute('data-size', 'lg');
        expect(openBrowser).toHaveAttribute('data-variant', 'default');
        expect(openBrowser).toHaveAttribute('data-size', 'lg');
        expect(recoverBackup).toHaveAttribute('data-variant', 'default');
        expect(reload).toHaveAttribute('data-variant', 'default');
        expect(
            screen.getByText(
                'Your saved projects were not modified. Reconnect the folder to reopen it, or open the copy kept in this browser.'
            )
        ).toBeInTheDocument();

        fireEvent.click(reconnect);
        fireEvent.click(openBrowser);
        expect(onReconnectFolder).toHaveBeenCalledOnce();
        expect(onOpenBrowserCopy).toHaveBeenCalledOnce();

        expect(reload).toHaveFocus();
        fireEvent.keyDown(dialog, { key: 'Tab' });
        expect(minimize).toHaveFocus();
        fireEvent.keyDown(dialog, { key: 'Tab' });
        expect(close).toHaveFocus();
        fireEvent.keyDown(dialog, { key: 'Tab' });
        expect(reconnect).toHaveFocus();
        fireEvent.keyDown(dialog, { key: 'Tab' });
        expect(openBrowser).toHaveFocus();
        fireEvent.keyDown(dialog, { key: 'Tab' });
        expect(recoverBackup).toHaveFocus();
        fireEvent.keyDown(dialog, { key: 'Tab' });
        expect(reload).toHaveFocus();
    });

    it('promotes Open browser copy to primary when folder reconnect is unavailable and guards clicks while busy', () => {
        const onOpenBrowserCopy = vi.fn();
        const { rerender } = renderOverlay({
            canReconnectFolder: false,
            canOpenBrowserCopy: true,
            onOpenBrowserCopy,
        });

        const openBrowser = screen.getByRole('button', { name: 'Open browser copy' });
        const reload = screen.getByRole('button', { name: 'Reload' });
        expect(openBrowser).toHaveAttribute('data-variant', 'primary');
        expect(reload).toHaveAttribute('data-variant', 'default');
        expect(
            screen.getByText(
                'Your saved projects were not modified. You can open the copy kept in this browser while the folder is unavailable.'
            )
        ).toBeInTheDocument();

        rerender(
            <ProjectLoadFailureOverlay
                message={MESSAGE}
                projectName="Night Shift"
                onReload={vi.fn()}
                canReconnectFolder={false}
                canOpenBrowserCopy
                openingBrowserCopy
                onOpenBrowserCopy={onOpenBrowserCopy}
            />
        );

        const busyOpenBrowser = screen.getByRole('button', { name: 'Open browser copy' });
        expect(busyOpenBrowser).toHaveAttribute('aria-disabled', 'true');
        expect(busyOpenBrowser).toHaveAttribute('aria-busy', 'true');
        fireEvent.click(busyOpenBrowser);
        expect(onOpenBrowserCopy).not.toHaveBeenCalled();
    });

    it('renders Reconnect folder alone when no browser copy is usable, cross-disables during reconnect, and restores focus to Reload when Reconnect folder unmounts', () => {
        const onReconnectFolder = vi.fn();
        const onOpenBrowserCopy = vi.fn();
        const onRecoverFromBackup = vi.fn();

        const { rerender } = renderOverlay({
            canReconnectFolder: true,
            canOpenBrowserCopy: false,
            onReconnectFolder,
            onOpenBrowserCopy,
        });

        expect(screen.queryByRole('button', { name: 'Open browser copy' })).not.toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Reconnect folder' })).toHaveAttribute('data-variant', 'primary');
        expect(
            screen.getByText('Your saved projects were not modified. Reconnect the folder to reopen this project.')
        ).toBeInTheDocument();

        rerender(
            <ProjectLoadFailureOverlay
                message={MESSAGE}
                projectName="Night Shift"
                onReload={vi.fn()}
                canReconnectFolder
                canOpenBrowserCopy
                reconnectingFolder
                onReconnectFolder={onReconnectFolder}
                onOpenBrowserCopy={onOpenBrowserCopy}
                recoveryBackup={{
                    createdAt: 1_700_000_060_000,
                    byteLength: 1024,
                    storageLocation: 'browser',
                }}
                onRecoverFromBackup={onRecoverFromBackup}
            />
        );

        const reconnect = screen.getByRole('button', { name: 'Reconnect folder' });
        const openBrowser = screen.getByRole('button', { name: 'Open browser copy' });
        const recoverBackup = screen.getByRole('button', { name: 'Open Newest Backup as Copy' });
        expect(reconnect).toHaveAttribute('aria-busy', 'true');
        expect(reconnect).toHaveAttribute('aria-disabled', 'true');
        expect(openBrowser).toHaveAttribute('aria-disabled', 'true');
        expect(openBrowser).toHaveAttribute('aria-busy', 'false');
        expect(recoverBackup).toHaveAttribute('aria-disabled', 'true');
        fireEvent.click(openBrowser);
        fireEvent.click(recoverBackup);
        expect(onOpenBrowserCopy).not.toHaveBeenCalled();
        expect(onRecoverFromBackup).not.toHaveBeenCalled();

        reconnect.focus();
        expect(reconnect).toHaveFocus();

        rerender(
            <ProjectLoadFailureOverlay
                message={MESSAGE}
                projectName="Night Shift"
                onReload={vi.fn()}
                canReconnectFolder={false}
                canOpenBrowserCopy
                onOpenBrowserCopy={onOpenBrowserCopy}
            />
        );

        expect(screen.queryByRole('button', { name: 'Reconnect folder' })).not.toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Reload' })).toHaveFocus();
    });
});
