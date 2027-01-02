//! Instantiated VST3 components, controllers, and detector configuration.

use super::*;

/// One VST3 plugin's component and edit controller, created, initialised and
/// wired together — and nothing more.
///
/// Kept apart from [`Vst3Wrapper`] because instantiation and activation are two
/// different questions with two different callers. The scanner wants a plugin it
/// can interrogate and throw away, and activating one to read its parameter list
/// would make it allocate its processing buffers for a question about metadata.
///
/// Field order is drop order, and it is load-bearing: the plugin's own objects
/// are released before the host context they hold a pointer to, and both before
/// the module whose code their vtables live in.
pub struct Vst3Instance {
    /// The controller's connection point, held so it can be disconnected.
    pub(super) controller_connection: Option<ComPtr<IConnectionPoint>>,
    /// The component's connection point, held so it can be disconnected.
    pub(super) component_connection: Option<ComPtr<IConnectionPoint>>,
    /// `IEditController`, when the plugin has one. A combined class answers with
    /// the same object as `component`.
    controller: Option<ComPtr<IEditController>>,
    component: ComPtr<IComponent>,
    /// Whether `controller` is the same object as `component`. A combined class
    /// is initialised and terminated once, not twice.
    pub(super) controller_is_component: bool,
    /// The host objects the plugin's two halves are connected to instead of to
    /// each other. Declared after the plugin's own objects so they are released
    /// only once nothing can call back into them.
    proxies: Option<ConnectionProxyPair>,
    pub(super) host: Vst3HostContext,
    /// Kept alive for the instance's whole life. `None` only for a factory built
    /// in-process by a test.
    _module: Option<Arc<Vst3Module>>,
    name: String,
    /// Whether the factory calls this class an instrument. Read once here,
    /// because the factory is only in hand while the instance is being created
    /// and the audio thread may not walk a class list.
    is_instrument: bool,
}

// SAFETY: the fields are COM pointers this struct owns (released in `Drop`),
// the host context and the module `Arc`. VST3 binds lifecycle calls to the
// host's main thread, which this type does not enforce: it holds because the
// embedding host constructs and drops every instance on its UI thread and
// otherwise reaches it only through its owner's exclusive access seam.
unsafe impl Send for Vst3Instance {}
// SAFETY: `&self` methods call into the plugin (`accepts_midi`, the state and
// connection calls), so shared access from two threads at once is not sound
// from this type alone. It holds because its only holders — a `Vst3Wrapper`
// behind the embedding host's access seam, or the scanner on its own thread —
// never share one across threads concurrently.
unsafe impl Sync for Vst3Instance {}

impl Vst3Instance {
    /// Open a bundle and instantiate the class the descriptor names, without
    /// activating it.
    ///
    /// `descriptor_id` is the class CID as 32 hex characters, which is what the
    /// scanner publishes and what a saved project stores.
    pub fn open(bundle_path: &Path, descriptor_id: &str) -> Result<Self, Vst3Error> {
        let class_id = parse_class_id(descriptor_id)?;
        let host = Vst3HostContext::new();
        let module = Vst3Module::open(bundle_path)?;

        // The factory is the only authority on which classes a bundle carries.
        // A bundle's class-description metadata is an unsigned side-car, so a
        // CID read from it may name a class this binary does not implement — or
        // one that belongs to somebody else's plugin, which is how an
        // early-ranked copy evicts the genuine registration of the plugin it
        // names.
        if !factory_declares_class(module.factory(), &class_id) {
            return Err(Vst3Error::ClassNotImplemented {
                bundle: bundle_path.to_path_buf(),
                descriptor_id: descriptor_id.to_string(),
            });
        }

        let name = class_name(module.factory(), &class_id)
            .unwrap_or_else(|| bundle_name(bundle_path).to_string());
        let factory = module.factory().clone();
        Self::create(Some(module), &factory, host, &class_id, &name)
    }

    /// Instantiate against an already-obtained factory.
    ///
    /// Separate from [`Vst3Instance::open`] so the whole instantiation path is
    /// reachable from a test with an in-process factory — no VST3 binary on
    /// disk, which CI does not have and must not execute.
    pub fn create(
        module: Option<Arc<Vst3Module>>,
        factory: &ComPtr<IPluginFactory>,
        host: Vst3HostContext,
        class_id: &TUID,
        name: &str,
    ) -> Result<Self, Vst3Error> {
        let component = create_component(factory, class_id, name)?;

        // SAFETY: `component` was just created by the factory and has not been
        // initialised. A failed `initialize` is released without `terminate` —
        // the plugin never reached the state `terminate` undoes.
        unsafe {
            if component.initialize(host.as_unknown()) != kResultOk {
                return Err(Vst3Error::InitializeRefused {
                    name: name.to_string(),
                });
            }
        }

        let mut instance = Self {
            controller_connection: None,
            component_connection: None,
            controller: None,
            component,
            controller_is_component: false,
            proxies: None,
            host,
            _module: module,
            name: name.to_string(),
            is_instrument: class_is_instrument(factory, class_id),
        };
        instance.attach_controller(factory);
        Ok(instance)
    }

    pub fn component(&self) -> &ComPtr<IComponent> {
        &self.component
    }

    pub fn controller(&self) -> Option<&ComPtr<IEditController>> {
        self.controller.as_ref()
    }

    pub fn name(&self) -> &str {
        &self.name
    }

    /// Whether the factory calls this class an instrument, as read at creation.
    pub fn is_instrument(&self) -> bool {
        self.is_instrument
    }

    /// Whether the plugin declares an event input bus.
    ///
    /// The only honest answer to "does this accept MIDI": VST3 states it in the
    /// plugin's own bus declaration, so nothing here has to assume.
    pub fn accepts_midi(&self) -> bool {
        // SAFETY: the component is live and initialised.
        unsafe {
            self.component.getBusCount(
                MediaTypes_::kEvent as int32,
                BusDirections_::kInput as int32,
            ) > 0
        }
    }

    /// Find the plugin's edit controller and wire it to the component.
    ///
    /// A combined class answers `queryInterface` for `IEditController` on the
    /// component itself; only when it does not does the paired controller class
    /// get created, initialised and connected. Asking the component first is the
    /// order the SDK's own host uses, and it is what keeps a combined class from
    /// being initialised twice — which a plugin is entitled to treat as a fault.
    ///
    /// A plugin with no controller is legal: it has no parameters and no editor,
    /// so failing to find one is not an error.
    fn attach_controller(&mut self, factory: &ComPtr<IPluginFactory>) {
        if let Some(controller) = self.component.cast::<IEditController>() {
            self.controller_is_component = true;
            self.controller = Some(controller);
            self.set_component_handler();
            return;
        }

        let Some(controller_class) = self.controller_class_id() else {
            return;
        };
        let Ok(controller) = create_controller(factory, &controller_class, &self.name) else {
            return;
        };

        // SAFETY: freshly created, not yet initialised. On refusal it is dropped
        // without `terminate`, which it never earned.
        unsafe {
            if controller.initialize(self.host.as_unknown()) != kResultOk {
                return;
            }
        }

        self.controller = Some(controller);
        self.set_component_handler();
        self.connect_component_and_controller();
        self.show_controller_the_processor_state();
    }

    /// Hand the controller the processor's current state, once, at
    /// instantiation.
    ///
    /// The SDK's own host does this immediately after connecting the two halves,
    /// and for a split plugin it is the only thing that agrees them: the
    /// controller boots on its parameter defaults, while the component boots on
    /// whatever state it restored or was built with. Skipping it opens the
    /// editor on values the processor is not using.
    ///
    /// A combined class already is the component, so there is nothing to carry
    /// across and asking it to read its own state back is work with no effect.
    fn show_controller_the_processor_state(&self) {
        if self.controller_is_component {
            return;
        }
        let Some(controller) = &self.controller else {
            return;
        };
        // SAFETY: control path only; both objects are live and initialised.
        let Some(processor_state) = read_chunk(|stream| unsafe { self.component.getState(stream) })
        else {
            return;
        };
        // SAFETY: control path only; the controller is live and initialised, and
        // `stream` is the host stream `write_chunk` keeps alive for the call.
        write_chunk(&processor_state, |stream| unsafe {
            controller.setComponentState(stream)
        });
    }

    fn controller_class_id(&self) -> Option<TUID> {
        let mut class_id: TUID = [0; 16];
        // SAFETY: `component` is live and initialised; `class_id` is a valid out
        // parameter of exactly the declared size.
        let result = unsafe { self.component.getControllerClassId(&mut class_id) };
        (result == kResultOk).then_some(class_id)
    }

    fn set_component_handler(&self) {
        let Some(controller) = &self.controller else {
            return;
        };
        // SAFETY: the handler is owned by `self.host`, which outlives every
        // plugin object in field order, and the pointer is borrowed rather than
        // owned so the plugin's own retain governs its lifetime.
        unsafe {
            controller.setComponentHandler(self.host.component_handler());
        }
    }

    /// Put the host between the component's and the controller's connection
    /// points.
    ///
    /// A split plugin talks to itself across this pair, and a plugin whose
    /// halves are never connected loses every processor-to-editor update — the
    /// classic symptom being an editor whose meters never move. Connecting them
    /// to *each other* is the other failure: `notify` then runs the peer's code
    /// on whichever thread raised the message, and a processor that reports a
    /// meter level from inside `process` would run controller code on the audio
    /// thread.
    ///
    /// So each half is connected to a host object that owns the delivery
    /// decision instead, which is what the SDK's own connection proxy exists
    /// for. Every message is parked and handed on by
    /// [`Vst3Wrapper::deliver_deferred_messages`]: the host cannot tell which
    /// thread a plugin called from, and parking costs one control-path hop
    /// where guessing costs the audio thread.
    fn connect_component_and_controller(&mut self) {
        let Some(controller) = &self.controller else {
            return;
        };
        let (Some(component_point), Some(controller_point)) = (
            self.component.cast::<IConnectionPoint>(),
            controller.cast::<IConnectionPoint>(),
        ) else {
            return;
        };
        let Some(proxies) = ConnectionProxyPair::new(Arc::clone(&self.host.state)) else {
            return;
        };

        // SAFETY: `component_point` is a live reference on the component this
        // instance owns, and the proxy outlives it (field order).
        unsafe { component_point.connect(proxies.for_component.as_ptr()) };
        // SAFETY: `controller_point` is a live reference on the controller this
        // instance owns, and the proxy outlives it (field order).
        unsafe { controller_point.connect(proxies.for_controller.as_ptr()) };
        self.component_connection = Some(component_point);
        self.controller_connection = Some(controller_point);
        self.proxies = Some(proxies);
    }
}

impl Drop for Vst3Instance {
    fn drop(&mut self) {
        // The order below is the reverse of construction, which is what VST3
        // requires; every object is live until the fields drop after this body.
        if let Some(proxies) = &self.proxies {
            if let Some(component_point) = self.component_connection.as_ref() {
                // SAFETY: the component's connection point is retained by this
                // field, and the proxy it was connected to is still alive.
                unsafe { component_point.disconnect(proxies.for_component.as_ptr()) };
            }
            if let Some(controller_point) = self.controller_connection.as_ref() {
                // SAFETY: the controller's connection point is retained by this
                // field, and the proxy it was connected to is still alive.
                unsafe { controller_point.disconnect(proxies.for_controller.as_ptr()) };
            }
        }

        if let Some(controller) = &self.controller {
            // SAFETY: the controller is retained by this field; null is how VST3
            // clears the handler so the plugin stops calling back into it.
            unsafe { controller.setComponentHandler(ptr::null_mut()) };
            if !self.controller_is_component {
                // SAFETY: a separate controller is initialised only once, in
                // `attach_controller`, and this is its one matching `terminate`.
                unsafe { controller.terminate() };
            }
        }
        // SAFETY: `create` stores the component only after `initialize`
        // succeeded, and this is its one matching `terminate`.
        unsafe { self.component.terminate() };
    }
}

/// An activated choice, with the previous configuration held until graph
/// publication accepts it. Bus rows never leave the format wrapper.
pub struct PreparedVst3Detector {
    pub(super) identity: Vst3LiveAudioPortId,
    pub(super) rollback: Option<DetectorConfiguration>,
}

impl PreparedVst3Detector {
    pub fn identity(&self) -> Vst3LiveAudioPortId {
        self.identity
    }
}

pub(super) struct DetectorConfiguration {
    pub(super) row: Option<usize>,
    pub(super) latency: u32,
}

/// An activated VST3 auxiliary output choice, with rollback metadata held
/// until graph publication accepts it.
pub struct PreparedVst3AuxOutput {
    pub(super) binding: Vst3AuxOutputBinding,
    pub(super) layout_generation: u64,
    pub(super) row: usize,
    pub(super) rollback: Option<AuxOutputRollback>,
}

impl PreparedVst3AuxOutput {
    pub fn binding(&self) -> Vst3AuxOutputBinding {
        self.binding
    }

    pub fn layout_generation(&self) -> u64 {
        self.layout_generation
    }

    pub fn row(&self) -> usize {
        self.row
    }
}

pub(super) struct AuxOutputRollback {
    pub(super) row: usize,
    pub(super) slot: usize,
    pub(super) latency: u32,
    pub(super) previous_aux_outputs:
        [Option<super::wrapper::ActiveVst3AuxOutput>; super::wrapper::MAX_VST3_AUX_OUTPUTS],
}

fn create_component(
    factory: &ComPtr<IPluginFactory>,
    class_id: &TUID,
    name: &str,
) -> Result<ComPtr<IComponent>, Vst3Error> {
    let mut object: *mut std::ffi::c_void = ptr::null_mut();
    let iid = crate::vst3_host::tuid_from_guid(&IComponent::IID);
    // SAFETY: the `ComPtr` holds a reference on a live factory; `class_id` and
    // `iid` are live 16-byte locals, and `object` is a live out-parameter.
    if unsafe { factory.createInstance(class_id.as_ptr(), iid.as_ptr(), &mut object) } != kResultOk
    {
        return Err(Vst3Error::FactoryRefusedComponent {
            name: name.to_string(),
        });
    }
    // SAFETY: a successful `createInstance` for `IComponent::IID` leaves in
    // `object` null or an owned `IComponent` reference, adopted here exactly once.
    unsafe { ComPtr::from_raw(object as *mut IComponent) }.ok_or_else(|| Vst3Error::NoComponent {
        name: name.to_string(),
    })
}

fn create_controller(
    factory: &ComPtr<IPluginFactory>,
    class_id: &TUID,
    name: &str,
) -> Result<ComPtr<IEditController>, Vst3Error> {
    let mut object: *mut std::ffi::c_void = ptr::null_mut();
    let iid = crate::vst3_host::tuid_from_guid(&IEditController::IID);
    // SAFETY: the `ComPtr` holds a reference on a live factory; `class_id` and
    // `iid` are live 16-byte locals, and `object` is a live out-parameter.
    if unsafe { factory.createInstance(class_id.as_ptr(), iid.as_ptr(), &mut object) } != kResultOk
    {
        return Err(Vst3Error::FactoryRefusedController {
            name: name.to_string(),
        });
    }
    // SAFETY: a successful `createInstance` for `IEditController::IID` leaves in
    // `object` null or an owned `IEditController` reference, adopted here once.
    unsafe { ComPtr::from_raw(object as *mut IEditController) }.ok_or_else(|| {
        Vst3Error::NoController {
            name: name.to_string(),
        }
    })
}
