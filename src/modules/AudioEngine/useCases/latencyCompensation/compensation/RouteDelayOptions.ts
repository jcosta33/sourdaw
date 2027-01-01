import { type LatencyCompensationInput } from './LatencyCompensationInput';

export type RouteDelayOptions = {
    input?: LatencyCompensationInput;
    engineHostedStripIds?: ReadonlySet<string>;
    bypass?: boolean;
};
