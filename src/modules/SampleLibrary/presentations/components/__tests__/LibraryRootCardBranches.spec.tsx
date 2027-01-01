import { act, render, screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';

import { LibraryRootCard } from '../LibraryRootCard';

const confirmUserMock = vi.hoisted(() => vi.fn<(options: unknown) => Promise<boolean>>());

vi.mock('#/utils/Notification/confirmUser', () => ({
    confirmUser: confirmUserMock,
}));

import type { LibraryRoot } from '../../../models/LibraryTypes';

function makeRoot(overrides: Partial<LibraryRoot> = {}): LibraryRoot {
    return {
        id: 'r1',
        name: 'My Drive',
        path: '/drives/my-drive',
        status: 'ready',
        fileCount: 42,
        ...overrides,
    } as LibraryRoot;
}

function renderCard(overrides: Record<string, unknown> = {}) {
    const onSelect = vi.fn();
    const onRescan = vi.fn();
    const onRemove = vi.fn();
    render(
        <LibraryRootCard
            root={makeRoot()}
            isActive={false}
            onSelect={onSelect}
            onRescan={onRescan}
            onRemove={onRemove}
            {...overrides}
        />
    );
    return { onSelect, onRescan, onRemove };
}

// What a browser does with a key on a focused button: unless the key press is prevented, Enter clicks at
// keydown and Space at keyup.
function pressKeyOnButton(button: HTMLElement, key: string): void {
    if (!fireEvent.keyDown(button, { key })) {
        return;
    }
    if (key === 'Enter') {
        fireEvent.click(button);
        return;
    }
    if (fireEvent.keyUp(button, { key })) {
        fireEvent.click(button);
    }
}

beforeEach(() => {
    vi.clearAllMocks();
});

describe('LibraryRootCard — status text branches', () => {
    it('shows the file count on the name line, with no second line, when status is ready', () => {
        render(
            <LibraryRootCard
                root={makeRoot({ status: 'ready', fileCount: 1284 })}
                isActive={false}
                onSelect={vi.fn()}
                onRescan={vi.fn()}
                onRemove={vi.fn()}
            />
        );
        const row = screen.getByRole('button', { name: `Library folder My Drive, ${(1284).toLocaleString()} files` });
        expect(screen.getByText((1284).toLocaleString()).parentElement).toBe(row);
        expect(screen.queryByText(/files/)).toBeNull();
        expect(row).toHaveClass('h-8');
        expect(row).not.toHaveAttribute('aria-describedby');
    });

    it.each<[LibraryRoot['status'], string]>([
        ['scanning', 'Scanning...'],
        ['permission_required', 'Access needed'],
        ['offline', 'Offline, 42 files known'],
    ])('says %s on a second line in place of the count', (status, words) => {
        render(
            <LibraryRootCard
                root={makeRoot({ status })}
                isActive={false}
                onSelect={vi.fn()}
                onRescan={vi.fn()}
                onRemove={vi.fn()}
            />
        );
        expect(screen.getByText(words)).toHaveClass('basis-full');
        expect(screen.queryByText('42')).toBeNull();
    });

    it('shows "Scanning..." when status is scanning', () => {
        render(
            <LibraryRootCard
                root={makeRoot({ status: 'scanning' })}
                isActive={false}
                onSelect={vi.fn()}
                onRescan={vi.fn()}
                onRemove={vi.fn()}
            />
        );
        expect(screen.getByText('Scanning...')).toBeInTheDocument();
    });

    it('shows "Access needed" when status is permission_required', () => {
        render(
            <LibraryRootCard
                root={makeRoot({ status: 'permission_required' })}
                isActive={false}
                onSelect={vi.fn()}
                onRescan={vi.fn()}
                onRemove={vi.fn()}
            />
        );
        expect(screen.getByText('Access needed')).toBeInTheDocument();
    });

    it('shows "Offline" with the files known for unknown status', () => {
        render(
            <LibraryRootCard
                root={makeRoot({ status: 'offline' })}
                isActive={false}
                onSelect={vi.fn()}
                onRescan={vi.fn()}
                onRemove={vi.fn()}
            />
        );
        expect(screen.getByText('Offline, 42 files known')).toBeInTheDocument();
    });

    it('aria-label includes folder name and status text', () => {
        render(
            <LibraryRootCard
                root={makeRoot({ status: 'ready', fileCount: 42 })}
                isActive={false}
                onSelect={vi.fn()}
                onRescan={vi.fn()}
                onRemove={vi.fn()}
            />
        );
        expect(screen.getByRole('button', { name: /My Drive, 42 files/i })).toBeInTheDocument();
    });
});

describe('LibraryRootCard — aria-pressed', () => {
    it('aria-pressed is true when active', () => {
        render(<LibraryRootCard root={makeRoot()} isActive onSelect={vi.fn()} onRescan={vi.fn()} onRemove={vi.fn()} />);
        expect(screen.getByRole('button', { name: /Library folder My Drive, 42 files/i })).toHaveAttribute(
            'aria-pressed',
            'true'
        );
    });

    it('aria-pressed is false when inactive', () => {
        render(
            <LibraryRootCard
                root={makeRoot()}
                isActive={false}
                onSelect={vi.fn()}
                onRescan={vi.fn()}
                onRemove={vi.fn()}
            />
        );
        expect(screen.getByRole('button', { name: /Library folder My Drive, 42 files/i })).toHaveAttribute(
            'aria-pressed',
            'false'
        );
    });
});

function openOptionsMenu() {
    fireEvent.keyDown(screen.getByRole('button', { name: 'Options for My Drive' }), { key: 'Enter' });
}

function chooseOption(name: string) {
    openOptionsMenu();
    fireEvent.click(screen.getByRole('menuitem', { name }));
}

describe('LibraryRootCard — options menu', () => {
    it('calls onRescan when Rescan is chosen from the options menu', () => {
        const { onRescan, onSelect } = renderCard();
        chooseOption('Rescan');
        expect(onRescan).toHaveBeenCalledTimes(1);
        // The menu sits outside the select button: choosing an item must NOT select the folder
        expect(onSelect).not.toHaveBeenCalled();
    });

    it('does not remove the folder when Disconnect is chosen until it is confirmed', async () => {
        confirmUserMock.mockReturnValue(new Promise(() => {}));
        const { onRemove, onSelect } = renderCard();
        chooseOption('Disconnect…');
        await act(async () => {});
        expect(confirmUserMock).toHaveBeenCalledTimes(1);
        expect(confirmUserMock).toHaveBeenCalledWith(
            expect.objectContaining({
                confirmLabel: 'Disconnect',
                cancelLabel: 'Cancel',
                variant: 'danger',
                message: expect.stringContaining('The files stay on your disk.'),
            })
        );
        expect(onRemove).not.toHaveBeenCalled();
        expect(onSelect).not.toHaveBeenCalled();
    });

    it('removes nothing when the Disconnect confirmation is cancelled', async () => {
        confirmUserMock.mockResolvedValue(false);
        const { onRemove, onSelect } = renderCard();
        chooseOption('Disconnect…');
        await act(async () => {});
        expect(confirmUserMock).toHaveBeenCalledTimes(1);
        expect(onRemove).not.toHaveBeenCalled();
        expect(onSelect).not.toHaveBeenCalled();
    });

    it('removes the folder once when the Disconnect confirmation is accepted', async () => {
        confirmUserMock.mockResolvedValue(true);
        const { onRemove, onSelect } = renderCard();
        chooseOption('Disconnect…');
        await act(async () => {});
        expect(onRemove).toHaveBeenCalledTimes(1);
        expect(onSelect).not.toHaveBeenCalled();
    });

    it('hides the resting chevron on touch while the options trigger stays reachable', () => {
        const { container } = render(
            <LibraryRootCard
                root={makeRoot()}
                isActive={false}
                onSelect={vi.fn()}
                onRescan={vi.fn()}
                onRemove={vi.fn()}
            />
        );
        const chevron = container.querySelector('svg.lucide-chevron-right');
        if (!chevron) {
            throw new Error('Expected the resting chevron to render');
        }
        expect(chevron).toHaveClass(
            'group-hover/browser-row-host:opacity-0',
            'group-focus-within/browser-row-host:opacity-0',
            '[@media(hover:none)]:opacity-0'
        );
        expect(screen.getByRole('button', { name: 'Options for My Drive' }).parentElement).toHaveClass(
            'group-hover/browser-row-host:pointer-events-auto',
            'group-hover/browser-row-host:opacity-100',
            'group-focus-within/browser-row-host:pointer-events-auto',
            'group-focus-within/browser-row-host:opacity-100',
            '[@media(hover:none)]:pointer-events-auto',
            '[@media(hover:none)]:opacity-100'
        );
    });

    it('has no tooltip or title on the folder row', () => {
        renderCard();
        const row = screen.getByRole('button', { name: 'Library folder My Drive, 42 files' });
        expect(row).not.toHaveAttribute('title');
        expect(row).not.toHaveAttribute('aria-describedby');
    });
});

describe('LibraryRootCard — permission restore menu item', () => {
    it('offers Restore access when status is permission_required and a handler is provided', () => {
        const onRequestPermission = vi.fn();
        render(
            <LibraryRootCard
                root={makeRoot({ status: 'permission_required' })}
                isActive={false}
                onSelect={vi.fn()}
                onRescan={vi.fn()}
                onRemove={vi.fn()}
                onRequestPermission={onRequestPermission}
            />
        );
        openOptionsMenu();
        expect(screen.getByRole('menuitem', { name: 'Restore access' })).toBeInTheDocument();
    });

    it('omits Restore access when status is not permission_required', () => {
        render(
            <LibraryRootCard
                root={makeRoot({ status: 'ready' })}
                isActive={false}
                onSelect={vi.fn()}
                onRescan={vi.fn()}
                onRemove={vi.fn()}
                onRequestPermission={vi.fn()}
            />
        );
        openOptionsMenu();
        expect(screen.getByRole('menuitem', { name: 'Rescan' })).toBeInTheDocument();
        expect(screen.queryByRole('menuitem', { name: 'Restore access' })).toBeNull();
    });

    it('omits Restore access when onRequestPermission is not provided', () => {
        render(
            <LibraryRootCard
                root={makeRoot({ status: 'permission_required' })}
                isActive={false}
                onSelect={vi.fn()}
                onRescan={vi.fn()}
                onRemove={vi.fn()}
            />
        );
        openOptionsMenu();
        expect(screen.getByRole('menuitem', { name: 'Rescan' })).toBeInTheDocument();
        expect(screen.queryByRole('menuitem', { name: 'Restore access' })).toBeNull();
    });

    it('calls onRequestPermission and not onSelect when Restore access is chosen', () => {
        const onRequestPermission = vi.fn();
        const onSelect = vi.fn();
        render(
            <LibraryRootCard
                root={makeRoot({ status: 'permission_required' })}
                isActive={false}
                onSelect={onSelect}
                onRescan={vi.fn()}
                onRemove={vi.fn()}
                onRequestPermission={onRequestPermission}
            />
        );
        chooseOption('Restore access');
        expect(onRequestPermission).toHaveBeenCalledTimes(1);
        expect(onSelect).not.toHaveBeenCalled();
    });
});

describe('LibraryRootCard — card click and keyboard', () => {
    it('calls onSelect when card is clicked', () => {
        const { onSelect } = renderCard();
        // Click the card itself (not a button inside it)
        fireEvent.click(screen.getByText('My Drive'));
        expect(onSelect).toHaveBeenCalledTimes(1);
    });

    it.each(['Enter', ' '])('opens the folder on "%s", pressed once by the button itself', (key) => {
        const { onSelect } = renderCard();
        const row = screen.getByRole('button', { name: 'Library folder My Drive, 42 files' });
        expect(row.tagName).toBe('BUTTON');

        pressKeyOnButton(row, key);

        expect(onSelect).toHaveBeenCalledTimes(1);
    });

    // A shortcut that claims Space, such as the transport's, only gets a key the row did not prevent.
    it.each(['Enter', ' '])('leaves the "%s" key press for the browser and the app shortcuts', (key) => {
        const { onSelect } = renderCard();
        const row = screen.getByRole('button', { name: 'Library folder My Drive, 42 files' });

        expect(fireEvent.keyDown(row, { key })).toBe(true);
        expect(onSelect).not.toHaveBeenCalled();
    });
});
