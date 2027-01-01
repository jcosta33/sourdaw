//! VST3 component interface for the probe classes.

use crate::vst3_front::{write_chunk, write_tchar};
use std::sync::atomic::Ordering;
use vst3::Steinberg::Vst::{
    BusDirection, BusDirections_, BusInfo, BusInfo_::BusFlags_, BusTypes_, IComponentTrait, IoMode,
    MediaType, RestartFlags_, RoutingInfo,
};
use vst3::Steinberg::{
    int32, kInvalidArgument, kNotImplemented, kResultFalse, kResultOk, tresult, uint32, IBStream,
    TBool, TUID,
};

use super::{
    is_audio, is_direction, Probe, DETECTOR_PROGRAMME_ROW, KEY_A_ROW, KEY_B_ROW, LOG_ACTIVATE,
    LOG_BUS_INFO, LOG_DEACTIVATE, LOG_DETECTOR_A_ACTIVATE, LOG_DETECTOR_B_ACTIVATE,
};

impl IComponentTrait for Probe {
    unsafe fn getControllerClassId(&self, _class_id: *mut TUID) -> tresult {
        kNotImplemented
    }

    unsafe fn setIoMode(&self, _mode: IoMode) -> tresult {
        kResultOk
    }

    unsafe fn getBusCount(&self, media: MediaType, direction: BusDirection) -> int32 {
        if is_audio(media) && is_direction(direction) {
            self.audio_bus_count(direction)
        } else {
            0
        }
    }

    unsafe fn getBusInfo(
        &self,
        media: MediaType,
        direction: BusDirection,
        index: int32,
        bus: *mut BusInfo,
    ) -> tresult {
        if !is_audio(media)
            || !is_direction(direction)
            || !(0..self.audio_bus_count(direction)).contains(&index)
            || bus.is_null()
            || self.detector_on_wrong_thread()
        {
            return kInvalidArgument;
        }
        self.record(LOG_BUS_INFO);
        // SAFETY: `bus` is a valid out parameter.
        let bus = unsafe { &mut *bus };
        bus.mediaType = media;
        bus.direction = direction;
        let widened_output = self
            .detector
            .as_ref()
            .is_some_and(|detector| detector.ambiguous.load(Ordering::Relaxed));
        bus.channelCount = self
            .bus_arrangement(direction, index as usize, widened_output)
            .count_ones() as int32;
        if let Some(detector) = &self.detector {
            let name = match (
                direction == BusDirections_::kInput as BusDirection,
                index as usize,
            ) {
                (_, DETECTOR_PROGRAMME_ROW) => "Main",
                (true, KEY_A_ROW) => "Key A",
                (true, KEY_B_ROW) if !detector.ambiguous.load(Ordering::Relaxed) => "Key B",
                (true, KEY_B_ROW) => "Key A",
                (true, _) => "Inactive Surround Input",
                (false, 0) => "Inactive Mono Output",
                (false, _) => "Inactive Widening Output",
            };
            if index as usize != DETECTOR_PROGRAMME_ROW {
                write_tchar(&mut bus.name, name);
                bus.busType = BusTypes_::kAux as int32;
                bus.flags = 0;
                return kResultOk;
            }
        }
        write_tchar(&mut bus.name, "Main");
        bus.busType = BusTypes_::kMain as int32;
        bus.flags = BusFlags_::kDefaultActive as uint32;
        kResultOk
    }

    unsafe fn getRoutingInfo(
        &self,
        _in_info: *mut RoutingInfo,
        _out_info: *mut RoutingInfo,
    ) -> tresult {
        kNotImplemented
    }

    unsafe fn activateBus(
        &self,
        media: MediaType,
        direction: BusDirection,
        index: int32,
        state: TBool,
    ) -> tresult {
        let Some(detector) = &self.detector else {
            return kResultOk;
        };
        if self.detector_on_wrong_thread() || detector.component_active.load(Ordering::Relaxed) {
            return kResultFalse;
        }
        if !is_audio(media) || index as usize == DETECTOR_PROGRAMME_ROW {
            return kResultOk;
        }
        let row = index as usize;
        if direction != BusDirections_::kInput as BusDirection
            || !matches!(row, KEY_A_ROW | KEY_B_ROW)
        {
            return if state == 0 {
                kResultOk
            } else {
                kInvalidArgument
            };
        }
        if state == 0 {
            detector
                .active_buses
                .fetch_and(!(1 << index), Ordering::Relaxed);
            return kResultOk;
        }
        self.record(if row == KEY_A_ROW {
            LOG_DETECTOR_A_ACTIVATE
        } else {
            LOG_DETECTOR_B_ACTIVATE
        });
        if !detector.setup_complete.load(Ordering::Relaxed)
            || detector.refuse.load(Ordering::Relaxed)
        {
            return kResultFalse;
        }
        detector
            .active_buses
            .fetch_or(1 << index, Ordering::Relaxed);
        kResultOk
    }

    unsafe fn setActive(&self, state: TBool) -> tresult {
        if self.detector_on_wrong_thread() {
            return kResultFalse;
        }
        if let Some(detector) = &self.detector {
            if state != 0 {
                detector.widened_output.store(
                    detector.ambiguous.load(Ordering::Relaxed),
                    Ordering::Relaxed,
                );
            }
            detector
                .component_active
                .store(state != 0, Ordering::Relaxed);
        }
        self.record(if state != 0 {
            LOG_ACTIVATE
        } else {
            LOG_DEACTIVATE
        });
        if state != 0 && self.restarts_forever.load(Ordering::Relaxed) {
            self.ask_for_restart(RestartFlags_::kIoChanged);
        }
        kResultOk
    }

    unsafe fn setState(&self, state: *mut IBStream) -> tresult {
        // SAFETY: the host supplies a live stream for this setter.
        unsafe { self.arm_setter_trace(state) };
        self.record_state_setter(b'C');
        kResultOk
    }

    /// The lifecycle log, one byte per call.
    unsafe fn getState(&self, state: *mut IBStream) -> tresult {
        let log = self
            .log
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone();
        // SAFETY: the host passes a live stream for this call.
        unsafe { write_chunk(state, &log) }
    }
}
