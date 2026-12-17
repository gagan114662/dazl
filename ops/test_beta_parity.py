"""Run release acceptance regressions with the existing ops test suite."""
from pathlib import Path
import subprocess
import unittest


class TestBetaParity(unittest.TestCase):
    def test_beta_parity(self):
        suite = Path(__file__).resolve().parent / "acceptance" / "checks" / "beta-parity.test.mjs"
        subprocess.run(["node", "--test", str(suite)], check=True, timeout=45)
