import { useEffect, useRef } from 'react';

import { type SidebarRoute } from './SidebarTypes';

/**
 * Returns a `pushRoute` that remembers which row opened the route. When the
 * stack pops back to the root list, focus returns to that row: Back unmounts
 * with the pop, so without this focus would fall to the document body. Rows
 * are found by the `data-route-id` they render.
 */
export function useRouteReturnFocus(
    currentRoute: SidebarRoute,
    rootRouteId: string,
    pushRoute: (route: SidebarRoute) => void
): (route: SidebarRoute) => void {
    const openedRouteIdRef = useRef<string | null>(null);

    useEffect(() => {
        const openedRouteId = openedRouteIdRef.current;
        if (currentRoute.id !== rootRouteId || openedRouteId === null) {
            return;
        }
        openedRouteIdRef.current = null;
        document.querySelector<HTMLElement>(`[data-route-id="${openedRouteId}"]`)?.focus();
    }, [currentRoute.id, rootRouteId]);

    return (route) => {
        openedRouteIdRef.current = route.id;
        pushRoute(route);
    };
}
