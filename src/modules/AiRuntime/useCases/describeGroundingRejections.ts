import { withoutTrailingPeriod } from './withoutTrailingPeriod';

/** `<name>: <reason>` per grounding rejection, semicolon-joined without a doubled period. */
export function describeGroundingRejections(rejections: readonly { name: string; reason: string }[]): string {
    return rejections.map(({ name, reason }) => `${name}: ${withoutTrailingPeriod(reason)}`).join('; ');
}
