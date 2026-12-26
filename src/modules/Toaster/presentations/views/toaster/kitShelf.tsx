import { type ReactElement, useId, useRef } from 'react';

import { DawSearchInput } from '#/components/daw/DawSearchInput';
import { padColorStyle } from '#/components/daw/padColorStyle';
import { Row } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { cn } from '#/utils/Styles/cn';
import { FORCED_EDGE_CLASS_NAME } from '#/utils/Styles/forcedEdge';

import { getKitCategoryLabel } from './kitCategory';
import { KitDrawing } from './kitDrawing';
import { getKitCategory, groupKitsByFamily, type KitFamilyGroup } from './kitFamily';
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
            // Beside the label it is also what a screen reader says as the description.
            title={`${getKitCategoryLabel(getKitCategory(preset))}: ${preset.description}`}
            className={cn(
                'h-9 rounded-[3px] px-[7px] py-0 text-xs leading-4 font-normal',
                'focus-visible:outline-1 focus-visible:-outline-offset-1',
                // A kit's name reads as a label; only the chosen one takes the brighter choice colour.
                !active && 'text-text-secondary hover:bg-choice-fill-hover hover:text-text-secondary'
            )}
            onClick={onSelect}
        >
            <span className="truncate">{preset.name}</span>
        </Button>
    );
}

/** One family of kits. While a search finds none of them it keeps its place, dimmed. */
function KitTray({
    panel,
    group,
    message,
}: PanelSectionProps & { group: KitFamilyGroup<PresetSummary>; message: string }): ReactElement {
    const headingId = useId();
    const isEmpty = group.kits.length === 0;
    return (
        <div
            role="group"
            aria-labelledby={headingId}
            className={cn(
                'flex min-w-0 gap-3 rounded-sm bg-(--color-recess-floor) px-[5px] pt-[9px] pb-[5px] shadow-(--shadow-screen) @min-[434px]:flex-col @min-[434px]:gap-[18px]',
                FORCED_EDGE_CLASS_NAME
            )}
        >
            <div className="toaster-kit-tint shrink-0 pl-[7px] text-(--kit-tint)" style={padColorStyle(group.color)}>
                <h3
                    id={headingId}
                    className={cn('mb-3 text-xs leading-4 font-normal', isEmpty && 'text-text-tertiary')}
                >
                    {group.name}
                </h3>
                <KitDrawing family={group.id} className={cn('block h-auto max-w-full', isEmpty && 'opacity-40')} />
            </div>
            <div className="flex min-w-0 flex-1 flex-col gap-1">
                {message === '' ? null : (
                    <p className="px-[7px] pt-2.5 text-[11px] leading-4 text-text-tertiary">{message}</p>
                )}
                {group.kits.map((preset) => (
                    <KitPresetButton
                        key={preset.id}
                        preset={preset}
                        active={preset.name === panel.state.kit.name}
                        onSelect={() => panel.onLoadPreset(preset.id)}
                    />
                ))}
            </div>
        </div>
    );
}

/** Five trays side by side, three where the names would no longer fit, or one below the other. */
function KitTrays({ panel }: PanelSectionProps): ReactElement {
    const presets = panel.visiblePresets;
    // The first name's place in the first tray stands for all five.
    const firstTrayMessage = presets.length === 0 ? 'No kits match your search.' : '';
    return (
        <div className="grid min-h-full grid-cols-1 gap-[7px] @min-[434px]:grid-cols-3 @min-[728px]:grid-cols-5">
            {groupKitsByFamily(presets).map((group, index) => (
                <KitTray key={group.id} panel={panel} group={group} message={index === 0 ? firstTrayMessage : ''} />
            ))}
        </div>
    );
}

export const KitShelf = ({ panel }: PanelSectionProps): ReactElement => {
    const found = panel.visiblePresets.length;
    const searchRef = useRef<HTMLInputElement>(null);
    return (
        <div className="flex h-full flex-col gap-2.5">
            <Row align="center" gap={2.5}>
                <DawSearchInput
                    ref={searchRef}
                    // Its clear key leaves with the text, and the next Escape still has to reach this panel.
                    onClear={() => searchRef.current?.focus()}
                    autoFocus={panel.kitsOpenedBy === 'keyboard'}
                    type="text"
                    size="sm"
                    value={panel.presetQuery}
                    onChange={panel.setPresetQuery}
                    placeholder="Find a loaf"
                    aria-label="Search Toaster kits"
                    // The field is only a line high on its own, so clicks above and below the text would miss it.
                    inputClassName="h-full"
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
                // One pixel wider all round, so scrolling does not clip the quiet line round the trays.
                className="@container -m-px min-h-0 flex-1 overflow-auto p-px focus-visible:outline-1 focus-visible:-outline-offset-1 focus-visible:outline-ring focus-visible:outline-solid"
                role="region"
                aria-label="Kit results"
            >
                <KitTrays panel={panel} />
            </div>
        </div>
    );
};
