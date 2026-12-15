import { useId, type ReactElement } from 'react';

import { FolderPlus, Search, Star } from 'lucide-react';

import { Row } from '#/components/layout';
import { Button } from '#/components/ui/button';

import { canConnectFolder } from '../../useCases/connectFolder/canConnectFolder';

type LibraryBrowserToolbarProps = {
    showSearch: boolean;
    showMap: boolean;
    favoritesOnly: boolean;
    onConnectFolder: () => void;
    onToggleSearch: () => void;
    onToggleMap: () => void;
    onToggleFavorites: () => void;
};

export const LibraryBrowserToolbar = ({
    showSearch,
    showMap,
    favoritesOnly,
    onConnectFolder,
    onToggleSearch,
    onToggleMap,
    onToggleFavorites,
}: LibraryBrowserToolbarProps): ReactElement => {
    const available = canConnectFolder();
    const reasonId = useId();
    return (
        <Row gap={1} shrink={false} className="px-2 pb-1">
            <Button
                variant="bare"
                size="bare"
                type="button"
                className="flex items-center gap-1 px-2 py-1 rounded text-[10px] font-medium text-foreground/70 hover:text-foreground hover:bg-white/[0.06] transition-colors"
                disabled={!available}
                aria-describedby={available ? undefined : reasonId}
                onClick={onConnectFolder}
            >
                <FolderPlus className="size-3" />
                Connect Folder
            </Button>
            {!available ? (
                <span id={reasonId} className="text-[10px] text-muted-foreground">
                    This browser lacks folder access. Try the desktop app.
                </span>
            ) : null}
            <div className="flex-1" />
            <Button
                variant="bare"
                size="bare"
                type="button"
                aria-label="Search library"
                aria-pressed={showSearch}
                className={`size-5 rounded flex items-center justify-center transition-colors ${
                    showSearch ? 'bg-white/10 text-foreground' : 'text-muted-foreground/50 hover:text-foreground'
                }`}
                onClick={onToggleSearch}
                title="Search library"
            >
                <Search className="size-3" />
            </Button>

            <Button
                variant="bare"
                size="bare"
                type="button"
                aria-label="Timbral spatial map"
                aria-pressed={showMap}
                className={`size-5 rounded flex items-center justify-center transition-colors ${
                    showMap ? 'bg-accent-cyan/20 text-accent-cyan' : 'text-muted-foreground/50 hover:text-foreground'
                }`}
                onClick={onToggleMap}
                title="Timbral Spatial Map (G3)"
            >
                <span className="text-[8px] font-bold">MAP</span>
            </Button>

            <Button
                variant="bare"
                size="bare"
                type="button"
                aria-label="Show favorites only"
                aria-pressed={favoritesOnly}
                className={`size-5 rounded flex items-center justify-center transition-colors ${
                    favoritesOnly ? 'bg-amber-500/20 text-amber-400' : 'text-muted-foreground/50 hover:text-foreground'
                }`}
                onClick={onToggleFavorites}
                title="Show favorites only"
            >
                <Star className="size-3" />
            </Button>
        </Row>
    );
};
