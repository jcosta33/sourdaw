/**
 * ArticulationList — visual grid of articulation cards.
 *
 * Supports the detailed grid, sidebar, and persistent selector.
 */
import { type ReactElement } from 'react';

import { DawCompactSelect } from '#/components/daw/DawCompactSelect';
import { DawPluginChip } from '#/components/daw/DawPluginChip';
import { Grid, Stack } from '#/components/layout';

import { type ArticulationEntry, type ArticulationType } from '../../models/LevainPatch';

type ArticulationListProps = {
    articulations: ArticulationEntry[];
    current: ArticulationType;
    grid?: boolean;
    onSelect: (type: ArticulationType) => void;
};

const midiNoteToName = (note: number): string => {
    const names = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
    const octave = Math.floor(note / 12) - 1;
    return `${names[note % 12]}${octave}`;
};

const enabledArticulations = (articulations: ArticulationEntry[]) => articulations.filter((art) => art.enabled);

export const ArticulationSelector = ({
    articulations,
    current,
    onSelect,
    fallback,
}: Omit<ArticulationListProps, 'grid'> & { fallback: string }): ReactElement => {
    const enabled = enabledArticulations(articulations);
    const selected = enabled.find((art) => art.type === current);
    return (
        <DawCompactSelect
            aria-label="Selected patch articulation"
            disabled={enabled.length === 0}
            className="min-w-0 w-full"
            value={selected ? current : ''}
            onChange={(event) => {
                const choice = enabled.find((art) => art.type === event.currentTarget.value);
                if (choice) {
                    onSelect(choice.type);
                }
            }}
        >
            {selected ? null : (
                <option value="" disabled>
                    {fallback ? `${fallback} (unavailable)` : 'Unavailable'}
                </option>
            )}
            {enabled.map((art) => (
                <option key={art.type} value={art.type}>
                    {art.name}
                    {art.keyswitch === null ? '' : ` ${midiNoteToName(art.keyswitch)}`}
                </option>
            ))}
        </DawCompactSelect>
    );
};

export const ArticulationList = ({ articulations, current, grid, onSelect }: ArticulationListProps): ReactElement => {
    const enabled = enabledArticulations(articulations);

    if (grid) {
        return (
            <Grid cols={3} gap={1.5} className="p-2">
                {enabled.map((art) => {
                    const isActive = art.type === current;
                    return (
                        <DawPluginChip
                            key={art.type}
                            choice
                            active={isActive}
                            aria-pressed={isActive}
                            tone="amber"
                            caps={false}
                            shape="soft"
                            className="flex flex-col gap-0.5 px-2 py-2"
                            onClick={() => onSelect(art.type)}
                        >
                            <span className="text-dense font-medium leading-tight">{art.name}</span>
                            {art.keyswitch !== null ? (
                                <span className="text-nano text-muted-foreground/50 tabular-nums">
                                    {midiNoteToName(art.keyswitch)}
                                </span>
                            ) : null}
                        </DawPluginChip>
                    );
                })}
            </Grid>
        );
    }

    // Compact sidebar list
    return (
        <Stack className="p-1">
            <span className="text-micro text-muted-foreground/50 uppercase tracking-wider px-2 py-1">
                Articulations
            </span>
            {enabled.map((art) => {
                const isActive = art.type === current;
                return (
                    <DawPluginChip
                        key={art.type}
                        choice
                        active={isActive}
                        aria-pressed={isActive}
                        tone="amber"
                        caps={false}
                        className="flex w-full items-center justify-between px-2 py-1 text-dense"
                        onClick={() => onSelect(art.type)}
                    >
                        <span>{art.name}</span>
                        {art.keyswitch !== null ? (
                            <span className="text-micro text-muted-foreground/40 tabular-nums">
                                {midiNoteToName(art.keyswitch)}
                            </span>
                        ) : null}
                    </DawPluginChip>
                );
            })}
        </Stack>
    );
};
