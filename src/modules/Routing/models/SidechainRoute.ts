/**
 * Routing's local `SidechainRoute` model.
 *
 * Owned by the Routing module — does not cross module boundaries.
 * Other modules that need to talk about sidechains define their own local
 * shape and translate at the boundary.
 */

export type SidechainTapPoint = 'pre-fader' | 'post-fader';

export const DEFAULT_SIDECHAIN_TAP: SidechainTapPoint = 'pre-fader';
export const LEGACY_SIDECHAIN_TAP: SidechainTapPoint = 'post-fader';

export function isSidechainTapPoint(value: unknown): value is SidechainTapPoint {
    return value === 'pre-fader' || value === 'post-fader';
}

export type SidechainRoute = {
    id: string;
    sourceTrackId: string;
    targetTrackId: string;
    targetDeviceId: string;
    targetParameterId: string;
    gain: number;
    tap: SidechainTapPoint;
};

export function sidechainRoutesMatch(left: SidechainRoute, right: SidechainRoute): boolean {
    return (
        left.id === right.id &&
        left.sourceTrackId === right.sourceTrackId &&
        left.targetTrackId === right.targetTrackId &&
        left.targetDeviceId === right.targetDeviceId &&
        left.targetParameterId === right.targetParameterId &&
        left.gain === right.gain &&
        left.tap === right.tap
    );
}

export function createSidechainRoute(
    sourceTrackId: string,
    targetTrackId: string,
    targetDeviceId: string,
    targetParameterId = 'threshold',
    gain = 1,
    tap: SidechainTapPoint = DEFAULT_SIDECHAIN_TAP
): SidechainRoute {
    return {
        id: `sidechain-${crypto.randomUUID()}`,
        sourceTrackId,
        targetTrackId,
        targetDeviceId,
        targetParameterId,
        gain,
        tap,
    };
}
