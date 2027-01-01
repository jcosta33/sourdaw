import { useEffect, useRef } from 'react';

import { type SidebarRoute } from './SidebarTypes';

/**
 * Returns a `pushRoute` that remembers which row opened the route. When the
 * stack pops back to the root list, focus returns to that row: Back unmounts
 * with the pop, so without this focus would fall to the document body. The
 * browser also supplies `openedBy` from its per-tab route state, so a tab
 * remounted after a browser-tab switch restores the same opener. Rows are
 * found by the `data-route-id` they render.
 */
export function useRouteReturnFocus(
    currentRoute: SidebarRoute,
    rootRouteId: string,
    pushRoute: (route: SidebarRoute) => void,
    openedBy?: string | null
): (route: SidebarRoute) => void {
    const openedRouteIdRef = useRef<string | null>(openedBy ?? null);

    useEffect(() => {
        if (currentRoute.id === rootRouteId) {
            const openedRouteId = openedRouteIdRef.current;
            if (openedRouteId === null) {
                return;
            }
            openedRouteIdRef.current = null;
            document.querySelector<HTMLElement>(`[data-route-id="${openedRouteId}"]`)?.focus();
            return;
        }
        if (openedBy !== undefined) {
            openedRouteIdRef.current = openedBy;
        }
    }, [currentRoute.id, rootRouteId, openedBy]);

    return (route) => {
        openedRouteIdRef.current = route.id;
        pushRoute(route);
    };
}
