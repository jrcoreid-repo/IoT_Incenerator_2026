"""Experimental CPU-only smoke segmentation, same latest test record as V0.2."""
import os
os.environ.setdefault("OPENBLAS_NUM_THREADS", "1")
os.environ.setdefault("OMP_NUM_THREADS", "1")
os.environ.setdefault("OPENCV_IO_MAX_IMAGE_PIXELS", "4194304")
import argparse
import base64
import json
import time
from datetime import datetime, timezone
from pathlib import Path
import cv2
import numpy as np
import onnxruntime as ort
import redis

KEY = "jraiot:vision:test:latest:v1"
# Replace only the exact input we processed; do not overwrite a newer upload.
CAS = """
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('SET', KEYS[1], ARGV[2], 'XX', 'KEEPTTL')
end
return false
"""

def open_model(path):
    cv2.setNumThreads(1)
    opts = ort.SessionOptions()
    opts.intra_op_num_threads = 1
    opts.inter_op_num_threads = 1
    opts.execution_mode = ort.ExecutionMode.ORT_SEQUENTIAL
    session = ort.InferenceSession(str(path), sess_options=opts,
                                   providers=["CPUExecutionProvider"])
    if session.get_inputs()[0].shape != [1, 3, 640, 640]:
        raise ValueError("Unexpected model input shape")
    if [o.shape for o in session.get_outputs()] != [[1, 39, 8400], [1, 32, 160, 160]]:
        raise ValueError("Unexpected model output shape")
    return session

def infer(session, frame, classes, confidence):
    h, w = frame.shape[:2]
    r = min(640 / h, 640 / w)
    nw, nh = round(w * r), round(h * r)
    left, top = round((640-nw)/2-0.1), round((640-nh)/2-0.1)
    canvas = np.full((640, 640, 3), 114, np.uint8)
    canvas[top:top+nh, left:left+nw] = cv2.resize(frame, (nw, nh))
    inp = np.ascontiguousarray(canvas[:, :, ::-1].transpose(2, 0, 1)[None], dtype=np.float32) / 255
    pred, proto = session.run(None, {session.get_inputs()[0].name: inp})
    rows = pred[0].T
    scores = rows[:, 4:7]
    ids = scores.argmax(axis=1)
    confs = scores.max(axis=1)
    keep = np.flatnonzero(np.isin(ids, classes) & (confs >= confidence) &
                          np.isfinite(rows).all(axis=1) & (rows[:,2] > 0) & (rows[:,3] > 0))
    keep = keep[np.argsort(-confs[keep])[:3000]]
    chosen = []
    for cls in classes:
        subset = keep[ids[keep] == cls]
        if not len(subset):
            continue
        xywh = rows[subset, :4].copy()
        xywh[:, :2] -= xywh[:, 2:] / 2
        selected = cv2.dnn.NMSBoxes(xywh.tolist(), confs[subset].tolist(), confidence, 0.7)
        if len(selected):
            chosen.extend(subset[np.asarray(selected).reshape(-1)].tolist())
    chosen = sorted(chosen, key=lambda i: -confs[i])[:100]
    union = np.zeros((h, w), dtype=bool)
    valid_scores = []
    yy, xx = np.ogrid[:160, :160]
    p = proto[0].reshape(32, -1)
    for i in chosen:
        cx, cy, bw, bh = rows[i,:4]
        x1,y1,x2,y2 = np.array([cx-bw/2, cy-bh/2, cx+bw/2, cy+bh/2]) / 4
        logits = (rows[i,7:] @ p).reshape(160,160)
        logits *= ((xx >= x1) & (xx < x2) & (yy >= y1) & (yy < y2))
        up = cv2.resize(logits, (640,640), interpolation=cv2.INTER_LINEAR)
        mask = cv2.resize(up[top:top+nh,left:left+nw], (w,h), interpolation=cv2.INTER_LINEAR) > 0
        if mask.any():
            union |= mask
            valid_scores.append(float(confs[i]))
    overlay = frame.copy()
    if union.any():
        overlay[union] = (0.55 * frame[union] + 0.45 * np.array([65,210,75])).astype(np.uint8)
        contours, _ = cv2.findContours(union.astype(np.uint8), cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
        cv2.drawContours(overlay, contours, -1, (20,250,50), 2)
    return overlay, 100.0 * union.mean(), max(valid_scores)*100 if valid_scores else None

def encode(frame):
    # Keep latest Redis record bounded at the existing upload limit.
    for _ in range(4):
        for quality in (85, 70, 50):
            ok, buf = cv2.imencode(".jpg", frame, [cv2.IMWRITE_JPEG_QUALITY, quality])
            if ok and len(buf) <= 512*1024:
                return base64.b64encode(buf).decode("ascii")
        frame = cv2.resize(frame, None, fx=0.75, fy=0.75, interpolation=cv2.INTER_AREA)
    raise ValueError("Overlay exceeds byte limit")

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--model", required=True, type=Path)
    parser.add_argument("--classes", required=True, help="Explicit class IDs, e.g. 0,2 (provisional)")
    parser.add_argument("--conf", type=float, default=0.45)
    parser.add_argument("--once", action="store_true", help="Process one latest record then exit")
    args = parser.parse_args()
    classes = sorted(set(int(i) for i in args.classes.split(",")))
    if not classes or not set(classes) <= {0,1,2} or not 0 < args.conf < 1:
        parser.error("Invalid classes or confidence")
    db = redis.Redis.from_url(os.environ.get("VISION_REDIS_URL", "redis://127.0.0.1:6379/0"),
                             socket_timeout=5, socket_connect_timeout=5)
    session = open_model(args.model)
    print("Vision engine ready; test classes:", classes, flush=True)
    previous = None
    while True:
        raw = None
        try:
            raw = db.get(KEY)
            if raw and raw != previous:
                record = json.loads(raw)
                if record.get("source") == "test" and "analysis" not in record:
                    start = time.perf_counter()
                    jpeg = base64.b64decode(record["jpegBase64"], validate=True)
                    if len(jpeg) > 512*1024:
                        raise ValueError("Oversize input")
                    frame = cv2.imdecode(np.frombuffer(jpeg, dtype=np.uint8), cv2.IMREAD_COLOR)
                    if frame is None:
                        raise ValueError("Invalid image")
                    overlay, area, conf = infer(session, frame, classes, args.conf)
                    record["jpegBase64"] = encode(overlay)
                    record["analysis"] = {"areaPercent": round(area,2), "confidencePercent": round(conf,2) if conf is not None else None,
                                          "processedAt": datetime.now(timezone.utc).isoformat(),
                                          "classes": classes, "elapsedMs": round((time.perf_counter()-start)*1000,1)}
                    published = db.eval(CAS, 1, KEY, raw, json.dumps(record, allow_nan=False))
                    print("Published" if published else "Superseded", record["analysis"], flush=True)
                previous = raw
            elif args.once:
                print("No new test image", flush=True)
        except Exception as exc:
            print("Vision error:", type(exc).__name__, str(exc)[:150], flush=True)
            if args.once:
                raise
            time.sleep(5)
        if args.once:
            break
        time.sleep(2)

if __name__ == "__main__":
    main()
