import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import { isDesktopRuntime } from '#/utils/desktopRuntime';

import { LibraryBrowserToolbar } from '../LibraryBrowserToolbar';

vi.mock('#/utils/desktopRuntime', () => ({ isDesktopRuntime: vi.fn() }));

afterEach(() => {
    vi.unstubAllGlobals();
});

function toolbar(desktop: boolean) {
    vi.mocked(isDesktopRuntime).mockReturnValue(desktop);
    const connect = vi.fn();
    render(
        <LibraryBrowserToolbar
            showMap={false}
            showSearch={false}
            favoritesOnly={false}
            onToggleMap={vi.fn()}
            onToggleFavorites={vi.fn()}
            onToggleSearch={vi.fn()}
            onConnectFolder={connect}
        />
    );
    return { button: screen.getByRole('button', { name: 'Connect Folder' }), connect };
}

it('explains unavailable folder access visibly and to assistive technology', () => {
    vi.stubGlobal('showDirectoryPicker', undefined);
    const { button, connect } = toolbar(false);
    expect(button).toBeDisabled();
    expect(button).toHaveAccessibleDescription(/browser.*folder access/i);
    expect(screen.getByText(/browser.*folder access/i)).toBeVisible();
    fireEvent.click(button);
    expect(connect).not.toHaveBeenCalled();
});

it.each([true, false])('keeps supported folder activation available (desktop %s)', (desktop) => {
    const picker = vi.fn();
    vi.stubGlobal('showDirectoryPicker', desktop ? undefined : picker);
    const { button, connect } = toolbar(desktop);
    fireEvent.click(button);
    expect(connect).toHaveBeenCalledOnce();
    expect(screen.queryByText(/browser.*folder access/i)).not.toBeInTheDocument();
});
