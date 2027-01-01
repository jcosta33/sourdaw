import { type ReactElement } from 'react';

import { FileUp } from 'lucide-react';

import { Row, Stack } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { useStore } from '#/infra/store/useStore';
import { projectStore } from '#/modules/Project/stores';
import { importSclFile } from '#/modules/Project/useCases';
import { getScaleLabel } from '#/utils/Music/MusicalScale';

import { ChoiceCard } from '../../components/ChoiceCard';
import { SectionHeader } from '../../components/ProjectSectionHeader';

export const ProjectTab = (): ReactElement => {
    const project = useStore(projectStore);

    if (!project) {
        return <div />;
    }

    const keyNames = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];

    return (
        <Stack gap={4} className="p-3">
            <div>
                <SectionHeader title="Project Meta" />
                <Stack gap={1}>
                    <Row align="stretch" justify="between" className="text-[11px]">
                        <span className="text-muted-foreground">Name</span>
                        <span className="font-medium">{project.name}</span>
                    </Row>
                    <Row align="stretch" justify="between" className="text-[11px]">
                        <span className="text-muted-foreground">Created</span>
                        <span className="font-medium">{new Date(project.createdAt).toLocaleDateString()}</span>
                    </Row>
                </Stack>
            </div>

            <div>
                <SectionHeader title="Tuning & Scale" />
                <Stack gap={3}>
                    <ChoiceCard className="flex flex-col gap-2 p-2.5 hover:bg-[color-mix(in_srgb,var(--color-surface-raised)_60%,var(--color-surface-base))]">
                        <Row justify="between">
                            <span className="text-[10px] font-bold uppercase tracking-wider text-[var(--color-accent-orange)]">
                                Global Tuning
                            </span>
                            <span className="text-[10px] text-muted-foreground">{project.tuning.name}</span>
                        </Row>

                        <p className="text-[11px] leading-relaxed text-muted-foreground">
                            Import a Scala scale to store it on the project. No instrument consumes project tuning yet.
                        </p>

                        <Button
                            variant="default"
                            size="sm"
                            className="h-7 w-full gap-1.5"
                            onClick={() => importSclFile()}
                        >
                            <FileUp className="size-3" />
                            Import Scala (.scl)
                        </Button>
                    </ChoiceCard>

                    <div className="rounded-sm border border-border/40 bg-surface-base/40 p-2">
                        <h4 className="mb-1 text-[9px] font-semibold uppercase text-muted-foreground">Active Scale</h4>
                        <Row align="baseline" gap={1.5}>
                            <span className="text-sm font-bold">{keyNames[project.keyRoot % 12]}</span>
                            <span className="text-xs text-muted-foreground">{getScaleLabel(project.scaleName)}</span>
                        </Row>
                    </div>
                </Stack>
            </div>
        </Stack>
    );
};
