"""Unit tests for backend/region resolution in verify_autodeploy_build.py (no network).

Run: python3 execution/checks/test_verify_autodeploy_build.py
"""
import contextlib
import importlib.util
import io
import tempfile
import unittest
from pathlib import Path
from unittest import mock

SCRIPT = Path(__file__).resolve().parent / "verify_autodeploy_build.py"
SPEC = importlib.util.spec_from_file_location("verify_autodeploy_build", SCRIPT)
verifier = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(verifier)

PROJECT = "proj"
TOKEN = "stub-token"
URL_YAML = "origin: saoc-prod--proj.europe-west4.hosted.app\n"
NO_URL_YAML = "SITE_URL: https://beta.saoc.co.za\n"


def backend_item(region: str, backend: str) -> dict:
    return {"name": f"projects/{PROJECT}/locations/{region}/backends/{backend}"}


class ResolveBackendTests(unittest.TestCase):
    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.yaml_path = Path(tmp.name) / "apphosting.yaml"
        patcher = mock.patch.object(verifier, "APPHOSTING_YAML", self.yaml_path)
        patcher.start()
        self.addCleanup(patcher.stop)

    def resolve(self, yaml_text, api_items, backend=None, region=None):
        self.yaml_path.write_text(yaml_text)
        with mock.patch.object(verifier, "list_all_pages", return_value=api_items) as api:
            result = verifier.resolve_backend_and_region(PROJECT, TOKEN, backend, region)
        return result, api

    def test_url_present_in_yaml_skips_api(self):
        result, api = self.resolve(URL_YAML, [])
        self.assertEqual(result, (("saoc-prod", "europe-west4"), ""))
        api.assert_not_called()

    def test_url_absent_single_backend_from_api(self):
        items = [backend_item("europe-west4", "saoc-prod")]
        result, api = self.resolve(NO_URL_YAML, items)
        self.assertEqual(result, (("saoc-prod", "europe-west4"), ""))
        self.assertIn("/locations/-/backends", api.call_args.args[0])

    def test_url_absent_two_backends_without_flag_fails_listing_ids(self):
        items = [backend_item("europe-west4", "saoc-prod"), backend_item("us-central1", "other")]
        result, _ = self.resolve(NO_URL_YAML, items)
        self.assertIsNone(result[0])
        self.assertIn("saoc-prod", result[1])
        self.assertIn("other", result[1])
        self.assertIn("--backend", result[1])

    def test_backend_flag_disambiguates_api_list(self):
        items = [backend_item("europe-west4", "saoc-prod"), backend_item("us-central1", "other")]
        result, _ = self.resolve(NO_URL_YAML, items, backend="other")
        self.assertEqual(result, (("other", "us-central1"), ""))

    def test_backend_and_region_override_everything_without_api(self):
        result, api = self.resolve(URL_YAML, [], backend="x", region="y")
        self.assertEqual(result, (("x", "y"), ""))
        api.assert_not_called()

    def test_region_override_applies_to_yaml_backend(self):
        result, _ = self.resolve(URL_YAML, [], region="us-central1")
        self.assertEqual(result, (("saoc-prod", "us-central1"), ""))

    def test_api_failure_reports_what_was_tried(self):
        self.yaml_path.write_text(NO_URL_YAML)
        error = verifier.urllib.error.URLError("boom")
        with mock.patch.object(verifier, "list_all_pages", side_effect=error):
            result = verifier.resolve_backend_and_region(PROJECT, TOKEN, None, None)
        self.assertIsNone(result[0])
        self.assertIn("no usable *.hosted.app URL", result[1])
        self.assertIn("backends API call failed", result[1])


class MainExitCodeTests(unittest.TestCase):
    def test_unresolvable_backend_exits_2_with_message(self):
        argv = ["verify_autodeploy_build.py", "--commit", "abc"]
        stderr = io.StringIO()
        with mock.patch("sys.argv", argv), \
                mock.patch.object(verifier, "resolve_project_id", return_value=PROJECT), \
                mock.patch.object(verifier, "resolve_full_commit", return_value="a" * 40), \
                mock.patch.object(verifier, "get_access_token", return_value=TOKEN), \
                mock.patch.object(verifier, "backend_from_yaml", return_value=None), \
                mock.patch.object(verifier, "list_all_pages", return_value=[]), \
                contextlib.redirect_stderr(stderr):
            code = verifier.main()
        self.assertEqual(code, 2)
        self.assertIn("SETUP FAILURE: could not resolve backend/region", stderr.getvalue())


if __name__ == "__main__":
    unittest.main()
