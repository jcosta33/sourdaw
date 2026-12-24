import { type ReactElement } from 'react';

import { DawCompactInput } from '#/components/daw/DawCompactInput';
import { Row, Stack } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { cn } from '#/utils/Styles/cn';

import { getKitCategoryLabel } from './kitCategory';
import { closeKitsOnEscape } from './kitsKey';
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
            variant="row"
            size="sm"
            type="button"
            aria-pressed={active}
            aria-label={`Load kit ${preset.name}`}
            className={cn(
                'flex-col items-start gap-0.5 wrap-anywhere focus-visible:outline-1 focus-visible:-outline-offset-1',
                // A kit's name reads as a label; only the chosen one takes the brighter choice colour.
                !active && 'text-text-secondary'
            )}
            onClick={onSelect}
        >
            <Row justify="between" align="baseline" wrap gap={2} className="w-full">
                <span className="text-xs font-[450]">{preset.name}</span>
                <span className="text-[11px] text-text-tertiary">{getKitCategoryLabel(preset.tags[1] ?? 'kit')}</span>
            </Row>
            <span className="text-[11px] leading-4 text-text-tertiary">{preset.description}</span>
        </Button>
    );
}

export const KitShelf = ({ panel }: PanelSectionProps): ReactElement => (
    <div
        className="daw-recess flex h-full flex-col gap-2 rounded-sm p-2.5"
        onKeyDown={(event) => closeKitsOnEscape(event, panel)}
    >
        <DawCompactInput
            variant="flat"
            size="sm"
            value={panel.presetQuery}
            onChange={(event) => panel.setPresetQuery(event.target.value)}
            placeholder="Find a loaf"
            aria-label="Search Toaster kits"
        />
        <Stack
            gap={1}
            className="min-h-0 flex-1 overflow-auto py-0.5 focus-visible:outline-1 focus-visible:-outline-offset-1 focus-visible:outline-ring focus-visible:outline-solid"
            role="region"
            aria-label="Kit results"
        >
            {panel.visiblePresets.map((preset) => (
                <KitPresetButton
                    key={preset.id}
                    preset={preset}
                    active={preset.name === panel.state.kit.name}
                    onSelect={() => panel.onLoadPreset(preset.id)}
                />
            ))}
        </Stack>
    </div>
);
