//! Latency, detector, and component reactivation lifecycles.

use super::*;

impl super::Vst3Wrapper {
    /// Run the deactivate/reactivate cycle a latency change requires, and report
    /// the latency the plugin declares afterwards.
    ///
    /// VST3 defines `getLatencySamples` as meaningful only while the component
    /// is active and set up, and a plugin that changed its latency has to be
    /// taken through `setActive(false)`/`setupProcessing`/`setActive(true)`
    /// before the new value is the one it will actually use. Reading before the
    /// cycle reports the latency of a configuration the plugin has abandoned.
    ///
    /// Control path only: the caller holds the exclusive control claim, so the
    /// audio thread cannot run concurrently — which is also why the stop here
    /// uses the counted off-audio-thread route.
    pub fn reactivate_for_latency(&mut self) -> Result<u32, Vst3Error> {
        // An instance a component restart took out of service holds a layout
        // the host refused; only a restart that routes can bring it back.
        if self.layout_refusal.is_some() {
            return Ok(0);
        }
        if self.detector.is_some() || self.aux_outputs.active.iter().any(Option::is_some) {
            // Refresh the layout and deactivate the auxiliary bus before the
            // next activation. The prior graph token must remain silent
            // until the caller explicitly selects an endpoint again.
            self.restart_component(0)?;
            return Ok(self.latency_samples());
        }

        let Some(processor) = self.processor.clone() else {
            return Ok(0);
        };
        if self.activated {
            self.force_stop_processing_off_audio_thread();
        }

        if self.activated {
            // SAFETY: exclusive control access (`&mut self`, caller's claim);
            // the component is live and active, and processing was stopped above.
            unsafe { self.instance.component().setActive(0) };
            self.activated = false;
        }

        let mut setup = self.process_setup();
        // SAFETY: exclusive control access; the component is initialised and
        // inactive, the state `setupProcessing` requires; `setup` is a live local.
        if unsafe { processor.setupProcessing(&mut setup) } != kResultOk {
            return Err(Vst3Error::LatencyResetupRefused {
                name: self.instance.name().to_string(),
            });
        }

        // SAFETY: exclusive control access; the component is initialised, set up
        // and inactive.
        if unsafe { self.instance.component().setActive(1) } != kResultOk {
            return Err(Vst3Error::LatencyReactivationRefused {
                name: self.instance.name().to_string(),
            });
        }

        self.activated = true;
        self.aux_outputs.generation = self.aux_outputs.generation.wrapping_add(1).max(1);
        self.processing.request_start();
        Ok(self.latency_samples())
    }

    /// Activate one already negotiated mono auxiliary input. The caller holds
    /// exclusive control on the host UI thread and has reserved graph admission.
    pub(crate) fn prepare_detector_input(
        &mut self,
        identity: Vst3LiveAudioPortId,
    ) -> Result<Option<PreparedVst3Detector>, Vst3Error> {
        let Some(row) = self.detector_candidate(identity) else {
            return Ok(None);
        };
        if self.has_detector_input(identity) {
            return Ok(Some(PreparedVst3Detector {
                identity,
                rollback: None,
            }));
        }

        let Some(processor) = self.processor.clone() else {
            return Ok(None);
        };
        let previous = DetectorConfiguration {
            row: self.detector.map(|(row, _)| row),
            latency: self.latency_samples(),
        };
        self.deactivate_component()?;
        if !self.detector_readback_matches(&processor)
            || previous
                .row
                .is_some_and(|row| !self.set_detector_bus_active(row, false))
            || !self.set_detector_bus_active(row, true)
            || !self.enable_detector_configuration(&processor, previous.latency)
        {
            self.restore_detector_configuration(&processor, row, previous)?;
            return Err(Vst3Error::DetectorSetupRefused {
                name: self.instance.name().to_string(),
            });
        }

        let identity = Vst3LiveAudioPortId::new();
        self.publish_detector_geometry(Some((row, identity)));
        Ok(Some(PreparedVst3Detector {
            identity,
            rollback: Some(previous),
        }))
    }

    pub(crate) fn discard_detector_input(
        &mut self,
        preparation: PreparedVst3Detector,
    ) -> Result<(), Vst3Error> {
        let Some(previous) = preparation.rollback else {
            return Ok(());
        };
        let Some((row, active)) = self.detector else {
            return Ok(());
        };
        if active != preparation.identity {
            return Ok(());
        }
        let Some(processor) = self.processor.clone() else {
            return Ok(());
        };
        self.restore_detector_configuration(&processor, row, previous)
    }

    pub(in crate::vst3_wrapper) fn deactivate_component(&mut self) -> Result<(), Vst3Error> {
        if !self.activated {
            return Ok(());
        }
        self.force_stop_processing_off_audio_thread();
        // SAFETY: exclusive UI-thread access, after stopping processing.
        if unsafe { self.instance.component().setActive(0) } != kResultOk {
            self.processing.request_start();
            return Err(Vst3Error::DeactivationRefused {
                name: self.instance.name().to_string(),
            });
        }
        self.activated = false;
        Ok(())
    }

    pub(in crate::vst3_wrapper) fn enable_detector_configuration(
        &mut self,
        processor: &ComPtr<IAudioProcessor>,
        expected_latency: u32,
    ) -> bool {
        if !self.detector_readback_matches(processor) {
            return false;
        }
        // SAFETY: the component is inactive, the processing setup is unchanged,
        // and the bus geometry agrees with the final inactive readback.
        if unsafe { self.instance.component().setActive(1) } != kResultOk {
            return false;
        }
        self.activated = true;
        self.detector_readback_matches(processor) && self.latency_samples() == expected_latency
    }

    pub(in crate::vst3_wrapper) fn restore_detector_configuration(
        &mut self,
        processor: &ComPtr<IAudioProcessor>,
        attempted: usize,
        previous: DetectorConfiguration,
    ) -> Result<(), Vst3Error> {
        if let Err(reason) = self.deactivate_component() {
            self.report_layout_refusal(&reason);
            return Err(reason);
        }
        if self.detector_readback_matches(processor)
            && self.set_detector_bus_active(attempted, false)
            && previous
                .row
                .is_none_or(|row| self.set_detector_bus_active(row, true))
            && self.enable_detector_configuration(processor, previous.latency)
        {
            self.publish_detector_geometry(
                previous.row.map(|row| (row, Vst3LiveAudioPortId::new())),
            );
            Ok(())
        } else {
            // The component no longer attests to its old layout. Renegotiate
            // programme and leave all aux inputs disconnected.
            self.restart_component(0)
        }
    }

    pub(in crate::vst3_wrapper) fn publish_detector_geometry(
        &mut self,
        detector: Option<(usize, Vst3LiveAudioPortId)>,
    ) {
        if let Ok(ports) = &mut self.audio_ports {
            for (index, port) in ports.iter_mut().enumerate() {
                if let Some((_, token)) = detector.filter(|(row, _)| *row == index) {
                    port.availability = Ok(AudioPortIdentity::Vst3Live(token));
                    port.connection = AudioPortConnection::Detector;
                    continue;
                }
                if matches!(port.availability, Ok(AudioPortIdentity::Vst3Live(_))) {
                    port.availability = Ok(AudioPortIdentity::Vst3Live(Vst3LiveAudioPortId::new()));
                }
                if port.connection == AudioPortConnection::Detector {
                    port.connection = AudioPortConnection::Disconnected;
                }
            }
        }
        self.detector = detector;
        self.processing_start_refusals = 0;
        self.processing.request_start();
    }

    pub(crate) fn has_detector_input(&self, identity: Vst3LiveAudioPortId) -> bool {
        self.activated
            && self.layout_refusal.is_none()
            && !self.instance.host.state.component_restart_pending()
            && self.detector.is_some_and(|(_, active)| active == identity)
    }

    pub(in crate::vst3_wrapper) fn can_route_detector_inputs(&self) -> bool {
        self.activated
            && !self.is_instrument
            && self.layout_refusal.is_none()
            && (self.process_mode == ProcessModes_::kRealtime as int32
                || self.process_mode == ProcessModes_::kOffline as int32)
            && !self.instance.host.state.component_restart_pending()
            && self
                .input_programme
                .is_some_and(|binding| binding.channels == 2)
            && self
                .output_programme
                .is_some_and(|binding| binding.channels == 2)
    }

    pub(crate) fn resolve_detector_input_by_name(
        &self,
        port_name: &str,
    ) -> Option<Vst3LiveAudioPortId> {
        if port_name.is_empty() || !self.can_route_detector_inputs() {
            return None;
        }
        let ports = self.audio_ports.as_ref().ok()?;
        let inputs = &ports[..self.bus_layout.inputs.len()];
        let matches: Vec<(usize, &AudioPort)> = inputs
            .iter()
            .enumerate()
            .filter(|(_, port)| port.name.as_deref() == Some(port_name))
            .collect();
        let &[(row, port)] = matches.as_slice() else {
            return None;
        };
        if port.channels != Some(1)
            || port.role != Some(AudioPortRole::Auxiliary)
            || self.bus_layout.inputs[row].is_main
        {
            return None;
        }
        let Ok(AudioPortIdentity::Vst3Live(identity)) = port.availability else {
            return None;
        };
        Some(identity)
    }

    pub(in crate::vst3_wrapper) fn detector_candidate(
        &self,
        identity: Vst3LiveAudioPortId,
    ) -> Option<usize> {
        if !self.can_route_detector_inputs() {
            return None;
        }
        let ports = self.audio_ports.as_ref().ok()?;
        let inputs = &ports[..self.bus_layout.inputs.len()];
        let binding = ProgrammeBinding::resolve(
            AudioPortDirection::Input,
            inputs,
            &AudioPortIdentity::Vst3Live(identity),
        )?;
        let port = &inputs[binding.row];
        let name = port.name.as_deref().filter(|name| !name.is_empty())?;
        if binding.channels != 1
            || port.role != Some(AudioPortRole::Auxiliary)
            || self.bus_layout.inputs[binding.row].is_main
            || inputs
                .iter()
                .enumerate()
                .any(|(row, other)| row != binding.row && other.name.as_deref() == Some(name))
        {
            return None;
        }
        Some(binding.row)
    }

    pub(in crate::vst3_wrapper) fn detector_readback_matches(
        &self,
        processor: &ComPtr<IAudioProcessor>,
    ) -> bool {
        let Ok(ports) = &self.audio_ports else {
            return false;
        };
        // SAFETY: only called from exclusive UI-thread activation control.
        (unsafe {
            readback_matches(
                self.instance.component(),
                processor,
                &self.bus_layout,
                ports,
            )
        }) && !self.instance.host.state.component_restart_pending()
    }

    pub(in crate::vst3_wrapper) fn set_detector_bus_active(
        &mut self,
        row: usize,
        active: bool,
    ) -> bool {
        let mask = 1u64 << row;
        if active {
            // Remember even a refused activation until deactivation confirms it.
            self.active_input_buses |= mask;
        }
        // SAFETY: only called while inactive and with exclusive UI-thread
        // control, using an input row from the previously verified layout.
        if unsafe {
            self.instance.component().activateBus(
                MediaTypes_::kAudio as int32,
                BusDirections_::kInput as int32,
                row as int32,
                u8::from(active),
            )
        } != kResultOk
        {
            return false;
        }
        if !active {
            self.active_input_buses &= !mask;
        }
        true
    }

    /// Run the reactivation cycles the plugin asked for with `kIoChanged` or
    /// `kReloadComponent`, then any re-read of the controller it asked for with
    /// `kParamTitlesChanged` or `kMidiCCAssignmentChanged`, and report whether
    /// a reactivation ran. The re-read deactivates nothing, and runs when a
    /// reactivation failed too.
    ///
    /// Each cycle stops processing, deactivates, re-reads and re-negotiates the
    /// buses, sets processing up again and reactivates — the deactivate,
    /// re-read, reactivate answer VST3 asks of a host for both flags. A reload
    /// also asks for the parameter list to be read again, because the plugin
    /// may have changed what it publishes.
    ///
    /// **Control path, on the host's UI thread**: every call in the cycle is
    /// one VST3 binds to that thread. The caller holds the exclusive claim, so
    /// the audio thread cannot run a block concurrently, which is also why the
    /// stop uses the counted off-audio-thread route.
    ///
    /// A layout the host cannot route leaves the instance inactive and its
    /// slot out of service, with the reason latched for the control path to
    /// report; the cycle answers with that reason.
    pub fn apply_component_restart(&mut self) -> Result<bool, Vst3Error> {
        let reactivated = self.run_reactivation_passes();
        self.re_read_controller();
        reactivated
    }

    /// Read the controller again if a title or controller-map change is
    /// waiting, leaving any bus change or reload waiting. **Control path, on
    /// the UI thread.**
    pub fn re_read_controller(&mut self) {
        for _ in 0..MAX_COMPONENT_RESTART_PASSES {
            // Taken before the read, so a flag raised during it is read again.
            if !self.instance.host.state.take_pending_re_read() {
                return;
            }
            self.read_controller_caches();
        }
        if self.instance.host.state.take_pending_re_read() {
            eprintln!(
                "[VST3] '{}' asked for another controller re-read on all {} passes; \
                 keeping what the last read answered and dropping the request",
                self.instance.name(),
                MAX_COMPONENT_RESTART_PASSES
            );
        }
    }

    pub(in crate::vst3_wrapper) fn run_reactivation_passes(&mut self) -> Result<bool, Vst3Error> {
        let mut restarted = false;
        for _ in 0..MAX_COMPONENT_RESTART_PASSES {
            let flags = self.instance.host.state.take_component_restart();
            if flags & COMPONENT_RESTART_FLAGS == 0 {
                return Ok(restarted);
            }
            self.restart_component(flags)?;
            restarted = true;
        }
        if self.instance.host.state.take_component_restart() != 0 {
            eprintln!(
                "[VST3] '{}' asked for another component restart on all {} passes; \
                 keeping the layout the last pass agreed and dropping the request",
                self.instance.name(),
                MAX_COMPONENT_RESTART_PASSES
            );
        }
        Ok(restarted)
    }

    /// One deactivate/re-read/reactivate cycle. See
    /// [`Self::apply_component_restart`].
    pub(in crate::vst3_wrapper) fn restart_component(
        &mut self,
        flags: int32,
    ) -> Result<(), Vst3Error> {
        let Some(processor) = self.processor.clone() else {
            return Ok(());
        };

        if let Err(reason) = self.deactivate_component() {
            self.report_layout_refusal(&reason);
            return Err(reason);
        }

        // SAFETY: the component is initialised and was just made inactive (or
        // already was), `processor` is its own, and `&mut self` is the caller's
        // exclusive claim.
        if let Err(reason) = unsafe { self.configure_and_activate(&processor) } {
            self.report_layout_refusal(&reason);
            return Err(reason);
        }
        if self.layout_refusal.take().is_some() {
            signal_pending_service_change();
        }

        if flags & RestartFlags_::kReloadComponent != 0 {
            self.read_controller_caches();
            self.instance.host.state.request_parameters_rescan();
        }
        Ok(())
    }
}
