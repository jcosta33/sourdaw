import { type ReactElement } from 'react';

import { useStore } from '#/infra/store/useStore';

import { defaultLibraryState, libraryStore } from '../../stores/libraryStore';

import { LibraryBrowserExplorer, type AddSamplePlacement } from './libraryBrowser/LibraryBrowserExplorer';
import { type LibraryPreview } from './libraryPreviewTypes';

export type LibraryBrowserProps = {
    preview: LibraryPreview;
    /**
     * Places a sample on the timeline. The embedding surface owns placement
     * (target track, position), so rows show their add control only when given.
     */
    onAddSample?: AddSamplePlacement;
};

export const LibraryBrowser = ({ preview, onAddSample }: LibraryBrowserProps): ReactElement => {
    // The library snapshot is read through useStore on every render; keep the
    // derived rows uncached so the view reflects the current snapshot.
    'use no memo';
    const state = useStore(libraryStore, defaultLibraryState);
    return <LibraryBrowserExplorer state={state} preview={preview} onAddSample={onAddSample} />;
};
