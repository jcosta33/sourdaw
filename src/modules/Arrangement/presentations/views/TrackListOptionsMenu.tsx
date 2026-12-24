/** The band's "Track options" key: the rarer controls of the track list. */

import { type ReactElement, type Ref } from 'react';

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
};

const organizeWithAi = (): void => {
    injectPromptDraft('Auto-organize my project into color-coded instrument folders and standardized names.');
};

export const TrackListOptionsMenu = ({
    open,
    onOpenChange,
    alignOffset,
    triggerRef,
}: TrackListOptionsMenuProps): ReactElement => {
    const { tracks } = useTracks();
    const currentHeight = useStore(preferencesStore, defaultPreferences).trackHeight;
    const showHiddenTracks = useStoreSelector(timelineEditingStore, (state) => state?.showHiddenTracks ?? false);
    const hiddenTrackCount = tracks.filter((track) => track.hidden && track.kind !== 'master').length;
    const masterTrack = tracks.find((track) => track.kind === 'master');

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
                        'opacity-0 group-hover/band:opacity-100 group-focus-within/band:opacity-100 data-[state=open]:opacity-100 [@media(hover:none)]:opacity-100',
                        // Prefixed, so that it comes after the key's own daw-key in the compiled CSS.
                        'data-[hidden-tracks=shown]:daw-key-on',
                        showHiddenTracks && 'daw-lamp-line opacity-100'
                    )}
                    data-hidden-tracks={showHiddenTracks ? 'shown' : undefined}
                    aria-label="Track options"
                    tooltip={showHiddenTracks ? 'Track options: showing hidden tracks' : 'Track options'}
                >
                    <Ellipsis className="size-4" aria-hidden="true" />
                </TrackListBandKey>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" alignOffset={alignOffset} sideOffset={4} className="w-52">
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
                <DropdownMenuItem inset onClick={organizeWithAi}>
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
