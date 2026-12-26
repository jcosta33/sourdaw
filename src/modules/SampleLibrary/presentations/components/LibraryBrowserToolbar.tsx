import { useId, type ReactElement, type ReactNode } from 'react';

import { Plus, Search, Star } from 'lucide-react';

import { LatchButton } from '#/components/daw/LatchButton';
import { Row } from '#/components/layout';

type LibraryBrowserToolbarProps = {
    /** The crumb row's title, on the left of the keys: "Folders", or the path inside a folder. */
    title: ReactNode;
    folderAvailable: boolean;
    showSearch: boolean;
    showMap: boolean;
    favoritesOnly: boolean;
    onConnectFolder: () => void;
    onToggleSearch: () => void;
    onToggleMap: () => void;
    onToggleFavorites: () => void;
};

/** The sound map key: three dots. */
function SoundMapIcon(): ReactElement {
    return (
        <svg viewBox="0 0 16 16" className="size-3.5" fill="currentColor" aria-hidden="true">
            <circle cx="4" cy="11" r="1.6" />
            <circle cx="8" cy="5" r="1.6" />
            <circle cx="12" cy="10" r="1.6" />
        </svg>
    );
}

export const LibraryBrowserToolbar = ({
    title,
    folderAvailable,
    showSearch,
    showMap,
    favoritesOnly,
    onConnectFolder,
    onToggleSearch,
    onToggleMap,
    onToggleFavorites,
}: LibraryBrowserToolbarProps): ReactElement => {
    const reasonId = useId();
    return (
        <>
            <Row gap={1} shrink={false} className="px-1 pb-1">
                <div className="flex min-w-0 flex-1 items-center pr-1">{title}</div>
                <div className="flex shrink-0 items-center gap-0.5">
                    <LatchButton
                        size="sm"
                        active={showSearch}
                        aria-label="Search library"
                        aria-pressed={showSearch}
                        title="Search library"
                        className="min-w-7 before:hidden"
                        onClick={onToggleSearch}
                    >
                        <Search className="size-3" aria-hidden="true" />
                    </LatchButton>
                    <LatchButton
                        size="sm"
                        active={showMap}
                        aria-label="Timbral spatial map"
                        aria-pressed={showMap}
                        title="Timbral Spatial Map (G3)"
                        className="min-w-7 gap-[5px]"
                        onClick={onToggleMap}
                    >
                        <SoundMapIcon />
                    </LatchButton>
                    <LatchButton
                        size="sm"
                        active={favoritesOnly}
                        aria-label="Show favorites only"
                        aria-pressed={favoritesOnly}
                        title="Show favorites only"
                        className="min-w-7 gap-[5px]"
                        onClick={onToggleFavorites}
                    >
                        <Star className="size-3" aria-hidden="true" />
                    </LatchButton>
                    <LatchButton
                        size="sm"
                        aria-label="Connect Folder"
                        title="Connect Folder"
                        disabled={!folderAvailable}
                        aria-describedby={folderAvailable ? undefined : reasonId}
                        className="min-w-7"
                        onClick={onConnectFolder}
                    >
                        <Plus className="size-3" aria-hidden="true" />
                    </LatchButton>
                </div>
            </Row>
            {!folderAvailable ? (
                <span id={reasonId} className="block px-2 pb-1 text-[10px] text-muted-foreground">
                    This browser lacks folder access. Try the desktop app.
                </span>
            ) : null}
        </>
    );
};
