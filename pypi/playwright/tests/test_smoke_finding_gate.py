import importlib.util
import unittest
from types import SimpleNamespace
from unittest.mock import patch
from pathlib import Path


SMOKE_PATH = Path(__file__).resolve().parents[1] / "smoke" / "juice_shop_scan.py"
SPEC = importlib.util.spec_from_file_location("ptk_playwright_juice_shop_smoke", SMOKE_PATH)
SMOKE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(SMOKE)


class SmokeFindingGateTests(unittest.TestCase):
    def test_diagnostic_iast_only_does_not_read_dast_telemetry(self):
        class NoDastDriver:
            def get_session_progress(self, **_kwargs):
                self.fail("DAST telemetry must not be requested")
        with patch.object(SMOKE, "write_json_artifact") as write:
            self.assertIsNone(SMOKE.write_requested_dast_phase_performance(
                SimpleNamespace(engines=["IAST"]), NoDastDriver(), "dast-performance-start.json"))
            write.assert_not_called()
        with patch.object(SMOKE, "capture_dast_phase_performance", return_value={"phases": {}}) as capture, \
                patch.object(SMOKE, "write_json_artifact", return_value="retained") as write:
            self.assertEqual(SMOKE.write_requested_dast_phase_performance(
                SimpleNamespace(engines=["DAST", "IAST"]), object(), "dast-performance-final.json", True), "retained")
            capture.assert_called_once_with(unittest.mock.ANY, require_nonzero=True)
            write.assert_called_once()

    def test_full_readiness_uses_one_original_budget_and_exact_worker_event(self):
        manifest = {"name": "selected Full", "version": "10", "manifest_version": 3,
                    "background": {"service_worker": "app.js", "type": "module"}}
        class Worker:
            url = "chrome-extension://" + "a" * 32 + "/app.js"
            def evaluate(self, expression, arg=None):
                self.calls.append((expression, arg))
                if expression == SMOKE.FULL_READY_OBSERVER:
                    return {"installed": True}
            calls = []
        worker = Worker()
        foreign = SimpleNamespace(url="https://foreign.invalid/app.js")
        class Context:
            service_workers = [foreign]
            def wait_for_event(self, event, predicate, timeout):
                self.worker_wait = timeout
                self.assert_event = event
                assert not predicate(foreign) and predicate(worker)
                return worker
            def expect_console_message(self, predicate, timeout):
                self.console_wait = timeout
                assert not predicate(SimpleNamespace(worker=foreign, text=SMOKE.FULL_READY_MARKER))
                assert not predicate(SimpleNamespace(worker=worker, text="private text"))
                class Event:
                    value = SimpleNamespace(worker=worker, text=SMOKE.FULL_READY_MARKER)
                    def __enter__(self): return self
                    def __exit__(self, *args): return False
                return Event()
        context = Context()
        config = SimpleNamespace(is_firefox=lambda: False, extension_path="/selected", ready_timeout=30)
        with patch.object(SMOKE.Path, "read_text", return_value=SMOKE.json.dumps(manifest)), patch.object(SMOKE.time, "monotonic", side_effect=[10, 20, 31]):
            self.assertTrue(SMOKE.wait_selected_full_worker_ready(SimpleNamespace(context=context), config, 0))
            with self.assertRaisesRegex(RuntimeError, "original startup budget"):
                SMOKE.remaining_startup_seconds(0, 30)
        self.assertEqual(context.worker_wait, 20000)
        self.assertEqual(context.console_wait, 10000)
        self.assertEqual(worker.calls[0][1], {"name": "selected Full", "version": "10"})
        self.assertIn("close", worker.calls[-1][0])

    def test_full_readiness_rejection_cleans_observer_and_auto_firefox_never_use_worker_api(self):
        manifest = {"name": "Full", "version": "10", "manifest_version": 3, "background": {"service_worker": "app.js"}}
        class Worker:
            url = "chrome-extension://" + "a" * 32 + "/app.js"
            calls = []
            def evaluate(self, expression, arg=None):
                self.calls.append(expression)
                return {"installed": True}
        worker = Worker()
        class Context:
            service_workers = [worker]
            def expect_console_message(self, predicate, timeout):
                class Event:
                    value = SimpleNamespace(worker=worker, text=SMOKE.FULL_READY_FAILED_MARKER)
                    def __enter__(self): return self
                    def __exit__(self, *args): return False
                assert predicate(Event.value)
                return Event()
        config = SimpleNamespace(is_firefox=lambda: False, extension_path="/selected", ready_timeout=30)
        with patch.object(SMOKE.Path, "read_text", return_value=SMOKE.json.dumps(manifest)):
            with self.assertRaisesRegex(RuntimeError, "bootstrap failed"):
                SMOKE.wait_selected_full_worker_ready(SimpleNamespace(context=Context()), config, SMOKE.time.monotonic())
        self.assertIn("close", worker.calls[-1])
        config.is_firefox = lambda: True
        self.assertFalse(SMOKE.wait_selected_full_worker_ready(object(), config, 0))
        config.is_firefox = lambda: False
        manifest["background"]["service_worker"] = "app_automation.js"
        with patch.object(SMOKE.Path, "read_text", return_value=SMOKE.json.dumps(manifest)):
            self.assertFalse(SMOKE.wait_selected_full_worker_ready(object(), config, 0))

    def test_actual_serialized_readiness_observer_preserves_original_promise_and_private_identity(self):
        import subprocess
        script = r"""
const assert=require('node:assert/strict'), vm=require('node:vm');
const source=JSON.parse(require('node:fs').readFileSync(0,'utf8'));
(async()=>{
 for(const mode of ['pending','resolved','rejected','foreign-origin','foreign-manifest','replaced','closed']){
  const sandbox=vm.createContext({});
  vm.runInContext(`globalThis.messages=[];globalThis.console={debug:value=>messages.push(value)};
   globalThis.location={href:'chrome-extension://'+'a'.repeat(32)+'/app.js'};
   globalThis.chrome={runtime:{id:'a'.repeat(32),getManifest:()=>({name:'Full',version:'10',manifest_version:3,background:{service_worker:'app.js',type:'module'}})}};
   globalThis.ptk_app={settings:{_ready:false},_bootstrapped:false};
   globalThis.original=new Promise((resolve,reject)=>{globalThis.resolveReady=resolve;globalThis.rejectReady=reject});
   ptk_app.ready=original;`,sandbox);
  if(mode==='foreign-origin')vm.runInContext("location.href='https://foreign.invalid/app.js'",sandbox);
  if(mode==='foreign-manifest')vm.runInContext("chrome.runtime.getManifest=()=>({name:'other'})",sandbox);
  if(mode==='resolved')vm.runInContext("ptk_app.settings._ready=true;ptk_app._bootstrapped=true;resolveReady(ptk_app)",sandbox);
  const installed=vm.runInContext('('+source+')({name:"Full",version:"10"})',sandbox);
  assert.equal(installed.installed,!mode.startsWith('foreign'));
  assert.equal(vm.runInContext('ptk_app.ready===original',sandbox),true);
  assert.equal(vm.runInContext('typeof require+":"+typeof module+":"+typeof process+":"+typeof setTimeout',sandbox),'undefined:undefined:undefined:undefined');
  if(mode==='replaced')vm.runInContext('ptk_app={ready:original,settings:{_ready:true},_bootstrapped:true}',sandbox);
  if(mode==='closed')vm.runInContext('__ptkSmokeFullReadiness.close()',sandbox);
  if(mode==='rejected')vm.runInContext("globalThis.expectedError=new Error('private rejection');rejectReady(expectedError)",sandbox);
  else if(mode!=='resolved')vm.runInContext('ptk_app.settings._ready=true;ptk_app._bootstrapped=true;resolveReady(ptk_app)',sandbox);
  await Promise.resolve();await Promise.resolve();
  if(mode==='rejected'){
   await assert.rejects(vm.runInContext('original',sandbox), error=>error===sandbox.expectedError);
  }else{
   assert.equal(await vm.runInContext('original.then(value=>value===ptk_app)',sandbox),true);
  }
  const rows=JSON.parse(vm.runInContext('JSON.stringify(messages)',sandbox));
  if(mode.startsWith('foreign')||mode==='closed')assert.deepEqual(rows,[]);
  else assert.deepEqual(rows,[mode==='rejected'||mode==='replaced'?'[PTK smoke] full_app_not_ready':'[PTK smoke] full_app_ready']);
  vm.runInContext('globalThis.__ptkSmokeFullReadiness?.close()',sandbox);
  assert.equal(vm.runInContext("Object.hasOwn(globalThis,'__ptkSmokeFullReadiness')",sandbox),false);
 }
})().catch(()=>{process.exitCode=1});
"""
        result = subprocess.run(["node", "-e", script], input=SMOKE.json.dumps(SMOKE.FULL_READY_OBSERVER), text=True, capture_output=True)
        self.assertEqual(result.returncode, 0, "serialized browser-only readiness observer failed")
        self.assertNotIn("private", result.stdout + result.stderr)

    def test_passive_basket_evidence_keeps_wrong_method_status_but_no_private_data_and_caps64(self):
        class Page:
            main_frame = object()
            def __init__(self): self.callbacks = {}
            def on(self, event, callback): self.callbacks[event] = callback
            def remove_listener(self, event, callback):
                self.assert_callback = self.callbacks.pop(event)
                assert self.assert_callback is callback
        page = Page()
        traffic = SMOKE.BasketTrafficEvidence(page, "http://fixture.invalid")
        traffic.set_step("basket-add-a-second")
        request = SimpleNamespace(method="POST", url="http://fixture.invalid/api/BasketItems/secret-id?token=secret", frame=page.main_frame)
        page.callbacks["request"](request)
        page.callbacks["response"](SimpleNamespace(request=request, status=409, body="private-body", headers={"secret": "private"}))
        foreign = SimpleNamespace(method="PUT", url="http://foreign.invalid/api/BasketItems/secret-id", frame=page.main_frame)
        page.callbacks["request"](foreign)
        other_frame = SimpleNamespace(method="PUT", url=request.url, frame=object())
        page.callbacks["request"](other_frame)
        for _ in range(70): page.callbacks["requestfailed"](request)
        result = traffic.snapshot()
        self.assertEqual(result["rows"][1]["status"], 409)
        self.assertEqual(result["rows"][1]["method"], "POST")
        self.assertEqual(result["rows"][1]["step"], "basket-add-a-second")
        self.assertEqual(result["rows"][1]["routeTemplate"], "/api/BasketItems/:itemId")
        self.assertEqual(len(result["rows"]), 64)
        self.assertEqual(result["dropped"], 8)
        self.assertEqual(result["counts"], {"request": 1, "response": 1, "requestfailed": 70})
        self.assertNotIn("secret", str(result))
        self.assertNotIn("fixture.invalid", str(result))
        self.assertNotIn("private", str(result))
        traffic.close()
        self.assertEqual(page.callbacks, {})

    def test_early_journey_failure_records_before_cleanup_stops_once_and_reraises_same_error(self):
        class Page:
            main_frame = object()
            def on(self, *args): pass
            def remove_listener(self, *args): pass
            def screenshot(self, **kwargs): order.append("screenshot")
        order, artifacts = [], {}
        original = RuntimeError("original private journey error")
        class Driver:
            def get_session_progress(self, **kwargs):
                order.append("progress")
                return {"status": "running", "sessionId": "secret", "engines": {"SAST": {"findings": 3, "url": "private"}}}
            def end_session(self, **kwargs):
                order.append("stop")
                self.stop_args = kwargs
                return {"ok": True}
            def export_scan_payload(self, **kwargs):
                order.append("export")
                self.export_args = kwargs
                return {"scans": [{"engine": "SAST", "scan": {"findings": [{"body": "private"}], "url": "secret"}}]}
        driver = Driver()
        config = SimpleNamespace(screenshot_on_failure=True, artifacts_dir="/unused", immediate_analysis=False)
        def write(_config, name, value): artifacts[name] = value
        with patch.object(SMOKE, "write_json_artifact", side_effect=write), patch.object(SMOKE.Path, "mkdir"), patch.object(SMOKE, "write_framework_run_artifact") as framework, patch.object(SMOKE, "finish_spa_reply_diagnostic", side_effect=lambda *args: order.append("spa-finalize")):
            with self.assertRaises(RuntimeError) as caught:
                with SMOKE.smoke_journey_evidence(Page(), driver, config, "http://fixture.invalid", "start") as state:
                    state["sessionStarted"] = True
                    state["traffic"].set_step("basket-add-a-second")
                    raise original
            self.assertIs(caught.exception, original)
            self.assertEqual(framework.call_args.args[3], "failed")
        self.assertEqual(order, ["screenshot", "progress", "stop", "export", "spa-finalize"])
        self.assertEqual(driver.stop_args["timeout"], 45)
        self.assertEqual(driver.stop_args["max_wait"], 600)
        self.assertFalse(driver.export_args["include_bodies"])
        self.assertFalse(driver.export_args["include_evidence"])
        self.assertNotIn("private", str(artifacts))
        self.assertNotIn("secret", str(artifacts))
        self.assertEqual(artifacts["journey-failure-diagnostic.json"]["stage"], "basket-add-a-second")
        self.assertEqual(artifacts["journey-failure-diagnostic.json"]["status"], "FAILED")

    def test_early_diagnostic_failures_preserve_original_error_and_never_retry_attempted_stop(self):
        class Page:
            main_frame = object()
            def on(self, *args): pass
            def remove_listener(self, *args): pass
        driver = SimpleNamespace(get_session_progress=lambda **kwargs: (_ for _ in ()).throw(ValueError("private")),
                                 end_session=lambda **kwargs: self.fail("must not retry Stop"))
        config = SimpleNamespace(screenshot_on_failure=False)
        original = AssertionError("canonical required PUT missing")
        with patch.object(SMOKE, "write_json_artifact", side_effect=OSError("private")), patch.object(SMOKE, "write_framework_run_artifact", side_effect=OSError("private")):
            with self.assertRaises(AssertionError) as caught:
                with SMOKE.smoke_journey_evidence(Page(), driver, config, "http://fixture.invalid", "start") as state:
                    state["sessionStarted"] = state["stopAttempted"] = True
                    raise original
            self.assertIs(caught.exception, original)

    def test_each_existing_diagnostic_timeout_is_nonmasking_and_cleanup_still_truthful(self):
        for failure in ("progress", "stop", "export"):
            with self.subTest(failure=failure):
                calls, artifacts = [], {}
                original = RuntimeError("canonical journey failure")
                def action(name, value):
                    def invoke(**kwargs):
                        calls.append(name)
                        if name == failure:
                            raise TimeoutError("existing operation contract expired")
                        return value
                    return invoke
                driver = SimpleNamespace(get_session_progress=action("progress", {"status": "running"}),
                    end_session=action("stop", {"ok": True}), export_scan_payload=action("export", {"scans": []}))
                page = SimpleNamespace(main_frame=object(), on=lambda *args: None, remove_listener=lambda *args: None)
                config = SimpleNamespace(screenshot_on_failure=False, immediate_analysis=False)
                with patch.object(SMOKE, "write_json_artifact", side_effect=lambda config, name, value: artifacts.update({name: value})), patch.object(SMOKE, "write_framework_run_artifact"):
                    with self.assertRaises(RuntimeError) as caught:
                        with SMOKE.smoke_journey_evidence(page, driver, config, "http://fixture.invalid", "start") as state:
                            state["sessionStarted"] = True
                            raise original
                    self.assertIs(caught.exception, original)
                self.assertEqual(calls[:2], ["progress", "stop"])
                report = artifacts["journey-failure-diagnostic.json"]
                self.assertEqual(report["status"], "FAILED")
                self.assertEqual(report["cleanup"]["status"], "UNAVAILABLE" if failure == "stop" else "ACKNOWLEDGED")
                if failure == "stop": self.assertNotIn("export", calls)

    def test_failed_export_reply_is_not_mislabeled_captured_and_normal_exit_does_not_cleanup_twice(self):
        artifacts = {}
        page = SimpleNamespace(main_frame=object(), on=lambda *args: None, remove_listener=lambda *args: None)
        config = SimpleNamespace(screenshot_on_failure=False, immediate_analysis=False)
        driver = SimpleNamespace(get_session_progress=lambda **kwargs: {}, end_session=lambda **kwargs: {"ok": True},
            export_scan_payload=lambda **kwargs: {"ok": False, "error": "private native error"})
        with patch.object(SMOKE, "write_json_artifact", side_effect=lambda config, name, value: artifacts.update({name: value})), patch.object(SMOKE, "write_framework_run_artifact"):
            with self.assertRaises(ValueError):
                with SMOKE.smoke_journey_evidence(page, driver, config, "http://fixture.invalid", "start") as state:
                    state["sessionStarted"] = True
                    raise ValueError("original")
            self.assertEqual(artifacts["journey-failure-diagnostic.json"]["export"]["status"], "UNAVAILABLE")
            self.assertNotIn("private", str(artifacts))
            with patch.object(SMOKE, "retain_early_smoke_failure") as failure:
                with SMOKE.smoke_journey_evidence(page, driver, config, "http://fixture.invalid", "start"):
                    pass
                failure.assert_not_called()

    def test_actual_smoke_guard_precedes_hidden_first_goto_and_early_journey_failure_finalizes(self):
        from contextlib import contextmanager, ExitStack
        order, statuses = [], []
        original = RuntimeError("required second A response absent")
        class Page:
            main_frame = object()
            def on(self, *args): pass
            def remove_listener(self, *args): pass
            def goto(self, *args): order.append("target-goto")
            def set_viewport_size(self, *args): pass
            def wait_for_selector(self, *args, **kwargs): pass
        page = Page()
        driver = SimpleNamespace(wait_ready=lambda timeout: {"extensionOrigin": "chrome-extension://" + "a" * 32},
            start_session=lambda **kwargs: {"status": "started"}, session_id="unused-private-id",
            get_findings=lambda **kwargs: {"findings": []}, get_session_progress=lambda **kwargs: {"status": "running"},
            end_session=lambda **kwargs: order.append("cleanup-stop") or {"ok": True},
            export_scan_payload=lambda **kwargs: {"scans": []})
        config = SimpleNamespace(ready_timeout=30, project=None, policy_code=None, screenshot_on_failure=False, immediate_analysis=False)
        @contextmanager
        def session(*args, **kwargs):
            try: yield page, driver
            finally: order.append("context-cleanup")
        def second_a(*args):
            order.append("second-a")
            raise original
        with ExitStack() as stack:
            replacements = {"ptk_session": session, "wait_selected_full_worker_ready": lambda *args: order.append("app-ready") or True,
                "clear_site_state": lambda *args: order.append("clear-first-goto"),
                "write_json_artifact": lambda *args: None, "write_browser_launch_artifact": lambda *args: None,
                "write_framework_run_artifact": lambda config, url, start, status, *args: statuses.append(status),
                "retain_safe_sast_gap_console": lambda *args: None, "install_optional_spa_reply_diagnostic": lambda *args: object(),
                "finish_spa_reply_diagnostic": lambda *args: order.append("spa-finalize"),
                "capture_dast_phase_performance": lambda *args, **kwargs: {}, "dismiss_overlays": lambda *args: None,
                "run_login_flow": lambda *args: None, "open_profile_page": lambda *args: None,
                "go_home": lambda *args: None, "add_products_to_basket": second_a}
            for name, value in replacements.items(): stack.enter_context(patch.object(SMOKE, name, value))
            stack.enter_context(patch.object(SMOKE.PTKPlaywrightConfig, "from_env", return_value=config))
            with self.assertRaises(RuntimeError) as caught: SMOKE.test_juice_shop_search()
            self.assertIs(caught.exception, original)
        self.assertEqual(order, ["app-ready", "clear-first-goto", "target-goto", "second-a", "cleanup-stop", "spa-finalize", "context-cleanup"])
        self.assertEqual(statuses, ["started", "failed"])

    def test_spa_diagnostic_failure_never_replaces_original_smoke_error(self):
        from unittest.mock import patch
        original = RuntimeError("original smoke failure")
        worker = type("Worker", (), {"evaluate": lambda *args: (_ for _ in ()).throw(RuntimeError("private diagnostic failure"))})()
        with patch.object(SMOKE, "write_json_artifact") as write:
            with self.assertRaises(RuntimeError) as caught:
                try: raise original
                finally: SMOKE.finish_spa_reply_diagnostic(worker, object())
            self.assertIs(caught.exception, original)
            self.assertEqual(write.call_args.args[2], {"status": "UNAVAILABLE"})

    def test_optional_spa_diagnostic_pins_source_and_exact_full_worker_before_evaluation(self):
        from unittest.mock import patch
        source = "() => ({installed:true})"
        class Worker:
            url = "chrome-extension://" + "a" * 32 + "/app.js"
            calls = 0
            def evaluate(self, script, arg):
                self.calls += 1
                self.last = (script, arg)
                return {"installed": True}
        worker = Worker()
        page = type("Page", (), {"context": type("Context", (), {"service_workers": [worker]})()})()
        with patch.dict(SMOKE.os.environ, {"PTK_SMOKE_SPA_PROBE_INSTALLER": source, "PTK_SMOKE_SPA_PROBE_INSTALLER_SHA256": "wrong"}):
            with self.assertRaises(AssertionError): SMOKE.install_optional_spa_reply_diagnostic(page, worker.url[:-7])
            self.assertEqual(worker.calls, 0)
        with patch.dict(SMOKE.os.environ, {"PTK_SMOKE_SPA_PROBE_INSTALLER": source, "PTK_SMOKE_SPA_PROBE_INSTALLER_SHA256": SMOKE.hashlib.sha256(source.encode()).hexdigest()}):
            self.assertIs(SMOKE.install_optional_spa_reply_diagnostic(page, worker.url[:-7]), worker)
            self.assertEqual(worker.calls, 1)
            self.assertEqual(worker.last[1], {"extensionOrigin": worker.url[:-7]})
            with self.assertRaises(AssertionError): SMOKE.install_optional_spa_reply_diagnostic(page, "chrome-extension://" + "b" * 32)

    def test_worker_console_retains_only_bounded_safe_gap_summary(self):
        from unittest.mock import patch
        worker = type("Worker", (), {"url": "chrome-extension://" + "a" * 32 + "/app.js"})()
        class Context:
            service_workers = [worker]
            def on(self, event, callback): self.callback = callback
        context = Context()
        page = type("Page", (), {"context": context})()
        with patch.object(SMOKE, "write_json_artifact") as write:
            SMOKE.retain_safe_sast_gap_console(page, object(), None)
            self.assertFalse(hasattr(context, "callback"))
            SMOKE.retain_safe_sast_gap_console(page, object(), "chrome-extension://" + "a" * 32)
            value = {"sourceGaps": 2, "reasons": {"capture_context_unavailable": 2, "secret-url": 7},
                     "collectorStages": {"root:candidate_many": 2}, "url": "private"}
            message = type("Message", (), {"worker": worker, "text": "[SAST] Source collection gap summary " + SMOKE.json.dumps(value)})()
            other = type("Worker", (), {"url": "chrome-extension://" + "b" * 32 + "/app.js"})()
            context.service_workers.append(other)
            message.worker = other
            context.callback(message)
            self.assertEqual(write.call_count, 0)
            message.worker = worker
            context.callback(message)
            captured = write.call_args.args[2][0]
            self.assertEqual(captured["collectorStages"], {"root:candidate_many": 2})
            self.assertNotIn("url", captured)
            self.assertNotIn("secret-url", captured["reasons"])
            for _ in range(70): context.callback(message)
            self.assertEqual(write.call_count, 64)
            message.worker = None
            context.callback(message)
            self.assertEqual(write.call_count, 64)

    def test_first_sast_status_observation_uses_actionable_count_once(self):
        seen = {}
        start = SMOKE.time.time()
        for count in (None, 0, True, "3"):
            SMOKE.observe_first_sast_findings({"engines": {"SAST": {"findings": count, "hints": 81}}}, start, seen)
        self.assertEqual(seen, {})
        SMOKE.observe_first_sast_findings({"engines": {"SAST": {"findings": 3}}}, start, seen)
        original = dict(seen)
        SMOKE.observe_first_sast_findings({"engines": {"SAST": {"findings": 6}}}, start, seen)
        self.assertEqual(seen, original)
        self.assertEqual(seen["actionableFindings"], 3)

    def test_stop_duration_gate_is_strict_and_does_not_invent_missing_measurements(self):
        SMOKE.assert_smoke_stop_duration(450)
        SMOKE.assert_smoke_stop_duration(9999)
        for invalid in (10000, 20000, -1, None, float('nan')):
            with self.assertRaises(AssertionError):
                SMOKE.assert_smoke_stop_duration(invalid)

    def test_live_sast_checkpoint_requires_real_required_findings_before_stop(self):
        finding = {"engine": "SAST", "name": "Angular DOM XSS innerHTML", "findingKind": "finding"}
        start = SMOKE.time.time()
        checkpoint = SMOKE.live_sast_checkpoint({"findings": [finding, dict(finding)]}, start, "before-stop")
        self.assertTrue(checkpoint["requiredSastSatisfied"])
        self.assertEqual(checkpoint["sastFindingCount"], 2)
        self.assertEqual(checkpoint["checkpoint"], "before-stop")
        self.assertGreaterEqual(checkpoint["elapsedMs"], 0)
        hints = [{**finding, "findingKind": "hint"}, {**finding, "findingKind": "artifact"}]
        self.assertFalse(SMOKE.live_sast_checkpoint({"findings": hints}, start, "journey")["requiredSastSatisfied"])
        self.assertFalse(SMOKE.live_sast_checkpoint({"findings": []}, start, "journey")["requiredSastSatisfied"])

    def test_visible_basket_journey_adds_a_twice_then_b(self):
        class Response:
            def __init__(self, method, path):
                self.url = f"http://localhost:3001{path}"
                self.request = type("Request", (), {"method": method})()
                self.status = 200

        class Page:
            main_frame = object()
            def __init__(self, include_get=True, wrong_second=False):
                self.listeners = []
                self.responses = []
                self.clicks = []
                self.include_get = include_get
                self.wrong_second = wrong_second
                self.windows = []

            def locator(self, _selector):
                return self

            def count(self):
                return 2

            def nth(self, index):
                page = self

                class Button:
                    def click(self, **_kwargs):
                        if _kwargs.get('force'):
                            raise AssertionError('canonical journey must not force a click')
                        page.clicks.append(index)
                        if page.clicks == [0]:
                            generated = [Response("POST", "/api/BasketItems/")]
                        elif page.clicks == [0, 0]:
                            generated = [Response("POST" if page.wrong_second else "PUT", "/api/BasketItems/42")]
                            if page.wrong_second:
                                generated[0].status = 409
                            if page.include_get:
                                generated.insert(0, Response("GET", "/api/BasketItems/42"))
                        else:
                            generated = [Response("POST", "/api/BasketItems/")]
                        for response in generated:
                            response.request.url = response.url
                            response.request.frame = page.main_frame
                            page.responses.append(response)
                            for event, listener in page.listeners:
                                if event == "request": listener(response.request)
                                if event == "response": listener(response)

                return Button()

            def on(self, event, listener):
                self.listeners.append((event, listener))

            def remove_listener(self, event, listener):
                self.listeners.remove((event, listener))

            def expect_response(self, predicate, **_kwargs):
                page = self
                page.windows.append(_kwargs.get("timeout"))

                class Expected:
                    def __enter__(self):
                        self.start = len(page.responses)
                        return self

                    def __exit__(self, *_args):
                        if not any(predicate(item) for item in page.responses[self.start:]):
                            raise AssertionError("expected response missing")

                return Expected()

            def wait_for_event(self, _event, predicate, **_kwargs):
                raise AssertionError("required GET response was not observed")

        page = Page()
        SMOKE.add_products_to_basket(page)
        self.assertEqual(page.clicks, [0, 0, 1])
        self.assertEqual(page.listeners, [])
        self.assertEqual(page.windows, [15000, 15000, 15000])

        wrong_second = Page(wrong_second=True)
        traffic = SMOKE.BasketTrafficEvidence(wrong_second, "http://localhost:3001")
        with self.assertRaisesRegex(AssertionError, "expected response missing"):
            SMOKE.add_products_to_basket(wrong_second, traffic)
        self.assertEqual(wrong_second.clicks, [0, 0], "failed second A cannot continue to B")
        self.assertEqual(wrong_second.windows, [15000, 15000])
        negative = [row for row in traffic.snapshot()["rows"] if row["step"] == "basket-add-a-second" and row["event"] == "response"]
        self.assertTrue(any(row["method"] == "POST" and row["status"] == 409 for row in negative))
        self.assertFalse(any(row["method"] == "PUT" for row in negative))
        traffic.close()
        self.assertEqual(wrong_second.listeners, [])

        missing_get = Page(include_get=False)
        with self.assertRaises(AssertionError):
            SMOKE.add_products_to_basket(missing_get)
        self.assertEqual(missing_get.listeners, [])

    def test_semantic_findings_export_uses_native_scan_findings(self):
        exported = SMOKE.build_semantic_findings_export({
            "scans": [
                {
                    "engine": "DAST",
                    "scan": {
                        "findings": [{"ruleId": "sqlinjection_1", "location": {"param": "email"}}],
                        "requests": [{"body": "must-not-be-copied"}],
                    },
                }
            ]
        })
        self.assertEqual(exported["findings"][0]["engine"], "DAST")
        self.assertEqual(exported["findings"][0]["location"]["param"], "email")
        self.assertNotIn("must-not-be-copied", str(exported))

    def test_dast_phase_capture_accepts_only_bounded_aggregate_shape(self):
        marker = {
            name: {
                "count": 1,
                "totalMs": 2.5,
                "maxMs": 2.5,
                "byType": {"active": {"count": 1, "totalMs": 2.5, "maxMs": 2.5}},
                "byFamily": {"xss": {"count": 1, "totalMs": 2.5, "maxMs": 2.5}},
            }
            for name in SMOKE.DAST_PHASE_KEYS
        }
        retained = SMOKE.validate_dast_phase_performance(marker, require_nonzero=True)
        self.assertEqual(retained["taskExecution"]["byFamily"]["xss"]["maxMs"], 2.5)
        self.assertNotIn("url", str(retained))

    def test_dast_phase_capture_fails_closed_on_missing_or_extra_fields(self):
        marker = {
            name: {
                "count": 0,
                "totalMs": 0,
                "maxMs": 0,
                "byType": {},
                "byFamily": {},
            }
            for name in SMOKE.DAST_PHASE_KEYS
        }
        marker["taskExecution"]["url"] = "http://must-not-be-retained.invalid"
        with self.assertRaises(RuntimeError):
            SMOKE.validate_dast_phase_performance(marker)

    def test_dast_phase_capture_allows_a_legitimately_unexercised_phase(self):
        marker = {
            name: {
                "count": 0,
                "totalMs": 0,
                "maxMs": 0,
                "byType": {},
                "byFamily": {},
            }
            for name in SMOKE.DAST_PHASE_KEYS
        }
        marker["taskExecution"] = {
            "count": 1,
            "totalMs": 4,
            "maxMs": 4,
            "byType": {"active": {"count": 1, "totalMs": 4, "maxMs": 4}},
            "byFamily": {},
        }
        retained = SMOKE.validate_dast_phase_performance(marker, require_nonzero=True)
        self.assertEqual(retained["uiPersistencePause"]["count"], 0)

    def test_dast_phase_capture_reads_stable_session_diagnostics(self):
        marker = {
            name: {
                "count": 1,
                "totalMs": 3,
                "maxMs": 3,
                "byType": {},
                "byFamily": {},
            }
            for name in SMOKE.DAST_PHASE_KEYS
        }

        class Driver:
            def get_session_progress(self, timeout, include_diagnostics=False):
                self.timeout = timeout
                self.include_diagnostics = include_diagnostics
                return {"diagnostics": {"dast": {"phasePerformance": marker}}}

        driver = Driver()
        captured = SMOKE.capture_dast_phase_performance(driver, require_nonzero=True)
        self.assertEqual(captured["phases"]["completionCommit"]["count"], 1)
        self.assertTrue(driver.include_diagnostics)

    def test_sast_text_cannot_satisfy_dast_spa_requirement(self):
        gate = SMOKE.evaluate_required_findings([
            {
                "engine": "SAST",
                "ruleId": "no-appendchild",
                "ruleName": "Review uses of appendChild",
                "source": "SPA DOM XSS fixture text that must not satisfy DAST",
            }
        ])

        requirement = next(
            item for item in gate["requirements"] if item["key"] == "dast_spa_dom_xss"
        )
        self.assertEqual(requirement["count"], 0)

    def test_authoritative_ptk_engine_identity_is_normalized(self):
        gate = SMOKE.evaluate_required_findings([
            {
                "engine": "PTK_DAST",
                "ruleId": "spa_dom_xss_default",
                "ruleName": "SPA hash DOM XSS",
            }
        ])

        requirement = next(
            item for item in gate["requirements"] if item["key"] == "dast_spa_dom_xss"
        )
        self.assertEqual(requirement["count"], 1)

    def test_missing_engine_identity_is_not_inferred_from_text(self):
        gate = SMOKE.evaluate_required_findings([
            {
                "ruleId": "dom_innerhtml_xss",
                "ruleName": "DOM XSS via Element.innerHTML",
            }
        ])

        requirement = next(
            item for item in gate["requirements"] if item["key"] == "iast_innerhtml"
        )
        self.assertEqual(requirement["count"], 0)


if __name__ == "__main__":
    unittest.main()
