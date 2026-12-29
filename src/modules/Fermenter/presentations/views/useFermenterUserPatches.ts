import { useQuery, useQueryClient } from '@tanstack/react-query';

import { type FermenterPatch } from '../../models/FermenterPatch';
import { loadUserPatches } from '../../useCases/user-patches/load-user-patches';
import { saveUserPatch } from '../../useCases/user-patches/save-user-patch';

const USER_PATCHES_QUERY_KEY = ['fermenter', 'user-patches'] as const;
const EMPTY_USER_PATCHES: ReturnType<typeof loadUserPatches> = [];

/**
 * The user-patch library as a query-backed read, with the save action that
 * invalidates it.
 *
 * User patches come from the TanStack Query cache — never a render-body
 * read (a per-render loadUserPatches() put a synchronous localStorage
 * read + JSON.parse on the gesture path, and the React Compiler's
 * memoization made the post-save list permanently stale). The save flow
 * invalidates the key below to refresh the preset browser.
 */
export function useFermenterUserPatches() {
    const queryClient = useQueryClient();
    const { data: userPatches = EMPTY_USER_PATCHES } = useQuery({
        queryKey: USER_PATCHES_QUERY_KEY,
        queryFn: loadUserPatches,
        staleTime: Infinity,
    });

    function savePatch(name: string, patch: FermenterPatch): boolean {
        if (!saveUserPatch({ name, patch })) {
            return false;
        }
        void queryClient.invalidateQueries({ queryKey: USER_PATCHES_QUERY_KEY });
        return true;
    }

    return { userPatches, savePatch };
}

export type FermenterUserPatchesModel = ReturnType<typeof useFermenterUserPatches>;
