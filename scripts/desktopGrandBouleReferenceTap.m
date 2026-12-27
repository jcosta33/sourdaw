// Hosted Nightly observer. Each IOProc only copies stereo input into its
// own bounded buffer. File writes and Core Audio teardown run off the callback.
#import <CoreAudio/CoreAudio.h>
#import <CoreAudio/CATapDescription.h>
#import <CoreAudio/AudioHardwareTapping.h>
#import <Foundation/Foundation.h>
#import <libproc.h>
#import <math.h>
#import <signal.h>
#import <stdint.h>
#import <time.h>
#import "desktopGrandBoulePhaseChannel.h"

enum { MaxFrames = 48000 * 16, MaxBlocks = 8192 };
// The launcher classifies these exit codes only before the ready sentinel.
enum TapStartupExit {
    ProcessOrDeviceValidation = 3,
    ProcessTapCreation = 4,
    AggregateCreation = 7,
    IOProcStart = 8,
    CaptureAllocation = 9,
};
// Keep the ordered startup markers in sync with STARTUP_STAGES in the launcher.
enum TapStartupStage {
    ValidatingProcessAndDevice = '1',
    CreatingProcessTap = '2',
    CreatingAggregate = '3',
    StartingSourceIOProc = '4',
    StartingReceiverIOProc = '5',
};

static void reportStartupStage(enum TapStartupStage stage) {
    printf("stage %c\n", stage);
    fflush(stdout);
}

// Monotonic milliseconds relative to helper startup.
static uint64_t startupOriginMs;
static enum ReturnChannelArm returnChannelArm;

static uint64_t monotonicMs(void) {
    return clock_gettime_nsec_np(CLOCK_MONOTONIC) / 1000000;
}
static void traceEntered(const char *operation) {
    printf("trace %s entered %llu\n", operation, (unsigned long long)(monotonicMs() - startupOriginMs));
    fflush(stdout);
}
static void traceReturned(const char *operation, OSStatus status) {
    printf("trace %s returned %llu %d\n", operation, (unsigned long long)(monotonicMs() - startupOriginMs), (int)status);
    fflush(stdout);
}

typedef struct {
    uint64_t hostNs;
    double sampleTime;
    uint32_t frames;
    uint32_t reserved;
} Block;
typedef struct {
    Block blocks[MaxBlocks];
    float pcm[MaxFrames];
    uint32_t blockCount;
    uint32_t frameCount;
    uint32_t omitted;
} Capture;
typedef struct {
    AudioObjectID device;
    AudioDeviceIOProcID proc;
    bool running;
} Input;

static volatile sig_atomic_t stopped;
static void stopCapture(int signal) {
    (void)signal;
    stopped = 1;
}

static OSStatus captureInput(AudioObjectID device, const AudioTimeStamp *now, const AudioBufferList *input,
                             const AudioTimeStamp *time, AudioBufferList *output, const AudioTimeStamp *outputTime,
                             void *context) {
    (void)device; (void)now; (void)output; (void)outputTime;
    Capture *capture = context;
    if (!input || input->mNumberBuffers != 1 || !time ||
        (time->mFlags & (kAudioTimeStampSampleTimeValid | kAudioTimeStampHostTimeValid)) !=
            (kAudioTimeStampSampleTimeValid | kAudioTimeStampHostTimeValid)) {
        capture->omitted++;
        return noErr;
    }
    AudioBuffer buffer = input->mBuffers[0];
    const uint32_t stride = 2 * sizeof(float);
    uint32_t count = buffer.mDataByteSize / stride;
    if (!buffer.mData || buffer.mNumberChannels != 2 || buffer.mDataByteSize % stride || !count ||
        capture->blockCount == MaxBlocks || count > MaxFrames - capture->frameCount) {
        capture->omitted++;
        return noErr;
    }
    const float *pcm = buffer.mData;
    for (uint32_t i = 0; i < count; i++) {
        capture->pcm[capture->frameCount + i] = (pcm[2 * i] + pcm[2 * i + 1]) * .5f;
    }
    capture->blocks[capture->blockCount++] = (Block){
        AudioConvertHostTimeToNanos(time->mHostTime), time->mSampleTime, count, 0
    };
    capture->frameCount += count;
    return noErr;
}

static OSStatus readProperty(AudioObjectID object, AudioObjectPropertySelector selector,
                             AudioObjectPropertyScope scope, UInt32 *size, void *value) {
    AudioObjectPropertyAddress address = {selector, scope, kAudioObjectPropertyElementMain};
    return AudioObjectGetPropertyData(object, &address, 0, NULL, size, value);
}

static AudioObjectID systemDevice(AudioObjectPropertySelector selector) {
    AudioObjectID device = kAudioObjectUnknown;
    UInt32 size = sizeof(device);
    readProperty(kAudioObjectSystemObject, selector, kAudioObjectPropertyScopeGlobal, &size, &device);
    return device;
}

static NSString *stringProperty(AudioObjectID object, AudioObjectPropertySelector selector) {
    CFStringRef value = NULL;
    UInt32 size = sizeof(value);
    if (readProperty(object, selector, kAudioObjectPropertyScopeGlobal, &size, &value) != noErr) return nil;
    return CFBridgingRelease(value);
}

static bool stereo48k(AudioObjectID device) {
    AudioObjectID stream = kAudioObjectUnknown;
    UInt32 size = sizeof(stream);
    if (readProperty(device, kAudioDevicePropertyStreams, kAudioObjectPropertyScopeInput, &size, &stream) != noErr ||
        size != sizeof(stream)) return false;
    AudioStreamBasicDescription description = {0};
    size = sizeof(description);
    return readProperty(stream, kAudioStreamPropertyVirtualFormat, kAudioObjectPropertyScopeGlobal,
                        &size, &description) == noErr &&
           description.mSampleRate == 48000 && description.mChannelsPerFrame == 2 &&
           description.mFormatID == kAudioFormatLinearPCM &&
           (description.mFormatFlags & kAudioFormatFlagIsFloat) &&
           !(description.mFormatFlags & (kAudioFormatFlagIsNonInterleaved | kAudioFormatFlagIsBigEndian)) &&
           description.mBytesPerFrame == 2 * sizeof(float);
}

// Per-IOProc selection leaves the device's rate, buffer period and defaults alone.
static OSStatus disableOutput(AudioObjectID device, AudioDeviceIOProcID proc) {
    AudioObjectPropertyAddress streams = {kAudioDevicePropertyStreams, kAudioObjectPropertyScopeOutput,
                                         kAudioObjectPropertyElementMain};
    UInt32 size = 0;
    OSStatus status = AudioObjectGetPropertyDataSize(device, &streams, 0, NULL, &size);
    if (status != noErr || size == 0) return status;
    UInt32 streamCount = size / sizeof(AudioObjectID);
    UInt32 usageSize = (UInt32)(offsetof(AudioHardwareIOProcStreamUsage, mStreamIsOn) +
                                 streamCount * sizeof(UInt32));
    AudioHardwareIOProcStreamUsage *usage = calloc(1, usageSize);
    if (!usage) return kAudioHardwareUnspecifiedError;
    usage->mIOProc = proc;
    usage->mNumberStreams = streamCount;
    streams.mSelector = kAudioDevicePropertyIOProcStreamUsage;
    status = AudioObjectSetPropertyData(device, &streams, 0, NULL, usageSize, usage);
    free(usage);
    return status;
}

static OSStatus startInput(Input *input, AudioObjectID device, Capture *capture, bool disableDeviceOutput) {
    input->device = device;
    OSStatus status;
    if (!disableDeviceOutput) {
        traceEntered("source-create");
        enum ReturnChannelWrite entryWrite = returnChannelEntered(returnChannelArm);
        phaseEntered();
        status = AudioDeviceCreateIOProcID(device, captureInput, capture, &input->proc);
        phaseReturned(status == noErr);
        enum ReturnChannelWrite returnWrite = returnChannelReturned(returnChannelArm);
        if (returnChannelArm == ReturnChannelArmed && entryWrite == ReturnChannelDropped) {
            printf("return-channel entry-dropped\n");
        }
        if (returnChannelArm == ReturnChannelArmed && returnWrite == ReturnChannelDropped) {
            printf("return-channel return-dropped\n");
        }
        traceReturned("source-create", status);
    } else {
        status = AudioDeviceCreateIOProcID(device, captureInput, capture, &input->proc);
    }
    if (status != noErr) return status;
    if (disableDeviceOutput) {
        status = disableOutput(device, input->proc);
        if (status != noErr) return status;
    }
    if (!disableDeviceOutput) {
        traceEntered("source-start");
    }
    status = AudioDeviceStart(device, input->proc);
    if (!disableDeviceOutput) {
        traceReturned("source-start", status);
    }
    input->running = status == noErr;
    return status;
}

static bool endInput(Input *input, bool trace, const char *stopOperation, const char *destroyOperation) {
    OSStatus stoppedStatus = noErr, destroyedStatus = noErr;
    if (input->running) {
        if (trace) {
            traceEntered(stopOperation);
        }
        stoppedStatus = AudioDeviceStop(input->device, input->proc);
        if (trace) {
            traceReturned(stopOperation, stoppedStatus);
        }
    }
    if (input->proc) {
        if (trace) {
            traceEntered(destroyOperation);
        }
        destroyedStatus = AudioDeviceDestroyIOProcID(input->device, input->proc);
        if (trace) {
            traceReturned(destroyOperation, destroyedStatus);
        }
    }
    return stoppedStatus == noErr && destroyedStatus == noErr;
}

static Capture *allocateCapture(void) {
    Capture *capture = calloc(1, sizeof(Capture));
    if (capture) {
        // Fault the destination pages in before Core Audio owns the callback.
        volatile unsigned char *bytes = (volatile unsigned char *)capture;
        size_t pageSize = (size_t)getpagesize();
        for (size_t offset = 0; offset < sizeof(Capture); offset += pageSize) bytes[offset] = 0;
        bytes[sizeof(Capture) - 1] = 0;
    }
    return capture;
}

static AudioObjectID processObject(pid_t pid) {
    AudioObjectPropertyAddress address = {kAudioHardwarePropertyTranslatePIDToProcessObject,
                                         kAudioObjectPropertyScopeGlobal, kAudioObjectPropertyElementMain};
    AudioObjectID object = kAudioObjectUnknown;
    UInt32 size = sizeof(object);
    AudioObjectGetPropertyData(kAudioObjectSystemObject, &address, sizeof(pid), &pid, &size, &object);
    return object;
}

static bool writeCapture(const char *path, const Capture *capture) {
    FILE *file = fopen(path, "wbx");
    if (!file) return false;
    const uint32_t header[] = {0x31574247, 48000, capture->blockCount, capture->frameCount, capture->omitted};
    bool written = fwrite(header, sizeof(header), 1, file) == 1 &&
                   fwrite(capture->blocks, sizeof(Block), capture->blockCount, file) == capture->blockCount &&
                   fwrite(capture->pcm, sizeof(float), capture->frameCount, file) == capture->frameCount;
    return fclose(file) == 0 && written;
}

int main(int argc, const char *argv[]) {
    @autoreleasepool {
        returnChannelArm = armReturnChannel();
        if (returnChannelArm == ReturnChannelUnavailable) printf("return-channel unavailable\n");
        if (returnChannelArm == ReturnChannelNonblockingFailure) printf("return-channel nonblocking-failure\n");
        if (returnChannelArm == ReturnChannelSignalSafetyFailure) printf("return-channel signal-safety-failure\n");
        startupOriginMs = monotonicMs();
        schedulePhaseSample(startupOriginMs, PhaseDelayNs);
        reportStartupStage(ValidatingProcessAndDevice);
        if (argc != 5) return 2;
        char *end = NULL;
        long pid = strtol(argv[1], &end, 10);
        if (*end || pid <= 1 || pid > INT32_MAX) return 2;
        char processPath[PROC_PIDPATHINFO_MAXSIZE];
        if (proc_pidpath((pid_t)pid, processPath, sizeof(processPath)) <= 0 || strcmp(processPath, argv[2])) return ProcessOrDeviceValidation;
        AudioObjectID target = processObject((pid_t)pid);
        AudioObjectID inputId = systemDevice(kAudioHardwarePropertyDefaultInputDevice);
        AudioObjectID outputId = systemDevice(kAudioHardwarePropertyDefaultOutputDevice);
        NSString *uid = stringProperty(outputId, kAudioDevicePropertyDeviceUID);
        if (!target || !uid || inputId != outputId ||
            ![stringProperty(inputId, kAudioObjectPropertyName) isEqualToString:@"BlackHole 2ch"] ||
            !stereo48k(inputId)) return ProcessOrDeviceValidation;

        reportStartupStage(CreatingProcessTap);
        CATapDescription *description = [[CATapDescription alloc] initWithProcesses:@[@(target)]
                                                                       andDeviceUID:uid
                                                                         withStream:0];
        description.privateTap = YES;
        description.muteBehavior = CATapUnmuted;
        AudioObjectID tap = kAudioObjectUnknown;
        if (AudioHardwareCreateProcessTap(description, &tap) != noErr) return ProcessTapCreation;
        AudioObjectID aggregate = kAudioObjectUnknown;
        Input source = {0}, receiver = {0};
        Capture *sourceCapture = allocateCapture();
        Capture *inputCapture = allocateCapture();
        NSString *tapUID = stringProperty(tap, kAudioTapPropertyUID);
        int result = tapUID ? CaptureAllocation : ProcessTapCreation;
        if (tapUID && sourceCapture && inputCapture) {
            reportStartupStage(CreatingAggregate);
            result = AggregateCreation;
            NSDictionary *settings = @{
                @kAudioAggregateDeviceNameKey: @"Sourdaw Grand Boule observer",
                @kAudioAggregateDeviceUIDKey: [[NSUUID UUID] UUIDString],
                @kAudioAggregateDeviceIsPrivateKey: @YES,
                @kAudioAggregateDeviceTapAutoStartKey: @YES,
                @kAudioAggregateDeviceTapListKey: @[@{@kAudioSubTapUIDKey: tapUID}]
            };
            if (AudioHardwareCreateAggregateDevice((__bridge CFDictionaryRef)settings, &aggregate) == noErr &&
                stereo48k(aggregate)) {
                result = IOProcStart;
                reportStartupStage(StartingSourceIOProc);
                if (startInput(&source, aggregate, sourceCapture, false) == noErr) {
                    reportStartupStage(StartingReceiverIOProc);
                    if (startInput(&receiver, inputId, inputCapture, true) == noErr) {
                        result = 0;
                    }
                }
            }
        }
        if (result == 0) {
            signal(SIGTERM, stopCapture);
            signal(SIGINT, stopCapture);
            puts("ready");
            fflush(stdout);
            for (uint32_t elapsed = 0; elapsed < 1500 && !stopped; elapsed++) {
                [NSThread sleepForTimeInterval:0.01];
            }
        }
        bool traceCleanup = result != 0;
        bool receiverClosed = endInput(&receiver, traceCleanup, "receiver-stop", "receiver-destroy");
        bool sourceClosed = endInput(&source, traceCleanup, "source-stop", "source-destroy");
        if (!receiverClosed || !sourceClosed) _Exit(6);
        if (aggregate) {
            if (traceCleanup) {
                traceEntered("aggregate-destroy");
            }
            OSStatus status = AudioHardwareDestroyAggregateDevice(aggregate);
            if (traceCleanup) {
                traceReturned("aggregate-destroy", status);
            }
        }
        if (traceCleanup) {
            traceEntered("tap-destroy");
        }
        OSStatus tapStatus = AudioHardwareDestroyProcessTap(tap);
        if (traceCleanup) {
            traceReturned("tap-destroy", tapStatus);
        }
        if (result == 0 && (!writeCapture(argv[3], sourceCapture) || !writeCapture(argv[4], inputCapture))) result = 5;
        free(inputCapture);
        free(sourceCapture);
        return result;
    }
}
