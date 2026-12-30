import { type DragEvent, type ReactElement } from 'react';

import { FocusScope } from 'radix-ui/internal';

import { Row } from '#/components/layout';
import { focusLandmarkIfUnfocused } from '#/components/ui/dialog';
import { useModalSurface } from '#/components/ui/useModalSurface';
import { cn } from '#/utils/Styles/cn';

import { AmbientGlows } from './launchScreen/LaunchCards';
import { LaunchHomeView } from './launchScreen/LaunchHomeView';
import {
    LaunchAllProjectsView,
    LaunchLoadingView,
    LaunchTemplateGalleryView,
} from './launchScreen/LaunchSupportingViews';
import { type LaunchFlow, useLaunchFlow } from './launchScreen/useLaunchFlow';

export type LaunchScreenProps = {
    exiting: boolean;
};

const acceptDrop = (event: DragEvent<HTMLDivElement>, flow: LaunchFlow): void => {
    event.preventDefault();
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
    const isHome = flow.view === 'home';
    useModalSurface(!exiting);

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
                data-surface-theme="dark"
                className={cn(
                    'fixed inset-0 z-[9999] overflow-hidden transition-[opacity,scale] duration-650 ease-in-out motion-reduce:transition-none',
                    exiting && 'pointer-events-none scale-[1.03] opacity-0 motion-reduce:scale-100'
                )}
                style={{
                    background:
                        'radial-gradient(ellipse at 50% 35%, rgba(217,119,6,0.10) 0%, rgba(0,0,0,0) 65%), hsl(220,14%,5%)',
                }}
                onDragOver={isHome ? (event) => acceptDrop(event, flow) : undefined}
                onDragLeave={isHome ? (event) => leaveDropTarget(event, flow) : undefined}
                onDrop={isHome ? flow.handleDrop : undefined}
            >
                <AmbientGlows />
                <Row justify="center" className="h-full p-6">
                    {isHome ? <LaunchHomeView flow={flow} /> : null}
                    {flow.view === 'grid' ? <LaunchTemplateGalleryView flow={flow} /> : null}
                    {flow.view === 'all-projects' ? <LaunchAllProjectsView flow={flow} /> : null}
                    {flow.view === 'loading' ? (
                        <LaunchLoadingView loadingName={flow.loadingName} quipIndex={flow.quipIndex} />
                    ) : null}
                </Row>
            </div>
        </FocusScope.FocusScope>
    );
};
