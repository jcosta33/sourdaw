import { type ReactElement, type ReactNode, useState } from 'react';

import { Stack } from '#/components/layout';
import { Button } from '#/components/ui/button';

import { PROJECT_LINKS } from '../../models/ProjectLinks';

import { SourdawLogo } from './SourdawLogo';

const TABLET_SCREEN_FLOOR = 1024;

/**
 * Deliberate, test-guarded rule: a device is an unsupported phone iff its primary
 * pointer is coarse and neither `screen` axis reaches the 1024 CSS px tablet floor.
 * Platform identity carries this decision where window width cannot: every modern
 * phone pushes `innerWidth` past 768 in landscape, while desktop zoom, docked
 * DevTools, or a dragged-narrow window pull it below — and taking the max over both
 * screen axes keeps the answer identical in every orientation. The floor keeps
 * phones (iPhone 15 is 393×852 CSS px, 15 Pro Max ~440×956) gated while the iPad
 * mini (744×1133) and larger tablets stay eligible; a fine-pointer desktop is never
 * gated, whatever its window size.
 */
function isUnsupportedPhone(): boolean {
    const largestScreenDimension = Math.max(window.screen.width, window.screen.height);
    return window.matchMedia('(pointer: coarse)').matches && largestScreenDimension < TABLET_SCREEN_FLOOR;
}

type MobileGateProps = {
    children: ReactNode;
};

export const MobileGate = ({ children }: MobileGateProps): ReactElement => {
    // Latched at first evaluation: the gate owns `AppShell`'s mount, so a decision
    // that flipped mid-session would unmount a running shell and discard undo
    // history and non-CRDT state. No resize or orientation event may reopen it.
    const [shouldShowMobileGate] = useState(isUnsupportedPhone);

    if (!shouldShowMobileGate) {
        return <>{children}</>;
    }

    return (
        <div className="fixed inset-0 z-[9999] bg-surface-app p-1.5">
            <div className="daw-panel-surface flex h-full flex-col overflow-y-auto rounded-lg p-4">
                {/* Auto margins centre the column and keep its top reachable when a short screen scrolls. */}
                <Stack align="center" shrink={false} className="m-auto w-full max-w-[340px] text-center">
                    <SourdawLogo className="size-28" paused />
                    <h1 className="mt-4.5 text-heading leading-[30px] text-text-primary">Sourdaw</h1>
                    <p className="mt-1 text-xs leading-[15px] text-text-tertiary">Desktop DAW</p>
                    <p className="mt-4 text-subheading leading-5 text-text-primary">
                        This dough needs more room to rise.
                    </p>
                    <p className="mt-1.5 text-[13px] leading-[19px] text-pretty text-text-secondary">
                        Sourdaw is crafted for desktop or tablet. Open it on a larger screen to start baking your next
                        track.
                    </p>
                    <div className="mt-5.5 grid w-full grid-cols-2 gap-2">
                        <Button asChild className="h-11">
                            <a href={PROJECT_LINKS.discussions} target="_blank" rel="noopener noreferrer">
                                Discussions
                            </a>
                        </Button>
                        <Button asChild className="h-11">
                            <a href={PROJECT_LINKS.bugReport} target="_blank" rel="noopener noreferrer">
                                Report a bug
                            </a>
                        </Button>
                    </div>
                </Stack>
            </div>
        </div>
    );
};
