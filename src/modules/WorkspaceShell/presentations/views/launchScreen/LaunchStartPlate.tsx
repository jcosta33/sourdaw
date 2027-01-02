import { type ReactElement, useId } from 'react';

import { Plus } from 'lucide-react';

import { DawInfoTip } from '#/components/daw/DawInfoTip';
import { SourdawMark } from '#/components/daw/SourdawMark';
import { Button } from '#/components/ui/button';
import { SAVED_PROJECT_NAVIGATION_LABELS } from '#/modules/Project/useCases';
import { cn } from '#/utils/Styles/cn';

import { LaunchDropField } from './LaunchDropField';
import { formatRelativeTime, getRecentRowId, type RecentProject } from './launchShared';
import { type LaunchFlow } from './useLaunchFlow';

type FlowProps = {
    flow: LaunchFlow;
};

/** The logo and name, side by side. On a first visit they stand large, one above the other, where there is room. */
const LaunchMark = ({ firstVisit }: { firstVisit: boolean }): ReactElement => (
    <div
        className={cn(
            '-ml-2.5 flex items-center gap-1',
            firstVisit &&
                '[@media(min-width:960px)_and_(min-height:780px)]:ml-0 [@media(min-width:960px)_and_(min-height:780px)]:flex-col [@media(min-width:960px)_and_(min-height:780px)]:items-start [@media(min-width:960px)_and_(min-height:780px)]:gap-0'
        )}
    >
        <SourdawMark
            className={cn(
                'size-[72px]',
                firstVisit &&
                    '[@media(min-width:960px)_and_(min-height:780px)]:-mt-0.5 [@media(min-width:960px)_and_(min-height:780px)]:-ml-[18px] [@media(min-width:960px)_and_(min-height:780px)]:size-[132px]'
            )}
        />
        <h1
            className={cn(
                'min-w-0 text-2xl leading-7 tracking-[-0.005em]',
                firstVisit &&
                    '[@media(min-width:960px)_and_(min-height:780px)]:mt-2 [@media(min-width:960px)_and_(min-height:780px)]:text-[34px] [@media(min-width:960px)_and_(min-height:780px)]:leading-10'
            )}
        >
            Sourdaw
        </h1>
    </div>
);

const AllProjectsLink = ({ flow, className }: FlowProps & { className?: string }): ReactElement => (
    <Button
        type="button"
        variant="link"
        size="inline"
        id="launch-all-projects"
        className={className}
        onClick={flow.handleOpenAllProjects}
    >
        {SAVED_PROJECT_NAVIGATION_LABELS.allProjects}
    </Button>
);

type RecentRowProps = {
    entry: RecentProject;
    onOpen: (entry: RecentProject, options?: { withoutPlugins?: boolean }) => void;
};

// A native button on purpose: a recent project is a 32px line of two texts, not a key.
const RecentRow = ({ entry, onOpen }: RecentRowProps): ReactElement => (
    <li>
        <button
            type="button"
            id={getRecentRowId(entry.key)}
            aria-label={`Open recent project ${entry.name}`}
            className="group flex h-8 w-full cursor-pointer items-center justify-between gap-4 rounded-[4px] px-2 text-left hover:bg-choice-fill-hover focus-visible:outline-1 focus-visible:outline-offset-2 focus-visible:outline-border-focus"
            onClick={(event) => onOpen(entry, { withoutPlugins: event.shiftKey })}
        >
            <span className="min-w-0 truncate leading-[18px] text-text-name group-hover:text-foreground group-focus-visible:text-foreground">
                {entry.name}
            </span>
            <span className="shrink-0 text-[11px] leading-[15px] text-text-tertiary">
                {formatRelativeTime(entry.updatedAt)}
            </span>
        </button>
    </li>
);

// On a first visit with room for the large logo, the drop field starts level with the second row of template
// pictures, which stands lower as the pictures grow.
const DROP_LEVEL_WITH_PICTURES =
    '[@media(min-width:960px)_and_(min-height:780px)]:mt-[calc(35px+var(--picture-growth,clamp(0px,(100dvh-900px)/3,72px)))]';

// A list still loading, or one that failed to, may yet hold projects, so only a loaded empty one counts.
const hasNoProjects = (flow: LaunchFlow): boolean =>
    flow.recentProjects.length === 0 &&
    flow.storedProjects.length === 0 &&
    !flow.storedProjectsLoading &&
    flow.storedProjectsError === null;

/** The recent projects and the way to all of them. A first visit has neither, so it shows nothing. */
const LaunchRecents = ({ flow }: FlowProps): ReactElement | null => {
    if (hasNoProjects(flow)) {
        return null;
    }
    if (flow.recentProjects.length === 0) {
        return <AllProjectsLink flow={flow} className="mt-5 self-start" />;
    }
    return (
        <div className="mt-5">
            <div className="flex items-center justify-between gap-2">
                <h2 className="leading-[18px] text-text-secondary">{SAVED_PROJECT_NAVIGATION_LABELS.launchRecent}</h2>
                <AllProjectsLink flow={flow} />
            </div>
            <ul aria-label="Recent projects" className="-mx-2 mt-1">
                {flow.recentProjects.map((entry) => (
                    <RecentRow key={entry.key} entry={entry} onOpen={flow.handleRecentProjectSelect} />
                ))}
            </ul>
        </div>
    );
};

const IMPORT_SOURCES = 'Import from Ableton, Bitwig, Studio One…';

const LaunchDawImport = ({ flow }: FlowProps): ReactElement => {
    const descriptionId = useId();

    return (
        <div className="mt-5 flex items-center gap-2">
            <div className="min-w-0 flex-1">
                <Button
                    type="button"
                    fullWidth
                    id="launch-import-dawproject"
                    aria-describedby={descriptionId}
                    // Kept focusable while busy: a focused key that becomes `disabled` blurs to
                    // <body>, so a keyboard user would lose their place behind a slow picker.
                    aria-busy={flow.importingDawProject}
                    unavailable={flow.importingDawProject}
                    onClick={flow.handleImportDawProject}
                >
                    {flow.importingDawProject ? 'Importing .dawproject…' : 'Import .dawproject'}
                </Button>
            </div>
            <DawInfoTip about="importing .dawproject">{IMPORT_SOURCES}</DawInfoTip>
            {/* The tip's text is only on the page while it shows, and the key is described by it all the time. */}
            <span id={descriptionId} hidden>
                {IMPORT_SOURCES}
            </span>
        </div>
    );
};

const LaunchSafeStartToggle = ({ flow }: FlowProps): ReactElement => {
    const hintId = useId();

    return (
        <div className="mt-4 flex items-start gap-2.5">
            <input
                type="checkbox"
                id="launch-open-without-plugins"
                checked={flow.openWithoutPlugins}
                aria-describedby={hintId}
                className="mt-0.5 size-4 shrink-0 cursor-pointer accent-primary focus-visible:outline-1 focus-visible:outline-offset-2 focus-visible:outline-border-focus"
                onChange={(event) => flow.setOpenWithoutPlugins(event.target.checked)}
            />
            <div className="min-w-0">
                <label
                    htmlFor="launch-open-without-plugins"
                    className="block cursor-pointer text-[13px] leading-[18px] text-text-primary"
                >
                    Open without plug-ins
                </label>
                <p id={hintId} className="mt-0.5 text-[11px] leading-[15px] text-text-tertiary">
                    Keep plug-ins, settings, and automation switched off (or hold Shift while clicking a project)
                </p>
            </div>
        </div>
    );
};

/** The left plate: start something of your own, or go back to it. */
export const LaunchStartPlate = ({ flow }: FlowProps): ReactElement => {
    const firstVisit = flow.recentProjects.length === 0;

    return (
        <div
            data-testid="launch-start-plate"
            className="daw-panel-surface flex min-h-0 flex-col overflow-x-hidden overflow-y-auto rounded-[6px] px-[19px] pt-[21px] pb-[19px] [&>*]:shrink-0"
        >
            <LaunchMark firstVisit={firstVisit} />
            <Button
                type="button"
                variant="primary"
                size="xl"
                fullWidth
                id="launch-new-project"
                className="mt-6"
                onClick={flow.handleNewProject}
            >
                <Plus className="size-4" aria-hidden="true" />
                New Project
            </Button>
            <LaunchRecents flow={flow} />
            <LaunchDropField
                holding={flow.isDragOver}
                className={cn('mt-5', hasNoProjects(flow) && DROP_LEVEL_WITH_PICTURES)}
            />
            <LaunchDawImport flow={flow} />
            <LaunchSafeStartToggle flow={flow} />
        </div>
    );
};
