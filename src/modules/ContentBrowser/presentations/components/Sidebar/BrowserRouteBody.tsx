import { type ReactElement, type ReactNode } from 'react';

import { Stack } from '#/components/layout';
import { cn } from '#/utils/Styles/cn';

/** The only place a browser route chooses its vertical rhythm. Every route takes the panel's own inset. */
export const BrowserRouteBody = ({ children }: { children: ReactNode }): ReactElement => (
    <Stack gap={1.5} data-testid="browser-route-body">
        {children}
    </Stack>
);

/** Trailing content such as the plugin browser, set off by the space a titled group has. No rule. */
export const BrowserRouteFooter = ({
    children,
    bleedRight = false,
}: {
    children: ReactNode;
    /** Let the footer reach 2px into the right inset so its content matches the prior 203px box. */
    bleedRight?: boolean;
}): ReactElement => (
    <div className={cn('pt-[11px]', bleedRight && '-mr-0.5')} data-testid="browser-route-footer">
        {children}
    </div>
);
