import { appUpdateDesktop } from '../../repositories/appUpdateDesktop';

export async function openAppUpdateReleasePage(url: string): Promise<boolean> {
    const bridge = appUpdateDesktop();
    if (bridge === undefined) {
        return false;
    }
    return bridge.openReleasePage(url);
}
