import { type ReactElement, useId } from 'react';

import { Plus } from 'lucide-react';

import { Button } from '#/components/ui/button';
import { cn } from '#/utils/Styles/cn';

import { SourdawLogo } from '../../components/SourdawLogo';

import { LaunchDropField } from './LaunchDropField';
import { formatRelativeTime, getRecentRowId, launchTagline, type RecentProject } from './launchShared';
import { type LaunchFlow } from './useLaunchFlow';

type FlowProps = {
    flow: LaunchFlow;
};

/** The logo and name, side by side. On a first visit they stand large, one above the other, if there is room. */
const LaunchMark = ({ firstVisit }: { firstVisit: boolean }): ReactElement => (
    <div
        className={cn(
            '-ml-2.5 flex items-center gap-1',
            firstVisit &&
                '[@media(min-width:960px)_and_(min-height:780px)]:ml-0 [@media(min-width:960px)_and_(min-height:780px)]:flex-col [@media(min-width:960px)_and_(min-height:780px)]:items-start [@media(min-width:960px)_and_(min-height:780px)]:gap-0'
        )}
    >
        <SourdawLogo
            paused
            className={cn(
                'size-[72px] shrink-0',
                firstVisit &&
                    '[@media(min-width:960px)_and_(min-height:780px)]:-mt-0.5 [@media(min-width:960px)_and_(min-height:780px)]:-ml-[18px] [@media(min-width:960px)_and_(min-height:780px)]:size-[132px]'
            )}
        />
        <div className="min-w-0">
            <h1
                className={cn(
                    'text-2xl leading-7 tracking-[-0.005em]',
                    firstVisit &&
                        '[@media(min-width:960px)_and_(min-height:780px)]:mt-2 [@media(min-width:960px)_and_(min-height:780px)]:text-[34px] [@media(min-width:960px)_and_(min-height:780px)]:leading-10'
                )}
            >
                Sourdaw
            </h1>
            <p
                className={cn(
                    'mt-0.5 text-xs leading-[15px] text-text-tertiary',
                    firstVisit &&
                        '[@media(min-width:960px)_and_(min-height:780px)]:text-[13px] [@media(min-width:960px)_and_(min-height:780px)]:leading-[1.3]'
                )}
            >
                {launchTagline}
            </p>
        </div>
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
        All projects…
    </Button>
);

type RecentRowProps = {
    entry: RecentProject;
    onOpen: (entry: RecentProject) => void;
};

// A native button on purpose: a recent project is a 32px line of two texts, not a key.
const RecentRow = ({ entry, onOpen }: RecentRowProps): ReactElement => (
    <li>
        <button
            type="button"
            id={getRecentRowId(entry.key)}
            aria-label={`Open recent project ${entry.name}`}
            className="flex h-8 w-full cursor-pointer items-center justify-between gap-4 rounded-[4px] px-2 text-left hover:bg-choice-fill-hover focus-visible:outline-1 focus-visible:outline-offset-2 focus-visible:outline-border-focus"
            onClick={() => onOpen(entry)}
        >
            <span className="min-w-0 truncate leading-[18px]">{entry.name}</span>
            <span className="shrink-0 text-[11px] leading-[15px] text-text-tertiary">
                {formatRelativeTime(entry.updatedAt)}
            </span>
        </button>
    </li>
);

/** The recent projects and the way to all of them. A first visit has neither, so it shows nothing. */
const LaunchRecents = ({ flow }: FlowProps): ReactElement | null => {
    if (flow.recentProjects.length === 0) {
        if (flow.storedProjects.length === 0 && flow.storedProjectsError === null) {
            return null;
        }
        return <AllProjectsLink flow={flow} className="mt-[26px] self-start" />;
    }
    return (
        <div className="mt-[26px]">
            <div className="flex items-center justify-between gap-2">
                <h2 className="leading-[18px] text-text-secondary">Recent Projects</h2>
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

const LaunchDawKeys = ({ flow }: FlowProps): ReactElement => {
    const captionId = useId();

    return (
        <div className="mt-5">
            <div className="grid grid-cols-2 gap-2">
                <Button
                    type="button"
                    id="launch-import-dawproject"
                    aria-describedby={captionId}
                    // Kept focusable while busy: a focused key that becomes `disabled` blurs to
                    // <body>, so a keyboard user would lose their place behind a slow picker.
                    aria-busy={flow.importingDawProject}
                    unavailable={flow.importingDawProject}
                    onClick={flow.handleImportDawProject}
                >
                    {flow.importingDawProject ? 'Importing .dawproject…' : 'Import .dawproject'}
                </Button>
                <Button
                    type="button"
                    id="launch-export-dawproject"
                    unavailable={flow.importingDawProject || !flow.canExportDawProject}
                    onClick={flow.handleExportDawProject}
                >
                    Export .dawproject
                </Button>
            </div>
            <p id={captionId} className="mt-2 text-[11px] leading-[15px] text-text-tertiary">
                Import from Ableton, Bitwig, Studio One…
            </p>
        </div>
    );
};

/** The left plate: start something of your own, or go back to it. */
export const LaunchStartPlate = ({ flow }: FlowProps): ReactElement => {
    const captionId = useId();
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
                aria-describedby={captionId}
                className="mt-6"
                onClick={flow.handleNewProject}
            >
                <Plus className="size-4" aria-hidden="true" />
                New Project
            </Button>
            <p id={captionId} className="mt-2 text-[11px] leading-[15px] text-text-tertiary">
                Start with an empty project
            </p>
            <LaunchRecents flow={flow} />
            <LaunchDropField holding={flow.isDragOver} className={firstVisit ? 'mt-[38px]' : 'mt-5'} />
            <LaunchDawKeys flow={flow} />
        </div>
    );
};
