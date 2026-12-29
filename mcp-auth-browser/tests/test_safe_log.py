import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from safe_log import describe_failure  # noqa: E402

SECRET = "synthetic-password"


def fail():
    raise ValueError(SECRET)


class SafeLogTest(unittest.TestCase):
    def test_chain_and_frames_without_messages(self):
        try:
            try:
                fail()
            except ValueError:
                raise RuntimeError(SECRET) from None
        except RuntimeError as error:
            text = describe_failure(error)
        self.assertNotIn(SECRET, text)
        self.assertRegex(text, r"^RuntimeError at test_safe_log\.py:\d+ in test_chain")
        self.assertRegex(text, r"caused by ValueError at test_safe_log\.py:\d+ in fail < ")

    def test_error_never_raised(self):
        self.assertEqual(describe_failure(KeyError(SECRET)), "KeyError at unknown")


if __name__ == "__main__":
    unittest.main()
