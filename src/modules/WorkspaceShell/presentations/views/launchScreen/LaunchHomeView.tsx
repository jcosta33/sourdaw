import { type ReactElement } from 'react';

import { Clock, Download, FilePlus2, LayoutTemplate, Sparkles, Upload } from 'lucide-react';

import { Grid, Row, Stack } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { SAVED_PROJECT_NAVIGATION_LABELS } from '#/modules/Project/useCases';

import { ActionCard, LogoBlock, RecentProjectCard } from './LaunchCards';
import { type LaunchFlow } from './useLaunchFlow';

type FlowProps = {
    flow: LaunchFlow;
};

const RecentProjectsSection = ({ flow }: FlowProps): ReactElement => {
    if (flow.recentProjects.length === 0) {
        return (
            <Row justify="center" className="w-full">
                <Button
                    variant="bare"
                    size="bare"
                    type="button"
                    id="launch-all-projects"
                    onClick={flow.handleOpenAllProjects}
                    className="cursor-pointer rounded-md border border-white/[0.08] bg-white/[0.03] px-3 py-1.5 text-[11px] text-white/60 transition-colors hover:border-white/[0.18] hover:text-white/90"
                >
                    {SAVED_PROJECT_NAVIGATION_LABELS.allProjects}
                </Button>
            </Row>
        );
    }
    return (
        <Stack gap={2} className="w-full">
            <Row justify="between" className="px-0.5">
                <Row gap={1.5}>
                    <Clock className="size-3 text-white/35" aria-hidden="true" />
                    <span className="text-[10px] font-semibold text-white/45 uppercase tracking-wider">
                        {SAVED_PROJECT_NAVIGATION_LABELS.launchRecent}
                    </span>
                </Row>
                <Button
                    variant="bare"
                    size="bare"
                    type="button"
                    id="launch-all-projects"
                    onClick={flow.handleOpenAllProjects}
                    className="cursor-pointer text-[10px] font-medium text-white/50 transition-colors hover:text-white/85"
                >
                    {SAVED_PROJECT_NAVIGATION_LABELS.allProjects}
                </Button>
            </Row>
            <Row
                align="stretch"
                gap={2}
                className="overflow-x-auto scrollbar-thin -mx-1 px-1 pb-1"
                role="list"
                aria-label="Recent projects"
            >
                {flow.recentProjects.map((entry) => (
                    <RecentProjectCard key={entry.key} entry={entry} onOpen={flow.handleRecentProjectSelect} />
                ))}
            </Row>
        </Stack>
    );
};

const CreateProjectSection = ({ flow }: FlowProps): ReactElement => (
    <Stack gap={3} className="w-full">
        <div className="px-0.5">
            <h2 className="text-label font-semibold text-white/65 uppercase tracking-wider">Create a project</h2>
            <p className="mt-1 text-dense text-white/45">Start empty, use a template, or explore a demo.</p>
        </div>
        <ActionCard
            id="launch-new-project"
            label="New Project"
            sub="Start with an empty project"
            icon={<FilePlus2 className="size-5" aria-hidden="true" />}
            colorVar="--color-accent-orange"
            primary
            onClick={flow.handleNewProject}
        />
        <Grid cols={2} gap={3} className="w-full">
            <ActionCard
                id="launch-from-template"
                label="Templates"
                sub="Pre-baked recipes"
                icon={<LayoutTemplate className="size-5" aria-hidden="true" />}
                colorVar="--color-accent-lavender"
                onClick={() => flow.handleOpenGrid('all')}
            />
            <ActionCard
                id="launch-demo-project"
                label="Demos"
                sub="Hear what's cooking"
                icon={<Sparkles className="size-5" aria-hidden="true" />}
                colorVar="--color-accent-mint"
                onClick={() => flow.handleOpenGrid('demo')}
            />
        </Grid>
    </Stack>
);

const DropHint = ({ isDragOver }: { isDragOver: boolean }): ReactElement => (
    <div
        className={`flex items-center gap-2 px-4 py-2.5 rounded-lg border border-dashed transition-all w-full justify-center ${
            isDragOver
                ? 'border-[var(--color-accent-orange)] bg-[var(--color-accent-orange)]/10 text-[var(--color-accent-orange)]'
                : 'border-white/[0.10] text-white/20'
        }`}
    >
        <Upload className="size-3.5 shrink-0" aria-hidden="true" />
        <span className="text-[11px]">Drop audio or MIDI to start instantly</span>
    </div>
);

const DawProjectActions = ({ flow }: FlowProps): ReactElement => (
    <Row justify="center" wrap gap={2}>
        <Button
            variant="bare"
            size="bare"
            type="button"
            id="launch-import-dawproject"
            onClick={flow.handleImportDawProject}
            // `aria-disabled`, not `disabled`: a focused element that becomes `disabled` blurs to
            // <body>, so a keyboard user who activates this loses focus the instant the handler
            // runs and has to Tab from the top after a slow picker. Re-entry is already blocked
            // by the guard in handleImportDawProject.
            aria-disabled={flow.importingDawProject}
            aria-busy={flow.importingDawProject}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-md text-[11px] text-white/45 border border-white/[0.07] hover:border-white/[0.18] hover:text-white/80 transition-colors cursor-pointer aria-disabled:cursor-progress"
        >
            <Upload className="size-3" aria-hidden="true" />
            {flow.importingDawProject ? 'Importing .dawproject…' : 'Import .dawproject'}
            <span className="text-white/25">from Ableton, Bitwig, Studio One…</span>
        </Button>
        <Button
            variant="bare"
            size="bare"
            type="button"
            id="launch-export-dawproject"
            onClick={flow.handleExportDawProject}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-md text-[11px] text-white/45 border border-white/[0.07] hover:border-white/[0.18] hover:text-white/80 transition-colors cursor-pointer"
        >
            <Download className="size-3" aria-hidden="true" />
            Export .dawproject
        </Button>
    </Row>
);

export const LaunchHomeView = ({ flow }: FlowProps): ReactElement => (
    <div
        key="home"
        data-testid="launch-home-card"
        className={`animate-in fade-in zoom-in-95 duration-500 relative flex max-h-full flex-col items-center gap-8 overflow-y-auto overscroll-contain [&>*]:shrink-0 rounded-2xl border shadow-[0_24px_80px_rgba(0,0,0,0.7),inset_0_1px_0_rgba(255,255,255,0.05)] max-w-[440px] w-full p-10 transition-all duration-300 ${
            flow.isDragOver
                ? 'border-[var(--color-accent-orange)]/60 bg-[var(--color-accent-orange)]/5 scale-[1.01]'
                : 'border-white/[0.07] bg-white/[0.03] backdrop-blur-xl'
        }`}
    >
        <LogoBlock />
        <RecentProjectsSection flow={flow} />
        <CreateProjectSection flow={flow} />
        <DropHint isDragOver={flow.isDragOver} />
        <DawProjectActions flow={flow} />
        <p className="text-[9px] text-white/12 tracking-wider">Sourdaw Studio · Time to cook</p>
    </div>
);
