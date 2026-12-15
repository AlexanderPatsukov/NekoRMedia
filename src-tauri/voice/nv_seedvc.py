"""NekoRMedia's instant voice engine: a small local server that speaks in a voice copied from a short recording.

The copying is done by Seed-VC (zero-shot voice conversion, https://github.com/Plachtaa/seed-vc, GPL-3.0). Seed-VC is
not part of the app: the person downloads it on demand into engine\\seedvc\\ (its code at a pinned commit, its own venv,
its models), and this script, the app's own, imports it in this separate process only.

The app starts it with that venv's python, the working folder set to Seed-VC's code, NV_SEED_CKPT naming the models'
folder, and --port/--token. It speaks the protocol of nv_voice.py: JSON on POST /<command> on 127.0.0.1 only, and
live_chunk with raw f32 samples both ways. It quits when the app goes away (its process ends; stdin closes off
Windows) or on /shutdown. The app writes it at every start, so an update replaces it.

Two of Seed-VC's models are used: for files the whisper-small one with BigVGAN (better, slower), for the live voice the
small xlsr one with HiFT (made for real time).
"""

import argparse
import json
import math
import os
import pickle
import sys
import threading
import time
import traceback
import types
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

CODE = os.path.abspath(os.getcwd())
HERE = os.path.dirname(os.path.abspath(__file__))
CKPT = os.environ.get("NV_SEED_CKPT") or os.path.join(HERE, "checkpoints")
if CODE not in sys.path:
    sys.path.insert(0, CODE)

# where the install puts each file (relative to CKPT); health says which are missing
FILES = [
    "dit/file.pth",
    "whisper-small/config.json",
    "whisper-small/preprocessor_config.json",
    "whisper-small/model.safetensors",
    "bigvgan/config.json",
    "bigvgan/bigvgan_generator.pt",
    "dit/live.pth",
    "xlsr/config.json",
    "xlsr/preprocessor_config.json",
    "xlsr/pytorch_model.bin",
    "hift/hift.pt",
    "campplus/campplus_cn_common.bin",
]
CONFIGS = {
    "file": os.path.join("configs", "presets", "config_dit_mel_seed_uvit_whisper_small_wavenet.yml"),
    "live": os.path.join("configs", "presets", "config_dit_mel_seed_uvit_xlsr_tiny.yml"),
}

lock = threading.Lock()  # one model at work on the graphics card at a time
jobs = {}  # id -> {"stage", "p", "cancel"}


class Cancelled(Exception):
    pass


def ckpt(rel):
    return os.path.join(CKPT, *rel.split("/"))


def missing():
    return [f for f in FILES if not os.path.isfile(ckpt(f))]


def job_of(args):
    jid = args.get("job") or uuid.uuid4().hex
    return jid, jobs.setdefault(jid, {"stage": "wait", "p": 0.0, "cancel": False})


def step(j, stage, p=0.0):
    if j["cancel"]:
        raise Cancelled()
    j["stage"], j["p"] = stage, p


def gpu():
    """The card for a file job; while the live voice holds it, say so rather than wait for it."""
    if live["st"] is not None:
        raise RuntimeError("liveOn")
    return lock


# ------------------------------------------------------------ loading Seed-VC


def _prepare_imports():
    """Seed-VC's length regulator imports descript-audio-codec for vector quantization, which neither model uses; a
    stand-in keeps that package (and its long list) out of the venv. torch 2.6+ loads checkpoints weights-only: the
    ones that hold more than tensors are loaded the old way, and that is logged."""
    if "dac.nn.quantize" not in sys.modules:
        q = types.ModuleType("dac.nn.quantize")

        class VectorQuantize:  # noqa: D401
            def __init__(self, *a, **k):
                raise RuntimeError("vector quantization is not used by these models")

        q.VectorQuantize = VectorQuantize
        dac, nn = types.ModuleType("dac"), types.ModuleType("dac.nn")
        dac.nn, nn.quantize = nn, q
        sys.modules.update({"dac": dac, "dac.nn": nn, "dac.nn.quantize": q})
    import torch

    if not getattr(torch.load, "_nv", False):
        plain = torch.load

        def load(*a, **k):
            if "weights_only" in k:
                return plain(*a, **k)
            try:
                return plain(*a, weights_only=True, **k)
            except pickle.UnpicklingError:
                print(f"loading {a[0] if a else ''} with full unpickling", flush=True)
                return plain(*a, weights_only=False, **k)

        load._nv = True
        torch.load = load


def device():
    import torch

    return torch.device("cuda" if torch.cuda.is_available() else "cpu")


class Models:
    """One of Seed-VC's two model sets, loaded once and kept."""

    def __init__(self, kind):
        _prepare_imports()
        import torch
        import yaml
        from modules.audio import mel_spectrogram
        from modules.campplus.DTDNN import CAMPPlus
        from modules.commons import build_model, load_checkpoint, recursive_munch

        dev = device()
        self.dev, self.kind = dev, kind
        self.half = dev.type == "cuda"
        with open(os.path.join(CODE, CONFIGS[kind]), "r", encoding="utf-8") as f:
            cfg = yaml.safe_load(f)
        mp = recursive_munch(cfg["model_params"])
        mp.dit_type = "DiT"
        model = build_model(mp, stage="DiT")
        model, _, _, _ = load_checkpoint(model, None, ckpt(f"dit/{kind}.pth"), load_only_params=True, ignore_modules=[], is_distributed=False)
        for k in model:
            model[k].eval()
            model[k].to(dev)
        model.cfm.estimator.setup_caches(max_batch_size=1, max_seq_length=8192)
        self.model = model
        sp = cfg["preprocess_params"]["spect_params"]
        self.sr = int(cfg["preprocess_params"]["sr"])
        self.hop = int(sp["hop_length"])
        mel_args = {
            "n_fft": sp["n_fft"],
            "win_size": sp["win_length"],
            "hop_size": sp["hop_length"],
            "num_mels": sp["n_mels"],
            "sampling_rate": self.sr,
            "fmin": sp.get("fmin", 0),
            "fmax": None if str(sp.get("fmax", "None")) == "None" else 8000,
            "center": False,
        }
        self.to_mel = lambda x: mel_spectrogram(x, **mel_args)

        cam = CAMPPlus(feat_dim=80, embedding_size=192)
        cam.load_state_dict(torch.load(ckpt("campplus/campplus_cn_common.bin"), map_location="cpu"))
        self.campplus = cam.eval().to(dev)

        if mp.vocoder.type == "bigvgan":
            from modules.bigvgan import bigvgan

            v = bigvgan.BigVGAN.from_pretrained(os.path.dirname(ckpt("bigvgan/config.json")), use_cuda_kernel=False)
            v.remove_weight_norm()
            self.vocoder = v.eval().to(dev)
        else:
            from modules.hifigan.f0_predictor import ConvRNNF0Predictor
            from modules.hifigan.generator import HiFTGenerator

            with open(os.path.join(CODE, "configs", "hifigan.yml"), "r", encoding="utf-8") as f:
                hc = yaml.safe_load(f)
            g = HiFTGenerator(**hc["hift"], f0_predictor=ConvRNNF0Predictor(**hc["f0_predictor"]))
            g.load_state_dict(torch.load(ckpt("hift/hift.pt"), map_location="cpu"))
            self.vocoder = g.eval().to(dev)

        tok = mp.speech_tokenizer
        if tok.type == "whisper":
            from transformers import AutoFeatureExtractor, WhisperModel

            where = os.path.dirname(ckpt("whisper-small/config.json"))
            w = WhisperModel.from_pretrained(where, torch_dtype=torch.float16 if self.half else torch.float32).to(dev)
            del w.decoder
            fe = AutoFeatureExtractor.from_pretrained(where)
            self.window = 30  # seconds whisper hears at once

            def semantic(w16):
                x = fe([w16.squeeze(0).cpu().numpy()], return_tensors="pt", return_attention_mask=True, sampling_rate=16000)
                feats = w._mask_input_features(x.input_features, attention_mask=x.attention_mask).to(dev)
                out = w.encoder(feats.to(w.encoder.dtype), head_mask=None, output_attentions=False, output_hidden_states=False, return_dict=True)
                return out.last_hidden_state.float()[:, : w16.size(-1) // 320 + 1]

        else:
            from transformers import Wav2Vec2FeatureExtractor, Wav2Vec2Model

            where = os.path.dirname(ckpt("xlsr/config.json"))
            fe = Wav2Vec2FeatureExtractor.from_pretrained(where)
            m = Wav2Vec2Model.from_pretrained(where)
            m.encoder.layers = m.encoder.layers[: int(tok.output_layer)]
            m = m.to(dev).eval()
            if self.half:
                m = m.half()
            self.window = 0

            def semantic(w16):
                x = fe([w16[i].cpu().numpy() for i in range(len(w16))], return_tensors="pt", return_attention_mask=True, padding=True, sampling_rate=16000).to(dev)
                return m(x.input_values.to(m.dtype)).last_hidden_state.float()

        self.semantic = semantic

    def prompt(self, ref):
        """What the voice is made of, from its recording (a float32 array at self.sr): the content of the prompt, its
        mel and the speaker's style."""
        import torch
        import torchaudio

        r = torch.from_numpy(ref).float().to(self.dev)[None]
        r16 = torchaudio.functional.resample(r, self.sr, 16000)
        s_ori = self.semantic(r16)
        fb = torchaudio.compliance.kaldi.fbank(r16, num_mel_bins=80, dither=0, sample_frequency=16000)
        style = self.campplus((fb - fb.mean(dim=0, keepdim=True))[None])
        mel2 = self.to_mel(r)
        cond = self.model.length_regulator(s_ori, ylens=torch.LongTensor([mel2.size(2)]).to(self.dev), n_quantizers=3, f0=None)[0]
        return {"cond": cond, "mel": mel2, "style": style}

    def generate(self, prompt, cond, steps, cfg):
        """Mel frames for `cond` in the prompt's voice, through the vocoder: a 1-d waveform at self.sr."""
        import torch

        cat = torch.cat([prompt["cond"], cond], dim=1)
        with torch.autocast(device_type=self.dev.type, dtype=torch.float16 if self.half else torch.float32, enabled=self.half):
            mel = self.model.cfm.inference(cat, torch.LongTensor([cat.size(1)]).to(self.dev), prompt["mel"], prompt["style"], None, n_timesteps=int(steps), inference_cfg_rate=float(cfg))
            mel = mel[:, :, prompt["mel"].size(-1) :]
            wav = self.vocoder(mel.float()).squeeze()
        return wav.float()


_models = {}


def models(kind):
    if kind not in _models:
        _models[kind] = Models(kind)
    return _models[kind]


def drop_models(kind):
    if _models.pop(kind, None) is not None:
        try:
            import torch

            if torch.cuda.is_available():
                torch.cuda.empty_cache()
        except Exception:  # noqa: BLE001
            pass


def reference(voice_dir, sr):
    import librosa

    path = os.path.join(voice_dir, "reference.wav")
    if not os.path.isfile(path):
        raise ValueError("noModel")
    return librosa.load(path, sr=sr, mono=True)[0].astype("float32")


def best_window(x, sr, seconds):
    """The `seconds` of x with the most speech in them (20 ms frames over -40 dBFS): the live voice's prompt is short."""
    import numpy as np

    n = int(seconds * sr)
    if x.shape[0] <= n:
        return x
    hop = sr // 50
    frames = x[: x.shape[0] // hop * hop].reshape(-1, hop)
    loud = (np.sqrt((frames**2).mean(axis=1) + 1e-12) > 0.01).astype(np.int32)
    k = n // hop
    sums = np.convolve(loud, np.ones(k, dtype=np.int32), mode="valid")
    i = int(sums.argmax()) * hop
    return x[i : i + n]


def cfg_rate(args, default=0.7):
    """The page's "similarity" (0..1, 0.5 by default) as Seed-VC's guidance rate (0.4..1.0, 0.7 at 0.5)."""
    if "indexRate" not in args:
        return default
    return 0.4 + 0.6 * max(0.0, min(1.0, float(args["indexRate"])))


# ------------------------------------------------------------ commands


def health(_args):
    import torch

    cuda = torch.cuda.is_available()
    out = {"ok": True, "torch": torch.__version__, "cuda": cuda, "device": "cpu", "gpu": "", "vram": 0, "arch": "", "engine": "seedvc"}
    if cuda:
        p = torch.cuda.get_device_properties(0)
        out.update(device="cuda", gpu=p.name, vram=int(p.total_memory), arch=f"sm_{p.major}{p.minor}")
        try:
            (torch.ones(8, device="cuda") * 2).sum().item()
        except Exception as e:  # noqa: BLE001
            out.update(cuda=False, device="cpu", error=f"the graphics card can't run this torch build: {e}")
    gone = missing()
    if gone:
        raise RuntimeError(f"missing models: {', '.join(gone)}")
    # Seed-VC's code and its packages import (the models load on first use)
    _prepare_imports()
    import modules.campplus.DTDNN  # noqa: F401
    import modules.commons  # noqa: F401
    import modules.flow_matching  # noqa: F401
    import modules.length_regulator  # noqa: F401
    import transformers  # noqa: F401

    return out


def convert_wave(ms, prompt, src, steps, cfg, j):
    """A whole recording (float32 at ms.sr) in the prompt's voice, in pieces of up to 30 s with a short crossfade."""
    import numpy as np
    import torch
    import torchaudio

    dev = ms.dev
    s = torch.from_numpy(src).float().to(dev)[None]
    s16 = torchaudio.functional.resample(s, ms.sr, 16000)
    # whisper hears 30 s at once: longer input goes in windows that overlap by 5 s (the overlap's frames are dropped)
    sem, win, ov = [], 16000 * ms.window, 16000 * 5
    if s16.size(-1) <= win:
        sem.append(ms.semantic(s16))
    else:
        at = 0
        while at < s16.size(-1):
            step(j, "convert", 0.3 * at / s16.size(-1))
            lo = max(0, at - ov)
            part = ms.semantic(s16[:, lo : at + win - ov])
            sem.append(part if at == 0 else part[:, (at - lo) // 320 :])
            at += win - ov
    s_alt = torch.cat(sem, dim=1)
    frames = ms.to_mel(s).size(2)
    cond = ms.model.length_regulator(s_alt, ylens=torch.LongTensor([frames]).to(dev), n_quantizers=3, f0=None)[0]
    room = ms.sr // ms.hop * 30 - prompt["mel"].size(2)
    over = 16
    over_wave = over * ms.hop
    fade_in = np.sin(np.linspace(0, np.pi / 2, over_wave)) ** 2
    out, tail, done = [], None, 0
    while done < cond.size(1):
        step(j, "convert", 0.3 + 0.7 * done / cond.size(1))
        last = done + room >= cond.size(1)
        w = ms.generate(prompt, cond[:, done : done + room], steps, cfg).cpu().numpy()
        if tail is not None:
            n = min(over_wave, w.shape[0])
            w[:n] = w[:n] * fade_in[:n] + tail[:n] * (1 - fade_in[:n])
        if last:
            out.append(w)
            break
        out.append(w[:-over_wave])
        tail = w[-over_wave:]
        done += room - over
    return np.concatenate(out) if out else np.zeros(0, dtype=np.float32)


def convert_file(args):
    """input (a wav the app cut out, or the vocals the RVC engine split off) -> output wav in the instant voice."""
    import soundfile as sf

    jid, j = job_of(args)
    try:
        step(j, "convert", 0.0)
        with gpu():
            ms = models("file")
            ref = reference(args["voice"], ms.sr)[: ms.sr * 25]
            import librosa

            src = librosa.load(args["input"], sr=ms.sr, mono=True)[0].astype("float32")
            import torch

            with torch.no_grad():
                prompt = ms.prompt(ref)
                wav = convert_wave(ms, prompt, src, int(args.get("steps", 25)), cfg_rate(args), j)
        sf.write(args["output"], wav, ms.sr, subtype="PCM_16")
        step(j, "convert", 1.0)
        return {"output": args["output"]}
    finally:
        jobs.pop(jid, None)


def status(args):
    j = jobs.get(args.get("job", ""))
    return {"running": j is not None, "stage": j["stage"] if j else "", "p": j["p"] if j else 0.0}


def cancel(args):
    j = jobs.get(args.get("job", ""))
    if j:
        j["cancel"] = True
    return {"ok": True}


# ------------------------------------------------------------ live voice
# The app sends the microphone in blocks (48 kHz mono f32) and plays back what comes out, the same block size. Inside,
# the model works at 22.05 kHz on 20 ms steps: the last few seconds of the microphone (at 16 kHz) are kept as context,
# each block is converted with that context, and blocks are joined where they match best (SOLA) with a short
# crossfade. Quiet blocks (under the gate, after a short hold) are not converted at all: silence comes back.

RATE = 48000
live = {"st": None, "busy": threading.Lock()}
# the diffusion steps asked for live (more is cleaner and slower); a card that can't keep up gets fewer, down to the least
LIVE_STEPS, LEAST_STEPS = 24, 8
# of a block's time, what converting it may take
BUDGET = 0.6


class LiveState:
    def __init__(self, ms, prompt, block_ms, args):
        import torch

        self.ms, self.prompt, self.dev = ms, prompt, ms.dev
        sr = ms.sr
        self.zc = sr // 50  # 20 ms at the model's rate
        self.n = max(5, int(round(float(block_ms) / 20)))  # the block in 20 ms steps (at least 100 ms)
        self.steps = int(args.get("steps", LIVE_STEPS))
        self.cfg = cfg_rate(args)
        self.gate = float(args.get("gateDb", -50))
        z = self.zc
        self.block = self.n * z
        self.block48 = self.n * 960
        self.block16 = self.n * 320
        self.sola_buf = 2 * z  # 40 ms crossfade
        self.sola_search = z
        self.left = int(round(2.5 * 50)) * z  # what the content encoder hears before the block
        self.ce_dit = int(round(2.0 * 50))  # of that, what the DiT does not regenerate (frames at 50/s)
        self.right = z  # a 20 ms look ahead
        total = self.left + self.sola_buf + self.sola_search + self.block + self.right
        self.res16 = torch.zeros(total // z * 320, device=self.dev)
        self.in48 = torch.zeros(self.block48 + 2 * 960, device=self.dev)
        self.skip_head = self.left // z
        self.skip_tail = self.right // z
        self.ret = (self.block + self.sola_buf + self.sola_search) // z
        t = torch.linspace(0.0, 1.0, self.sola_buf, device=self.dev)
        self.fade_in = torch.sin(0.5 * math.pi * t) ** 2
        self.fade_out = 1 - self.fade_in
        self.sola = torch.zeros(self.sola_buf, device=self.dev)
        # the way out to 48 kHz keeps 147 samples (6.7 ms) back so each block's edge is resampled with what follows
        self.out_tail = torch.zeros(588, device=self.dev)
        self.hold = 0

    def feed(self, x48):
        """The new block into the 16 kHz context (resampled with 40 ms before it, the edge redone each time)."""
        import torchaudio

        self.in48 = torch_cat(self.in48[self.block48 :], x48)
        r16 = torchaudio.functional.resample(self.in48, RATE, 16000)[320:]
        self.res16[: -self.block16] = self.res16[self.block16 :].clone()
        self.res16[-r16.shape[0] :] = r16

    def infer(self):
        import torch

        ms = self.ms
        s_alt = ms.semantic(self.res16[None])[:, self.ce_dit :]
        frames = int((self.skip_head + self.ret + self.skip_tail - self.ce_dit) / 50 * ms.sr // ms.hop)
        cond = ms.model.length_regulator(s_alt, ylens=torch.LongTensor([frames]).to(self.dev), n_quantizers=3, f0=None)[0]
        wav = ms.generate(self.prompt, cond, self.steps, self.cfg)
        out_len, tail = self.ret * ms.sr // 50, self.skip_tail * ms.sr // 50
        return wav[-out_len - tail : -tail]

    def join(self, w):
        """SOLA: the new piece starts where it best matches the end of the last one, crossfaded over 40 ms."""
        import torch
        import torch.nn.functional as F

        head = w[None, None, : self.sola_buf + self.sola_search]
        num = F.conv1d(head, self.sola[None, None, :])
        den = torch.sqrt(F.conv1d(head**2, torch.ones(1, 1, self.sola_buf, device=self.dev)) + 1e-8)
        off = int(torch.argmax(num[0, 0] / den[0, 0]).item())
        w = w[off:]
        w[: self.sola_buf] = w[: self.sola_buf] * self.fade_in + self.sola * self.fade_out
        self.sola = w[self.block : self.block + self.sola_buf].clone()
        return w[: self.block]

    def out48(self, y):
        import torchaudio

        h = torch_cat(self.out_tail, y)
        r = torchaudio.functional.resample(h, self.ms.sr, RATE)
        self.out_tail = h[-588:]
        return r[960 : 960 + self.block48]

    def chunk(self, x48):
        import torch

        self.feed(x48)
        rms = float(torch.sqrt((x48**2).mean() + 1e-12))
        db = 20 * math.log10(rms + 1e-12)
        if db >= self.gate:
            self.hold = max(1, int(round(300 / (self.n * 20))))
        elif self.hold > 0:
            self.hold -= 1
        if self.hold > 0:
            y = self.join(self.infer())
        else:
            self.sola.zero_()
            y = torch.zeros(self.block, device=self.dev)
        return self.out48(y)


def torch_cat(a, b):
    import torch

    return torch.cat([a, b])


def _live_ms(st, x):
    import torch

    t = time.perf_counter()
    with torch.no_grad():
        st.chunk(x)
    if st.dev.type == "cuda":
        torch.cuda.synchronize()
    return (time.perf_counter() - t) * 1000


def live_start(args):
    """Loads the voice for live use, warms it up and says the block it settled on (it may grow on a slow card)."""
    import numpy as np
    import torch

    live_stop({})
    if not lock.acquire(timeout=1):
        raise RuntimeError("busy")
    try:
        ms = models("live")
        ref = best_window(reference(args["voice"], ms.sr), ms.sr, float(args.get("prompt", 6.0)))
        with torch.no_grad():
            prompt = ms.prompt(ref)
        block_ms = max(100, min(1000, int(args.get("blockMs", 200))))
        st = LiveState(ms, prompt, block_ms, args)
        noise = lambda: torch.from_numpy((np.random.default_rng(1).standard_normal(st.block48) * 0.05).astype("float32")).to(st.dev)  # noqa: E731
        st.hold = 99
        ms_ = min(_live_ms(st, noise()) for _ in range(3))
        # too slow for the block: fewer steps first (the time is mostly the steps'), then a bigger block
        while ms_ > st.n * 20 * BUDGET and st.steps > LEAST_STEPS:
            st.steps = max(LEAST_STEPS, int(st.steps * st.n * 20 * BUDGET / ms_))
            ms_ = min(_live_ms(st, noise()) for _ in range(2))
        args = {**args, "steps": st.steps}
        # a card that needs more than about 2/3 of a block to convert one would fall behind: grow the block
        if args.get("autoBlock", True):
            for _ in range(3):
                need = int(min(1000, max(100, -(-ms_ * 1.5 // 20) * 20)))
                if need <= st.n * 20:
                    break
                st = LiveState(ms, prompt, need, args)
                st.hold = 99
                ms_ = min(_live_ms(st, noise()) for _ in range(2))
        st = LiveState(ms, prompt, st.n * 20, args)
        live["st"] = st
        live["voice"] = args["voice"]
        return {"ok": True, "block": st.block48, "rate": RATE, "warmupMs": float(ms_), "device": str(st.dev), "index": False, "steps": st.steps}
    except BaseException:
        live["st"] = None
        lock.release()
        raise


def live_set(args):
    st = live["st"]
    if st is None:
        raise RuntimeError("liveOff")
    with live["busy"]:
        if "indexRate" in args:
            st.cfg = cfg_rate(args)
        if "gateDb" in args:
            st.gate = float(max(-90.0, min(0.0, float(args["gateDb"]))))
    return {"ok": True}


def live_chunk(data):
    """One block in, one block out (raw f32 little-endian samples both ways), and how long it took."""
    import numpy as np
    import torch

    st = live["st"]
    if st is None:
        raise RuntimeError("liveOff")
    x = np.frombuffer(data, dtype="<f4").astype(np.float32)
    n = st.block48
    if x.shape[0] != n:
        x = np.pad(x, (0, n - x.shape[0])) if x.shape[0] < n else x[:n]
    with live["busy"]:
        t = time.perf_counter()
        with torch.no_grad():
            y = st.chunk(torch.from_numpy(x).to(st.dev))
        out = y.cpu().numpy().astype("<f4")
        ms = (time.perf_counter() - t) * 1000
    vol = float(np.sqrt((out**2).mean() + 1e-12))
    return out.tobytes(), {"X-Ms": f"{ms:.1f}", "X-Vol": f"{vol:.5f}", "X-Block": str(n)}


def live_stop(_args):
    if live["st"] is None:
        return {"ok": True}
    with live["busy"]:
        live["st"] = None
        live["voice"] = ""
    try:
        import torch

        if torch.cuda.is_available():
            torch.cuda.empty_cache()
    except Exception:  # noqa: BLE001
        pass
    lock.release()
    return {"ok": True}


def live_state(_args):
    st = live["st"]
    return {"on": st is not None, "voice": live.get("voice", ""), "block": st.block48 if st else 0}


COMMANDS = {
    "health": health,
    "convert_file": convert_file,
    "status": status,
    "cancel": cancel,
    "live_start": live_start,
    "live_set": live_set,
    "live_stop": live_stop,
    "live_state": live_state,
}


# ------------------------------------------------------------ server


class Handler(BaseHTTPRequestHandler):
    token = ""

    def log_message(self, *a):  # the app keeps its own log; no line per request
        pass

    def reply(self, code, body):
        data = json.dumps(body).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def chunk(self):
        try:
            n = int(self.headers.get("Content-Length") or 0)
            data, headers = live_chunk(self.rfile.read(n))
        except Exception as e:  # noqa: BLE001
            return self.reply(500, {"error": str(e) or e.__class__.__name__, "kind": e.__class__.__name__})
        self.send_response(200)
        self.send_header("Content-Type", "application/octet-stream")
        self.send_header("Content-Length", str(len(data)))
        for k, v in headers.items():
            self.send_header(k, v)
        self.end_headers()
        self.wfile.write(data)

    def do_POST(self):
        if self.headers.get("X-Token", "") != Handler.token:
            return self.reply(403, {"error": "bad token"})
        name = self.path.strip("/")
        if name == "shutdown":
            self.reply(200, {"ok": True})
            threading.Thread(target=lambda: (time.sleep(0.2), os._exit(0)), daemon=True).start()
            return
        if name == "live_chunk":
            return self.chunk()
        fn = COMMANDS.get(name)
        if fn is None:
            return self.reply(404, {"error": f"no command {name}"})
        try:
            n = int(self.headers.get("Content-Length") or 0)
            args = json.loads(self.rfile.read(n) or b"{}")
            self.reply(200, fn(args) or {})
        except Cancelled:
            self.reply(200, {"cancelled": True})
        except Exception as e:  # noqa: BLE001
            traceback.print_exc()
            sys.stdout.flush()
            self.reply(500, {"error": str(e) or e.__class__.__name__, "kind": e.__class__.__name__})


def watch_parent():
    """When the app ends (closed or crashed), so do we.

    On Windows by the app's process handle (NV_PARENT_PID): there a thread blocked reading the stdin pipe stalls the
    other threads' DLL loads, and torch's import hung behind it, so stdin is left alone. Elsewhere the app holds our
    stdin open and its closing is the sign."""
    pid = int(os.environ.get("NV_PARENT_PID") or 0)
    if os.name == "nt" and pid:
        import ctypes

        k = ctypes.WinDLL("kernel32", use_last_error=True)
        k.OpenProcess.restype = ctypes.c_void_p
        k.WaitForSingleObject.argtypes = [ctypes.c_void_p, ctypes.c_uint32]
        h = k.OpenProcess(0x00100000, False, pid)  # SYNCHRONIZE; no handle: the app is already gone
        if h:
            k.WaitForSingleObject(h, 0xFFFFFFFF)
        os._exit(0)
    try:
        while sys.stdin.read(1):
            pass
    except Exception:  # noqa: BLE001
        pass
    os._exit(0)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", type=int, default=0)
    ap.add_argument("--token", required=True)
    a = ap.parse_args()
    Handler.token = a.token
    srv = ThreadingHTTPServer(("127.0.0.1", a.port), Handler)
    threading.Thread(target=watch_parent, daemon=True).start()
    print(f"NV_READY {srv.server_address[1]}", flush=True)
    srv.serve_forever()


if __name__ == "__main__":
    main()
