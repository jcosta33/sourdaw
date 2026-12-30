import { type ReactElement, useRef } from 'react';

import { Pencil, Trash2 } from 'lucide-react';

import { DawCompactInput } from '#/components/daw/DawCompactInput';
import { Row } from '#/components/layout';
import {
    DropdownMenuItem,
    DropdownMenuPortal,
    DropdownMenuSub,
    DropdownMenuSubContent,
    DropdownMenuSubTrigger,
} from '#/components/ui/dropdown-menu';

import { type MixerSnapshotsControls } from './useMixerSnapshots';

type Snapshot = MixerSnapshotsControls['snapshots'][number];

// The row below takes a deleted row's place; the bottom row has only the one above.
const findNeighbourRecallItem = (item: EventTarget | null): HTMLElement | null => {
    if (!(item instanceof Element)) {
        return null;
    }
    const row = item.closest('[data-snapshot-row]');
    const neighbour = row?.nextElementSibling ?? row?.previousElementSibling;
    return neighbour?.querySelector<HTMLElement>('[data-snapshot-recall]') ?? null;
};

type SnapshotRowProps = {
    snapshot: Snapshot;
    controls: MixerSnapshotsControls;
    /** The snapshot whose recall item takes the focus back once its rename has ended. */
    refocusIdRef: { current: string | null };
    onCloseMenu: () => void;
};

const SnapshotNameInput = ({ snapshot, controls, refocusIdRef }: Omit<SnapshotRowProps, 'onCloseMenu'>) => (
    <DawCompactInput
        autoFocus
        aria-label={`New name for ${snapshot.name}`}
        defaultValue={snapshot.name}
        size="micro"
        className="min-w-0 flex-1 pl-[26px] text-[11px]"
        onChange={(event) => controls.changeRenameDraft(event.currentTarget.value)}
        onBlur={controls.commitRename}
        onKeyDown={(event) => {
            // The menu would read typed letters as type-ahead and arrows as its own moves.
            event.stopPropagation();
            // Stopping the event also stops the menu's own hold on Tab, which would leave the menu.
            if (event.key === 'Tab') {
                event.preventDefault();
            }
            const endsRename = event.key === 'Enter' || event.key === 'Tab';
            if (!endsRename || event.nativeEvent.isComposing) {
                return;
            }
            event.preventDefault();
            refocusIdRef.current = snapshot.id;
            controls.commitRename();
        }}
    />
);

const SnapshotRow = ({ snapshot, controls, refocusIdRef, onCloseMenu }: SnapshotRowProps): ReactElement => {
    if (controls.renamingId === snapshot.id) {
        return (
            <Row data-snapshot-row className="py-0.5">
                <SnapshotNameInput snapshot={snapshot} controls={controls} refocusIdRef={refocusIdRef} />
            </Row>
        );
    }

    const takeFocusBack = (item: HTMLDivElement | null): void => {
        if (item && refocusIdRef.current === snapshot.id) {
            refocusIdRef.current = null;
            item.focus();
        }
    };

    return (
        <Row data-snapshot-row>
            <DropdownMenuItem
                ref={takeFocusBack}
                data-snapshot-recall
                className="min-w-0 flex-1"
                {...controls.itemPointerProps}
                onSelect={() => controls.recall(snapshot.id)}
            >
                <span className="truncate">{snapshot.name}</span>
            </DropdownMenuItem>
            <DropdownMenuItem
                aria-label={`Rename ${snapshot.name}`}
                className="size-6 justify-center p-0 [&>svg]:size-3"
                {...controls.itemPointerProps}
                onSelect={(event) => {
                    event.preventDefault();
                    controls.startRename(snapshot);
                }}
            >
                <Pencil aria-hidden="true" />
            </DropdownMenuItem>
            <DropdownMenuItem
                aria-label={`Delete ${snapshot.name}`}
                className="size-6 justify-center p-0 [&>svg]:size-3"
                {...controls.itemPointerProps}
                onSelect={(event) => {
                    event.preventDefault();
                    const neighbourItem = findNeighbourRecallItem(event.currentTarget);
                    if (neighbourItem) {
                        neighbourItem.focus();
                    } else {
                        onCloseMenu();
                    }
                    controls.remove(snapshot.id);
                }}
            >
                <Trash2 aria-hidden="true" />
            </DropdownMenuItem>
        </Row>
    );
};

type RecallSnapshotMenuProps = {
    controls: MixerSnapshotsControls;
    onCloseMenu: () => void;
};

export const RecallSnapshotMenu = ({ controls, onCloseMenu }: RecallSnapshotMenuProps): ReactElement => {
    const refocusIdRef = useRef<string | null>(null);

    return (
        <DropdownMenuSub>
            <DropdownMenuSubTrigger
                className="data-[disabled]:pointer-events-none data-[disabled]:text-label-unavailable data-[disabled]:[&_svg]:text-label-unavailable"
                data-testid="mixer-recall-snapshot"
                disabled={controls.snapshots.length === 0}
                {...controls.itemPointerProps}
            >
                Recall Snapshot
            </DropdownMenuSubTrigger>
            <DropdownMenuPortal>
                <DropdownMenuSubContent
                    className="max-h-(--radix-dropdown-menu-content-available-height) w-56 overflow-y-auto"
                    onEscapeKeyDown={(event) => {
                        if (controls.renamingId === null) {
                            return;
                        }
                        // Escape ends the rename alone and leaves the menu open.
                        event.preventDefault();
                        if (event.isComposing) {
                            return;
                        }
                        refocusIdRef.current = controls.renamingId;
                        controls.cancelRename();
                    }}
                >
                    {controls.snapshots.map((snapshot) => (
                        <SnapshotRow
                            key={snapshot.id}
                            snapshot={snapshot}
                            controls={controls}
                            refocusIdRef={refocusIdRef}
                            onCloseMenu={onCloseMenu}
                        />
                    ))}
                </DropdownMenuSubContent>
            </DropdownMenuPortal>
        </DropdownMenuSub>
    );
};
