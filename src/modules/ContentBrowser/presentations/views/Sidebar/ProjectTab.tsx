import { type ReactElement } from 'react';

import { FileUp } from 'lucide-react';

import { Row, Stack } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { useStore } from '#/infra/store/useStore';
import { executeUserAppAction } from '#/modules/Command/useCases';
import { projectStore } from '#/modules/Project/stores';
import { importSclFile } from '#/modules/Project/useCases';
import { DEFAULT_PAN_LAW_DB, PAN_LAW_OPTIONS, type PanLawDb } from '#/utils/audioLevelLaw';
import { getScaleLabel } from '#/utils/Music/MusicalScale';

import { ChoiceCard } from '../../components/ChoiceCard';
import { SectionHeader } from '../../components/ProjectSectionHeader';

const ProjectPanLawSection = ({ activePanLawDb }: { activePanLawDb: PanLawDb }): ReactElement => (
    <div>
        <SectionHeader title="Mixing" />
        <ChoiceCard interactive={false} className="flex flex-col gap-2 p-2.5">
            <Row justify="between">
                <span className="text-[10px] font-bold uppercase tracking-wider text-[var(--color-accent-orange)]">
                    Pan Law
                </span>
                <span className="text-[10px] text-muted-foreground">{activePanLawDb} dB</span>
            </Row>

            <p className="text-[11px] leading-relaxed text-muted-foreground">
                Sets how much quieter centered sounds are compared to hard-panned ones; keep -3 dB unless matching a
                session from another DAW.
            </p>

            <div className="grid grid-cols-4 gap-1" role="group" aria-label="Pan Law">
                {PAN_LAW_OPTIONS.map((option) => (
                    <Button
                        key={option}
                        variant="default"
                        size="sm"
                        lamp={false}
                        aria-pressed={activePanLawDb === option}
                        onClick={() => {
                            void executeUserAppAction({
                                type: 'setProjectPanLaw',
                                payload: { panLawDb: option, expectedPanLawDb: activePanLawDb },
                            });
                        }}
                    >
                        {option} dB
                    </Button>
                ))}
            </div>
        </ChoiceCard>
    </div>
);

export const ProjectTab = (): ReactElement => {
    const project = useStore(projectStore);

    if (!project) {
        return <div />;
    }

    const keyNames = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
    const activePanLawDb = project.panLawDb ?? DEFAULT_PAN_LAW_DB;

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

            <ProjectPanLawSection activePanLawDb={activePanLawDb} />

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
