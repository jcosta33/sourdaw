import { type ReactElement, useState, useEffect, useRef } from 'react';

import { Copy, Check, AlertTriangle } from 'lucide-react';
import QRCode from 'qrcode';

import { DawEmptyState } from '#/components/daw/DawEmptyState';
import { DawInlineHint } from '#/components/daw/DawInlineHint';
import { Button } from '#/components/ui/button';

import { CollaborationBlock } from '../components/CollaborationBlock';
import { useClipboardFeedback } from '../hooks/useClipboardFeedback';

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
    const { copied, copy: handleCopy } = useClipboardFeedback(inviteString);
    const [tooLong, setTooLong] = useState(false);
    useEffect(() => {
        if (!canvasRef.current || !inviteString) {
            return;
        }
        setTooLong(false);
        QRCode.toCanvas(canvasRef.current, inviteString, {
            width: 200,
            margin: 2,
            color: {
                dark: '#ffffff',
                light: '#00000000',
            },
        }).catch(() => {
            setTooLong(true);
        });
    }, [inviteString]);

    if (tooLong) {
        return (
            <DawEmptyState
                compact
                icon={<AlertTriangle className="size-4 text-[var(--color-state-warning)]" />}
                title="Invite too long for QR"
                description="Use Copy Invite instead."
                action={
                    <Button variant="default" size="xs" onClick={handleCopy} className="w-full gap-1.5">
                        {copied ? <Check className="size-3" /> : <Copy className="size-3" />}
                        {copied ? 'Copied' : 'Copy Invite'}
                    </Button>
                }
            />
        );
    }

    return (
        <CollaborationBlock
            title="Scan to join"
            description="Share this QR when copying the raw invite text is inconvenient."
            className="flex flex-col items-center gap-2"
        >
            <canvas
                ref={canvasRef}
                role="img"
                aria-label={`QR code to join the collaboration session. Invite: ${inviteString}`}
                className="rounded"
            />
            <DawInlineHint className="px-0 py-0 text-[10px] text-muted-foreground/70">
                Scan this QR code to join, or copy the invite text
            </DawInlineHint>
            <Button variant="default" size="xs" onClick={handleCopy} className="w-full gap-1.5">
                {copied ? <Check className="size-3" /> : <Copy className="size-3" />}
                {copied ? 'Copied' : 'Copy Invite'}
            </Button>
        </CollaborationBlock>
    );
};
