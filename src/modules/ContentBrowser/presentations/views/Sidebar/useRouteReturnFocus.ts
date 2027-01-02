import { type RefObject, useEffect, useRef } from 'react';

import { type SidebarRoute } from './SidebarTypes';

function findRouteRow(scope: ParentNode, routeId: string): HTMLElement | null {
    for (const row of scope.querySelectorAll<HTMLElement>('[data-route-id]')) {
        if (row.dataset.routeId === routeId) {
            return row;
        }
    }
    return null;
}

type UseRouteReturnFocusOptions = {
    currentRoute: SidebarRoute;
    rootRouteId: string;
    pushRoute: (route: SidebarRoute) => void;
    openedBy?: string | null;
    panelRef?: RefObject<HTMLElement | null>;
};

/**
 * Returns a `pushRoute` that remembers which row opened the route. When the
 * stack pops back to the root list, focus returns to that row within `panelRef`
 * (or to the selected tab if that row is no longer present): Back unmounts with
 * the pop, so without this focus would fall to the document body. The browser
 * also supplies `openedBy` from its per-tab route state, so a tab remounted
 * after a browser-tab switch restores the same opener. Rows are matched by the
 * `data-route-id` they render.
 */
export function useRouteReturnFocus({
    currentRoute,
    rootRouteId,
    pushRoute,
    openedBy,
    panelRef,
}: UseRouteReturnFocusOptions): (route: SidebarRoute) => void {
    const openedRouteIdRef = useRef<string | null>(openedBy ?? null);

    useEffect(() => {
        if (currentRoute.id === rootRouteId) {
            const openedRouteId = openedRouteIdRef.current;
            if (openedRouteId === null) {
                return;
            }
            openedRouteIdRef.current = null;
            const scope = panelRef ? panelRef.current : document;
            if (scope === null) {
                return;
            }
            const target =
                findRouteRow(scope, openedRouteId) ??
                scope.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]');
            target?.focus();
            return;
        }
        if (openedBy !== undefined) {
            openedRouteIdRef.current = openedBy;
        }
    }, [currentRoute.id, rootRouteId, openedBy, panelRef]);

    return (route) => {
        openedRouteIdRef.current = route.id;
        pushRoute(route);
    };
}
