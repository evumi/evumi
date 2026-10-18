import importlib.util
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("clock_guard", Path(__file__).with_name("clock-guard.py"))
guard = importlib.util.module_from_spec(spec)
spec.loader.exec_module(guard)


def samples(a=1636, b=1636.5):
    return [{"epoch": a, "monotonic": 100, "rtt": .04},
            {"epoch": b, "monotonic": 100, "rtt": .06}]


class ClockGuardTest(unittest.TestCase):
    def test_forward_offset_and_elapsed_time(self):
        self.assertEqual(guard.decision(samples(), 110, 1010), (1646.25, 636.25))

    def test_unsafe_sources_never_change_clock(self):
        for data, wall in [(samples(1636, 1640), 1000), (samples(), 2000),
                           (samples(), 0), (samples(float("nan")), 1000),
                           (samples()[:1], 1000)]:
            with self.subTest(data=data, wall=wall), self.assertRaises(ValueError):
                guard.decision(data, 100, wall)

    def test_check_does_not_apply_without_flag(self):
        with patch.object(guard, "sample", side_effect=samples()), \
             patch.object(guard.time, "monotonic", return_value=100), \
             patch.object(guard.time, "time", return_value=1000), \
             patch.object(guard.time, "clock_settime", create=True) as setter:
            self.assertEqual(guard.check()["action"], "correction_required")
            setter.assert_not_called()

    def test_apply_forward_and_tolerate_http_precision(self):
        for wall, expected in [(1000, "corrected_forward"), (1636, "healthy")]:
            with patch.object(guard, "sample", side_effect=samples()), \
                 patch.object(guard.time, "monotonic", return_value=100), \
                 patch.object(guard.time, "time", return_value=wall), \
                 patch.object(guard.time, "clock_settime", create=True) as setter:
                self.assertEqual(guard.check(apply=True)["action"], expected)
                self.assertEqual(setter.call_count, int(expected == "corrected_forward"))

    def test_concurrent_ntp_step_aborts(self):
        with patch.object(guard, "sample", side_effect=samples()), \
             patch.object(guard.time, "monotonic", return_value=100), \
             patch.object(guard.time, "time", side_effect=[1000, 1636]), \
             patch.object(guard.time, "clock_settime", create=True) as setter:
            with self.assertRaisesRegex(ValueError, "during sampling"):
                guard.check(apply=True)
            setter.assert_not_called()

    def test_rtc_sync_and_failure_are_recorded(self):
        for failure in [False, True]:
            with TemporaryDirectory() as directory, \
                 patch('sys.argv', ['clock-guard', '--apply', '--sync-rtc', '--state-dir', directory]), \
                 patch.object(guard, 'check', return_value={'action':'corrected_forward'}), \
                 patch.object(guard.shutil, 'which', return_value='/usr/sbin/hwclock'), \
                 patch.object(guard.subprocess, 'run', side_effect=RuntimeError('RTC write failed') if failure else None) as sync, \
                 patch('builtins.print'):
                if failure:
                    with self.assertRaises(SystemExit): guard.main()
                else:
                    guard.main()
                sync.assert_called_once_with(['/usr/sbin/hwclock', '--systohc', '--utc', '--noadjfile'], check=True, timeout=5, capture_output=True)
                state=json.loads((Path(directory)/'status.json').read_text())
                self.assertEqual(state['action'], 'failed' if failure else 'corrected_forward')
                if not failure: self.assertTrue(state['rtcSynced'])


if __name__ == "__main__":
    unittest.main()
