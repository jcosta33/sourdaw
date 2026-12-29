import { type RefObject, useEffect, useRef, useState } from 'react';

import { useStoreSelector } from '#/infra/store/useStoreSelector';
import { mixerSnapshotStore } from '#/modules/Arrangement/stores';
import { executeUserAppAction } from '#/modules/Command/useCases';
import { captureProjectRootIdentity } from '#/modules/CrdtDocument/useCases';
import { type AppAction } from '#/utils/handlerContract';

type SnapshotEditAction = Extract<AppAction, { type: 'editMixerSnapshot' | 'applyMixerSnapshot' }>;
type SnapshotName = { id: string; name: string };
type MixerSnapshot = NonNullable<typeof mixerSnapshotStore.value>['snapshots'][number];

const NO_SNAPSHOTS: MixerSnapshot[] = [];

// Dispatches for the project that is showing the menu; a root replaced mid-action leaves it alone.
const dispatchSnapshotAction = (rootIdentity: string, action: SnapshotEditAction): void => {
    const stillInProject = (): boolean => captureProjectRootIdentity() === rootIdentity;
    void executeUserAppAction(action, { shouldExecute: stillInProject, shouldCommit: stillInProject });
};

// A menu item takes the focus when the pointer moves over or off it.
const keepFocus = (event: { preventDefault: () => void }): void => {
    event.preventDefault();
};

// Reading empties the draft, so one typed name is written at most once.
const writeRenameDraft = (draftRef: RefObject<SnapshotName | null>, rootIdentity: string): void => {
    const draft = draftRef.current;
    draftRef.current = null;

    const name = draft?.name.trim();
    if (draft && name) {
        dispatchSnapshotAction(rootIdentity, {
            type: 'editMixerSnapshot',
            payload: { kind: 'rename', snapshotId: draft.id, name },
        });
    }
};

export const useMixerSnapshots = () => {
    const snapshots = useStoreSelector(mixerSnapshotStore, (state) => state?.snapshots ?? NO_SNAPSHOTS);
    const rootIdentity = captureProjectRootIdentity();
    const [renamingId, setRenamingId] = useState<string | null>(null);
    // The typed name lives in a ref, so a commit that arrives after a cancel or an
    // earlier commit (the input's blur as it leaves) finds nothing left to write.
    const renameDraftRef = useRef<SnapshotName | null>(null);

    const save = (): void => {
        dispatchSnapshotAction(rootIdentity, { type: 'editMixerSnapshot', payload: { kind: 'save' } });
    };

    const recall = (id: string): void => {
        dispatchSnapshotAction(rootIdentity, {
            type: 'applyMixerSnapshot',
            payload: { kind: 'recall', snapshotId: id },
        });
    };

    const remove = (id: string): void => {
        dispatchSnapshotAction(rootIdentity, {
            type: 'editMixerSnapshot',
            payload: { kind: 'delete', snapshotId: id },
        });
    };

    const startRename = ({ id, name }: SnapshotName): void => {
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
        if (!renameDraftRef.current) {
            return;
        }
        writeRenameDraft(renameDraftRef, rootIdentity);
        setRenamingId(null);
    };

    // A field removed with its owner gets no blur, so the unmount writes the name.
    useEffect(() => () => writeRenameDraft(renameDraftRef, rootIdentity), [rootIdentity]);

    // While a name is being typed, every menu item takes these, so only a click ends the rename.
    const itemPointerProps = renamingId === null ? {} : { onPointerMove: keepFocus, onPointerLeave: keepFocus };

    return {
        snapshots,
        renamingId,
        itemPointerProps,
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
