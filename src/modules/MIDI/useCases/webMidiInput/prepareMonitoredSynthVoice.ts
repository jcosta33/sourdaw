import { monitoredSynthVoiceRegistration } from './monitoredSynthVoiceRegistration';

export function prepareMonitoredSynthVoice(trackId: string, deviceId: string) {
    return monitoredSynthVoiceRegistration.read()(trackId, deviceId);
}
