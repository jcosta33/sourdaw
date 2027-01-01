import { type ReactElement, useState } from 'react';

import { Row, Stack } from '#/components/layout';
import { Button } from '#/components/ui/button';

import { CollaborationBlock } from './CollaborationBlock';
import { PeerPresenceRow } from './PeerPresenceRow';

type PeerListItem = {
    id: string;
    name: string;
    color: string;
    isConnected: boolean;
    isHost: boolean;
    syncHealth: 'converging' | 'diverged';
};

type PeerListBlockProps = {
    peers: readonly PeerListItem[];
    isHost: boolean;
    onRemovePeer: (peerId: string) => Promise<void>;
};

export const PeerListBlock = ({ peers, isHost, onRemovePeer }: PeerListBlockProps): ReactElement | null => {
    const [peerPendingRemoval, setPeerPendingRemoval] = useState<{ id: string; name: string } | null>(null);
    const [isRemovingPeer, setIsRemovingPeer] = useState(false);

    if (peers.length === 0) {
        return null;
    }

    const activePendingRemoval =
        peerPendingRemoval && peers.some((peer) => peer.id === peerPendingRemoval.id) ? peerPendingRemoval : null;

    const handleConfirmRemovePeer = async () => {
        if (!activePendingRemoval) {
            return;
        }
        setIsRemovingPeer(true);
        try {
            await onRemovePeer(activePendingRemoval.id);
        } finally {
            setIsRemovingPeer(false);
            setPeerPendingRemoval(null);
        }
    };

    return (
        <CollaborationBlock title="Peers" description="Everyone currently connected to the shared session.">
            <Stack gap={1} className="max-h-40 overflow-y-auto">
                {peers.map((peer) => (
                    <PeerPresenceRow
                        key={peer.id}
                        name={peer.name}
                        color={peer.color}
                        isConnected={peer.isConnected}
                        isHost={peer.isHost}
                        syncHealth={peer.syncHealth}
                        onRemove={
                            isHost && !peer.isHost
                                ? () => setPeerPendingRemoval({ id: peer.id, name: peer.name })
                                : undefined
                        }
                    />
                ))}
            </Stack>
            {activePendingRemoval ? (
                <Stack gap={1} className="mt-1.5 rounded-md border border-white/10 bg-black/30 p-2 text-[11px]">
                    <p className="text-foreground/90">
                        Remove {activePendingRemoval.name} from this session? Their past edits and their local copy of
                        the project will remain.
                    </p>
                    <Row gap={1} justify="end">
                        <Button
                            variant="ghost"
                            size="xs"
                            onClick={() => setPeerPendingRemoval(null)}
                            disabled={isRemovingPeer}
                        >
                            Cancel
                        </Button>
                        <Button
                            variant="destructive"
                            size="xs"
                            onClick={handleConfirmRemovePeer}
                            disabled={isRemovingPeer}
                        >
                            Remove
                        </Button>
                    </Row>
                </Stack>
            ) : null}
        </CollaborationBlock>
    );
};
