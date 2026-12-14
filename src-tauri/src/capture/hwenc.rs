//! The run's picture encoded on the graphics card in this process, as OBS does it: Windows' hardware encoder (NVENC,
//! AMD's or Intel's, through Media Foundation) reads the canvas's NV12 texture where it was drawn, and the encoded
//! pictures go to the run's ffmpeg as an MPEG transport stream (see `ts`), which only puts them into the file and
//! sends them to the servers. Before, each 1440p frame was read back (330 MB a second at 60), sent to ffmpeg over a
//! socket and uploaded to the card again for NVENC.

use super::ts::{ticks, Dts, Ts, LEAD};
use windows::core::{Interface, Result as R, GUID};
use windows::Win32::Foundation::LUID;
use windows::Win32::Graphics::Direct3D11::*;
use windows::Win32::Graphics::Dxgi::Common::{DXGI_FORMAT_R8G8_UNORM, DXGI_FORMAT_R8_UNORM};
use windows::Win32::Graphics::Dxgi::IDXGIDevice;
use windows::Win32::Media::MediaFoundation::*;
use windows::Win32::System::Com::CoTaskMemFree;
use windows::Win32::System::Variant::{VARIANT, VT_UI4, VT_UI8};

pub use super::ts::EncSpec as Spec;

/// A picture to draw: its texture's luma and chroma as render targets.
pub struct Slot {
    sample: IMFSample,
    pub luma: ID3D11RenderTargetView,
    pub chroma: ID3D11RenderTargetView,
}

pub struct Enc {
    mft: IMFTransform,
    events: IMFMediaEventGenerator,
    alloc: IMFVideoSampleAllocatorEx,
    _manager: IMFDXGIDeviceManager,
    ids: (u32, u32),
    need: u32,
    dts: Dts,
    ts: Ts,
    period: i64,
    /// the views of the allocator's textures (by the texture and its index in it)
    views: Vec<(usize, u32, ID3D11RenderTargetView, ID3D11RenderTargetView)>,
    /// which encoder (for the run's messages)
    pub name: String,
    started: bool,
}

// SAFETY: made and used on the canvas's thread only
unsafe impl Send for Enc {}

fn u4(v: u32) -> VARIANT {
    let mut x = VARIANT::default();
    unsafe {
        let a = &mut *x.Anonymous.Anonymous;
        a.vt = VT_UI4;
        a.Anonymous.ulVal = v;
    }
    x
}

fn u8v(v: u64) -> VARIANT {
    let mut x = VARIANT::default();
    unsafe {
        let a = &mut *x.Anonymous.Anonymous;
        a.vt = VT_UI8;
        a.Anonymous.ullVal = v;
    }
    x
}

/// The hardware encoders from NV12 to H.264 (HEVC), best first; those of the card `luid` when given.
unsafe fn enumerate(hevc: bool, luid: Option<LUID>) -> Vec<IMFActivate> {
    let input = MFT_REGISTER_TYPE_INFO { guidMajorType: MFMediaType_Video, guidSubtype: MFVideoFormat_NV12 };
    let output = MFT_REGISTER_TYPE_INFO { guidMajorType: MFMediaType_Video, guidSubtype: if hevc { MFVideoFormat_HEVC } else { MFVideoFormat_H264 } };
    let flags = MFT_ENUM_FLAG_HARDWARE | MFT_ENUM_FLAG_SORTANDFILTER;
    let mut list: *mut Option<IMFActivate> = std::ptr::null_mut();
    let mut n = 0u32;
    let mut ok = false;
    if let Some(l) = luid {
        let mut attrs = None;
        if MFCreateAttributes(&mut attrs, 1).is_ok() {
            if let Some(a) = attrs {
                let bytes: [u8; 8] = std::mem::transmute(l);
                if a.SetBlob(&MFT_ENUM_ADAPTER_LUID, &bytes).is_ok() {
                    ok = MFTEnum2(MFT_CATEGORY_VIDEO_ENCODER, flags, Some(&input), Some(&output), &a, &mut list, &mut n).is_ok();
                }
            }
        }
    }
    if !ok && MFTEnumEx(MFT_CATEGORY_VIDEO_ENCODER, flags, Some(&input), Some(&output), &mut list, &mut n).is_err() {
        return Vec::new();
    }
    let mut out = Vec::new();
    if !list.is_null() {
        for i in 0..n as usize {
            if let Some(a) = std::ptr::read(list.add(i)) {
                out.push(a);
            }
        }
        CoTaskMemFree(Some(list as _));
    }
    out
}

impl Enc {
    /// An encoder for `w`×`h` pictures drawn by `device` (the first of the card's hardware encoders that takes them).
    pub unsafe fn new(device: &ID3D11Device, w: u32, h: u32, spec: &Spec) -> anyhow::Result<Enc> {
        MFStartup(MF_VERSION, MFSTARTUP_NOSOCKET)?;
        let luid = device.cast::<IDXGIDevice>().and_then(|d| d.GetAdapter()).and_then(|a| a.GetDesc()).map(|d| d.AdapterLuid).ok();
        let list = enumerate(spec.hevc, luid);
        if list.is_empty() {
            let _ = MFShutdown();
            anyhow::bail!("no hardware {} encoder", if spec.hevc { "HEVC" } else { "H.264" });
        }
        let mut last = String::new();
        for a in &list {
            match Self::with(a, device, w, h, spec) {
                Ok(e) => return Ok(e),
                Err(e) => last = e.to_string(),
            }
            let _ = a.ShutdownObject();
        }
        let _ = MFShutdown();
        anyhow::bail!("the hardware encoder: {last}")
    }

    unsafe fn with(a: &IMFActivate, device: &ID3D11Device, w: u32, h: u32, spec: &Spec) -> R<Enc> {
        let mut name = String::new();
        let mut len = 0u32;
        let mut p = windows::core::PWSTR::null();
        if a.GetAllocatedString(&MFT_FRIENDLY_NAME_Attribute, &mut p, &mut len).is_ok() {
            name = p.to_string().unwrap_or_default();
            CoTaskMemFree(Some(p.0 as _));
        }
        let mft: IMFTransform = a.ActivateObject()?;
        let attrs = mft.GetAttributes()?;
        // a hardware encoder works asynchronously, and says so only once unlocked
        attrs.SetUINT32(&MF_TRANSFORM_ASYNC_UNLOCK, 1)?;
        let mut token = 0u32;
        let mut manager = None;
        MFCreateDXGIDeviceManager(&mut token, &mut manager)?;
        let manager = manager.ok_or_else(windows::core::Error::empty)?;
        manager.ResetDevice(device, token)?;
        mft.ProcessMessage(MFT_MESSAGE_SET_D3D_MANAGER, manager.as_raw() as usize)?;
        let (mut ni, mut no) = ([0u32], [0u32]);
        let ids = if mft.GetStreamIDs(&mut ni, &mut no).is_ok() { (ni[0], no[0]) } else { (0, 0) };
        // how (before the types: some encoders read it only then): constant quality for a recording, a constant bitrate for servers; a keyframe every two seconds
        let api: ICodecAPI = mft.cast()?;
        let set = |g: &GUID, v: u32| api.SetValue(g, &u4(v));
        match spec.cbr {
            Some(kbps) => {
                set(&CODECAPI_AVEncCommonRateControlMode, eAVEncCommonRateControlMode_CBR.0 as u32)?;
                let _ = set(&CODECAPI_AVEncCommonMeanBitRate, kbps * 1000);
                let _ = set(&CODECAPI_AVEncCommonBufferSize, kbps * 1000);
            }
            None => {
                set(&CODECAPI_AVEncCommonRateControlMode, eAVEncCommonRateControlMode_Quality.0 as u32)?;
                let qp = spec.quality.clamp(1, 51);
                let _ = set(&CODECAPI_AVEncVideoEncodeQP, qp);
            }
        }
        let _ = set(&CODECAPI_AVEncMPVGOPSize, spec.fps.max(1) * 2);
        let _ = set(&CODECAPI_AVEncCommonQualityVsSpeed, spec.effort.min(100));
        let _ = set(&CODECAPI_AVLowLatencyMode, 0);
        let bframes = if spec.bframes > 0 && set(&CODECAPI_AVEncMPVDefaultBPictureCount, spec.bframes).is_ok() { spec.bframes } else { 0 };
        let size = ((w as u64) << 32) | h as u64;
        let rate = ((spec.fps.max(1) as u64) << 32) | 1;
        let out = MFCreateMediaType()?;
        out.SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Video)?;
        out.SetGUID(&MF_MT_SUBTYPE, if spec.hevc { &MFVideoFormat_HEVC } else { &MFVideoFormat_H264 })?;
        out.SetUINT32(&MF_MT_AVG_BITRATE, spec.cbr.unwrap_or(20_000) * 1000)?;
        out.SetUINT64(&MF_MT_FRAME_SIZE, size)?;
        out.SetUINT64(&MF_MT_FRAME_RATE, rate)?;
        out.SetUINT64(&MF_MT_PIXEL_ASPECT_RATIO, (1 << 32) | 1)?;
        out.SetUINT32(&MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive.0 as u32)?;
        out.SetUINT32(&MF_MT_MPEG2_PROFILE, if spec.hevc { eAVEncH265VProfile_Main_420_8.0 as u32 } else { eAVEncH264VProfile_High.0 as u32 })?;
        // BT.709, limited range (as the canvas's conversion makes it)
        let _ = out.SetUINT32(&MF_MT_VIDEO_PRIMARIES, MFVideoPrimaries_BT709.0 as u32);
        let _ = out.SetUINT32(&MF_MT_TRANSFER_FUNCTION, MFVideoTransFunc_709.0 as u32);
        let _ = out.SetUINT32(&MF_MT_YUV_MATRIX, MFVideoTransferMatrix_BT709.0 as u32);
        let _ = out.SetUINT32(&MF_MT_VIDEO_NOMINAL_RANGE, MFNominalRange_16_235.0 as u32);
        mft.SetOutputType(ids.1, &out, 0)?;
        let inp = MFCreateMediaType()?;
        inp.SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Video)?;
        inp.SetGUID(&MF_MT_SUBTYPE, &MFVideoFormat_NV12)?;
        inp.SetUINT64(&MF_MT_FRAME_SIZE, size)?;
        inp.SetUINT64(&MF_MT_FRAME_RATE, rate)?;
        inp.SetUINT64(&MF_MT_PIXEL_ASPECT_RATIO, (1 << 32) | 1)?;
        inp.SetUINT32(&MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive.0 as u32)?;
        mft.SetInputType(ids.0, &inp, 0)?;
        if spec.cbr.is_none() {
            let qp = spec.quality.clamp(1, 51);
            let _ = set(&CODECAPI_AVEncVideoEncodeQP, qp);
            // what this encoder reads (NVIDIA's ignores the one above): the keyframes at it, the others a step or two
            // coarser (as NVENC's constant quality spends its bits)
            let q = qp as u64;
            let _ = api.SetValue(&CODECAPI_AVEncVideoEncodeFrameTypeQP, &u8v(q | (q + 1).min(51) << 16 | (q + 2).min(51) << 32));
        }
        // the pictures it reads: textures of the card's own pool, each back in it once the encoder is done with it
        let mut alloc: Option<IMFVideoSampleAllocatorEx> = None;
        MFCreateVideoSampleAllocatorEx(&IMFVideoSampleAllocatorEx::IID, &mut alloc as *mut _ as *mut *mut core::ffi::c_void)?;
        let alloc = alloc.ok_or_else(windows::core::Error::empty)?;
        alloc.SetDirectXManager(&manager)?;
        let mut aa = None;
        MFCreateAttributes(&mut aa, 2)?;
        let aa = aa.ok_or_else(windows::core::Error::empty)?;
        aa.SetUINT32(&MF_SA_D3D11_BINDFLAGS, (D3D11_BIND_RENDER_TARGET.0 | D3D11_BIND_VIDEO_ENCODER.0) as u32)?;
        if alloc.InitializeSampleAllocatorEx(4, 16, &aa, &inp).is_err() {
            aa.SetUINT32(&MF_SA_D3D11_BINDFLAGS, D3D11_BIND_RENDER_TARGET.0 as u32)?;
            alloc.InitializeSampleAllocatorEx(4, 16, &aa, &inp)?;
        }
        let events: IMFMediaEventGenerator = mft.cast()?;
        mft.ProcessMessage(MFT_MESSAGE_NOTIFY_BEGIN_STREAMING, 0)?;
        mft.ProcessMessage(MFT_MESSAGE_NOTIFY_START_OF_STREAM, 0)?;
        let period = 1_000_000 / spec.fps.max(1) as i64;
        Ok(Enc { mft, events, alloc, _manager: manager, ids, need: 0, dts: Dts::new(period, bframes), ts: Ts::new(spec.hevc), period, views: Vec::new(), name, started: false })
    }

    /// The next picture's texture to draw into; none while the encoder takes no more (this picture is skipped).
    pub unsafe fn slot(&mut self, device: &ID3D11Device, out: &mut Vec<u8>) -> R<Option<Slot>> {
        self.poll(out)?;
        if self.need == 0 {
            return Ok(None);
        }
        let sample = match self.alloc.AllocateSample() {
            Ok(s) => s,
            Err(e) if e.code() == MF_E_SAMPLEALLOCATOR_EMPTY => return Ok(None),
            Err(e) => return Err(e),
        };
        let buf: IMFDXGIBuffer = sample.GetBufferByIndex(0)?.cast()?;
        let mut tex: Option<ID3D11Texture2D> = None;
        buf.GetResource(&ID3D11Texture2D::IID, &mut tex as *mut _ as *mut *mut core::ffi::c_void)?;
        let tex = tex.ok_or_else(windows::core::Error::empty)?;
        let index = buf.GetSubresourceIndex().unwrap_or(0);
        let key = tex.as_raw() as usize;
        if !self.views.iter().any(|v| v.0 == key && v.1 == index) {
            let mut d = D3D11_TEXTURE2D_DESC::default();
            tex.GetDesc(&mut d);
            let view = |format| -> R<ID3D11RenderTargetView> {
                let mut v = D3D11_RENDER_TARGET_VIEW_DESC { Format: format, ..Default::default() };
                if d.ArraySize > 1 {
                    v.ViewDimension = D3D11_RTV_DIMENSION_TEXTURE2DARRAY;
                    v.Anonymous.Texture2DArray = D3D11_TEX2D_ARRAY_RTV { MipSlice: 0, FirstArraySlice: index, ArraySize: 1 };
                } else {
                    v.ViewDimension = D3D11_RTV_DIMENSION_TEXTURE2D;
                }
                let mut r = None;
                device.CreateRenderTargetView(&tex, Some(&v), Some(&mut r))?;
                r.ok_or_else(windows::core::Error::empty)
            };
            self.views.push((key, index, view(DXGI_FORMAT_R8_UNORM)?, view(DXGI_FORMAT_R8G8_UNORM)?));
        }
        let v = self.views.iter().find(|v| v.0 == key && v.1 == index).unwrap();
        Ok(Some(Slot { sample, luma: v.2.clone(), chroma: v.3.clone() }))
    }

    /// The picture drawn into `slot` encoded, shown at `t` (µs on the run's clock).
    pub unsafe fn push(&mut self, slot: Slot, t: i64, out: &mut Vec<u8>) -> R<()> {
        slot.sample.SetSampleTime(t * 10)?;
        slot.sample.SetSampleDuration(self.period * 10)?;
        self.mft.ProcessInput(self.ids.0, &slot.sample, 0)?;
        self.need -= 1;
        self.dts.input(t);
        self.poll(out).map(|_| ())
    }

    /// What the encoder says: pictures it takes, pictures it hands back (onto `out`, as the transport stream).
    unsafe fn poll(&mut self, out: &mut Vec<u8>) -> R<bool> {
        let mut drained = false;
        loop {
            let ev = match self.events.GetEvent(MF_EVENT_FLAG_NO_WAIT) {
                Ok(e) => e,
                Err(e) if e.code() == MF_E_NO_EVENTS_AVAILABLE => return Ok(drained),
                Err(e) => return Err(e),
            };
            let ty = ev.GetType()?;
            if ty == METransformNeedInput.0 as u32 {
                self.need += 1;
            } else if ty == METransformHaveOutput.0 as u32 {
                self.output(out)?;
            } else if ty == METransformDrainComplete.0 as u32 {
                drained = true;
            }
        }
    }

    unsafe fn output(&mut self, out: &mut Vec<u8>) -> R<()> {
        let mut buf = [MFT_OUTPUT_DATA_BUFFER { dwStreamID: self.ids.1, ..Default::default() }];
        let mut status = 0u32;
        let r = self.mft.ProcessOutput(0, &mut buf, &mut status);
        let sample = std::mem::ManuallyDrop::take(&mut buf[0].pSample);
        drop(std::mem::ManuallyDrop::take(&mut buf[0].pEvents));
        match r {
            Ok(()) => {}
            Err(e) if e.code() == MF_E_TRANSFORM_STREAM_CHANGE => {
                // the encoder settled its output's details: taken as it offers them
                let t = self.mft.GetOutputAvailableType(self.ids.1, 0)?;
                return self.mft.SetOutputType(self.ids.1, &t, 0);
            }
            Err(e) if e.code() == MF_E_TRANSFORM_NEED_MORE_INPUT => return Ok(()),
            Err(e) => return Err(e),
        }
        let Some(s) = sample else { return Ok(()) };
        let pts = s.GetSampleTime()? / 10;
        let key = s.GetUINT32(&MFSampleExtension_CleanPoint).unwrap_or(0) != 0;
        let dts = self.dts.output(pts);
        let b = s.ConvertToContiguousBuffer()?;
        let mut p = std::ptr::null_mut();
        let mut len = 0u32;
        b.Lock(&mut p, None, Some(&mut len))?;
        let data = std::slice::from_raw_parts(p, len as usize);
        // the stream starts with a keyframe (one before it would not decode)
        if key || self.started {
            self.started = true;
            self.ts.picture(out, data, ticks(pts + LEAD), ticks(dts + LEAD), key);
        }
        b.Unlock()?;
        Ok(())
    }

    /// The pictures still in the encoder, onto `out` (at the end of the run).
    pub unsafe fn finish(&mut self, out: &mut Vec<u8>) {
        let _ = self.mft.ProcessMessage(MFT_MESSAGE_NOTIFY_END_OF_STREAM, 0);
        if self.mft.ProcessMessage(MFT_MESSAGE_COMMAND_DRAIN, 0).is_ok() {
            let until = std::time::Instant::now() + std::time::Duration::from_secs(2);
            while std::time::Instant::now() < until {
                match self.poll(out) {
                    Ok(true) | Err(_) => break,
                    Ok(false) => std::thread::sleep(std::time::Duration::from_millis(2)),
                }
            }
        }
    }
}

impl Drop for Enc {
    fn drop(&mut self) {
        unsafe {
            let _ = self.mft.ProcessMessage(MFT_MESSAGE_NOTIFY_END_STREAMING, 0);
            if let Ok(s) = self.mft.cast::<IMFShutdown>() {
                let _ = s.Shutdown();
            }
            let _ = self.alloc.UninitializeSampleAllocator();
            let _ = MFShutdown();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use windows::Win32::Foundation::HMODULE;
    use windows::Win32::Graphics::Direct3D::{D3D_DRIVER_TYPE_HARDWARE, D3D_FEATURE_LEVEL_11_0};

    /// Pictures drawn on the card, encoded there and read back by ffmpeg: as many as went in, at their times.
    /// Needs a graphics card with an encoder: `cargo test --lib hardware_encoder -- --ignored`.
    #[test]
    #[ignore]
    fn hardware_encoder() {
        let only_qp: Option<u32> = std::env::var("NV_QP").ok().and_then(|v| v.parse().ok());
        for hevc in [false, true] {
            if only_qp.is_some() && hevc {
                continue;
            }
            unsafe {
                let mut device = None;
                let mut ctx = None;
                D3D11CreateDevice(None, D3D_DRIVER_TYPE_HARDWARE, HMODULE::default(), D3D11_CREATE_DEVICE_BGRA_SUPPORT | D3D11_CREATE_DEVICE_VIDEO_SUPPORT, Some(&[D3D_FEATURE_LEVEL_11_0]), D3D11_SDK_VERSION, Some(&mut device), None, Some(&mut ctx)).unwrap();
                let (device, ctx): (ID3D11Device, ID3D11DeviceContext) = (device.unwrap(), ctx.unwrap());
                let _ = device.cast::<ID3D11Multithread>().map(|m| m.SetMultithreadProtected(true));
                let ctx1: ID3D11DeviceContext1 = ctx.cast().unwrap();
                let (w, h, fps) = (1920, 1080, 60);
                let spec = Spec { hevc, fps, quality: only_qp.unwrap_or(23), cbr: std::env::var("NV_CBR").ok().and_then(|v| v.parse().ok()), effort: 66, bframes: 2 };
                let mut enc = Enc::new(&device, w, h, &spec).unwrap();
                println!("{} encoder: {}", if hevc { "HEVC" } else { "H.264" }, enc.name);
                let mut out = Vec::new();
                let (mut sent, mut skipped) = (0, 0);
                let started = std::time::Instant::now();
                for n in 0..180i64 {
                    let t = n * 1_000_000 / fps as i64;
                    match enc.slot(&device, &mut out).unwrap() {
                        Some(s) => {
                            // a grey that changes, a bar that moves
                            let y = 0.2 + 0.5 * (n % 60) as f32 / 60.0;
                            ctx1.ClearView(&s.luma, &[y, 0.0, 0.0, 0.0], None);
                            let bar = windows::Win32::Foundation::RECT { left: (n * 10 % w as i64) as i32, top: 0, right: (n * 10 % w as i64) as i32 + 64, bottom: h as i32 };
                            ctx1.ClearView(&s.luma, &[0.9, 0.0, 0.0, 0.0], Some(&[bar]));
                            ctx1.ClearView(&s.chroma, &[0.4, 0.6, 0.0, 0.0], None);
                            enc.push(s, t, &mut out).unwrap();
                            sent += 1;
                        }
                        None => skipped += 1,
                    }
                    // as the canvas does: a picture every period
                    let next = started + std::time::Duration::from_micros(((n + 1) * 1_000_000 / fps as i64) as u64);
                    std::thread::sleep(next.saturating_duration_since(std::time::Instant::now()));
                }
                enc.finish(&mut out);
                drop(enc);
                println!("sent {sent}, skipped {skipped}, {} KB", out.len() / 1024);
                assert!(skipped < 10, "the encoder took too few pictures");
                let dir = std::env::temp_dir().join("nv-hwenc");
                let _ = std::fs::create_dir_all(&dir);
                let f = dir.join(if hevc { "t.hevc.ts" } else { "t.h264.ts" });
                std::fs::write(&f, &out).unwrap();
                let probe = std::process::Command::new("ffprobe")
                    .args(["-v", "error", "-select_streams", "v", "-count_frames", "-show_entries", "stream=codec_name,width,height,nb_read_frames:format=duration", "-of", "default=nw=1"])
                    .arg(&f)
                    .output()
                    .unwrap();
                let text = String::from_utf8_lossy(&probe.stdout).to_string() + &String::from_utf8_lossy(&probe.stderr);
                println!("{text}");
                assert!(text.contains(if hevc { "codec_name=hevc" } else { "codec_name=h264" }));
                assert!(text.contains("width=1920") && text.contains("height=1080"));
                let frames: i64 = text.lines().find_map(|l| l.strip_prefix("nb_read_frames=")).and_then(|v| v.trim().parse().ok()).unwrap_or(0);
                assert!((frames - sent as i64).abs() <= 2, "{frames} frames read of {sent}");
                assert!(!text.to_lowercase().contains("error"), "{text}");
            }
        }
    }
}
