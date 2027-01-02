import { type ReactElement, useEffect, useId, useRef } from 'react';

import { Button } from '#/components/ui/button';
import { StoredProjectsList, TemplateGallery } from '#/modules/Project/presentations/views';
import { cn } from '#/utils/Styles/cn';

import { getShelfTemplates } from './launchShared';
import { type LaunchFlow } from './useLaunchFlow';

type FlowProps = {
    flow: LaunchFlow;
};

const SHELF_CLASS = 'daw-panel-surface flex min-h-0 min-w-0 flex-col rounded-[6px] px-[19px] pt-[21px]';

/** The right plate: start from something made. */
export const LaunchShelf = ({ flow }: FlowProps): ReactElement => {
    const headingId = useId();

    return (
        // With two columns the whole plate scrolls, tabs with the cards. The gallery pads 8px below its last
        // card, which makes up the plate's foot.
        <section
            aria-labelledby={headingId}
            className={cn(
                SHELF_CLASS,
                'relative pb-[11px] min-[960px]:overflow-x-hidden min-[960px]:overflow-y-auto',
                'min-[960px]:[scrollbar-gutter:stable]'
            )}
        >
            {/* The tabs and cards say what this is; the name is for the outline a screen reader walks. */}
            <h2 id={headingId} className="sr-only">
                Create a project
            </h2>
            <TemplateGallery
                layout="launch"
                templates={getShelfTemplates(flow.templates)}
                onSelect={flow.handleTemplateSelect}
                className="shrink-0"
            />
        </section>
    );
};

/** Every stored project, in the right plate's place. */
export const LaunchAllProjects = ({ flow }: FlowProps): ReactElement => {
    const headingId = useId();
    const sectionRef = useRef<HTMLElement>(null);
    const backRef = useRef<HTMLButtonElement>(null);

    useEffect(() => {
        backRef.current?.focus({ preventScroll: true });
    }, []);

    // In one column this view opens below the start plate. It scrolls up again once the list is in, when there
    // is enough under the heading to scroll to.
    useEffect(() => {
        sectionRef.current?.scrollIntoView({ block: 'start' });
    }, [flow.storedProjectsLoading]);

    const goHome = (): void => {
        // The Back key leaves with this view, so the focus goes first to the key that opens the view. A view
        // opened from the app menu may have none.
        const opener = document.getElementById('launch-all-projects') ?? document.getElementById('launch-new-project');
        opener?.focus();
        flow.setView('home');
    };

    return (
        <section
            ref={sectionRef}
            aria-labelledby={headingId}
            className={cn(SHELF_CLASS, 'gap-4 overflow-y-auto pb-[19px]')}
        >
            <div className="flex items-center justify-between gap-6">
                <h2 id={headingId} className="text-xl">
                    All projects
                </h2>
                <Button ref={backRef} type="button" onClick={goHome}>
                    Back to home
                </Button>
            </div>
            <StoredProjectsList
                entries={flow.storedProjects}
                loading={flow.storedProjectsLoading}
                error={flow.storedProjectsError}
                activeKey={null}
                openingKey={flow.openingKey}
                onSelect={(entry, options) =>
                    flow.handleStoredProjectSelect(entry, { withoutPlugins: options?.shiftKey })
                }
                onRetry={flow.handleRetryStoredProjects}
            />
        </section>
    );
};
