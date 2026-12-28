/** The band's "Track options" key: the rarer controls of the track list. */

import { type ReactElement, type Ref, useRef } from 'react';

import { Ellipsis } from 'lucide-react';

import {
    DropdownMenu,
    DropdownMenuCheckboxItem,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuTrigger,
} from '#/components/ui/dropdown-menu';
import { useStore } from '#/infra/store/useStore';
import { useStoreSelector } from '#/infra/store/useStoreSelector';
import { injectPromptDraft } from '#/modules/AiRuntime/useCases';
import { executeUserAppAction } from '#/modules/Command/useCases';
import { preferencesStore, type Preferences } from '#/modules/Preferences/stores';
import { defaultPreferences, setTrackHeight } from '#/modules/Preferences/useCases';
import { cn } from '#/utils/Styles/cn';

import { countHiddenRowTracks } from '../../models/HiddenRowTracks';
import { timelineEditingStore } from '../../stores/timelineEditingStore';
import { setShowHiddenTracks } from '../../useCases/timelineEditing/setShowHiddenTracks';
import { selectTrack } from '../../useCases/toggleTrackState/selectTrack';
import { useTracks } from '../hooks/useTracks';

import { TrackListBandKey } from './TrackListBandKey';

const NEXT_HEIGHT: Record<Preferences['trackHeight'], Preferences['trackHeight']> = {
    compact: 'normal',
    normal: 'large',
    large: 'compact',
};
const HEIGHT_LABELS: Record<Preferences['trackHeight'], string> = {
    compact: 'Compact',
    normal: 'Normal',
    large: 'Large',
};

type TrackListOptionsMenuProps = {
    open: boolean;
    onOpenChange: (open: boolean) => void;
    /** Moves the menu from the key's left edge; negative is leftwards. */
    alignOffset: number;
    triggerRef: Ref<HTMLButtonElement>;
    /** Whether the key is in sight; the band decides, for the key and for the title under it. */
    revealClassName: string;
    /** Narrow, the key then stands at the top of the band, over the master's bars and clear of them. */
    isOverBars: boolean;
};

const organizeWithAi = (): void => {
    injectPromptDraft('Auto-organize my project into color-coded instrument folders and standardized names.');
};

function describeKey(showHiddenTracks: boolean, hiddenTrackCount: number): { name: string; tooltip: string } {
    const name = 'Track options';
    if (showHiddenTracks) {
        return { name, tooltip: `${name}: showing hidden tracks` };
    }
    if (hiddenTrackCount === 0) {
        return { name, tooltip: name };
    }
    const noun = hiddenTrackCount === 1 ? 'track' : 'tracks';
    const counted = `${name}, ${hiddenTrackCount} hidden ${noun}`;
    return { name: counted, tooltip: counted };
}

/** The draft focuses the AI composer, so it is sent once the menu has gone and cannot take the focus back. */
function useOrganizeOnceClosed() {
    const isChosenRef = useRef(false);

    const chooseOrganize = (): void => {
        isChosenRef.current = true;
    };
    const handleCloseAutoFocus = (event: Event): void => {
        if (!isChosenRef.current) {
            return;
        }
        isChosenRef.current = false;
        // A busy composer refuses the draft and takes no focus, which then returns to the key. An
        // admitted draft focuses the composer within this call.
        const focusedBefore = document.activeElement;
        organizeWithAi();
        if (document.activeElement !== focusedBefore) {
            event.preventDefault();
        }
    };

    return { chooseOrganize, handleCloseAutoFocus };
}

export const TrackListOptionsMenu = ({
    open,
    onOpenChange,
    alignOffset,
    triggerRef,
    revealClassName,
    isOverBars,
}: TrackListOptionsMenuProps): ReactElement => {
    const { tracks } = useTracks();
    const currentHeight = useStore(preferencesStore, defaultPreferences).trackHeight;
    const showHiddenTracks = useStoreSelector(timelineEditingStore, (state) => state?.showHiddenTracks ?? false);
    const hiddenTrackCount = countHiddenRowTracks(tracks);
    const masterTrack = tracks.find((track) => track.kind === 'master');
    const { name, tooltip } = describeKey(showHiddenTracks, hiddenTrackCount);
    const { chooseOrganize, handleCloseAutoFocus } = useOrganizeOnceClosed();

    const addFolder = (): void => {
        const folderCount = tracks.filter((track) => track.kind === 'folder').length;
        void executeUserAppAction({ type: 'createFolder', payload: { name: `Folder ${folderCount + 1}` } });
    };
    const selectMaster = (): void => {
        if (masterTrack) {
            selectTrack(masterTrack.id);
        }
    };

    return (
        <DropdownMenu open={open} onOpenChange={onOpenChange}>
            <DropdownMenuTrigger asChild>
                <TrackListBandKey
                    ref={triggerRef}
                    className={cn(
                        revealClassName,
                        // Prefixed, so that it comes after the key's own daw-key in the compiled CSS.
                        'data-[hidden-tracks=shown]:daw-key-on',
                        // Narrow, the key takes no width and lies over the title.
                        '@max-[188px]/track-band:absolute @max-[188px]/track-band:left-1',
                        isOverBars && '@max-[188px]/track-band:top-0',
                        showHiddenTracks && 'daw-lamp-line'
                    )}
                    data-hidden-tracks={showHiddenTracks ? 'shown' : undefined}
                    aria-label={name}
                    tooltip={tooltip}
                >
                    <Ellipsis className="size-4" aria-hidden="true" />
                </TrackListBandKey>
            </DropdownMenuTrigger>
            <DropdownMenuContent
                align="start"
                alignOffset={alignOffset}
                sideOffset={4}
                className="w-52"
                onCloseAutoFocus={handleCloseAutoFocus}
            >
                <DropdownMenuCheckboxItem
                    checked={showHiddenTracks}
                    disabled={hiddenTrackCount === 0 && !showHiddenTracks}
                    onCheckedChange={() => setShowHiddenTracks(!showHiddenTracks)}
                    data-testid="show-hidden-tracks-toggle"
                >
                    Show hidden tracks ({hiddenTrackCount})
                </DropdownMenuCheckboxItem>
                <DropdownMenuItem
                    inset
                    onClick={() => setTrackHeight(NEXT_HEIGHT[currentHeight])}
                    data-testid="track-height-cycle"
                >
                    Track height: {HEIGHT_LABELS[currentHeight]}
                </DropdownMenuItem>
                <DropdownMenuItem inset onClick={chooseOrganize}>
                    Auto-organize with AI
                </DropdownMenuItem>
                <DropdownMenuItem inset onClick={addFolder} data-testid="add-folder-button">
                    Add folder
                </DropdownMenuItem>
                <DropdownMenuItem inset disabled={!masterTrack} onClick={selectMaster}>
                    Select master track
                </DropdownMenuItem>
            </DropdownMenuContent>
        </DropdownMenu>
    );
};
