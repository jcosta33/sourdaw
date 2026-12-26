import { type ReactElement, useRef, useState } from 'react';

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
import { useMixerSnapshots } from './Mixer/useMixerSnapshots';

const clearAllSolos = (): void => {
    void executeUserAppAction({ type: 'clearSolos' });
};

/** How many tracks are soloed, with the key that releases them; nothing while none is. */
const SoloReadout = ({ count, onClear }: { count: number; onClear: () => void }): ReactElement | null => {
    if (count === 0) {
        return null;
    }
    return (
        <>
            <span className="text-[11px] text-text-secondary">{count} soloed</span>
            <Button
                size="sm"
                // Drawn 22px tall; the invisible `after` brings the click area to 24px.
                className="relative h-[22px] after:absolute after:inset-x-0 after:-inset-y-px"
                onClick={onClear}
            >
                Clear
            </Button>
        </>
    );
};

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
            <SoloReadout
                count={soloedCount}
                onClear={() => {
                    // The Clear key leaves with the last solo, so the focus moves on first.
                    optionsRef.current?.focus();
                    clearAllSolos();
                }}
            />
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
                    <MixerViewMenuItems />
                    <DropdownMenuSeparator />
                    <DropdownMenuItem className="pl-8" disabled={soloedCount === 0} onSelect={clearAllSolos}>
                        Clear All Solos
                        <DropdownMenuShortcut>⌥S</DropdownMenuShortcut>
                    </DropdownMenuItem>
                    <DropdownMenuItem
                        className="pl-8"
                        data-testid="mixer-add-vca"
                        onSelect={() => {
                            void executeUserAppAction({ type: 'addTrack', payload: { kind: 'vca' } });
                        }}
                    >
                        New VCA Track
                    </DropdownMenuItem>
                    <DropdownMenuSeparator />
                    <DropdownMenuItem className="pl-8" data-testid="mixer-save-snapshot" onSelect={snapshots.save}>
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
                    >
                        Mix Health
                    </DropdownMenuItem>
                </DropdownMenuContent>
            </DropdownMenu>
            <MixHealthDialog open={isMixHealthOpen} onOpenChange={setIsMixHealthOpen} />
        </Row>
    );
};
