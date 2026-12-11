"""Send local test JPEGs to JRAIoT Vision; standard library only."""
import argparse
import itertools
import os
from pathlib import Path
import time
from urllib.parse import urlsplit
from urllib.request import Request, build_opener, HTTPRedirectHandler
from urllib.error import HTTPError, URLError

class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("folder", type=Path)
    parser.add_argument("--url", default="https://adi-incinerator.live/api/vision/test")
    parser.add_argument("--interval", type=float, default=60)
    parser.add_argument("--once", action="store_true")
    args = parser.parse_args()
    key = os.environ.get("VISION_INGEST_KEY", "")
    url = urlsplit(args.url)
    if url.scheme != "https" or not url.hostname or url.username or url.password:
        parser.error("HTTPS URL required")
    if len(key) < 32:
        parser.error("Set VISION_INGEST_KEY in your environment")
    if not args.interval >= 10 or not args.interval < float("inf"):
        parser.error("Interval must be at least 10 seconds")
    if not args.folder.is_dir():
        parser.error("Folder not found")
    images = sorted(p for p in args.folder.iterdir()
                    if p.is_file() and p.suffix.lower() in (".jpg", ".jpeg"))
    if not images:
        parser.error("No JPG/JPEG files")
    opener = build_opener(NoRedirect())
    for path in images if args.once else itertools.cycle(images):
        try:
            with path.open("rb") as stream:
                body = stream.read(512 * 1024 + 1)
            if len(body) > 512 * 1024 or not body.startswith(b"\xff\xd8") or not body.endswith(b"\xff\xd9"):
                print("Skipped (JPEG max 512 KiB):", path.name, flush=True)
            else:
                req = Request(args.url, data=body, method="POST",
                              headers={"Content-Type": "image/jpeg", "Authorization": "Bearer " + key})
                with opener.open(req, timeout=20) as response:
                    print(path.name, response.status, response.read(4096).decode(), flush=True)
        except (HTTPError, URLError, OSError) as exc:
            print("Upload failed:", exc, flush=True)
        if not args.once or path != images[-1]:
            time.sleep(args.interval)

if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        print("Stopped.")
