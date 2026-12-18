"""The release.yml `mini-test` step, run for real with a fake scripts/mini_test.py: a missing or empty dispatch credential and an
unavailable mini FALL BACK to hosted macOS (state=unavailable, exit 0); a verified pass drops the hosted leg; a verified failure
and an integrity or config problem block the release (non-zero). Runs the step's own shell text extracted from the workflow."""
import os
import re
import subprocess
import tempfile
import unittest
from pathlib import Path

WF = (Path(__file__).resolve().parents[1] / ".github" / "workflows" / "release.yml").read_text()
STEP = re.search(r"id: mini\n(?:.*\n)*?        run: \|\n((?:          .*\n|\n)+)", WF).group(1)
STEP = "\n".join(line[10:] for line in STEP.split("\n"))

class T(unittest.TestCase):
    def run_step(self, token, rc):
        with tempfile.TemporaryDirectory() as d:
            d = Path(d); (d / "scripts").mkdir()
            (d / "scripts" / "mini_test.py").write_text(f"import sys\nopen('called','w').write('1')\nsys.exit({rc})\n")
            out = d / "out"; out.write_text("")
            env = {"PATH": os.environ["PATH"], "GITHUB_OUTPUT": str(out), "GITHUB_SHA": "a" * 40, "MINI_REPO": "o/r",
                   "MINI_WORKFLOW_SHA": "b" * 40, "GH_TOKEN": token}
            p = subprocess.run(["bash", "-c", STEP], cwd=d, env=env, capture_output=True, text=True)
            return p.returncode, out.read_text().strip(), (d / "called").exists()

    def test_missing_or_empty_credential_falls_back_without_calling_the_mini(self):
        self.assertEqual(self.run_step("", 0), (0, "state=unavailable", False))

    def test_unavailable_mini_falls_back(self):
        self.assertEqual(self.run_step("t", 10), (0, "state=unavailable", True))

    def test_verified_pass_drops_hosted_macos(self):
        self.assertEqual(self.run_step("t", 0), (0, "state=pass", True))

    def test_failures_block_the_release(self):
        for rc in (40, 20, 30):
            self.assertNotEqual(self.run_step("t", rc)[0], 0, rc)

if __name__ == "__main__":
    unittest.main()
