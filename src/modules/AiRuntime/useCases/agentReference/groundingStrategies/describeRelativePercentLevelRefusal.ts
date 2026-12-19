import { type PromptNumber } from './levelFigureWords';

/**
 * Why a call that grounds a linear level from a relative percent is refused.
 *
 * "lower Vocals by 5%" has two readings: 5% of the current level, or 5 points off it. A linear
 * level argument is where the control lands, so either reading puts a different value there
 * and the request does not choose. The call is refused rather than computed.
 */
export function describeRelativePercentLevelRefusal(argument: string, figure: PromptNumber): string {
    return `Provider value ${argument} cannot read "${figure.raw}" as a level, because the request states it as a change and a percent change names no single level: ask for a target such as "to 60%" or a change in decibels such as "down 1 dB"`;
}
