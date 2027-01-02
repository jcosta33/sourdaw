import { createContext, type ReactElement, type ReactNode, use } from 'react';

const PortalContainerContext = createContext<HTMLElement | null>(null);

/** Provide an explicit portal mount node (for example inside a detached child window). */
export function PortalContainerProvider({
    value,
    children,
}: {
    value: HTMLElement | null;
    children: ReactNode;
}): ReactElement {
    return <PortalContainerContext value={value}>{children}</PortalContainerContext>;
}

/** Return the active portal container override, or `null` to use the default document body. */
export function usePortalContainer(): HTMLElement | null {
    return use(PortalContainerContext);
}
