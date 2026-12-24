import { type CSSProperties, type ReactElement, useId } from 'react';

import { DawSearchInput } from '#/components/daw/DawSearchInput';
import { Row } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { cn } from '#/utils/Styles/cn';
import { FORCED_EDGE_CLASS_NAME } from '#/utils/Styles/forcedEdge';

import { getKitCategoryLabel } from './kitCategory';
import { getKitSearchId } from './kitsKey';
import { type ToasterPanelModel } from './useToasterPanel';

type PanelSectionProps = { panel: ToasterPanelModel };

type PresetSummary = ToasterPanelModel['visiblePresets'][number];

type KitRowsStyle = CSSProperties & { '--kit-rows': number };

// The field takes the focus its box only surrounds, so the forced-colour edge thickens on focus within.
const SEARCH_EDGE_CLASS_NAME = cn(
    FORCED_EDGE_CLASS_NAME,
    'forced-colors:focus-within:outline-2 forced-colors:focus-within:-outline-offset-2 forced-colors:focus-within:outline-[CanvasText]'
);

function KitPresetButton({
    preset,
    active,
    onSelect,
}: {
    preset: PresetSummary;
    active: boolean;
    onSelect: () => void;
}): ReactElement {
    const descriptionId = useId();
    const categoryId = useId();
    return (
        <Button
            variant="row"
            size="sm"
            type="button"
            aria-pressed={active}
            aria-label={`Load kit ${preset.name}`}
            aria-describedby={`${descriptionId} ${categoryId}`}
            className={cn(
                'flex-col items-stretch justify-center gap-0 rounded-micro py-0 font-normal',
                'focus-visible:outline-1 focus-visible:-outline-offset-1',
                // A kit's name reads as a label; only the chosen one takes the brighter choice colour.
                !active && 'text-text-secondary hover:bg-choice-fill-hover'
            )}
            onClick={onSelect}
        >
            <Row justify="between" align="baseline" gap={2}>
                <span className="truncate text-xs leading-[15px] font-[450]">{preset.name}</span>
                <span id={categoryId} className="shrink-0 text-[11px] leading-[15px] text-text-tertiary">
                    {getKitCategoryLabel(preset.tags[1] ?? 'kit')}
                </span>
            </Row>
            <span
                id={descriptionId}
                // Drawn up into the name's line box, so the pair reads as one kit and stands off the next.
                className="-mt-0.5 truncate text-[11px] leading-[14px] text-text-tertiary"
                title={preset.description}
            >
                {preset.description}
            </span>
        </Button>
    );
}

function KitColumn({ panel, presets }: PanelSectionProps & { presets: PresetSummary[] }): ReactElement {
    return (
        // Side by side the rows share the list's height; stacked, they keep the least one.
        <div className="grid auto-rows-[32px] grid-cols-1 gap-y-px @min-[440px]:grid-rows-[repeat(var(--kit-rows),minmax(32px,1fr))]">
            {presets.map((preset) => (
                <KitPresetButton
                    key={preset.id}
                    preset={preset}
                    active={preset.name === panel.state.kit.name}
                    onSelect={() => panel.onLoadPreset(preset.id)}
                />
            ))}
        </div>
    );
}

/** Read down the first column, then down the second; a narrow list stacks the two into one. */
function KitColumns({ panel }: PanelSectionProps): ReactElement {
    const presets = panel.visiblePresets;
    if (presets.length === 0) {
        // Where the first name would stand: a row's side padding, and its first line in a row of the least height.
        return (
            <p className="px-2 pt-[2.5px] text-[11px] leading-[15px] text-text-tertiary">No kits match your search.</p>
        );
    }
    // From every kit, not only those found, so a search leaves the rows their height.
    const rowsPerColumn = Math.ceil(panel.kitCount / 2);
    const rowsStyle: KitRowsStyle = { '--kit-rows': rowsPerColumn };
    const second = presets.slice(rowsPerColumn);
    return (
        <div
            className="grid grid-cols-1 gap-px @min-[440px]:h-full @min-[440px]:grid-cols-2 @min-[440px]:gap-x-2.5"
            style={rowsStyle}
        >
            <KitColumn panel={panel} presets={presets.slice(0, rowsPerColumn)} />
            {second.length === 0 ? null : <KitColumn panel={panel} presets={second} />}
        </div>
    );
}

export const KitShelf = ({ panel }: PanelSectionProps): ReactElement => {
    const found = panel.visiblePresets.length;
    return (
        <div className="flex h-full flex-col gap-2.5">
            <Row align="center" gap={2.5}>
                <DawSearchInput
                    id={getKitSearchId(panel.deviceId)}
                    type="text"
                    size="sm"
                    value={panel.presetQuery}
                    onChange={panel.setPresetQuery}
                    placeholder="Find a loaf"
                    aria-label="Search Toaster kits"
                    // The field is only a line high on its own, so clicks above and below the text would miss it.
                    inputClassName="h-full"
                    containerClassName={SEARCH_EDGE_CLASS_NAME}
                />
                <span className="grid shrink-0 justify-items-end text-[11px] text-text-tertiary tabular-nums">
                    {/* Holds the room of the longest count, so the field keeps its width while a search is typed. */}
                    <span aria-hidden="true" className="invisible col-start-1 row-start-1">
                        {panel.kitCount} kits
                    </span>
                    <span role="status" className="col-start-1 row-start-1">
                        {found === 1 ? '1 kit' : `${found} kits`}
                    </span>
                </span>
            </Row>
            <div
                className="@container min-h-0 flex-1 overflow-auto focus-visible:outline-1 focus-visible:-outline-offset-1 focus-visible:outline-ring focus-visible:outline-solid"
                role="region"
                aria-label="Kit results"
            >
                <KitColumns panel={panel} />
            </div>
        </div>
    );
};
