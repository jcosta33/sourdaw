import { setCrumbsEventBus } from '../stores/crumbsEventBus';

export const fillCrumbsRegisteredPorts = (): void => {
    setCrumbsEventBus({ emit: () => Promise.resolve() });
};
