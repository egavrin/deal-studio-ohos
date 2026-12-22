//! The HiAI Foundation runtime forward for the Laya batched serving graph.
//!
//! The graph (tools/local-jev/hiai-gen.py --batched B) is a fixed-shape
//! model: B question slots, each padded to the fixed `seq`. It takes three
//! inputs in declaration order -- the raw token embeddings [B*seq, 768], the
//! padding mask [B, seq, seq] and the type-embedding addend [B*seq, 768] --
//! and returns the hidden states [B*seq, 768] after the encoder, the final
//! norm, the type add and the two head layers. The host (the Rust engine)
//! does the tokenizer, the embedding lookup, the type add and the marker
//! scorer; this module replaces only the candle forward.
//!
//! All entry points are dlopen'd from /system/lib64/platformsdk/libhiai.so:
//! no link-time dependency, and a missing library degrades to the CPU path.

use std::ffi::CString;
use std::path::Path;

type CStatus = i32;
type CBool = i32;

#[repr(C)]
struct CTensorDesc;
#[repr(C)]
struct CTensorBuffer;
#[repr(C)]
struct BuildOptions;
#[repr(C)]
struct InitOptions;
#[repr(C)]
struct ModelManager;
#[repr(C)]
struct BuiltModel;
#[repr(C)]
struct DynShapeConfig;

const HIAI_OK: CStatus = 0;

macro_rules! sym {
    ($lib:expr, $name:literal, $ty:ty) => {{
        let ptr = libc::dlsym($lib, concat!($name, "\0").as_ptr() as *const libc::c_char);
        if ptr.is_null() {
            None
        } else {
            Some(core::mem::transmute::<*mut core::ffi::c_void, $ty>(ptr))
        }
    }};
}

pub struct NpuForward {
    #[allow(dead_code)]
    lib: *mut libc::c_void,
    bopts_create: unsafe extern "C" fn() -> *mut BuildOptions,
    iopts_create: unsafe extern "C" fn() -> *mut InitOptions,
    mgr_create: unsafe extern "C" fn() -> *mut ModelManager,
    build: unsafe extern "C" fn(*const BuildOptions, *const i8, *const u8, usize, *mut *mut BuiltModel) -> CStatus,
    init: unsafe extern "C" fn(*mut ModelManager, *const InitOptions, *const BuiltModel, *const ()) -> CStatus,
    get_in_desc: unsafe extern "C" fn(*const BuiltModel, usize) -> *mut CTensorDesc,
    get_out_desc: unsafe extern "C" fn(*const BuiltModel, usize) -> *mut CTensorDesc,
    buf_create: unsafe extern "C" fn(*const CTensorDesc) -> *mut CTensorBuffer,
    buf_data: unsafe extern "C" fn(*const CTensorBuffer) -> *mut core::ffi::c_void,
    element_num: unsafe extern "C" fn(*const CTensorDesc) -> usize,
    run: unsafe extern "C" fn(*mut ModelManager, *mut *mut CTensorBuffer, i32, *mut *mut CTensorBuffer, i32) -> CStatus,
    save_to_file: Option<unsafe extern "C" fn(*const BuiltModel, *const i8) -> CStatus>,
    restore_from_file: Option<unsafe extern "C" fn(*const i8) -> *mut BuiltModel>,
    get_in_num: unsafe extern "C" fn(*const BuiltModel) -> usize,
    mgr_deinit: unsafe extern "C" fn(*mut ModelManager) -> CStatus,
    mgr_destroy: unsafe extern "C" fn(*mut ModelManager),
    built_destroy: unsafe extern "C" fn(*mut BuiltModel),
    built: *mut BuiltModel,
    mgr: *mut ModelManager,
    inputs: Vec<*mut CTensorBuffer>,
    output: *mut CTensorBuffer,
    pub batch: usize,
    pub seq: usize,
    pub dim: usize,
}

// The tensors are owned by the model manager's lifetime; Send is safe: all
// calls are serialized by the engine mutex.
unsafe impl Send for NpuForward {}

impl NpuForward {
    /// Load the graph bytes and compile once. `None` on any failure: the
    /// caller falls back to the candle CPU path.
    pub fn try_new(model_path: &Path, batch: usize, seq: usize, dim: usize) -> Option<Self> {
        let log = model_path.with_extension("buildlog");
        let note = |text: &str| {
            use std::io::Write;
            if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(&log) {
                let _ = writeln!(f, "{}", text);
            }
        };
        note(&format!("try_new batch={} seq={} dim={} path={}",
            batch, seq, dim, model_path.display()));
        // The .pb is read lazily: the .compiled restore is tried first (the
        // .pb is deleted after a successful compile -- the restore path must
        // not require it).
        let name = CString::new("laya_npu").ok()?;
        unsafe {
            let lib = libc::dlopen(
                b"/system/lib64/platformsdk/libhiai.so\0".as_ptr() as *const libc::c_char,
                libc::RTLD_NOW,
            );
            if lib.is_null() {
                note("dlopen failed");
                return None;
            }
            let bopts_create = sym!(lib, "HIAI_MR_ModelBuildOptions_Create", unsafe extern "C" fn() -> *mut BuildOptions)?;
            let iopts_create = sym!(lib, "HIAI_MR_ModelInitOptions_Create", unsafe extern "C" fn() -> *mut InitOptions)?;
            let mgr_create = sym!(lib, "HIAI_MR_ModelManager_Create", unsafe extern "C" fn() -> *mut ModelManager)?;
            let get_in_num = sym!(lib, "HIAI_MR_BuiltModel_GetInputTensorNum", unsafe extern "C" fn(*const BuiltModel) -> usize)?;
            let mgr_deinit = sym!(lib, "HIAI_MR_ModelManager_Deinit", unsafe extern "C" fn(*mut ModelManager) -> CStatus)?;
            let mgr_destroy = sym!(lib, "HIAI_MR_ModelManager_Destroy", unsafe extern "C" fn(*mut ModelManager))?;
            let built_destroy = sym!(lib, "HIAI_MR_BuiltModel_Destroy", unsafe extern "C" fn(*mut BuiltModel))?;
            let build = sym!(lib, "HIAI_MR_ModelBuilder_Build", unsafe extern "C" fn(*const BuildOptions, *const i8, *const u8, usize, *mut *mut BuiltModel) -> CStatus)?;
            let init = sym!(lib, "HIAI_MR_ModelManager_Init", unsafe extern "C" fn(*mut ModelManager, *const InitOptions, *const BuiltModel, *const ()) -> CStatus)?;
            let get_in_desc = sym!(lib, "HIAI_MR_BuiltModel_GetInputTensorDesc", unsafe extern "C" fn(*const BuiltModel, usize) -> *mut CTensorDesc)?;
            let get_out_desc = sym!(lib, "HIAI_MR_BuiltModel_GetOutputTensorDesc", unsafe extern "C" fn(*const BuiltModel, usize) -> *mut CTensorDesc)?;
            let buf_create = sym!(lib, "HIAI_MR_NDTensorBuffer_CreateFromNDTensorDesc", unsafe extern "C" fn(*const CTensorDesc) -> *mut CTensorBuffer)?;
            let buf_data = sym!(lib, "HIAI_MR_NDTensorBuffer_GetData", unsafe extern "C" fn(*const CTensorBuffer) -> *mut core::ffi::c_void)?;
            // This phone's libhiai exports HIAI_NDTensorDesc_GetElementNum; the
            // SDK headers (and other runtimes) name it GetTotalDimNum. Take
            // whichever resolves -- a missing one here is what silently killed
            // the whole NPU path before the first build was ever attempted.
            let element_num = sym!(lib, "HIAI_NDTensorDesc_GetElementNum", unsafe extern "C" fn(*const CTensorDesc) -> usize)
                .or_else(|| sym!(lib, "HIAI_NDTensorDesc_GetTotalDimNum", unsafe extern "C" fn(*const CTensorDesc) -> usize))?;
            let run = sym!(lib, "HIAI_MR_ModelManager_Run", unsafe extern "C" fn(*mut ModelManager, *mut *mut CTensorBuffer, i32, *mut *mut CTensorBuffer, i32) -> CStatus)?;

            let save_to_file = sym!(lib, "HIAI_MR_BuiltModel_SaveToFile", unsafe extern "C" fn(*const BuiltModel, *const i8) -> CStatus);
            // Dynamic-shape build (the SDK headers expose it; the runtime
            // either has it or these resolve to None and the plain build runs):
            // enables -1 dims on the graph's Data inputs, with a per-shape
            // build cache on the device.
            let dyn_create = sym!(lib, "HIAI_MR_DynamicShapeConfig_Create", unsafe extern "C" fn() -> *mut DynShapeConfig);
            let dyn_enable = sym!(lib, "HIAI_MR_DynamicShapeConfig_SetEnableMode", unsafe extern "C" fn(*mut DynShapeConfig, i32));
            let dyn_max = sym!(lib, "HIAI_MR_DynamicShapeConfig_SetMaxCacheNum", unsafe extern "C" fn(*mut DynShapeConfig, usize));
            let dyn_cache = sym!(lib, "HIAI_MR_DynamicShapeConfig_SetCacheMode", unsafe extern "C" fn(*mut DynShapeConfig, i32));
            let bopts_dyn = sym!(lib, "HIAI_MR_ModelBuildOptions_SetDynamicShapeConfig", unsafe extern "C" fn(*mut BuildOptions, *mut DynShapeConfig));
            let buf_create_size = sym!(lib, "HIAI_MR_NDTensorBuffer_CreateFromSize", unsafe extern "C" fn(*const CTensorDesc, usize) -> *mut CTensorBuffer);
            // FP32 compute: the default (unset) precision mode runs the graph
            // in F16 activations, which drifts ~0.01 logits per encoder layer
            // from candle and collapses the margin by layer 22 (measured with
            // output-tap graphs). The device exports the option; PRESENT.
            let set_precision = sym!(lib, "HIAI_MR_ModelBuildOptions_SetPrecisionModeOption", unsafe extern "C" fn(*mut BuildOptions, i32) -> CStatus);
            let get_dim = sym!(lib, "HIAI_NDTensorDesc_GetDim", unsafe extern "C" fn(*const CTensorDesc, usize) -> i32);
            let dim_num = sym!(lib, "HIAI_NDTensorDesc_GetDimNum", unsafe extern "C" fn(*const CTensorDesc) -> usize);
            let restore_from_file = sym!(lib, "HIAI_MR_BuiltModel_RestoreFromFile", unsafe extern "C" fn(*const i8) -> *mut BuiltModel);
            // Model persistence: a previously-compiled model skips the
            // on-device compile. The cache file lives beside the graph.
            let cache = model_path.with_extension("compiled");
            let mut built: *mut BuiltModel = core::ptr::null_mut();
            if let Some(restore) = restore_from_file {
                if let Ok(cname) = CString::new(cache.to_string_lossy().as_bytes().to_vec()) {
                    note(&format!("restore attempt: {}", cache.display()));
                    let restored = restore(cname.as_ptr() as *const i8);
                    if !restored.is_null() {
                        built = restored;
                        note("compiled restored (no .pb read)");
                    } else {
                        note("restore returned null");
                    }
                }
            }
            if built.is_null() {
                // The .pb is needed only now (the build path): read it lazily.
                let bytes = match std::fs::read(model_path) {
                    Ok(b) => b,
                    Err(e) => { note(&format!("read failed: {}", e)); return None; }
                };
                // The plain build first: a static graph must keep today's
                // behaviour byte for byte. Only a graph the plain compiler
                // rejects (the -1-dim dynamic form) retries with the
                // DynamicShapeConfig attached.
                let plain = bopts_create();
                if let Some(setp) = set_precision {
                    setp(plain, 0); // HIAI_PRECISION_MODE_FP32
                }
                let plain_status = build(plain, name.as_ptr() as *const i8, bytes.as_ptr(), bytes.len(), &mut built);
                if plain_status != HIAI_OK {
                    note(&format!("plain build status {}", plain_status));
                    built = core::ptr::null_mut();
                    let retry = bopts_create();
                    let mut ok = false;
                    if let (Some(create), Some(enable), Some(max), Some(cache), Some(attach)) =
                        (dyn_create, dyn_enable, dyn_max, dyn_cache, bopts_dyn)
                    {
                        let cfg = create();
                        if !cfg.is_null() {
                            enable(cfg, 1); // HIAI_DYNAMIC_SHAPE_ENABLE
                            max(cfg, 8);
                            cache(cfg, 0); // HIAI_DYNAMIC_SHAPE_CACHE_BUILDED_MODEL
                            attach(retry, cfg);
                            let dyn_status = build(retry, name.as_ptr() as *const i8, bytes.as_ptr(), bytes.len(), &mut built);
                            note(&format!("dynamic build status {}", dyn_status));
                            if dyn_status == HIAI_OK {
                                ok = true;
                            }
                        }
                    }
                    if !ok {
                        note("both builds failed");
                        return None;
                    }
                } else {
                    note(&format!("plain build ok ({} bytes)", bytes.len()));
                }
                // Save the compiled form so the next cold start skips the
                // build, then delete the .pb copy: the restore path needs
                // only the .compiled, and the registration re-lands the .pb
                // from the rawfile if the .compiled is ever lost. The
                // on-disk cost stays at HAP + .compiled, not
                // HAP + .pb + .compiled (-320 MB for the full B=8 graph).
                if let Some(save) = save_to_file {
                    if let Ok(cname) = CString::new(cache.to_string_lossy().as_bytes().to_vec()) {
                        if save(built, cname.as_ptr() as *const i8) == HIAI_OK {
                            let _ = std::fs::remove_file(model_path);
                            note("pb removed (the .compiled supersedes it)");
                        }
                    }
                }
            }
            let mgr = mgr_create();
            let iopts = iopts_create();
            let init_status = init(mgr, iopts, built, core::ptr::null());
            if init_status != HIAI_OK {
                note(&format!("init status {}", init_status));
                return None;
            }

            // Three inputs in declaration order: emb, pmask, tadd. A desc with
            // a -1 dim (the dynamic-shape build) cannot size its own buffer:
            // CreateFromSize with the bytes the spec says this bucket runs at.
            let dynamic = |desc: *const CTensorDesc| -> bool {
                match (get_dim, dim_num) {
                    (Some(gd), Some(dn)) => {
                        let n = dn(desc);
                        (0..n).any(|i| gd(desc, i) < 0)
                    }
                    _ => false,
                }
            };
            // The graphs declare two inputs (emb, pmask -- a split's part
            // 'a') or three (+ tadd); the buffer creation follows the
            // DECLARED count (a fixed 3-loop grabs a garbage desc for the
            // absent third input and the run then fails silently).
            let n_declared = (get_in_num)(built);
            note(&format!("declared inputs: {}", n_declared));
            let expected = [batch * seq * dim * 4, batch * seq * seq * 4, batch * seq * dim * 4];
            let mut inputs = Vec::new();
            for k in 0..n_declared.min(3) {
                let desc = get_in_desc(built, k);
                if desc.is_null() {
                    return None;
                }
                let buf = if dynamic(desc) {
                    match buf_create_size {
                        Some(f) => f(desc, expected[k]),
                        None => core::ptr::null_mut(),
                    }
                } else {
                    buf_create(desc)
                };
                if buf.is_null() {
                    note(&format!("input buffer {} null (dynamic={})", k, dynamic(desc)));
                    return None;
                }
                inputs.push(buf);
            }
            let out_desc = get_out_desc(built, 0);
            if out_desc.is_null() {
                return None;
            }
            let output = if dynamic(out_desc) {
                match buf_create_size {
                    Some(f) => f(out_desc, batch * seq * dim * 4),
                    None => core::ptr::null_mut(),
                }
            } else {
                buf_create(out_desc)
            };
            if output.is_null() {
                return None;
            }
            if !dynamic(out_desc) {
                let n_out = element_num(out_desc);
                if n_out != batch * seq * dim {
                    note(&format!("output elements {} != {}", n_out, batch * seq * dim));
                    return None;
                }
            }
            note("compiled and ready");
            Some(NpuForward {
                lib, bopts_create, iopts_create, mgr_create, build, init,
                get_in_desc, get_out_desc, buf_create, buf_data, element_num, run,
                save_to_file, restore_from_file, get_in_num,
                mgr_deinit, mgr_destroy, built_destroy,
                built, mgr, inputs, output, batch, seq, dim,
            })
        }
    }

    /// One forward: the three inputs and the output are already-sized
    /// buffers (slice lengths are validated). Returns the hidden states
    /// [batch*seq, dim] or None on failure (the caller falls back).
    pub fn forward(&self, emb: &[f32], pmask: &[f32], tadd: &[f32]) -> Option<Vec<f32>> {
        let bs = self.batch * self.seq;
        if emb.len() != bs * self.dim || pmask.len() != self.batch * self.seq * self.seq {
            return None;
        }
        // The graphs declare two inputs (emb, pmask -- a split's part 'a') or
        // three (+ tadd); the feed adapts to the declared count.
        let n_in = self.inputs.len();
        if n_in == 3 && tadd.len() != bs * self.dim {
            return None;
        }
        // The probes are marker-gated (filesDir: npu-profile): inert by
        // default -- the lean serving path does no per-invocation I/O. With
        // the marker: the run/readback ms, the output fingerprint, and (once)
        // the input dump -- the offline-replay instrument that found the
        // optimization boundary.
        let probe = std::path::Path::new("/data/storage/el2/base/haps/entry/files/npu-profile").exists();
        let log = std::path::PathBuf::from("/data/storage/el2/base/haps/entry/files/hiai-graph-192.buildlog");
        let dump = std::path::Path::new("/data/storage/el2/base/haps/entry/files/npu-input-dump.bin");
        if probe && !dump.exists() {
            let mut all = Vec::with_capacity((emb.len() + pmask.len() + tadd.len()) * 4);
            for src in [emb, pmask, tadd] {
                for v in src {
                    all.extend_from_slice(&v.to_le_bytes());
                }
            }
            let _ = std::fs::write(dump, &all);
        }
        let t0 = std::time::Instant::now();
        unsafe {
            let dsts: Vec<_> = self.inputs.iter().map(|b| (self.buf_data)(*b)).collect();
            core::ptr::copy_nonoverlapping(emb.as_ptr(), dsts[0] as *mut f32, emb.len());
            core::ptr::copy_nonoverlapping(pmask.as_ptr(), dsts[1] as *mut f32, pmask.len());
            if n_in == 3 {
                core::ptr::copy_nonoverlapping(tadd.as_ptr(), dsts[2] as *mut f32, tadd.len());
            }
            let feed_ms = t0.elapsed().as_millis();
            let mut tin: Vec<_> = self.inputs.clone();
            let mut tout = [self.output];
            let t1 = std::time::Instant::now();
            if (self.run)(self.mgr, tin.as_mut_ptr(), tin.len() as i32, tout.as_mut_ptr(), 1) != HIAI_OK {
                return None;
            }
            let run_ms = t1.elapsed().as_millis();
            let out_ptr = (self.buf_data)(self.output) as *const f32;
            let n = bs * self.dim;
            let out = core::slice::from_raw_parts(out_ptr, n).to_vec();
            // THE DOUBLE-RUN PROBE: run the same graph again on the same
            // inputs and compare -- a deterministic engine must return the
            // identical output; a divergence means the runs interfere (an
            // async/race inside the runtime, not a two-manager issue).
            let probe_again = probe;
            let second_asum = if probe_again {
                let mut tin2: Vec<_> = self.inputs.clone();
                let mut tout2 = [self.output];
                if (self.run)(self.mgr, tin2.as_mut_ptr(), tin2.len() as i32, tout2.as_mut_ptr(), 1) != HIAI_OK {
                    -1.0
                } else {
                    let p2 = (self.buf_data)(self.output) as *const f32;
                    let o2 = core::slice::from_raw_parts(p2, n);
                    o2.iter().map(|v| v.abs()).sum()
                }
            } else {
                -1.0
            };
            let t2 = std::time::Instant::now();
            if probe {
                // the output fingerprint: the sum of |x| and the first rows'
                // first values -- a per-invocation determinism probe.
                let asum: f32 = out.iter().map(|v| v.abs()).sum();
                let head4 = format!("{:.4},{:.4},{:.4},{:.4}", out[0], out[self.dim], out[2 * self.dim], out[3 * self.dim]);
                if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(&log) {
                    use std::io::Write;
                    let _ = writeln!(f, "run feed_ms={} run_ms={} read_ms={} rows={} asum={:.3} head4={} second={:.3}", feed_ms, run_ms, t2.elapsed().as_millis(), bs, asum, head4, second_asum);
                }
            }
            Some(out)
        }
    }
}

impl Drop for NpuForward {
    fn drop(&mut self) {
        // The full teardown: the runtime's model memory (the ~2 GB the NPU
        // path holds) is only released when the manager is deinitialized and
        // the built model destroyed. The input/output buffers are owned by
        // the manager's lifetime and destroyed with it.
        unsafe {
            // The input/output buffers are owned by the manager's lifetime --
            // destroying them separately crashes inside the runtime
            // (NDTensorDesc_Destroy on a dangling desc, measured). The manager
            // teardown frees them.
            (self.mgr_deinit)(self.mgr);
            (self.mgr_destroy)(self.mgr);
            (self.built_destroy)(self.built);
            libc::dlclose(self.lib);
        }
    }
}
