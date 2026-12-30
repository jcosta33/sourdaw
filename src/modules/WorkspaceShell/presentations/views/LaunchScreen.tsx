import { type DragEvent, type ReactElement } from 'react';

import { FocusScope } from 'radix-ui/internal';

import { focusLandmarkIfUnfocused } from '#/components/ui/dialog';
import { cn } from '#/utils/Styles/cn';

import { LaunchBoard } from './launchScreen/LaunchBoard';
import { LaunchLoadingView } from './launchScreen/LaunchSupportingViews';
import { type LaunchFlow, useLaunchFlow } from './launchScreen/useLaunchFlow';

export type LaunchScreenProps = {
    exiting: boolean;
};

const acceptDrop = (event: DragEvent<HTMLDivElement>, flow: LaunchFlow): void => {
    // Cancelled for every drag, so that a dragged link never opens in the app's place.
    event.preventDefault();
    if (!event.dataTransfer.types.includes('Files')) {
        event.dataTransfer.dropEffect = 'none';
        return;
    }
    event.dataTransfer.dropEffect = 'copy';
    flow.setIsDragOver(true);
};

const leaveDropTarget = (event: DragEvent<HTMLDivElement>, flow: LaunchFlow): void => {
    const relatedTarget = event.relatedTarget;
    if (!(relatedTarget instanceof Node) || !event.currentTarget.contains(relatedTarget)) {
        flow.setIsDragOver(false);
    }
};

// A Radix modal Dialog would also aria-hide the toast and confirm hosts that sit outside the shell
// so failures stay announced; only the Tab trap is wanted here, and not while the exit fade lets the
// workspace take focus. FocusScope's default unmount restore targets the element focused at mount,
// which on a cold start is the body, so it is replaced by landing on the workspace landmark.
export const LaunchScreen = ({ exiting }: LaunchScreenProps): ReactElement => {
    const flow = useLaunchFlow();
    const takesFiles = flow.view !== 'loading';

    return (
        <FocusScope.FocusScope
            asChild
            trapped={!exiting}
            loop
            onUnmountAutoFocus={(event) => {
                event.preventDefault();
                focusLandmarkIfUnfocused();
            }}
        >
            <div
                role="dialog"
                aria-modal="true"
                aria-label="Sourdaw — start a project"
                className={cn(
                    'fixed inset-0 z-[9999] overflow-y-auto bg-surface-app text-[13px] leading-[1.3] text-foreground tabular-nums select-none transition-opacity duration-200 ease-in-out motion-reduce:transition-none',
                    exiting && 'pointer-events-none opacity-0'
                )}
                onDragOver={takesFiles ? (event) => acceptDrop(event, flow) : undefined}
                onDragLeave={takesFiles ? (event) => leaveDropTarget(event, flow) : undefined}
                onDrop={takesFiles ? flow.handleDrop : undefined}
            >
                {flow.view === 'loading' ? (
                    // The wait is drawn for a dark ground in either theme.
                    <div
                        data-surface-theme="dark"
                        className="flex min-h-full items-center justify-center bg-background p-6"
                    >
                        <LaunchLoadingView loadingName={flow.loadingName} quipIndex={flow.quipIndex} />
                    </div>
                ) : (
                    <LaunchBoard flow={flow} />
                )}
            </div>
        </FocusScope.FocusScope>
    );
};
