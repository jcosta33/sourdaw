import { type ReactElement, type ReactNode } from 'react';

import { Button } from '#/components/ui/button';
import { cn } from '#/utils/Styles/cn';
import { READABLE_WHEN_UNAVAILABLE_CLASS_NAME } from '#/utils/Styles/readableText';

import { type RemovedPeerRecovery } from '../../models/CollaborationTypes';

type RemovedPeerRecoveryBlockProps = {
    recoveries: readonly RemovedPeerRecovery[];
    openingPeerId: string | null;
    onOpenPreJoinCopy: (peerId: string) => void;
    onDismiss: (peerId: string) => void;
};

type RemovedPeerRecoveryRowProps = {
    entry: RemovedPeerRecovery;
    openingPeerId: string | null;
    onOpenPreJoinCopy: (peerId: string) => void;
    onDismiss: (peerId: string) => void;
};

const SVG_CLOSE_PATH = 'M4 4 12 12M12 4 4 12';

const DismissButton = ({
    peerName,
    disabled,
    onClick,
}: {
    peerName: string;
    disabled?: boolean;
    onClick: () => void;
}): ReactElement => (
    <button
        type="button"
        onClick={onClick}
        disabled={disabled}
        aria-label={`Dismiss pre-join recovery for ${peerName}`}
        title={`Dismiss pre-join recovery for ${peerName}`}
        className={cn(
            'grid size-[22px] shrink-0 cursor-pointer place-items-center rounded-[4px] text-text-tertiary',
            'hover:text-text-primary focus-visible:outline-1 focus-visible:outline-offset-2',
            'focus-visible:outline-border-focus disabled:pointer-events-none disabled:opacity-50'
        )}
    >
        <svg
            className="block size-3.5 shrink-0 fill-none stroke-current"
            viewBox="0 0 16 16"
            strokeWidth={1.37}
            strokeLinejoin="round"
            aria-hidden="true"
        >
            <path d={SVG_CLOSE_PATH} />
        </svg>
    </button>
);

const RemovedPeerRecoveryRow = ({
    entry,
    openingPeerId,
    onOpenPreJoinCopy,
    onDismiss,
}: RemovedPeerRecoveryRowProps): ReactElement => {
    const isOpening = openingPeerId === entry.peerId;
    if (entry.status === 'unavailable') {
        return (
            <div className="flex items-start gap-2 text-[11px] leading-[15px]">
                <p className="min-w-0 flex-1 text-pretty text-text-tertiary">
                    No pre-join snapshot was saved before {entry.peerName} joined ({entry.reason}).
                </p>
                <DismissButton peerName={entry.peerName} onClick={() => onDismiss(entry.peerId)} />
            </div>
        );
    }

    let openLabel: ReactNode = 'Open Pre-Join Copy';
    if (isOpening) {
        openLabel = <span className={READABLE_WHEN_UNAVAILABLE_CLASS_NAME}>Opening...</span>;
    }

    return (
        <div className="flex flex-col gap-1.5 text-xs">
            <div className="flex items-center gap-2">
                <span className="min-w-0 flex-1 truncate leading-4 text-text-secondary">
                    Before {entry.peerName} joined
                </span>
                <DismissButton peerName={entry.peerName} disabled={isOpening} onClick={() => onDismiss(entry.peerId)} />
            </div>
            <Button
                variant="default"
                size="sm"
                fullWidth
                onClick={() => onOpenPreJoinCopy(entry.peerId)}
                disabled={openingPeerId !== null}
                aria-label={`Open Pre-Join Copy before ${entry.peerName} joined`}
                aria-busy={isOpening}
                className="h-[26px] text-xs font-medium"
            >
                {openLabel}
            </Button>
        </div>
    );
};

export const RemovedPeerRecoveryBlock = ({
    recoveries,
    openingPeerId,
    onOpenPreJoinCopy,
    onDismiss,
}: RemovedPeerRecoveryBlockProps): ReactElement | null => {
    if (recoveries.length === 0) {
        return null;
    }

    return (
        <>
            <div className="collab-hair" />
            <div className="px-4 py-3">
                <p className="text-sm leading-[18px] font-normal text-text-primary">Pre-join recovery</p>
                <p className="mt-0.5 text-[11px] leading-[15px] text-pretty text-text-tertiary">
                    Open a copy of the project from before a removed person joined. Your current project is saved first.
                </p>
                <div className="mt-2.5 flex flex-col gap-2.5">
                    {recoveries.map((entry) => (
                        <RemovedPeerRecoveryRow
                            key={entry.peerId}
                            entry={entry}
                            openingPeerId={openingPeerId}
                            onOpenPreJoinCopy={onOpenPreJoinCopy}
                            onDismiss={onDismiss}
                        />
                    ))}
                </div>
            </div>
        </>
    );
};
