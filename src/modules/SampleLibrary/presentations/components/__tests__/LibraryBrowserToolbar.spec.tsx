import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';

import { LibraryBrowserToolbar } from '../LibraryBrowserToolbar';

function toolbar(folderAvailable: boolean) {
    const connect = vi.fn();
    render(
        <LibraryBrowserToolbar
            title={<span>Folders</span>}
            folderAvailable={folderAvailable}
            showMap={false}
            favoritesOnly={false}
            onToggleMap={vi.fn()}
            onToggleFavorites={vi.fn()}
            onConnectFolder={connect}
        />
    );
    return { button: screen.getByRole('button', { name: 'Connect Folder' }), connect };
}

it('explains unavailable folder access visibly and to assistive technology', () => {
    const { button, connect } = toolbar(false);
    expect(button).toBeDisabled();
    expect(button).toHaveAccessibleDescription(/browser.*folder access/i);
    expect(screen.getByText(/browser.*folder access/i)).toBeVisible();
    fireEvent.click(button);
    expect(connect).not.toHaveBeenCalled();
});

it('offers no search key: the panel search field is the one search', () => {
    toolbar(true);
    expect(screen.queryByRole('button', { name: 'Search library' })).not.toBeInTheDocument();
});

// No layout engine here: these are the classes that let the keys wrap before the title truncates.
it('lets the keys wrap under a title that needs the row, keeping them at the right edge', () => {
    toolbar(true);
    const titleBox = screen.getByText('Folders').parentElement;
    const keys = screen.getByRole('button', { name: 'Connect Folder' }).parentElement;

    expect(titleBox).toHaveClass('flex-auto', 'min-w-0');
    expect(titleBox?.parentElement).toHaveClass('flex-wrap');
    expect(keys).toHaveClass('ml-auto', 'shrink-0');
});

it('forwards a supported folder activation once', () => {
    const { button, connect } = toolbar(true);
    fireEvent.click(button);
    expect(connect).toHaveBeenCalledOnce();
    expect(screen.queryByText(/browser.*folder access/i)).not.toBeInTheDocument();
});
