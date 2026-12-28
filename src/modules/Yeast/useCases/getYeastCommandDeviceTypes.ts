import { type AppAction } from '#/utils/handlerContract';

type YeastRackOperation = Extract<
    AppAction,
    {
        type:
            | 'addYeastProcessor'
            | 'removeYeastProcessor'
            | 'reorderYeastProcessor'
            | 'setYeastArpPattern'
            | 'setYeastProcessorBypass'
            | 'setYeastProcessorParam';
    }
>['type'];

// Typed as a record so a new rack action cannot be added without deciding whether it names a device.
const YEAST_RACK_OPERATIONS: Readonly<Record<YeastRackOperation, true>> = {
    addYeastProcessor: true,
    removeYeastProcessor: true,
    reorderYeastProcessor: true,
    setYeastArpPattern: true,
    setYeastProcessorBypass: true,
    setYeastProcessorParam: true,
};

/** The device type the descriptor registry knows Yeast under. */
const YEAST_DEVICE_TYPE = 'yeast';

/**
 * The device type of the Yeast device a rack action names, known from the operation alone: these operations
 * only ever target a Yeast rack. The track lookup cannot answer once the device left the project, and the
 * command's version capture would then fail before the handler could refuse the edit as a conflict. Callers
 * give a type found on a track precedence over this one.
 */
export function getYeastCommandDeviceTypes(input: {
    argumentsValue: Readonly<Record<string, unknown>>;
    deviceIds: readonly string[];
    operation: string;
}): Readonly<Record<string, string>> {
    if (!Object.hasOwn(YEAST_RACK_OPERATIONS, input.operation)) {
        return {};
    }
    const deviceId = input.argumentsValue.deviceId;
    if (typeof deviceId !== 'string' || !input.deviceIds.includes(deviceId)) {
        return {};
    }
    return { [deviceId]: YEAST_DEVICE_TYPE };
}
