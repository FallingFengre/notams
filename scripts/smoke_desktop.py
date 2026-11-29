"""Smoke-test an installed NOTAMS desktop bundle on loopback, without online providers."""

import argparse
import json
import os
from pathlib import Path
import socket
import subprocess
import tempfile
import time
from urllib.error import URLError
from urllib.request import ProxyHandler, Request, build_opener


def check_bundle(executable):
    opener = build_opener(ProxyHandler({}))
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        port = probe.getsockname()[1]
    base = f"http://127.0.0.1:{port}"
    with tempfile.TemporaryDirectory() as directory:
        env = dict(os.environ, NOTAMS_PORT=str(port), NOTAMS_HOST="127.0.0.1",
                   NOTAMS_WEBVIEW_HOST="127.0.0.1", NOTAMS_DATA_DIR=directory,
                   NOTAMS_BROWSER_MODE="true", NOTAMS_NO_OPEN_BROWSER="1")
        process = subprocess.Popen([str(executable.resolve())], env=env, cwd=directory)
        try:
            for _ in range(150):
                if process.poll() is not None:
                    raise RuntimeError(f"App exited during startup ({process.returncode})")
                try:
                    with opener.open(base + "/api/runtime_status", timeout=1) as response:
                        status = json.load(response)
                    break
                except URLError:
                    time.sleep(0.2)
            else:
                raise TimeoutError("Bundle did not serve its runtime status")

            assert status["lightweight_bundle"] and status["mode"] == "frozen", status
            assert status["realtime_sources"] == ["DAIP", "MSA"], status
            assert status["ca_bundle_exists"] and not status["archive_available"], status
            for path in ("/", "/scripts/globeView.js", "/scripts/measureGeodesic.js",
                         "/statics/geographiclib/geographiclib-geodesic.min.js",
                         "/statics/globe/world-topo.json", "/statics/globe/earth-satellite.jpg"):
                with opener.open(base + path, timeout=5) as response:
                    assert response.read(80), path
            raw = ("AREA A: N240000E1100000-N241000E1100000-N241000E1101000\n"
                   "AREA B: N260000E1100000-N261000E1100000-N261000E1101000")
            data = json.dumps({"raw": raw}).encode("utf-8")
            request = Request(base + "/api/parse_manual", data=data,
                              headers={"Content-Type": "application/json"})
            with opener.open(request, timeout=5) as response:
                result = json.load(response)
            assert [area["type"] for area in result["GEOMETRY"]] == ["polygon", "polygon"], result
            assert Path(status["data_dir"]).resolve() == Path(directory).resolve()
            print("Frozen app served its map, globe, ruler and two published areas.")
        finally:
            process.terminate()
            try:
                process.wait(timeout=8)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait()


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("executable", type=Path)
    check_bundle(parser.parse_args().executable)
