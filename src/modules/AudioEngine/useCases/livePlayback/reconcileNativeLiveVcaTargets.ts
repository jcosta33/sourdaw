import { type AudioGraphParameterTarget } from '../../models/AudioGraphBackend';

import { liveAutomationTargetKey as targetKey } from './liveAutomationTargetKey';
import { type LiveAutomationWriterPass, type LiveAutomationWriterTarget } from './nativeLiveAutomationWriterState';
import { planNativeLiveSendTargetRefresh } from './planNativeLiveSendTargetRefresh';
import { refreshNativeLiveAutomationTargets } from './refreshNativeLiveAutomationTargets';
import { restoreNativeLiveFaderBases } from './restoreNativeLiveFaderBases';

type Projection = NonNullable<LiveAutomationWriterPass['inputs']['pending']>;

export function reconcileNativeLiveVcaTargets(input: {
    pass: LiveAutomationWriterPass;
    projection: Projection;
    changed: Map<string, AudioGraphParameterTarget>;
    vcaFaders: ReadonlySet<string>;
    positionSeconds: number;
}): Readonly<{
    targets: LiveAutomationWriterTarget[];
    loopTargets: LiveAutomationWriterTarget[] | null;
    holds: readonly AudioGraphParameterTarget[];
    manualSends: readonly AudioGraphParameterTarget[];
}> {
    const { pass, projection, changed, vcaFaders, positionSeconds } = input;
    const activeVcas = projection.vcas;
    for (const vcaId of vcaFaders) {
        if (activeVcas?.has(vcaId)) {
            const target = { kind: 'vca-fader', vcaId } as const;
            changed.set(targetKey(target), target);
        }
    }
    // `remove-vca-track` runs in `controls` before `admissions` and already clears
    // that VCA's automation queue in Rust; emitting a Hold for it causes `UnknownVca`.
    for (const [key, target] of changed) {
        if (target.kind === 'vca-fader' && !activeVcas?.has(target.vcaId)) {
            changed.delete(key);
        }
    }
    const { fresh, manualSends } = planNativeLiveSendTargetRefresh({ pass, projection, changed, positionSeconds });
    restoreNativeLiveFaderBases({ changed, fresh, projection, positionSeconds });
    const holds = Array.from(changed.entries())
        .filter(
            ([key, target]) => !manualSends.has(key) && !(target.kind === 'vca-fader' && vcaFaders.has(target.vcaId))
        )
        .map(([, target]) => target);

    function filterSlots(slots: LiveAutomationWriterTarget[]): LiveAutomationWriterTarget[] {
        return slots
            .filter((slot) => slot.target.kind !== 'vca-fader' || (activeVcas?.has(slot.target.vcaId) ?? false))
            .map((slot) =>
                slot.target.kind === 'vca-fader' && vcaFaders.has(slot.target.vcaId) ? { ...slot, queued: [] } : slot
            );
    }

    let loopTargets: LiveAutomationWriterTarget[] | null = null;
    if (projection.loop) {
        loopTargets = filterSlots(refreshNativeLiveAutomationTargets(pass.loopTargets ?? [], projection.loop, changed));
    }
    return {
        targets: filterSlots(refreshNativeLiveAutomationTargets(pass.targets, fresh, changed)),
        loopTargets,
        holds,
        manualSends: [...manualSends.values()],
    };
}
