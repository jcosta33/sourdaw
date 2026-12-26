#ifndef DESKTOP_GRAND_BOULE_PHASE_CHANNEL_H
#define DESKTOP_GRAND_BOULE_PHASE_CHANNEL_H

#include <dispatch/dispatch.h>
#include <stdatomic.h>
#include <stdint.h>
#include <stdio.h>
#include <time.h>
#include "desktopGrandBouleReturnChannel.h"

_Static_assert(ATOMIC_INT_LOCK_FREE == 2, "phase must be lock-free");
enum { PhaseNotEntered, PhaseEntering, PhaseReturnedSuccess, PhaseReturnedError, PhaseFD = 4 };
static const int64_t PhaseDelayNs = 6 * NSEC_PER_SEC;
static atomic_int sourcePhase;

static inline void phaseEntered(void) {
    atomic_store_explicit(&sourcePhase, PhaseEntering, memory_order_relaxed);
}
static inline void phaseReturned(int success) {
    atomic_store_explicit(&sourcePhase, success ? PhaseReturnedSuccess : PhaseReturnedError, memory_order_relaxed);
}
static inline void schedulePhaseSample(uint64_t originMs, int64_t delayNs) {
    enum ReturnChannelArm arm = armChannel(PhaseFD);
    if (arm != ReturnChannelArmed) {
        return;
    }
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, delayNs), dispatch_get_global_queue(QOS_CLASS_DEFAULT, 0), ^{
        const char *names[] = {"not-entered", "entering", "returned-success", "returned-error"};
        int phase = atomic_load_explicit(&sourcePhase, memory_order_relaxed);
        char record[128];
        uint64_t nowMs = clock_gettime_nsec_np(CLOCK_MONOTONIC) / 1000000;
        int length = snprintf(record, sizeof(record), "phase %s %llu\n", names[phase],
                              (unsigned long long)(nowMs - originMs));
        if (length > 0 && (size_t)length < sizeof(record)) {
            (void)writeChannel(PhaseFD, arm, record, (size_t)length);
        }
    });
}
#endif
