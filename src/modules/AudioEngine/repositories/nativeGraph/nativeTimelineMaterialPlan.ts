/** Control-thread planning from authenticated source metadata and accepted coverage. */

import { type AudioGraphCommand } from '../../models/AudioGraphBackend';

import { type NativeTimelineMaterialDescriptor } from './nativeGraphTransport';

type ParentMaterial = Readonly<{ descriptor: NativeTimelineMaterialDescriptor }>;
type SourceSpan = Readonly<{ start: number; end: number }>;
type ScheduleClip = Extract<AudioGraphCommand, { kind: 'schedule-clip' }>;

export type NativeTimelinePlacement<Parent extends ParentMaterial> = Readonly<{
    parent: Parent;
    playback: ScheduleClip['playback'];
    index: number;
}>;

export type NativeTimelineMaterial<Parent extends ParentMaterial> = Readonly<{
    parent: Parent;
    descriptor: NativeTimelineMaterialDescriptor;
    span: SourceSpan;
}>;

type Placement<Parent extends ParentMaterial> = Readonly<{ parent: Parent; span: SourceSpan; index: number }>;
type MaterialGroup<Parent extends ParentMaterial> = [
    NativeTimelineMaterial<Parent>,
    ...NativeTimelineMaterial<Parent>[],
];
type PlacementBinding = Readonly<{ materialVersion: string; sourceOffsetSeconds?: number }>;
type MaterialKey = (descriptor: NativeTimelineMaterialDescriptor) => string;

type PendingPlan<Parent extends ParentMaterial> = Readonly<{
    sources: Map<string, NativeTimelineMaterial<Parent>>;
    placements: Map<number, PlacementBinding>;
    keyOf: MaterialKey;
    current: ReadonlyMap<Parent, boolean>;
}>;

export type NativeTimelineMaterialPlan<Parent extends ParentMaterial> = Readonly<{
    sources: ReadonlyMap<string, NativeTimelineMaterial<Parent>>;
    placements: ReadonlyMap<number, PlacementBinding>;
}>;

type PlanInput<Parent extends ParentMaterial> = Readonly<{
    groups: ReadonlyMap<string, readonly [NativeTimelinePlacement<Parent>, ...NativeTimelinePlacement<Parent>[]]>;
    current: ReadonlyMap<Parent, boolean>;
    accepted?: ReadonlyMap<string, NativeTimelineMaterial<Parent>>;
    primed?: ReadonlyMap<string, NativeTimelineMaterial<Parent>>;
    wholeSourceOnly: boolean;
    fitFreshTopology: boolean;
    keyOf: MaterialKey;
}>;

// Fenced native prepare limits in timeline_sample_lifecycle.rs.
const MAX_MATERIALS = 8_192;
const MAX_MATERIAL_FRAMES = 48_000 * 600;
// The native mapper rounds both the source/device ratio and the composed rate
// to f32. Four f32 units of roundoff cover both roundings and the f64 math.
const RATE_ROUNDING_HEADROOM = 1 + 2 ** -22;

function wholeSource(parent: ParentMaterial): SourceSpan {
    return { start: 0, end: parent.descriptor.frames };
}

function sourceSpan(parent: ParentMaterial, playback: ScheduleClip['playback']): SourceSpan {
    const rate = Math.fround(parent.descriptor.sampleRate);
    const start = Math.round(playback.sourceOffsetSeconds * rate);
    if (
        !(playback.sourceOffsetSeconds >= 0) ||
        !Number.isSafeInteger(start) ||
        start >= parent.descriptor.frames ||
        !(playback.durationSeconds > 0) ||
        !(playback.playbackRate > 0)
    ) {
        // Keep the original native validation and past-EOF silence.
        return wholeSource(parent);
    }

    // An active device frame is below round(duration * deviceRate), so its
    // time is strictly below duration. Bound the parent read on the source
    // grid independent of the projector or actual device rate. Seam fragments
    // keep the parent offset and duration. Include the right interpolation
    // neighbour, then stop at real EOF so the renderer keeps its EOF hold.
    const travel = playback.durationSeconds * playback.playbackRate * rate;
    if (!Number.isFinite(travel)) {
        return wholeSource(parent);
    }
    return {
        start,
        end: Math.min(parent.descriptor.frames, Math.ceil(start + travel * RATE_ROUNDING_HEADROOM) + 1),
    };
}

function materialForSpan<Parent extends ParentMaterial>(
    parent: Parent,
    span: SourceSpan
): NativeTimelineMaterial<Parent> {
    const descriptor = parent.descriptor;
    if (span.start === 0 && span.end === descriptor.frames) {
        return { parent, descriptor, span };
    }
    return {
        parent,
        span,
        descriptor: {
            ...descriptor,
            version: `${descriptor.version}:frames:${String(span.start)}:${String(span.end)}`,
            frames: span.end - span.start,
        },
    };
}

function indexMaterials<Parent extends ParentMaterial>(
    materials: Iterable<NativeTimelineMaterial<Parent>>
): ReadonlyMap<string, MaterialGroup<Parent>> {
    const bySource = new Map<string, MaterialGroup<Parent>>();
    for (const material of materials) {
        const id = material.descriptor.sourceId;
        const rows = bySource.get(id);
        if (rows) {
            rows.push(material);
        } else {
            bySource.set(id, [material]);
        }
    }
    return bySource;
}

function coveringMaterial<Parent extends ParentMaterial>(
    materials: readonly NativeTimelineMaterial<Parent>[],
    parent: Parent,
    span: SourceSpan
): NativeTimelineMaterial<Parent> | undefined {
    let best: NativeTimelineMaterial<Parent> | undefined;
    for (const material of materials) {
        if (
            material.parent.descriptor.version === parent.descriptor.version &&
            material.span.start <= span.start &&
            material.span.end >= span.end &&
            (!best || material.descriptor.frames < best.descriptor.frames)
        ) {
            best = material;
        }
    }
    return best;
}

function placeMaterial<Parent extends ParentMaterial>(
    material: NativeTimelineMaterial<Parent>,
    placement: Placement<Parent>,
    plan: PendingPlan<Parent>
): void {
    const { version: materialVersion, sampleRate } = material.descriptor;
    if (material.span.start === 0) {
        plan.placements.set(placement.index, { materialVersion });
        return;
    }
    const sourceOffsetSeconds = (placement.span.start - material.span.start) / Math.fround(sampleRate);
    plan.placements.set(placement.index, { materialVersion, sourceOffsetSeconds });
}

function mergeUncovered<Parent extends ParentMaterial>(
    uncovered: Placement<Parent>[],
    plan: PendingPlan<Parent>
): void {
    // Repeated and split placements share one immutable allocation. Gaps
    // between trims are never uploaded.
    uncovered.sort((a, b) => a.span.start - b.span.start || b.span.end - a.span.end);
    let first = 0;
    let head = uncovered[first];
    while (head) {
        const { parent, span } = head;
        let end = span.end;
        let next = first + 1;
        const members = [head];
        let candidate = uncovered[next];
        while (candidate) {
            const joinedEnd = Math.max(end, candidate.span.end);
            if (candidate.span.start >= end || joinedEnd - span.start > MAX_MATERIAL_FRAMES) {
                break;
            }
            end = joinedEnd;
            members.push(candidate);
            next++;
            candidate = uncovered[next];
        }
        const row = materialForSpan(parent, { start: span.start, end });
        plan.sources.set(plan.keyOf(row.descriptor), row);
        for (const placement of members) {
            placeMaterial(row, placement, plan);
        }
        first = next;
        head = uncovered[first];
    }
}

function planSourceMaterials<Parent extends ParentMaterial>(
    group: readonly Placement<Parent>[],
    accepted: readonly NativeTimelineMaterial<Parent>[],
    primed: readonly NativeTimelineMaterial<Parent>[],
    plan: PendingPlan<Parent>
): void {
    const uncovered: Placement<Parent>[] = [];
    for (const placement of group) {
        const { parent, span } = placement;
        const resident = coveringMaterial(accepted, parent, span) ?? coveringMaterial(primed, parent, span);
        if (resident) {
            plan.sources.set(plan.keyOf(resident.descriptor), resident);
            placeMaterial(resident, placement, plan);
            continue;
        }
        if (plan.current.get(parent) !== true) {
            throw new Error(
                `Native clip source "${parent.descriptor.sourceId}" publication changed outside its accepted material`
            );
        }
        uncovered.push(placement);
    }
    mergeUncovered(uncovered, plan);
}

function wholeSourceCandidates<Parent extends ParentMaterial>(
    materials: ReadonlyMap<string, NativeTimelineMaterial<Parent>>
): MaterialGroup<Parent>[] {
    const eligible: MaterialGroup<Parent>[] = [];
    for (const rows of indexMaterials(materials.values()).values()) {
        const frames = rows[0].parent.descriptor.frames;
        if (rows.length > 1 && Number.isSafeInteger(frames) && frames > 0 && frames <= MAX_MATERIAL_FRAMES) {
            eligible.push(rows);
        }
    }
    // Collapse the fewest parent sources. For equal savings, widen the
    // smaller whole PCM allocation first.
    return eligible.sort((a, b) => {
        const parentA = a[0].parent.descriptor;
        const parentB = b[0].parent.descriptor;
        return b.length - a.length || parentA.frames * parentA.channels - parentB.frames * parentB.channels;
    });
}

function fitMaterialCount<Parent extends ParentMaterial>(
    groups: ReadonlyMap<string, readonly Placement<Parent>[]>,
    plan: PendingPlan<Parent>
): void {
    const { sources, keyOf } = plan;
    const eligible = wholeSourceCandidates(sources);
    let excess = sources.size - MAX_MATERIALS;
    let count = 0;
    while (excess > 0) {
        const rows = eligible[count];
        if (!rows) {
            return;
        }
        excess -= rows.length - 1;
        count++;
    }
    for (const rows of eligible.slice(0, count)) {
        const { parent } = rows[0];
        const whole = materialForSpan(parent, wholeSource(parent));
        for (const row of rows) {
            sources.delete(keyOf(row.descriptor));
        }
        sources.set(keyOf(whole.descriptor), whole);
        for (const placement of groups.get(whole.descriptor.sourceId) ?? []) {
            placeMaterial(whole, placement, plan);
        }
    }
}

export function planNativeTimelineMaterial<Parent extends ParentMaterial>(
    input: PlanInput<Parent>
): NativeTimelineMaterialPlan<Parent> {
    const { groups, current, accepted, primed, wholeSourceOnly, fitFreshTopology, keyOf } = input;
    const plan: PendingPlan<Parent> = { sources: new Map(accepted), placements: new Map(), keyOf, current };
    const known = indexMaterials(accepted?.values() ?? []);
    const primedBySource = indexMaterials(primed?.values() ?? []);
    const plannedGroups = new Map<string, Placement<Parent>[]>();
    for (const [sourceId, group] of groups) {
        const placements = group.map(({ parent, playback, index }) => ({
            parent,
            index,
            span: wholeSourceOnly ? wholeSource(parent) : sourceSpan(parent, playback),
        }));
        plannedGroups.set(sourceId, placements);
        const prior = known.get(sourceId) ?? [];
        // A retired publication can replay its own pinned history only.
        const primedRows = current.get(group[0].parent) ? (primedBySource.get(sourceId) ?? []) : [];
        planSourceMaterials(placements, prior, primedRows, plan);
    }

    if (fitFreshTopology && plan.sources.size > MAX_MATERIALS) {
        fitMaterialCount(plannedGroups, plan);
    }
    return { sources: plan.sources, placements: plan.placements };
}
