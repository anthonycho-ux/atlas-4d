#!/usr/bin/env python3

import json
import subprocess
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent
FIXTURE_SCRIPT = ROOT / "out" / "verify" / "spz-fixture.mjs"
SPZ_PATH = ROOT / "web" / "skin" / "chisel-4d-mindmap.spz"


class SPZFixtureTest(unittest.TestCase):
    def test_worldlabs_spz_layout(self):
        if not SPZ_PATH.exists():
            self.skipTest("web/skin/chisel-4d-mindmap.spz is not present")
        proc = subprocess.run(
            ["node", str(FIXTURE_SCRIPT)],
            cwd=ROOT,
            text=True,
            capture_output=True,
            timeout=30,
        )
        self.assertEqual(proc.returncode, 0, proc.stderr + proc.stdout)
        result = json.loads(proc.stdout)
        self.assertEqual(result["positionCount"], 876563)
        self.assertEqual(result["attrs"]["position"]["itemSize"], 3)
        self.assertEqual(result["attrs"]["position"]["array"], "Float32Array")
        self.assertEqual(result["attrs"]["covariance"]["itemSize"], 6)
        self.assertEqual(result["attrs"]["covariance"]["array"], "Float32Array")
        self.assertEqual(result["attrs"]["color"]["itemSize"], 4)
        self.assertEqual(result["attrs"]["color"]["array"], "Uint8ClampedArray")
        self.assertTrue(result["attrs"]["color"]["normalized"])
        self.assertEqual(result["covariance"]["badPD"], 0)
        self.assertGreaterEqual(result["alpha"]["min"], 0)
        self.assertLessEqual(result["alpha"]["max"], 1)
        self.assertTrue(all(result["checks"].values()))
        print(
            "spz_fixture count=876563 attrs=position:3/f32,covariance:6/f32,color:4/u8norm "
            f"badPD=0 alpha=[{result['alpha']['min']},{result['alpha']['max']}]"
        )


if __name__ == "__main__":
    unittest.main()
