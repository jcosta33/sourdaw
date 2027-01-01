import { render, screen, waitFor } from '@testing-library/react';
import QRCode from 'qrcode';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { QrInvite } from '../QrInvite';

vi.mock('qrcode', () => ({
    default: {
        toCanvas: vi.fn().mockResolvedValue(undefined),
    },
}));

describe('QrInvite', () => {
    const mockInviteString = 'test-invite-code-12345';

    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('displays the QR code canvas at 225px width and exposes it to AT', async () => {
        render(<QrInvite inviteString={mockInviteString} />);
        const qr = screen.getByRole('img');
        expect(qr.tagName).toBe('CANVAS');
        expect(qr).toHaveAttribute('aria-label', expect.stringContaining(mockInviteString));
        await waitFor(() =>
            expect(vi.mocked(QRCode.toCanvas)).toHaveBeenCalledWith(
                qr,
                mockInviteString,
                expect.objectContaining({ width: 225, margin: 2 })
            )
        );
    });

    it('does not attempt to render a QR code for an empty invite string', () => {
        render(<QrInvite inviteString="" />);
        expect(vi.mocked(QRCode.toCanvas)).not.toHaveBeenCalled();
        expect(document.querySelector('canvas')).toBeInTheDocument();
    });

    it('falls back to the plain message when QR generation fails', async () => {
        vi.mocked(QRCode.toCanvas).mockRejectedValueOnce(new Error('data too long'));
        render(<QrInvite inviteString={mockInviteString} />);

        await waitFor(() =>
            expect(screen.getByText('This invite is too long for a QR code. Copy it instead.')).toBeInTheDocument()
        );
        expect(screen.queryByRole('img')).not.toBeInTheDocument();
    });

    it('recovers when a shorter invite replaces one that failed', async () => {
        vi.mocked(QRCode.toCanvas).mockRejectedValueOnce(new Error('data too long'));
        const { rerender } = render(<QrInvite inviteString={mockInviteString} />);
        await waitFor(() =>
            expect(screen.getByText('This invite is too long for a QR code. Copy it instead.')).toBeInTheDocument()
        );

        vi.mocked(QRCode.toCanvas).mockResolvedValueOnce(undefined);
        rerender(<QrInvite inviteString="short-invite" />);

        await waitFor(() => expect(screen.getByRole('img')).toBeInTheDocument());
    });
});
