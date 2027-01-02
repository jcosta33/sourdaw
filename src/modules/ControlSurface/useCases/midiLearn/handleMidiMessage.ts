import { midiLearnStore } from '../../stores/midiLearnStore';

import { getMidiLearnDependencies } from './getMidiLearnDependencies';
import { resolveFermenterTarget } from './resolveFermenterTarget';
import { scaleMidiValue } from './scaleMidiValue';

/**
 * Apply one incoming controller value to every mapping learned for it.
 *
 * `normalized` is the caller's already-resolved 0..1 position. It is optional
 * and defaults to `value / 127`; the Web MIDI input path supplies it so a
 * controller that arrived as a 14-bit MSB/LSB pair drives its mapped target at
 * full resolution rather than the 128 steps its MSB alone carries (audit MD-7).
 */
export function handleMidiMessage(channel: number, cc: number, value: number, normalized?: number): void {
    const state = midiLearnStore.value;
    if (!state) {
        return;
    }

    const matchingMappings = state.mappings.filter((mapping) => mapping.channel === channel && mapping.cc === cc);
    if (matchingMappings.length === 0) {
        return;
    }

    const deps = getMidiLearnDependencies();

    for (const mapping of matchingMappings) {
        const scaled = scaleMidiValue(value, mapping.minValue, mapping.maxValue, mapping.scaleMode, normalized);

        switch (mapping.targetType) {
            case 'trackGain': {
                if (mapping.trackId) {
                    // One owning write. The Arrangement setter clamps to the
                    // fader law, writes the engine, persists project truth and
                    // records the ride — a second, direct engine write here put
                    // the AudioParam through its smoothing ramp twice per
                    // controller event (#2772).
                    deps.setTrackGainArrangement(mapping.trackId, scaled);
                }
                break;
            }
            case 'trackPan': {
                if (mapping.trackId) {
                    deps.setTrackPanArrangement(mapping.trackId, scaled);
                }
                break;
            }
            case 'deviceParam': {
                if (mapping.deviceId && mapping.paramId) {
                    deps.setDeviceParameter({
                        deviceId: mapping.deviceId,
                        paramId: mapping.paramId,
                        value: scaled,
                        channel,
                        cc,
                    });
                }
                break;
            }
            case 'fermenterGlobalParam': {
                if (!mapping.paramId) {
                    break;
                }

                // Resolve the single track/device pair `setFermenterMappedParam`
                // will target so automation records only for the device whose
                // live parameter actually moved (F-1).
                const target = resolveFermenterTarget(deps, mapping.deviceId);
                if (!target) {
                    break;
                }

                deps.setFermenterMappedParam({
                    deviceId: target.deviceId,
                    paramId: mapping.paramId,
                    value: scaled,
                });

                const isArmedToRecord =
                    target.track.automationMode === 'write' ||
                    target.track.automationMode === 'touch' ||
                    target.track.automationMode === 'latch';

                if (deps.getTransportIsPlaying() && isArmedToRecord) {
                    deps.recordAutomationValue(
                        target.track.id,
                        `${target.deviceId}:${mapping.paramId}`,
                        scaled,
                        deps.getTransportPlayheadPosition()
                    );
                }
                break;
            }
        }
    }
}
