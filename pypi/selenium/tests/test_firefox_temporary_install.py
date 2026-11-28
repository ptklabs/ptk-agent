"""Actual launcher tests: fake native WebDriver only, never launch a browser."""
import os
import unittest
from unittest.mock import patch

from ptk_selenium.browsers import firefox as module


class FakeOptions:
    def __init__(self):
        self.arguments = []
        self.preferences = {}
        self.profile = None
        self.binary_location = None

    def add_argument(self, value):
        self.arguments.append(value)

    def set_preference(self, key, value):
        self.preferences[key] = value


class FakeProfile:
    def __init__(self, path):
        self.path = path

    def add_extension(self, path):
        raise AssertionError("temporary mode must not substitute profile staging for native install")


class FirefoxTemporaryInstallTests(unittest.TestCase):
    def launcher(self, **kwargs):
        return module.FirefoxLauncher(profile_dir="/owned/profile", extension_xpi_path="selected.xpi",
                                      binary_location="/selected/firefox", **kwargs)

    def test_temporary_install_is_acknowledged_before_return_and_first_navigation(self):
        order = []
        class Driver:
            def install_addon(self, path, temporary=False):
                order.append(("install", path, temporary))
                return "actual-addon-id"

            def get(self, url):
                order.append(("navigate",))

        driver = Driver()
        def create(**kwargs):
            order.append(("create",))
            options = kwargs["options"]
            self.assertIsInstance(options.profile, FakeProfile)
            self.assertEqual(options.profile.path, "/owned/profile")
            self.assertEqual(options.arguments, ["-no-remote", "-headless", "existing-extra"])
            self.assertEqual(options.binary_location, "/selected/firefox")
            self.assertEqual(options.preferences["existing-pref"], "unchanged")
            return driver
        with patch.object(module, "FirefoxOptions", FakeOptions), patch.object(module, "FirefoxProfile", FakeProfile), patch.object(module.webdriver, "Firefox", side_effect=create):
            returned = self.launcher(headless=True, extra_args=["existing-extra"], prefs={"existing-pref": "unchanged"}).launch()
            self.assertIs(returned, driver)
            self.assertEqual(order, [("create",), ("install", os.path.abspath("selected.xpi"), True)])
            returned.get("not-issued-by-launcher")
        self.assertEqual(order[-1], ("navigate",))

    def test_temporary_without_profile_still_uses_native_install(self):
        calls = []
        driver = type("Driver", (), {"install_addon": lambda self, path, temporary=False: calls.append((path, temporary)) or "owned-id"})()
        with patch.object(module, "FirefoxOptions", FakeOptions), patch.object(module.webdriver, "Firefox", return_value=driver):
            launcher = module.FirefoxLauncher(extension_xpi_path="selected.xpi", binary_location="/selected/firefox")
            self.assertIs(launcher.launch(), driver)
        self.assertEqual(calls, [(os.path.abspath("selected.xpi"), True)])

    def test_profile_mode_retains_original_profile_arguments_and_never_installs(self):
        driver = type("Driver", (), {"install_addon": lambda *args, **kwargs: self.fail("profile mode must not install")})()
        with patch.object(module, "FirefoxOptions", FakeOptions), patch.object(module, "FirefoxProfile", side_effect=AssertionError("profile mode must not clone")), patch.object(module.webdriver, "Firefox", return_value=driver) as create:
            launcher = module.FirefoxLauncher(profile_dir="/owned/profile", install_mode="profile", binary_location="/selected/firefox")
            self.assertIs(launcher.launch(), driver)
        options = create.call_args.kwargs["options"]
        self.assertEqual(options.arguments, ["-profile", "/owned/profile", "-no-remote"])
        self.assertIsNone(options.profile)

    def test_install_exception_quits_owned_driver_and_preserves_original_even_if_quit_fails(self):
        original = RuntimeError("native installation refused")
        for quit_fails in (False, True):
            with self.subTest(quit_fails=quit_fails):
                calls = []
                class Driver:
                    def install_addon(self, *args, **kwargs):
                        calls.append("install")
                        raise original
                    def quit(self):
                        calls.append("quit")
                        if quit_fails: raise OSError("cleanup failed")
                with patch.object(module, "FirefoxOptions", FakeOptions), patch.object(module, "FirefoxProfile", FakeProfile), patch.object(module.webdriver, "Firefox", return_value=Driver()):
                    with self.assertRaises(RuntimeError) as caught: self.launcher().launch()
                self.assertIs(caught.exception, original)
                self.assertEqual(calls, ["install", "quit"])

    def test_empty_or_invalid_install_receipt_quits_before_return(self):
        for receipt in (None, "", "  ", False, {"id": "not-native-receipt"}):
            with self.subTest(receipt=receipt):
                calls = []
                driver = type("Driver", (), {
                    "install_addon": lambda *args, **kwargs: receipt,
                    "quit": lambda *args: calls.append("quit"),
                })()
                with patch.object(module, "FirefoxOptions", FakeOptions), patch.object(module, "FirefoxProfile", FakeProfile), patch.object(module.webdriver, "Firefox", return_value=driver):
                    with self.assertRaisesRegex(RuntimeError, "not acknowledged"): self.launcher().launch()
                self.assertEqual(calls, ["quit"])

    def test_driver_creation_exception_is_preserved_without_any_install_or_quit(self):
        original = RuntimeError("native browser launch refused")
        with patch.object(module, "FirefoxOptions", FakeOptions), patch.object(module, "FirefoxProfile", FakeProfile), patch.object(module.webdriver, "Firefox", side_effect=original):
            with self.assertRaises(RuntimeError) as caught: self.launcher().launch()
        self.assertIs(caught.exception, original)

    def test_missing_temporary_xpi_still_fails_before_native_launch(self):
        with patch.object(module.webdriver, "Firefox") as create:
            with self.assertRaisesRegex(ValueError, "required"):
                module.FirefoxLauncher(install_mode="temporary", binary_location="/selected/firefox")
            create.assert_not_called()


if __name__ == "__main__":
    unittest.main()
