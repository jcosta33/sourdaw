import { type ReactElement, useEffect, useRef, useState } from 'react';

import QRCode from 'qrcode';

type QrInviteProps = {
    inviteString: string;
};

/**
 * Displays a QR code for a collaboration invite.
 * The invite string is encoded into the QR code so another peer
 * can scan it to join the session.
 */
export const QrInvite = ({ inviteString }: QrInviteProps): ReactElement => {
    const canvasRef = useRef<HTMLCanvasElement>(null);
    const [failedInvite, setFailedInvite] = useState<string | null>(null);
    const tooLong = failedInvite === inviteString;

    useEffect(() => {
        const canvas = canvasRef.current;
        if (!canvas || !inviteString) {
            return undefined;
        }
        let cancelled = false;
        const inkColor = getComputedStyle(canvas).getPropertyValue('--collab-qr-ink').trim() || '#0b0a09';
        QRCode.toCanvas(canvas, inviteString, {
            width: 225,
            margin: 2,
            color: {
                dark: inkColor,
                light: '#00000000',
            },
        }).catch(() => {
            if (!cancelled) {
                setFailedInvite(inviteString);
            }
        });
        return () => {
            cancelled = true;
        };
    }, [inviteString]);

    if (tooLong) {
        return (
            <p className="mt-2 text-[11px] leading-[15px] text-pretty text-text-tertiary">
                This invite is too long for a QR code. Copy it instead.
            </p>
        );
    }

    return (
        <canvas
            ref={canvasRef}
            role="img"
            aria-label={`QR code to join this session. Invite: ${inviteString}`}
            className="block rounded-[4px] bg-[var(--collab-qr-bg)]"
        />
    );
};
