import { type ReactElement, useId } from 'react';

import { CHOICE_HOVER_CLASS_NAME, FOCUS_ROW_CLASS_NAME, PICK_ONE_ROW_CLASS_NAMES } from '#/components/daw/rowState';
import { cn } from '#/utils/Styles/cn';

import { buildLevainHallBlocks, type LevainHallBlockSpec } from '../helpers/levainHallBlocks';
import { articulationPartClassName } from '../helpers/levainPartColours';

import type { LevainBankSummary } from '../../models/LevainBankSummary';
import type { ArticulationEntry, ArticulationType } from '../../models/LevainPatch';

type LevainArticulationColumnProps = {
    /** The recordings of the chosen instrument; null while they are not known. */
    bank: LevainBankSummary | null;
    instrumentName: string;
    articulations: readonly ArticulationEntry[];
    current: ArticulationType;
    /** The saved name of the chosen articulation, said when the instrument does not offer it. */
    currentDisplay: string;
    dynamics: number;
    loading: boolean;
    onSelect: (articulation: ArticulationType) => void;
};

type ChoiceProps = { current: ArticulationType; onSelect: (articulation: ArticulationType) => void };

const COLUMNS_CLASS_NAME = 'grid grid-cols-[minmax(0,1fr)_48px_48px_78px] items-center text-right';
const BUTTON_CLASS_NAME = cn(
    'cursor-pointer font-medium outline-none focus-visible:outline-solid',
    FOCUS_ROW_CLASS_NAME
);

function choiceClassName(chosen: boolean): string {
    return chosen ? PICK_ONE_ROW_CLASS_NAMES.selected : cn(PICK_ONE_ROW_CLASS_NAMES.idle, CHOICE_HOVER_CLASS_NAME);
}

function counted(count: number, noun: string): string {
    return `${count} ${noun}${count === 1 ? '' : 's'}`;
}

/** One articulation the bank records: its family mark, its name, and how much of it is recorded. */
function RecordedRow({ block, current, onSelect }: ChoiceProps & { block: LevainHallBlockSpec }): ReactElement {
    const countsId = useId();
    const chosen = block.type === current;
    return (
        <>
            <button
                type="button"
                aria-pressed={chosen}
                aria-describedby={countsId}
                className={cn(
                    COLUMNS_CLASS_NAME,
                    BUTTON_CLASS_NAME,
                    'relative -ml-(--row-bleed) h-[30px] w-[calc(100%+var(--row-bleed))] rounded-[3px] pr-2.5 pl-(--row-bleed) text-[12.5px]',
                    articulationPartClassName(block.type),
                    choiceClassName(chosen)
                )}
                onClick={() => onSelect(block.type)}
            >
                <span
                    aria-hidden="true"
                    className="absolute top-2 left-0 h-3.5 w-[3px] rounded-[1px] bg-[var(--part-color,var(--color-device-levain))] forced-colors:bg-[CanvasText]"
                />
                <span className="truncate text-left">{block.name}</span>
                <span aria-hidden="true">{block.layerCount}</span>
                <span aria-hidden="true">{block.takeCount}</span>
                <span aria-hidden="true">{block.recordingCount}</span>
            </button>
            <span id={countsId} hidden>
                {`${counted(block.layerCount, 'layer')}, ${counted(block.takeCount, 'take')}, ${counted(block.recordingCount, 'recording')}`}
            </span>
        </>
    );
}

/** The articulations without a count, which stay choosable, in two columns. */
function PlainChoices({
    caption,
    articulations,
    current,
    onSelect,
}: ChoiceProps & { caption: string | null; articulations: readonly ArticulationEntry[] }): ReactElement {
    const captionId = useId();
    return (
        <div role="group" aria-labelledby={caption === null ? undefined : captionId}>
            {caption === null ? null : (
                <span id={captionId} className="mt-3.5 mb-1.5 block text-caption text-text-tertiary">
                    {caption}
                </span>
            )}
            <div className="grid grid-cols-2">
                {articulations.map((articulation) => (
                    <button
                        key={articulation.type}
                        type="button"
                        aria-pressed={articulation.type === current}
                        className={cn(
                            BUTTON_CLASS_NAME,
                            '-ml-1 h-[22px] min-w-0 truncate rounded-[3px] px-1 text-left text-xs leading-[22px]',
                            choiceClassName(articulation.type === current)
                        )}
                        onClick={() => onSelect(articulation.type)}
                    >
                        {articulation.name}
                    </button>
                ))}
            </div>
        </div>
    );
}

/** The bank's blocks and the offered articulations it has none of. */
function splitByRecording({ bank, articulations, current, dynamics }: LevainArticulationColumnProps) {
    let blocks: LevainHallBlockSpec[] = [];
    if (bank !== null && bank.recordings.length > 0) {
        const input = { bank, articulations, currentArticulation: current, dynamics };
        blocks = buildLevainHallBlocks(input).blocks;
    }
    const withheld = new Set(articulations.filter((entry) => !entry.enabled).map((entry) => entry.type));
    const recorded = blocks.filter((block) => !withheld.has(block.type));
    const listed = new Set(recorded.map((block) => block.type));
    const offered = articulations.filter((entry) => entry.enabled);

    return { offered, recorded, unrecorded: offered.filter((entry) => !listed.has(entry.type)) };
}

/**
 * Every articulation the instrument offers: a counted row for each one the loaded bank records, and the rest by
 * name.
 */
export function LevainArticulationColumn(props: LevainArticulationColumnProps): ReactElement {
    const { instrumentName, current, currentDisplay, loading, onSelect } = props;
    const headingId = useId();
    const { offered, recorded, unrecorded } = splitByRecording(props);
    // A saved patch can name an articulation this instrument doesn't offer, and then no choice is on.
    const currentIsOffered = offered.some((entry) => entry.type === current);

    return (
        <section
            aria-labelledby={headingId}
            className="flex flex-col [--row-bleed:min(10px,var(--device-window-inset,10px))]"
        >
            <div className={cn(COLUMNS_CLASS_NAME, 'mb-2 h-[18px] pr-2.5 text-caption text-text-tertiary')}>
                <h3 id={headingId} className="text-left text-[13px] font-medium text-text-primary">
                    Articulation
                </h3>
                {recorded.length === 0 ? null : (
                    <>
                        <span aria-hidden="true">Layers</span>
                        <span aria-hidden="true">Takes</span>
                        <span aria-hidden="true">Recordings</span>
                    </>
                )}
            </div>
            {offered.length === 0 ? (
                <p className="text-compact text-muted-foreground" role="status">
                    {loading ? 'Loading articulations…' : 'No articulations available.'}
                </p>
            ) : (
                <>
                    {currentIsOffered ? null : (
                        <p className="text-compact text-muted-foreground">
                            {currentDisplay
                                ? `${currentDisplay} (unavailable)`
                                : 'The selected articulation is unavailable.'}
                        </p>
                    )}
                    {recorded.map((block) => (
                        <RecordedRow key={block.type} block={block} current={current} onSelect={onSelect} />
                    ))}
                    {unrecorded.length === 0 ? null : (
                        <PlainChoices
                            caption={recorded.length === 0 ? null : `Not recorded for ${instrumentName}`}
                            articulations={unrecorded}
                            current={current}
                            onSelect={onSelect}
                        />
                    )}
                </>
            )}
        </section>
    );
}
