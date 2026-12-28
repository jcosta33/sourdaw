import { monitoredSynthVoiceRegistration, type PrepareMonitoredSynthVoice } from './monitoredSynthVoiceRegistration';

export function setMonitoredSynthVoicePort(port: PrepareMonitoredSynthVoice): void {
    monitoredSynthVoiceRegistration.configure(port);
}
