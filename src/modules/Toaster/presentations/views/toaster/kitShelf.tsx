import { type ReactElement } from 'react';

import { Row, Stack } from '#/components/layout';
import { Button } from '#/components/ui/button';

import { SectionCard } from './panelControls';
import { type ToasterPanelModel } from './useToasterPanel';

type PanelSectionProps = { panel: ToasterPanelModel };

type PresetSummary = ToasterPanelModel['visiblePresets'][number];

function KitPresetButton({
    preset,
    active,
    onSelect,
}: {
    preset: PresetSummary;
    active: boolean;
    onSelect: () => void;
}): ReactElement {
    return (
        <Button
            variant="bare"
            size="bare"
            type="button"
            aria-pressed={active}
            aria-label={`Load kit ${preset.name}`}
            className={`toaster-window flex flex-col items-start gap-1 px-3 py-2 text-left whitespace-normal wrap-anywhere transition-all ${
                active ? 'border-white/18 bg-white/[0.03]' : 'hover:border-white/12 hover:bg-white/[0.02]'
            }`}
            onClick={onSelect}
        >
            <Row justify="between" align="baseline" wrap gap={2} className="w-full">
                <span className="text-[11px] font-medium text-foreground">{preset.name}</span>
                <span className="text-[8px] uppercase tracking-wide text-muted-foreground/60">
                    {preset.tags[1] ?? 'kit'}
                </span>
            </Row>
            <span className="text-[9px] leading-4 text-muted-foreground">{preset.description}</span>
        </Button>
    );
}

export const KitShelf = ({ panel }: PanelSectionProps): ReactElement => (
    <SectionCard title="Kit shelf" detail="Find and load a kit.">
        <Row as="label" gap={2} className="toaster-window px-3 py-2">
            <input
                value={panel.presetQuery}
                onChange={(event) => panel.setPresetQuery(event.target.value)}
                placeholder="Find a loaf"
                className="min-w-0 flex-1 bg-transparent text-[11px] text-foreground outline-none placeholder:text-muted-foreground/45"
                aria-label="Search Toaster kits"
            />
        </Row>
        <Stack gap={2} className="p-0.5" role="region" aria-label="Kit results">
            {panel.visiblePresets.map((preset) => (
                <KitPresetButton
                    key={preset.id}
                    preset={preset}
                    active={preset.name === panel.state.kit.name}
                    onSelect={() => panel.onLoadPreset(preset.id)}
                />
            ))}
        </Stack>
    </SectionCard>
);
