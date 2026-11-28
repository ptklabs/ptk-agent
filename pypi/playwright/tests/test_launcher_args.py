import unittest
from tempfile import TemporaryDirectory

from ptk_playwright.config import PTKPlaywrightConfig
from ptk_playwright.launcher import _build_chromium_args, _chromium_selector_description


class ChromiumLauncherArgsTests(unittest.TestCase):
    def test_edge_logging_reports_channel_instead_of_default_chromium_executable(self):
        config = PTKPlaywrightConfig(browser="edge")
        self.assertEqual(
            _chromium_selector_description(config, "msedge", "/playwright/chromium"),
            "playwright-channel:msedge",
        )

    def test_disable_features_is_emitted_once(self):
        with TemporaryDirectory() as extension_path:
            args = _build_chromium_args(
                PTKPlaywrightConfig(extension_path=extension_path)
            )
        feature_args = [arg for arg in args if arg.startswith("--disable-features=")]

        self.assertEqual(
            feature_args,
            ["--disable-features=DisableLoadExtensionCommandLineSwitch,TranslateUI"],
        )


if __name__ == "__main__":
    unittest.main()
