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
                root={makeRoot({ status: 'offline' as never })}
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

function chooseOption(name: string) {
    fireEvent.keyDown(screen.getByRole('button', { name: 'Options for My Drive' }), { key: 'Enter' });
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
                message: expect.stringContaining('Files on disk are not touched'),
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
});

describe('LibraryRootCard — permission restore button', () => {
    it('renders restore button when status is permission_required AND onRequestPermission provided', () => {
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
        expect(screen.getByRole('button', { name: /Restore access to My Drive/i })).toBeInTheDocument();
    });

    it('does NOT render restore button when status is not permission_required', () => {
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
        expect(screen.queryByRole('button', { name: /Restore access to My Drive/i })).toBeNull();
    });

    it('does NOT render restore button when onRequestPermission is not provided', () => {
        render(
            <LibraryRootCard
                root={makeRoot({ status: 'permission_required' })}
                isActive={false}
                onSelect={vi.fn()}
                onRescan={vi.fn()}
                onRemove={vi.fn()}
            />
        );
        expect(screen.queryByRole('button', { name: /Restore access to My Drive/i })).toBeNull();
    });

    it('calls onRequestPermission when restore button clicked', () => {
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
        fireEvent.click(screen.getByRole('button', { name: /Restore access to My Drive/i }));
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
