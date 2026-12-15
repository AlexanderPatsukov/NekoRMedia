"""NekoRMedia's voice engine: a small local server around Applio's RVC code and audio-separator.

The app starts it with the venv's python, the working folder set to the Applio checkout (its code finds its models
from there), and --port/--token. It listens on 127.0.0.1 only, answers JSON on POST /<command>, and quits when the
app goes away (stdin closes) or on /shutdown. It is written by the app at every start, so an update replaces it.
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
    with lock:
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
    with lock:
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
    with lock:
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


COMMANDS = {
    "health": health,
    "load_voice": load_voice,
    "convert_file": convert_file,
    "separate": separate,
    "status": status,
    "cancel": cancel,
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

    def do_POST(self):
        if self.headers.get("X-Token", "") != Handler.token:
            return self.reply(403, {"error": "bad token"})
        name = self.path.strip("/")
        if name == "shutdown":
            self.reply(200, {"ok": True})
            threading.Thread(target=lambda: (time.sleep(0.2), os._exit(0)), daemon=True).start()
            return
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
    """The app holds our stdin open; when it closes (the app ended or crashed), so do we."""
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
