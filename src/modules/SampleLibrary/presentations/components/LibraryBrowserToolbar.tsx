import { useId, type ReactElement, type ReactNode } from 'react';

import { Plus, Search, Star } from 'lucide-react';

import { FOCUS_ROW_CLASS_NAME } from '#/components/daw/rowState';
import { Row } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { FORCED_EDGE_CLASS_NAME } from '#/utils/Styles/forcedEdge';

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

const KEY_CLASS_NAME = `h-6 min-w-6 shrink-0 rounded px-1.5 flex items-center justify-center gap-1 text-[11px] transition-colors disabled:cursor-not-allowed disabled:text-muted-foreground/40 ${FOCUS_ROW_CLASS_NAME} ${FORCED_EDGE_CLASS_NAME}`;

function keyStateClassName(pressed: boolean): string {
    return pressed ? 'bg-white/10 text-foreground' : 'text-muted-foreground/60 hover:text-foreground';
}

/** The sound map key: three dots, one of them lit. */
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
                <div className="flex min-w-0 flex-1 items-center">{title}</div>
                <Button
                    variant="bare"
                    size="bare"
                    type="button"
                    aria-label="Connect Folder"
                    title="Connect Folder"
                    disabled={!folderAvailable}
                    aria-describedby={folderAvailable ? undefined : reasonId}
                    className={`${KEY_CLASS_NAME} text-muted-foreground/60 hover:text-foreground`}
                    onClick={onConnectFolder}
                >
                    <Plus className="size-3" aria-hidden="true" />
                </Button>
                <Button
                    variant="bare"
                    size="bare"
                    type="button"
                    aria-label="Search library"
                    aria-pressed={showSearch}
                    title="Search library"
                    className={`${KEY_CLASS_NAME} ${keyStateClassName(showSearch)}`}
                    onClick={onToggleSearch}
                >
                    <Search className="size-3" aria-hidden="true" />
                </Button>
                <Button
                    variant="bare"
                    size="bare"
                    type="button"
                    aria-label="Timbral spatial map"
                    aria-pressed={showMap}
                    title="Timbral Spatial Map (G3)"
                    className={`${KEY_CLASS_NAME} ${showMap ? 'bg-accent-cyan/20 text-accent-cyan' : 'text-muted-foreground/60 hover:text-foreground'}`}
                    onClick={onToggleMap}
                >
                    <SoundMapIcon />
                </Button>
                <Button
                    variant="bare"
                    size="bare"
                    type="button"
                    aria-label="Show favorites only"
                    aria-pressed={favoritesOnly}
                    title="Show favorites only"
                    className={`${KEY_CLASS_NAME} ${favoritesOnly ? 'bg-amber-500/20 text-amber-400' : 'text-muted-foreground/60 hover:text-foreground'}`}
                    onClick={onToggleFavorites}
                >
                    <Star className="size-3" aria-hidden="true" />
                </Button>
            </Row>
            {!folderAvailable ? (
                <span id={reasonId} className="block px-2 pb-1 text-[10px] text-muted-foreground">
                    This browser lacks folder access. Try the desktop app.
                </span>
            ) : null}
        </>
    );
};
