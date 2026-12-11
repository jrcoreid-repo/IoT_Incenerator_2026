# Vision V0.2 — transport-only test

Operator labels: Area asap, Tingkat keyakinan AI, Update terakhir.
No model or inference yet. Both AI metrics are blank. Update terakhir is
server receipt time of the test photograph, not analysis time.

The test API accepts authenticated raw JPEG up to 512 KiB with Content-Length.
It checks JPEG framing only, not full decoding. Dedicated VISION_INGEST_KEY
(minimum 32 characters) is separate from TELEMETRY_INGEST_KEY. One accepted
attempt per ten seconds. One Redis key holds the latest test photograph and
receipt time (expires in 24 hours); no writes to sensor history or operational
vision logs. GET requires an active existing dashboard session. Images are
explicitly labelled test, not live. After two minutes without a new frame,
the UI marks the image stale. Dashboard polls every ten seconds while open.

Configure a random key in the new release private .env.local and in the
laptop environment, never in Git. Deploy with the existing isolated-release
procedure, run build and tests before switching the systemd unit. From the
laptop: python scripts/vision-simulator.py PATH_TO_JPEG_FOLDER --interval 60.
Use non-sensitive JPEG images, ideally 640x480 or 1280x720 and below 512 KiB.
Ctrl+C stops the simulator. No extra Python dependencies needed.

Smoke checks: GET without cookie and POST without key must return 401
(POST returns 503 if the ingest key is not configured). Authorized JPEG
returns 201; oversize 413; wrong MIME 415; repeat within ten seconds 429.
Check snapshot and timestamp in authenticated Pantauan Asap tab. Never
use the telemetry endpoint for these photos. Inference, full JPEG decoding,
capture timestamps, production camera and operational history are deferred.
