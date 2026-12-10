import { type PromptNumber } from './classifyPromptDecibelFigures';
import { type ActionClause } from './promptScope';

/** The figures the action's own clause states as velocities: bare or in percent, never in another unit. */
export function readStatedVelocityFigures(clause: ActionClause): PromptNumber[] {
    return clause.quantities
        .filter((quantity) => quantity.unit === 'none' || quantity.unit === 'percent')
        .map(({ figure }) => ({
            index: figure.start,
            end: figure.end,
            raw: clause.text.slice(figure.start, figure.end),
        }));
}
