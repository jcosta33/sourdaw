import { type ReactElement } from 'react';

import { ArrowLeft } from 'lucide-react';

import { Row, Stack } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { StoredProjectsList, TemplateGallery } from '#/modules/Project/presentations/views';

import { type LaunchFlow } from './useLaunchFlow';

type LaunchTemplateViewProps = {
    flow: LaunchFlow;
};

export const LaunchTemplateGalleryView = ({ flow }: LaunchTemplateViewProps): ReactElement => (
    <Stack
        gap={4}
        className="animate-in fade-in slide-in-from-bottom-3 duration-400 h-full max-h-[600px] min-h-0 w-full max-w-[660px] self-center"
        key="grid"
    >
        <Row gap={3}>
            <Button
                variant="bare"
                size="bare"
                type="button"
                aria-label="Back to home"
                className="flex items-center gap-1.5 text-xs text-white/40 hover:text-white/70 transition-colors cursor-pointer"
                onClick={() => flow.setView('home')}
            >
                <ArrowLeft className="size-3.5" aria-hidden="true" />
                Back
            </Button>
            <div className="h-3 w-px bg-white/10" />
            <p className="text-xs text-white/50 font-medium">Start a new project</p>
        </Row>

        <TemplateGallery
            templates={flow.templates}
            initialCategory={flow.galleryCategory}
            onSelect={flow.handleTemplateSelect}
            templatesAcross={3}
            demosAcross={2}
            className="flex-1"
        />

        <p className="text-[9px] text-white/15 text-center">
            Or drop audio / MIDI files on the home screen to import instantly
        </p>
    </Stack>
);

type LaunchAllProjectsViewProps = {
    flow: LaunchFlow;
};

export const LaunchAllProjectsView = ({ flow }: LaunchAllProjectsViewProps): ReactElement => (
    <Stack
        gap={4}
        className="animate-in fade-in slide-in-from-bottom-3 duration-400 max-w-[520px] w-full rounded-2xl border border-white/[0.07] bg-white/[0.03] p-6 shadow-[0_24px_80px_rgba(0,0,0,0.7),inset_0_1px_0_rgba(255,255,255,0.05)] backdrop-blur-xl"
        key="all-projects"
    >
        <Row gap={3}>
            <Button
                variant="bare"
                size="bare"
                type="button"
                aria-label="Back to home"
                className="flex items-center gap-1.5 text-xs text-white/40 hover:text-white/70 transition-colors cursor-pointer"
                onClick={() => flow.setView('home')}
            >
                <ArrowLeft className="size-3.5" aria-hidden="true" />
                Back
            </Button>
            <div className="h-3 w-px bg-white/10" />
            <h2 className="text-xs text-white/75 font-medium">All projects</h2>
        </Row>

        <StoredProjectsList
            entries={flow.storedProjects}
            loading={flow.storedProjectsLoading}
            error={flow.storedProjectsError}
            activeKey={null}
            openingKey={flow.openingKey}
            onSelect={flow.handleStoredProjectSelect}
            onRetry={flow.handleRetryStoredProjects}
        />
    </Stack>
);
