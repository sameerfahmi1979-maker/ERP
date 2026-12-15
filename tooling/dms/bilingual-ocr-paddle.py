"""Offline PP-OCRv5 CPU probe for bilingual-ocr-benchmark.mjs, not an ERP provider.
Requires onnxruntime, numpy, opencv-python and PyYAML. Pass a directory of the
pinned official ONNX and inference.yml files named ar, en and det. Input is a
JSON array of synthetic base64 PNGs via stdin. Never pass stored originals.
"""
import base64
import hashlib
import json
from pathlib import Path
import re
import sys

import cv2
import numpy as np
import onnxruntime as ort
import yaml

# https://huggingface.co/PaddlePaddle/{model}_onnx/resolve/{revision}/inference.{onnx,yml}
PINS = {
    "ar": ("arabic_PP-OCRv5_mobile_rec", "14aaedcd75825982689ecf5cd64ab33ee083215a",
           "799113ebf267fbe742deb99eb36e8d42c9ddc5291ceacf92add41b4d52a59110",
           "21368419e6c016c31db55d316d59e11c128e1913e6e6fe10287084710043d3a6"),
    "en": ("en_PP-OCRv5_mobile_rec", "3fafbc3b5dcf93dd72add9f48368be8a3a2cd33b",
           "b5f833dfc5d0eb71da397b4efa06ebeee9b431b690a47d6af40d77d8eabc557f",
           "27e91d0582f40168aa218303c76e184bc78fa7a5d105aad0cfbad8458b441067"),
    "det": ("PP-OCRv5_mobile_det", "e6f4fa85f00e168c862bc462aebca69eef9b3d3d",
            "a431985659dc921974177a95adcfbb90fd9e51989a5e04d70d0b75f597b6e61d",
            "98069072e1b6b37d727fd9d9f11725faa46d6ea0de012f2ed26caea011c37699"),
}


def load_models(root):
    opts = ort.SessionOptions()
    opts.log_severity_level = 3
    opts.intra_op_num_threads = opts.inter_op_num_threads = 1
    models, chars = {}, {}
    for key, (name, _, model_sha, labels_sha) in PINS.items():
        model = (root / (key + ".onnx")).read_bytes()
        config = (root / (key + ".yml")).read_bytes()
        if hashlib.sha256(model).hexdigest() != model_sha or hashlib.sha256(config).hexdigest() != labels_sha:
            raise ValueError("Unverified model or dictionary")
        config = yaml.safe_load(config)
        if config["Global"]["model_name"] != name:
            raise ValueError("Model mismatch")
        models[key] = ort.InferenceSession(model, opts, providers=["CPUExecutionProvider"])
        if key != "det":
            chars[key] = [""] + config["PostProcess"]["character_dict"] + [" "]
    return models, chars


def infer(model, image):
    tensor = image.transpose(2, 0, 1)[None].astype(np.float32)
    return model.run(None, {"x": tensor})[0][0]


def detect(model, image):
    # Axis-aligned DB approximation for synthetic pages. No word boxes or
    # dewarping are implied by these expanded line rectangles.
    height, width = image.shape[:2]
    if (height, width) != (480, 960):
        raise ValueError("Unexpected benchmark raster")
    data = (image / 255.0 - [0.485, 0.456, 0.406]) / [0.229, 0.224, 0.225]
    prob = infer(model, data)[0]
    contours, _ = cv2.findContours((prob > 0.3).astype(np.uint8), cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
    boxes = []
    for contour in contours:
        x, y, w, h = cv2.boundingRect(contour)
        if min(w, h) < 3:
            continue
        mask = np.zeros_like(prob, dtype=np.uint8)
        cv2.fillPoly(mask, [contour], 1)
        if cv2.mean(prob, mask)[0] < 0.6:
            continue
        pad = round(1.5 * w * h / (2 * (w + h)))
        boxes.append((max(0, x-pad), max(0, y-pad), min(width, x+w+pad), min(height, y+h+pad)))
    return sorted(boxes, key=lambda b: (b[1], b[0]))


def recognize(model, chars, image, arabic):
    width = max(1, min(3200, round(48 * image.shape[1] / image.shape[0])))
    data = np.zeros((48, max(width, 320), 3), dtype=np.float32)
    data[:, :width] = cv2.resize(image, (width, 48)) / 127.5 - 1
    probabilities = infer(model, data)
    if len(chars) != probabilities.shape[-1]:
        raise ValueError("Incorrect CTC dictionary")
    ids = probabilities.argmax(axis=1)
    use = (ids != 0) & np.r_[True, ids[1:] != ids[:-1]]
    text = "".join(chars[i] for i in ids[use])
    if arabic and re.search(r"[\u0600-\u06ff]", text):
        # Preserve number runs in RTL text.
        text = "".join(re.findall(r"[A-Za-z0-9./:+-]+|.", text)[::-1])
    return (float(probabilities.max(axis=1)[use].mean()) if use.any() else 0.0, text)


def read(models, chars, png):
    image = cv2.imdecode(np.frombuffer(png, np.uint8), cv2.IMREAD_COLOR)
    polygons, scores, texts = [], [], []
    for x, y, right, bottom in detect(models["det"], image):
        crop = image[y:bottom, x:right]
        # Run both models without the reference language or expected text.
        score, text = max(recognize(models[k], chars[k], crop, k == "ar") for k in chars)
        polygons.append([[x, y], [right, y], [right, bottom], [x, bottom]])
        scores.append(score)
        texts.append(text)
    return dict(page_index=None, model_settings=dict(use_doc_preprocessor=False),
                text_rec_score_thresh=0, dt_polys=polygons, rec_polys=polygons,
                rec_texts=texts, rec_scores=scores)


if __name__ == "__main__":
    from time import perf_counter
    cv2.setNumThreads(1)
    sessions, labels = load_models(Path(sys.argv[1]))
    results = []
    for encoded in json.load(sys.stdin):
        png = base64.b64decode(encoded, validate=True)
        start = perf_counter()
        output = read(sessions, labels, png)
        results.append(dict(renderSha256=hashlib.sha256(png).hexdigest(), result=output,
                            ms=round((perf_counter()-start)*1000, 2)))
    json.dump(results, sys.stdout)
