"""NekoRMedia: "Stop and save" for a training that was stopped before its last epoch.

Applio's train.py writes the small voice model (what the library plays) only at its last epoch; along the way it keeps
its latest full checkpoint, G_2333333.pth. This turns that checkpoint into the same small model, with Applio's own
extract_model, so what was trained so far is a usable voice. Run with Applio's folder as the current directory:

    python nv_train_finish.py <training folder> <model name>

Prints `NV_SAVED <path> <epoch>` on success.
"""

import glob
import json
import os
import sys

sys.path.insert(0, os.getcwd())


def main():
    exp, name = sys.argv[1], sys.argv[2]
    import torch
    from rvc.train.process.extract_model import extract_model
    from rvc.train.utils import HParams

    with open(os.path.join(exp, "config.json"), "r", encoding="utf-8") as f:
        hps = HParams(**json.load(f))
    found = sorted(glob.glob(os.path.join(exp, "G_*.pth")), key=os.path.getmtime)
    if not found:
        print("NV_NOTHING no checkpoint yet", flush=True)
        sys.exit(3)
    ck = torch.load(found[-1], map_location="cpu", weights_only=False)
    weights = ck["model"]
    epoch = int(ck.get("iteration", 0))
    # the speakers the generator was built with (one for a single voice)
    if "emb_g.weight" in weights:
        hps.model.spk_embed_dim = weights["emb_g.weight"].shape[0]
    vocoder = "HiFi-GAN"
    try:
        with open(os.path.join(exp, "model_info.json"), "r", encoding="utf-8") as f:
            vocoder = json.load(f).get("vocoder", vocoder)
    except (OSError, ValueError):
        pass
    out = os.path.join(exp, f"{name}_{epoch}e_0s.pth")
    extract_model(ckpt=weights, sr=hps.data.sample_rate, name=name, model_path=out, epoch=epoch, step=0, hps=hps, vocoder=vocoder)
    if not os.path.isfile(out):
        print("NV_FAILED the model was not written", flush=True)
        sys.exit(1)
    print(f"NV_SAVED {out} {epoch}", flush=True)


if __name__ == "__main__":
    main()
