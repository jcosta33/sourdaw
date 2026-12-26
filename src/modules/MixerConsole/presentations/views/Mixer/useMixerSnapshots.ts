import { useRef, useState } from 'react';

import {
    deleteMixerSnapshot,
    getMixerSnapshots,
    recallMixerSnapshot,
    renameMixerSnapshot,
    restoreMixerChannels,
    saveMixerSnapshot,
} from '#/modules/Arrangement/useCases';
import { pushUndoEntry } from '#/modules/Command/useCases';

// Consumer-local shape: only the fields the menu reads.
type MixerSnapshot = { id: string; name: string };

export const useMixerSnapshots = () => {
    const [snapshots, setSnapshots] = useState<MixerSnapshot[]>(getMixerSnapshots);
    const [renamingId, setRenamingId] = useState<string | null>(null);
    // The typed name lives in a ref, so a commit that arrives after a cancel or an
    // earlier commit (the input's blur as it leaves) finds nothing left to write.
    const renameDraftRef = useRef<MixerSnapshot | null>(null);

    const save = (): void => {
        saveMixerSnapshot(`Snapshot ${snapshots.length + 1}`);
        setSnapshots(getMixerSnapshots());
    };

    const recall = (id: string): void => {
        const previous = recallMixerSnapshot(id);
        if (previous) {
            pushUndoEntry(
                'Recall mixer snapshot',
                () => restoreMixerChannels(previous),
                () => recallMixerSnapshot(id)
            );
        }
    };

    const remove = (id: string): void => {
        deleteMixerSnapshot(id);
        setSnapshots(getMixerSnapshots());
    };

    const startRename = ({ id, name }: MixerSnapshot): void => {
        renameDraftRef.current = { id, name };
        setRenamingId(id);
    };

    const changeRenameDraft = (name: string): void => {
        if (renameDraftRef.current) {
            renameDraftRef.current = { id: renameDraftRef.current.id, name };
        }
    };

    const cancelRename = (): void => {
        renameDraftRef.current = null;
        setRenamingId(null);
    };

    const commitRename = (): void => {
        const draft = renameDraftRef.current;
        if (!draft) {
            return;
        }
        cancelRename();

        const name = draft.name.trim();
        if (name) {
            renameMixerSnapshot(draft.id, name);
            setSnapshots(getMixerSnapshots());
        }
    };

    return {
        snapshots,
        renamingId,
        save,
        recall,
        remove,
        startRename,
        changeRenameDraft,
        cancelRename,
        commitRename,
    };
};

export type MixerSnapshotsControls = ReturnType<typeof useMixerSnapshots>;
