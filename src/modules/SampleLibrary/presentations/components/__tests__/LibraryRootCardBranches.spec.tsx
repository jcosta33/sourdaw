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

beforeEach(() => {
    vi.clearAllMocks();
});

describe('LibraryRootCard — status text branches', () => {
    it('shows file count when status is ready', () => {
        render(
            <LibraryRootCard
                root={makeRoot({ status: 'ready', fileCount: 42 })}
                isActive={false}
                onSelect={vi.fn()}
                onRescan={vi.fn()}
                onRemove={vi.fn()}
            />
        );
        expect(screen.getByText('42 files')).toBeInTheDocument();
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
        expect(chevron.parentElement).toHaveClass(
            'group-hover/root:opacity-0',
            'group-focus-within/root:opacity-0',
            '[@media(hover:none)]:hidden'
        );
        expect(screen.getByRole('button', { name: 'Options for My Drive' })).toHaveClass(
            'group-hover/root:pointer-events-auto',
            'group-hover/root:opacity-100',
            'group-focus-within/root:pointer-events-auto',
            'group-focus-within/root:opacity-100',
            '[@media(hover:none)]:pointer-events-auto',
            '[@media(hover:none)]:opacity-100'
        );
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

    it('calls onSelect on Enter key', () => {
        const onSelect = vi.fn();
        render(
            <LibraryRootCard
                root={makeRoot()}
                isActive={false}
                onSelect={onSelect}
                onRescan={vi.fn()}
                onRemove={vi.fn()}
            />
        );
        fireEvent.keyDown(screen.getByRole('button', { name: /Library folder My Drive, 42 files/i }), { key: 'Enter' });
        expect(onSelect).toHaveBeenCalledTimes(1);
    });

    it('calls onSelect on Space key', () => {
        const onSelect = vi.fn();
        render(
            <LibraryRootCard
                root={makeRoot()}
                isActive={false}
                onSelect={onSelect}
                onRescan={vi.fn()}
                onRemove={vi.fn()}
            />
        );
        fireEvent.keyDown(screen.getByRole('button', { name: /Library folder My Drive, 42 files/i }), { key: ' ' });
        expect(onSelect).toHaveBeenCalledTimes(1);
    });
});
