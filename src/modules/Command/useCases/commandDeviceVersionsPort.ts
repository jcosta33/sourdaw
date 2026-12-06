import { getCommandDeviceIds } from './getCommandDeviceIds';
import { getCommandDeviceTypes } from './getCommandDeviceTypes';

type CommandDeviceTypeResolver = (input: {
    argumentsValue: Readonly<Record<string, unknown>>;
    deviceIds: readonly string[];
    operation: string;
}) => Readonly<Record<string, string>>;
type CommandDeviceVersionResolver = (deviceType: string) => string | undefined;

let deviceTypeResolver: CommandDeviceTypeResolver | null = null;
let versionResolver: CommandDeviceVersionResolver | null = null;

function readDeviceTypeResolver(): CommandDeviceTypeResolver {
    if (deviceTypeResolver === null) {
        throw new Error(
            'commandDeviceVersionsPort: no device type resolver is registered; call commandDeviceVersionsPort.setDeviceTypeResolver() from registerCorePorts() in src/app/bootstrap.ts'
        );
    }
    return deviceTypeResolver;
}

function readVersionResolver(): CommandDeviceVersionResolver {
    if (versionResolver === null) {
        throw new Error(
            'commandDeviceVersionsPort: no device version resolver is registered; call commandDeviceVersionsPort.setResolver() from registerCorePorts() in src/app/bootstrap.ts'
        );
    }
    return versionResolver;
}

export const commandDeviceVersionsPort = {
    /**
     * Throws while either resolver is unfilled. A caller that turns a failed capture into an answer
     * calls this first, so a wiring fault is never reported as a device version that changed.
     */
    assertRegistered(): void {
        readDeviceTypeResolver();
        readVersionResolver();
    },
    capture(input: {
        argumentsValue: Readonly<Record<string, unknown>>;
        operation: string;
    }): Readonly<Record<string, string>> {
        const directTypes = getCommandDeviceTypes(input.argumentsValue);
        const deviceIds = getCommandDeviceIds(input.argumentsValue);
        const resolvedTypes = readDeviceTypeResolver()({
            argumentsValue: input.argumentsValue,
            deviceIds,
            operation: input.operation,
        });
        if (directTypes.length === 0 && deviceIds.some((deviceId) => resolvedTypes[deviceId] === undefined)) {
            throw new Error(`Device version is unavailable for command ${input.operation}`);
        }
        const deviceTypes = [...new Set([...directTypes, ...Object.values(resolvedTypes)])].sort();
        const versions: Record<string, string> = {};
        for (const deviceType of deviceTypes) {
            const version = readVersionResolver()(deviceType);
            if (version === undefined) {
                throw new Error(`Device version is unavailable for ${deviceType}`);
            }
            versions[deviceType] = version;
        }
        return versions;
    },
    setDeviceTypeResolver(nextResolver: CommandDeviceTypeResolver): void {
        deviceTypeResolver = nextResolver;
    },
    setResolver(nextResolver: CommandDeviceVersionResolver): void {
        versionResolver = nextResolver;
    },
};
