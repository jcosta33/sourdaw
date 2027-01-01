import { type ReactElement } from 'react';

import { History, Loader2, X } from 'lucide-react';

import { Row, Stack } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { READABLE_WHEN_UNAVAILABLE_CLASS_NAME } from '#/utils/Styles/readableText';

import { type RemovedPeerRecovery } from '../../models/CollaborationTypes';

import { CollaborationBlock } from './CollaborationBlock';

type RemovedPeerRecoveryBlockProps = {
    recoveries: readonly RemovedPeerRecovery[];
    openingPeerId: string | null;
    onOpenPreJoinCopy: (peerId: string) => void;
    onDismiss: (peerId: string) => void;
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
        <CollaborationBlock
            title="Pre-join recovery"
            description="Open a copy of the project from before a removed person joined. Your current project is saved first."
        >
            <Stack gap={1.5}>
                {recoveries.map((entry) => {
                    const isOpening = openingPeerId === entry.peerId;
                    if (entry.status === 'unavailable') {
                        return (
                            <Row
                                key={entry.peerId}
                                gap={1.5}
                                align="start"
                                className="rounded-md border border-white/8 bg-black/20 px-2 py-1.5 text-[11px]"
                            >
                                <p className="min-w-0 flex-1 leading-4 text-muted-foreground">
                                    No pre-join snapshot was saved before {entry.peerName} joined ({entry.reason}).
                                </p>
                                <Button
                                    variant="ghost"
                                    size="icon-xs"
                                    onClick={() => onDismiss(entry.peerId)}
                                    className="shrink-0"
                                    aria-label={`Dismiss pre-join recovery for ${entry.peerName}`}
                                >
                                    <X className="size-3" />
                                </Button>
                            </Row>
                        );
                    }

                    return (
                        <Stack
                            key={entry.peerId}
                            gap={1.5}
                            className="rounded-md border border-white/8 bg-black/20 px-2 py-1.5 text-[11px]"
                        >
                            <Row gap={1.5} align="center">
                                <span className="min-w-0 flex-1 truncate text-foreground/90">
                                    Before {entry.peerName} joined
                                </span>
                                <Button
                                    variant="ghost"
                                    size="icon-xs"
                                    onClick={() => onDismiss(entry.peerId)}
                                    disabled={isOpening}
                                    className="shrink-0"
                                    aria-label={`Dismiss pre-join recovery for ${entry.peerName}`}
                                >
                                    <X className="size-3" />
                                </Button>
                            </Row>
                            <Button
                                variant="default"
                                size="xs"
                                onClick={() => onOpenPreJoinCopy(entry.peerId)}
                                disabled={openingPeerId !== null}
                                aria-label={`Open Pre-Join Copy before ${entry.peerName} joined`}
                                aria-busy={isOpening}
                                className="w-full gap-1"
                            >
                                {isOpening ? (
                                    <Loader2 className="size-3 animate-spin" />
                                ) : (
                                    <History className="size-3" />
                                )}
                                {isOpening ? (
                                    <span className={READABLE_WHEN_UNAVAILABLE_CLASS_NAME}>Opening...</span>
                                ) : (
                                    'Open Pre-Join Copy'
                                )}
                            </Button>
                        </Stack>
                    );
                })}
            </Stack>
        </CollaborationBlock>
    );
};
