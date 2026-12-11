# V0.3 — experimental CPU segmentation
Uses supplied fixed-shape YOLO26n-seg ONNX, output shapes 1x39x8400 and 1x32x160x160.
Experimental direct ONNX postprocessing, not yet compared against Ultralytics reference.
Classes must be explicitly chosen; 0,2 is provisional, excludes Base (class 1).
Confidence is max accepted smoke instance with a nonempty mask; no mask = 0 area, null confidence.
Full frame is ROI; area is pixel union, not opacity. Threshold 0.45, classwise NMS 0.7.
The worker reads only the separate test Redis key. CAS atomically replaces raw JPEG with overlay
and its metrics in the same key, preserves TTL, discards stale results if newer frame arrives.
No historical photo archive. No operational telemetry changes. On failure raw image remains, no fabricated metrics.
Use one worker only, nice 10 and systemd resource limits after manual test. Simulator --interval 30.
Model is supplied separately and must not be committed. Check model licensing before distribution.
Worker polls every 2 seconds, does not upload frames. Test with representative images and compare
against infer_video.py before interpreting smoke results or using in operations.
