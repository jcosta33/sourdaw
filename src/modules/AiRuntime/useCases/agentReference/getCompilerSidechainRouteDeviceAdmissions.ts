import { type ToolCallResult } from '../../transformers/toolCallParser';
import { type CompilerResolvedTargetOverride } from '../validateArbitraryCommandListEvidence';

type SidechainRouteDeviceAdmission = {
    sourceTrackId: string;
    targetDeviceId: string;
    targetTrackId: string;
};

export function getCompilerSidechainRouteDeviceAdmissions(
    calls: readonly ToolCallResult[],
    targetOverridesByCallIndex: ReadonlyMap<number, readonly CompilerResolvedTargetOverride[]> | undefined
): SidechainRouteDeviceAdmission[] {
    if (targetOverridesByCallIndex === undefined) {
        return [];
    }
    return calls.flatMap((call, index) => {
        if (call.name !== 'addSidechainRoute') {
            return [];
        }
        const { sourceTrackId, targetDeviceId, targetTrackId } = call.arguments;
        if (
            typeof sourceTrackId !== 'string' ||
            typeof targetDeviceId !== 'string' ||
            typeof targetTrackId !== 'string'
        ) {
            return [];
        }
        const targetOverrides = targetOverridesByCallIndex.get(index) ?? [];
        const matchesStableOverride = (argument: string, capability: string, stableId: string): boolean => {
            const override = targetOverrides.find((candidate) => candidate.argument === argument);
            return (
                override !== undefined &&
                'stableIds' in override &&
                override.capability === capability &&
                override.cardinality === 'one' &&
                override.stableIds.length === 1 &&
                override.stableIds[0] === stableId
            );
        };
        if (
            !matchesStableOverride('sourceTrackId', 'routable-source', sourceTrackId) ||
            !matchesStableOverride('targetTrackId', 'routable-source', targetTrackId) ||
            !matchesStableOverride('targetDeviceId', 'sidechain-capable-device', targetDeviceId)
        ) {
            return [];
        }
        return [{ sourceTrackId, targetDeviceId, targetTrackId }];
    });
}
