"""NekoRMedia's voice engine: a small local server around Applio's RVC code and audio-separator.

The app starts it with the venv's python, the working folder set to the Applio checkout (its code finds its models
from there), and --port/--token. It listens on 127.0.0.1 only, answers JSON on POST /<command>, and quits when the
app goes away (its process ends; stdin closes off Windows) or on /shutdown. It is written by the app at every start, so an update replaces it.
"""

import argparse
import glob
import json
import os
import shutil
import sys
import threading
import time
import traceback
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

HERE = os.path.dirname(os.path.abspath(__file__))
ENGINE = HERE
APPLIO = os.path.join(ENGINE, "applio")
if APPLIO not in sys.path:
    sys.path.insert(0, APPLIO)

lock = threading.Lock()  # one model on the graphics card at a time
jobs = {}  # id -> {"stage", "p", "cancel"}


def gpu():
    """The card for a file job; while the live voice holds it, say so rather than wait for it."""
    if live["vc"] is not None:
        raise RuntimeError("liveOn")
    return lock


class Cancelled(Exception):
    pass


def job_of(args):
    jid = args.get("job") or uuid.uuid4().hex
    j = jobs.setdefault(jid, {"stage": "wait", "p": 0.0, "cancel": False})
    return jid, j


def step(j, stage, p=0.0):
    if j["cancel"]:
        raise Cancelled()
    j["stage"], j["p"] = stage, p


# ------------------------------------------------------------ commands

def health(_args):
    import torch

    cuda = torch.cuda.is_available()
    out = {"ok": True, "torch": torch.__version__, "cuda": cuda, "device": "cpu", "gpu": "", "vram": 0, "arch": ""}
    if cuda:
        p = torch.cuda.get_device_properties(0)
        out.update(device="cuda", gpu=p.name, vram=int(p.total_memory), arch=f"sm_{p.major}{p.minor}")
        # a torch built without this card's kernels loads but fails on the first op; say so here, not mid-job
        try:
            (torch.ones(8, device="cuda") * 2).sum().item()
        except Exception as e:  # noqa: BLE001
            out.update(cuda=False, device="cpu", error=f"the graphics card can't run this torch build: {e}")
    return out


_vc = None


def converter():
    global _vc
    if _vc is None:
        from rvc.infer.infer import VoiceConverter

        _vc = VoiceConverter()
    return _vc


def voice_files(voice_dir):
    model = os.path.join(voice_dir, "model.pth")
    if not os.path.isfile(model):
        onnx = os.path.join(voice_dir, "model.onnx")
        model = onnx if os.path.isfile(onnx) else ""
    index = os.path.join(voice_dir, "model.index")
    if not os.path.isfile(index):
        return model, ""
    if "trained" in index:
        # Applio turns "trained" in an index path into "added" (its own file naming); a copy keeps ours intact
        safe = os.path.join(ENGINE, "tmp", f"idx-{abs(hash(index))}.index")
        if not os.path.isfile(safe) or os.path.getmtime(safe) < os.path.getmtime(index):
            os.makedirs(os.path.dirname(safe), exist_ok=True)
            shutil.copyfile(index, safe)
        index = safe
    return model, index


def load_voice(args):
    """Checks a voice's model loads and says what it is (sample rate, version, whether it follows pitch)."""
    model, index = voice_files(args["voice"])
    if not model:
        raise ValueError("noModel")
    with gpu():
        vc = converter()
        vc.get_vc(model, 0)
        info = {"sr": int(vc.tgt_sr or 0), "version": str(vc.version or ""), "f0": bool(vc.use_f0), "index": bool(index)}
        vc.cleanup_model()
    return info


def convert(j, src, dst, args):
    model, index = voice_files(args["voice"])
    if not model:
        raise ValueError("noModel")
    step(j, "convert", 0.1)
    with gpu():
        vc = converter()
        vc.convert_audio(
            audio_input_path=src,
            audio_output_path=dst,
            model_path=model,
            index_path=index,
            pitch=int(args.get("pitch", 0)),
            f0_method=args.get("f0", "rmvpe"),
            index_rate=float(args.get("indexRate", 0.75)) if index else 0.0,
            volume_envelope=float(args.get("volume", 1.0)),
            protect=float(args.get("protect", 0.33)),
            export_format="WAV",
        )
    if not os.path.isfile(dst):
        raise RuntimeError("the voice model wrote nothing")
    step(j, "convert", 1.0)


_sep = None


def separator():
    global _sep
    if _sep is None:
        from audio_separator.separator import Separator

        _sep = Separator(model_file_dir=os.path.join(ENGINE, "models", "separator"), output_format="WAV")
        _sep.load_model(SEP_MODEL)
    return _sep


SEP_MODEL = "model_bs_roformer_ep_317_sdr_12.9755.ckpt"


def separate_to(j, src, out_dir):
    """Splits a song into vocals.wav and music.wav in out_dir."""
    step(j, "separate", 0.05)
    os.makedirs(out_dir, exist_ok=True)
    with gpu():
        sep = separator()
        sep.output_dir = out_dir
        if getattr(sep, "model_instance", None) is not None:
            sep.model_instance.output_dir = out_dir
        files = sep.separate(src, custom_output_names={"Vocals": "vocals", "Instrumental": "music"})
    found = {}
    for f in files or []:
        p = f if os.path.isabs(f) else os.path.join(out_dir, f)
        name = os.path.basename(p).lower()
        if name.startswith("vocals"):
            found["vocals"] = p
        elif name.startswith("music"):
            found["music"] = p
    if "vocals" not in found or "music" not in found:
        raise RuntimeError(f"the separator wrote {files}")
    step(j, "separate", 1.0)
    return found


def separate(args):
    jid, j = job_of(args)
    try:
        return separate_to(j, args["input"], args["outDir"])
    finally:
        jobs.pop(jid, None)


def convert_file(args):
    """input (a wav the app cut out) -> output wav in the voice; with separate, the music is mixed back by the app."""
    jid, j = job_of(args)
    try:
        src = args["input"]
        out = {}
        if args.get("separate"):
            parts = separate_to(j, src, args["work"])
            out["music"] = parts["music"]
            src = parts["vocals"]
        convert(j, src, args["output"], args)
        out["output"] = args["output"]
        return out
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
# The app sends the microphone in blocks (48 kHz mono f32) and plays back what comes out; Applio's realtime
# VoiceChanger keeps the context between blocks and crossfades them itself. While it runs it holds the graphics card,
# so file jobs are refused until it stops.

live = {"vc": None, "voice": "", "opts": {}, "busy": threading.Lock()}


def _live_opts(args, old=None):
    o = dict(old or {"f0_up_key": 0, "index_rate": 0.5, "protect": 0.33, "volume_envelope": 1.0})
    if "pitch" in args:
        o["f0_up_key"] = int(max(-24, min(24, int(args["pitch"]))))
    if "indexRate" in args:
        o["index_rate"] = float(max(0.0, min(1.0, float(args["indexRate"]))))
    if "protect" in args:
        o["protect"] = float(max(0.0, min(0.5, float(args["protect"]))))
    if "volume" in args:
        o["volume_envelope"] = float(max(0.0, min(1.0, float(args["volume"]))))
    return o


def _gate(db):
    return 10 ** (max(-90.0, min(0.0, float(db))) / 20)


def live_start(args):
    """Loads a voice for live use, warms it up and says the block size it settled on (it may grow on a slow card)."""
    model, index = voice_files(args["voice"])
    if not model:
        raise ValueError("noModel")
    live_stop({})
    if not lock.acquire(timeout=1):
        raise RuntimeError("busy")
    try:
        from rvc.realtime.core import AUDIO_SAMPLE_RATE, VoiceChanger

        block = int(max(0.08, min(1.0, float(args.get("blockMs", 200)) / 1000)) * AUDIO_SAMPLE_RATE)
        opts = _live_opts(args)
        if not index:
            opts["index_rate"] = 0.0
        vc = VoiceChanger(
            block_frame=block,
            cross_fade_overlap_size=float(args.get("crossfade", 0.05)),
            extra_convert_size=float(args.get("extra", 1.0)),
            model_path=model,
            index_path=index,
            f0_method=args.get("f0", "rmvpe"),
            embedder_model="contentvec",
            embedder_model_custom=None,
            silent_threshold=int(args.get("gateDb", -50)),
            vad_enabled=False,
            sid=0,
        )
        ms = vc.warmup(**opts)
        # a card that needs more than about 2/3 of a block to convert one would fall behind: grow the block
        if args.get("autoBlock", True):
            for _ in range(3):
                need = int(min(1000, max(100, -(-ms * 1.5 // 10) * 10)) * AUDIO_SAMPLE_RATE // 1000)
                if need <= block:
                    break
                block = need
                vc.block_frame = block
                vc.vc_model.realloc(block, vc.extra_frame, vc.crossfade_frame, vc.sola_search_frame)
                vc.generate_strength()
                ms = vc.warmup(**opts)
        live.update(vc=vc, voice=args["voice"], opts=opts)
        return {"ok": True, "block": block, "rate": AUDIO_SAMPLE_RATE, "warmupMs": float(ms), "device": str(vc.device), "index": bool(index)}
    except BaseException:
        live.update(vc=None, voice="")
        lock.release()
        raise


def live_set(args):
    if live["vc"] is None:
        raise RuntimeError("liveOff")
    with live["busy"]:
        live["opts"] = _live_opts(args, live["opts"])
        if "gateDb" in args:
            live["vc"].vc_model.input_sensitivity = _gate(args["gateDb"])
    return {"ok": True}


def live_chunk(data):
    """One block in, one block out (raw f32 little-endian samples both ways), and how long it took."""
    import numpy as np

    vc = live["vc"]
    if vc is None:
        raise RuntimeError("liveOff")
    x = np.frombuffer(data, dtype="<f4").astype(np.float32)
    n = vc.block_frame
    if x.shape[0] != n:
        x = np.pad(x, (0, n - x.shape[0])) if x.shape[0] < n else x[:n]
    with live["busy"]:
        t = time.perf_counter()
        out, vol = vc.process_audio(x, **live["opts"])
        ms = (time.perf_counter() - t) * 1000
    out = np.asarray(out, dtype="<f4")
    return out.tobytes(), {"X-Ms": f"{ms:.1f}", "X-Vol": f"{float(vol):.5f}", "X-Block": str(n)}


def live_stop(_args):
    vc = live["vc"]
    if vc is None:
        return {"ok": True}
    with live["busy"]:
        live.update(vc=None, voice="")
        del vc
        try:
            import torch

            if torch.cuda.is_available():
                torch.cuda.empty_cache()
        except Exception:  # noqa: BLE001
            pass
    lock.release()
    return {"ok": True}


def live_state(_args):
    return {"on": live["vc"] is not None, "voice": live["voice"], "block": live["vc"].block_frame if live["vc"] else 0}


COMMANDS = {
    "health": health,
    "load_voice": load_voice,
    "convert_file": convert_file,
    "separate": separate,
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
    os.chdir(APPLIO)
    for d in glob.glob(os.path.join(ENGINE, "tmp", "*")):
        shutil.rmtree(d, ignore_errors=True)
    srv = ThreadingHTTPServer(("127.0.0.1", a.port), Handler)
    threading.Thread(target=watch_parent, daemon=True).start()
    print(f"NV_READY {srv.server_address[1]}", flush=True)
    srv.serve_forever()


if __name__ == "__main__":
    main()
