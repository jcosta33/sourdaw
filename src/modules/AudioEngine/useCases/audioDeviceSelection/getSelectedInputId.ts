import { audioDeviceStore } from '../../stores/audioDeviceStore';

export function getSelectedInputId(): string | null {
    return audioDeviceStore.value?.selectedInputId ?? null;
}
