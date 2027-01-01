import { type ReactElement, useState } from 'react';

import { Button } from '#/components/ui/button';

import { type WirePerson } from './collaborationDisplayTypes';
import { PeerPresenceRow } from './PeerPresenceRow';

type RemovePeerPromptProps = {
    name: string;
    isRemoving: boolean;
    onCancel: () => void;
    onConfirm: () => void;
};

const RemovePeerPrompt = ({ name, isRemoving, onCancel, onConfirm }: RemovePeerPromptProps): ReactElement => (
    <div className="mx-4 mt-2 rounded-[4px] border border-border-soft bg-recess/60 p-2.5 text-[11px] leading-[15px]">
        <p className="text-pretty text-text-secondary">
            Remove {name} from this session? Their past edits and their local copy of the project will remain.
        </p>
        <div className="mt-2 flex justify-end gap-1.5">
            <Button variant="ghost" size="xs" onClick={onCancel} disabled={isRemoving}>
                Cancel
            </Button>
            <Button variant="destructive" size="xs" onClick={onConfirm} disabled={isRemoving}>
                Remove
            </Button>
        </div>
    </div>
);

type PeerListBlockProps = {
    people: readonly WirePerson[];
    isHost: boolean;
    onRemovePeer: (peerId: string) => Promise<void>;
};

export const PeerListBlock = ({ people, isHost, onRemovePeer }: PeerListBlockProps): ReactElement | null => {
    const [peerPendingRemoval, setPeerPendingRemoval] = useState<{ id: string; name: string } | null>(null);
    const [isRemovingPeer, setIsRemovingPeer] = useState(false);

    if (people.length === 0) {
        return null;
    }

    let activePendingRemoval: { id: string; name: string } | null = null;
    if (peerPendingRemoval && people.some((person) => !person.isLocal && person.id === peerPendingRemoval.id)) {
        activePendingRemoval = peerPendingRemoval;
    }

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

    let removalPrompt: ReactElement | null = null;
    if (activePendingRemoval) {
        removalPrompt = (
            <RemovePeerPrompt
                name={activePendingRemoval.name}
                isRemoving={isRemovingPeer}
                onCancel={() => setPeerPendingRemoval(null)}
                onConfirm={handleConfirmRemovePeer}
            />
        );
    }

    return (
        <div>
            <ul className="collab-wire" aria-label="People">
                {people.map((person) => {
                    let removeHandler: (() => void) | undefined;
                    if (isHost && !person.isLocal && !person.isHost) {
                        removeHandler = () => setPeerPendingRemoval({ id: person.id, name: person.name });
                    }
                    return (
                        <PeerPresenceRow
                            key={person.key}
                            name={person.name}
                            color={person.color}
                            subtitle={person.subtitle}
                            wireVariant={person.wireVariant}
                            statusDot={person.statusDot}
                            statusLabel={person.statusLabel}
                            onRemove={removeHandler}
                        />
                    );
                })}
            </ul>
            {removalPrompt}
        </div>
    );
};
