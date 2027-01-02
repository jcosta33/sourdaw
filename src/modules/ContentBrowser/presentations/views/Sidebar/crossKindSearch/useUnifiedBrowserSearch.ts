import { useState } from 'react';

import { useStore } from '#/infra/store/useStore';
import { defaultLibraryState, libraryStore } from '#/modules/SampleLibrary/stores';
import { searchSamples } from '#/modules/SampleLibrary/useCases';

import { type BrowserSearchTab } from './buildSearchSections';

export function isCrossKindSearchActive({
    shownView,
    isLibraryFolders,
    stackLength,
    fieldQuery,
}: {
    shownView: 'project' | 'macros' | null;
    isLibraryFolders: boolean;
    stackLength: number;
    fieldQuery: string;
}): boolean {
    if (shownView !== null || stackLength > 1) {
        return false;
    }
    const trimmed = fieldQuery.trim();
    if (trimmed.length === 0) {
        return false;
    }
    if (isLibraryFolders && trimmed.toLowerCase().startsWith('similar:')) {
        return false;
    }
    return true;
}

export function useUnifiedBrowserSearch({
    shownView,
    activeTab,
    libSubTab,
    stackLength,
}: {
    shownView: 'project' | 'macros' | null;
    activeTab: BrowserSearchTab;
    libSubTab: 'mine' | 'find' | 'folders';
    stackLength: number;
}): {
    searchQuery: string;
    fieldQuery: string;
    handleSearchChange: (query: string) => void;
    isCrossKindSearching: boolean;
    crossKindQuery: string;
} {
    const [searchQuery, setSearchQuery] = useState('');
    const [viewSearchQuery, setViewSearchQuery] = useState('');
    const libraryState = useStore(libraryStore, defaultLibraryState);
    const [seenLibraryQuery, setSeenLibraryQuery] = useState(libraryState.searchQuery);
    const isLibraryFolders = shownView === null && activeTab === 'library' && libSubTab === 'folders';

    if (libraryState.searchQuery !== seenLibraryQuery) {
        setSeenLibraryQuery(libraryState.searchQuery);
        if (isLibraryFolders) {
            setSearchQuery(libraryState.searchQuery);
        }
    }

    const fieldQuery = shownView ? viewSearchQuery : searchQuery;
    const handleSearchChange = (query: string): void => {
        if (shownView) {
            setViewSearchQuery(query);
            return;
        }
        setSearchQuery(query);
        if (isLibraryFolders || (query === '' && libraryState.searchQuery !== '')) {
            searchSamples(query);
        }
    };

    const isCrossKindSearching = isCrossKindSearchActive({
        shownView,
        isLibraryFolders,
        stackLength,
        fieldQuery,
    });
    const crossKindQuery = isCrossKindSearching ? fieldQuery : '';
    return { searchQuery, fieldQuery, handleSearchChange, isCrossKindSearching, crossKindQuery };
}

export function shouldShowBackBar({
    shownView,
    isCrossKindSearching,
    stackLength,
}: {
    shownView: 'project' | 'macros' | null;
    isCrossKindSearching: boolean;
    stackLength: number;
}): boolean {
    if (shownView !== null) {
        return true;
    }
    return !isCrossKindSearching && stackLength > 1;
}
