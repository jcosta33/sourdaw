import { type ReactElement, type RefObject, useLayoutEffect, useRef, useState } from 'react';

import { Ellipsis } from 'lucide-react';

import { Row } from '#/components/layout';
import { Button } from '#/components/ui/button';
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuSeparator,
    DropdownMenuShortcut,
    DropdownMenuTrigger,
} from '#/components/ui/dropdown-menu';
import { executeUserAppAction } from '#/modules/Command/useCases';

import { useTracks } from '../hooks/useTracks';

import { MixerViewMenuItems } from './Mixer/MixerViewMenuItems';
import { MixHealthDialog } from './Mixer/MixHealthDialog';
import { RecallSnapshotMenu } from './Mixer/RecallSnapshotMenu';
import { type MixerSnapshotsControls, useMixerSnapshots } from './Mixer/useMixerSnapshots';

const clearAllSolos = (): void => {
    void executeUserAppAction({ type: 'clearSolos' });
};

// Reads the ref at call time: the target may not be attached yet when an effect captures it.
const moveFocusTo = (targetRef: RefObject<HTMLElement | null>): void => {
    targetRef.current?.focus();
};

type SoloReadoutProps = {
    count: number;
    /** Takes the focus when the Clear key goes while holding it. */
    focusTargetRef: RefObject<HTMLButtonElement | null>;
};

/** The key that releases every solo. It leaves with the last one, however that one ends. */
const ClearSolosKey = ({ focusTargetRef }: Pick<SoloReadoutProps, 'focusTargetRef'>): ReactElement => {
    const keyRef = useRef<HTMLButtonElement>(null);

    // A layout effect's cleanup runs while the key is still in the document, holding its focus.
    useLayoutEffect(() => {
        const key = keyRef.current;
        return () => {
            if (document.activeElement === key) {
                moveFocusTo(focusTargetRef);
            }
        };
    }, [focusTargetRef]);

    return (
        <Button
            ref={keyRef}
            size="sm"
            // Drawn 22px tall; the invisible `after` brings the click area to 24px.
            className="relative h-[22px] after:absolute after:inset-x-0 after:-inset-y-px"
            onClick={() => {
                // A press does not focus a button everywhere, so the focus moves on here too.
                moveFocusTo(focusTargetRef);
                clearAllSolos();
            }}
        >
            Clear
        </Button>
    );
};

/** How many tracks are soloed, with the key that releases them; nothing while none is. */
const SoloReadout = ({ count, focusTargetRef }: SoloReadoutProps): ReactElement | null => {
    if (count === 0) {
        return null;
    }
    return (
        <>
            <span className="text-[11px] text-text-secondary">{count} soloed</span>
            <ClearSolosKey focusTargetRef={focusTargetRef} />
        </>
    );
};

type TrackMenuItemsProps = {
    soloedCount: number;
    itemPointerProps: MixerSnapshotsControls['itemPointerProps'];
};

const TrackMenuItems = ({ soloedCount, itemPointerProps }: TrackMenuItemsProps): ReactElement => (
    <>
        <DropdownMenuItem className="pl-8" disabled={soloedCount === 0} onSelect={clearAllSolos} {...itemPointerProps}>
            Clear All Solos
            <DropdownMenuShortcut>⌥S</DropdownMenuShortcut>
        </DropdownMenuItem>
        <DropdownMenuItem
            className="pl-8"
            data-testid="mixer-add-vca"
            onSelect={() => {
                void executeUserAppAction({ type: 'addTrack', payload: { kind: 'vca' } });
            }}
            {...itemPointerProps}
        >
            New VCA Track
        </DropdownMenuItem>
    </>
);

/** The mixer's own controls at the right of the dock's tab row. */
export const MixerDockActions = (): ReactElement => {
    const { tracks } = useTracks();
    const soloedCount = tracks.filter((track) => track.soloed).length;
    const snapshots = useMixerSnapshots();
    const [isMenuOpen, setIsMenuOpen] = useState(false);
    const [isMixHealthOpen, setIsMixHealthOpen] = useState(false);
    const optionsRef = useRef<HTMLButtonElement>(null);
    const opensMixHealthRef = useRef(false);

    // The dialog opens once the menu has closed and ⋯ holds the focus, so closing
    // the dialog gives the focus back to ⋯.
    const openMixHealthAfterMenu = (): void => {
        if (!opensMixHealthRef.current) {
            return;
        }
        opensMixHealthRef.current = false;
        optionsRef.current?.focus();
        setIsMixHealthOpen(true);
    };

    const setMenuOpen = (open: boolean): void => {
        if (!open) {
            snapshots.commitRename();
        }
        setIsMenuOpen(open);
    };

    return (
        <Row gap={2} shrink={false}>
            <SoloReadout count={soloedCount} focusTargetRef={optionsRef} />
            <DropdownMenu open={isMenuOpen} onOpenChange={setMenuOpen}>
                <DropdownMenuTrigger asChild>
                    <Button
                        ref={optionsRef}
                        variant="ghost"
                        size="icon-transport"
                        aria-label="Mixer options"
                        title="Mixer options"
                    >
                        <Ellipsis className="size-3.5" aria-hidden="true" />
                    </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="w-[264px]" onCloseAutoFocus={openMixHealthAfterMenu}>
                    <MixerViewMenuItems itemPointerProps={snapshots.itemPointerProps} />
                    <DropdownMenuSeparator />
                    <TrackMenuItems soloedCount={soloedCount} itemPointerProps={snapshots.itemPointerProps} />
                    <DropdownMenuSeparator />
                    <DropdownMenuItem
                        className="pl-8"
                        data-testid="mixer-save-snapshot"
                        onSelect={snapshots.save}
                        {...snapshots.itemPointerProps}
                    >
                        Save Snapshot
                    </DropdownMenuItem>
                    <RecallSnapshotMenu controls={snapshots} onCloseMenu={() => setMenuOpen(false)} />
                    <DropdownMenuSeparator />
                    <DropdownMenuItem
                        className="pl-8"
                        data-testid="mixer-ai-health"
                        onSelect={() => {
                            opensMixHealthRef.current = true;
                        }}
                        {...snapshots.itemPointerProps}
                    >
                        Mix Health
                    </DropdownMenuItem>
                </DropdownMenuContent>
            </DropdownMenu>
            <MixHealthDialog open={isMixHealthOpen} onOpenChange={setIsMixHealthOpen} />
        </Row>
    );
};
