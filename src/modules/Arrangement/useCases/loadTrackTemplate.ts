import { findWithheldDeviceType } from '#/infra/release/deviceReleaseAdmission';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { createTrack } from '../models/Track';
import { deviceTemplateStateAdapters } from '../ports/deviceTemplateStateAdapters';
import { getTrackState } from '../repositories/track/getTrackState';
import { setTrackState } from '../repositories/track/setTrackState';
import { loadTrackTemplates } from '../repositories/trackTemplate/loadTrackTemplates';

import { copyExternalInstanceId } from './device/copyExternalInstanceId';
import { trackTemplateCache } from './trackTemplate';

export function loadTrackTemplate(templateId: string): void {
    let cachedTemplates = trackTemplateCache.templates;
    if (cachedTemplates === null) {
        cachedTemplates = loadTrackTemplates();
        trackTemplateCache.templates = cachedTemplates;
    }

    const template = cachedTemplates.find((trackTemplate) => trackTemplate.id === templateId);
    if (!template) {
        return;
    }
    const withheldDeviceType = findWithheldDeviceType(template.devices);
    if (withheldDeviceType) {
        notifyUser(`Template contains withheld device "${withheldDeviceType}" and was not loaded.`, 'warning');
        return;
    }

    const track = createTrack({ name: template.name, kind: template.trackKind });
    const devices = template.devices.map((device) => ({
        ...device,
        id: `dev-${crypto.randomUUID().slice(0, 8)}`,
        // A template-instantiated native plugin gets its own freshly minted instance
        // id, activated after commit with the copied externalStateChunk that carries
        // the sound (PH-3). Never reuses an id: legacy templates saved with a stale
        // instance id are overwritten.
        externalInstanceId: copyExternalInstanceId(device),
    }));
    const restores = (template.deviceSidecarStates ?? []).map((sidecar) => {
        const index = template.devices.findIndex((device) => device.id === sidecar.deviceId);
        const original = template.devices[index];
        const target = devices[index];
        if (!original || !target) {
            throw new Error('Invalid template device state association');
        }
        const adapter = deviceTemplateStateAdapters.read(original.type);
        if (!adapter) {
            throw new Error(`No template state adapter for ${original.type}`);
        }
        return adapter.prepareRestore(target.id, sidecar.state);
    });
    const applied = {
        ...track,
        devices,
        midiFx: template.midiFx.map((effect) => ({
            ...effect,
            id: `midifx-${crypto.randomUUID()}`,
            parameterValues: structuredClone(effect.parameterValues),
        })),
        sends: structuredClone(template.sends),
        gain: template.gain,
        pan: template.pan,
        color: template.color,
    };

    const state = getTrackState();
    if (!state) {
        return;
    }

    setTrackState({
        ...state,
        tracks: [...state.tracks, applied],
    });
    for (const restore of restores) {
        restore();
    }
}
