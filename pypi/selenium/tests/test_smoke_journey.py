import ast
import contextlib
import io
import json
import subprocess
import types
import unittest
from pathlib import Path


SOURCE = Path(__file__).resolve().parents[1] / "smoke" / "juice_shop_scan.py"
TREE = ast.parse(SOURCE.read_text())


def actual_function(name, namespace):
    dependencies = {"_stable_pointer_receiver": ["_pointer_receiver_rect"],
                    "_wait_pointer_target": ["_stable_pointer_receiver"],
                    "click_required": ["_wait_pointer_target"], "type_required": ["_wait_pointer_target"],
                    "add_products_to_basket": ["_stable_pointer_receiver"]}
    for dependency in dependencies.get(name, []):
        actual_function(dependency, namespace)
    node = next(item for item in TREE.body if isinstance(item, ast.FunctionDef) and item.name == name)
    exec(compile(ast.Module(body=[node], type_ignores=[]), str(SOURCE), "exec"), namespace)
    return namespace[name]


class StaleElementReferenceException(Exception):
    pass


class PollWait:
    def __init__(self, driver, polls=30):
        self.driver, self.polls, self.calls = driver, polls, 0

    def until(self, predicate):
        self.calls += 1
        for _ in range(self.polls):
            self.driver.tick()
            result = predicate(self.driver)
            if result:
                return result
        raise TimeoutError("original wait budget exhausted")


class BasketDriver:
    def __init__(self, calls, initial=0, acknowledge=True):
        self.calls, self.count, self.acknowledge = calls, initial, acknowledge
        self.pending = 0
        self.current_url = "/#/search"
        self.buttons = [self.button(0), self.button(1)]

    def tick(self):
        if self.pending:
            self.pending -= 1
            if not self.pending and self.acknowledge:
                self.count += 1

    def find_elements(self, _by, selector):
        if "Close Welcome Banner" in selector:
            return []
        if ".fa-layers-counter" in selector:
            return [types.SimpleNamespace(text=str(self.count), is_displayed=lambda: True)]
        return self.buttons

    def execute_script(self, *_):
        return [0, 0, 10, 10]

    def button(self, index):
        def click():
            if self.pending or self.count != len(self.calls):
                raise AssertionError("click before prior acknowledgement")
            self.calls.append(index)
            self.pending = 2
        return types.SimpleNamespace(is_displayed=lambda: True, is_enabled=lambda: True, click=click)


def action_namespace():
    return {"By": types.SimpleNamespace(CSS_SELECTOR="css"),
            "StaleElementReferenceException": StaleElementReferenceException}


class SmokeJourneyTests(unittest.TestCase):
    def test_actual_serialized_hit_script_matches_native_center_in_browser_only_vm(self):
        node = next(item for item in TREE.body if isinstance(item, ast.FunctionDef) and item.name == "_pointer_receiver_rect")
        call = next(item for item in ast.walk(node) if isinstance(item, ast.Call) and isinstance(item.func, ast.Attribute) and item.func.attr == "execute_script")
        script = ast.literal_eval(call.args[0])
        cases = [
            {"rects": [{"x": .25, "y": 1.25, "width": 9.5, "height": 9.5}], "point": [5, 6], "rect": [.25, 1.25, 9.75, 10.75]},
            {"rects": [{"x": -10, "y": -10, "width": 35, "height": 31}], "viewport": 20, "point": [10, 10], "rect": [0, 0, 20, 20]},
            {"rects": [{"x": 0, "y": 0, "width": 0, "height": 0}, {"x": 0, "y": 0, "width": 10, "height": 10}], "point": None, "rect": None},
            {"rects": [{"x": 120, "y": 0, "width": 10, "height": 10}], "point": None, "rect": None},
            {"rects": [{"x": 10, "y": 10, "width": -8, "height": -8}], "point": [6, 6], "rect": [2, 2, 10, 10]},
            {"rects": [{"x": 0, "y": 0, "width": 10, "height": 10}], "hit": "foreign", "point": [5, 5], "rect": None},
            {"rects": [{"x": 0, "y": 0, "width": 10, "height": 10}], "hit": "child", "point": [5, 5], "rect": [0, 0, 10, 10]},
            {"rects": [], "point": None, "rect": None},
        ]
        program = """
            const vm = require('node:vm');
            const input = JSON.parse(require('node:fs').readFileSync(0, 'utf8'));
            const results = input.cases.map(c => {
                let point = null;
                const child = {}, foreign = {};
                const element = {getClientRects: () => c.rects, contains: hit => hit === child};
                const sandbox = {element, innerWidth: c.viewport || 100, innerHeight: c.viewport || 100,
                    document: {elementFromPoint: (x, y) => {point = [x, y]; return c.hit === 'foreign' ? foreign : c.hit === 'child' ? child : element;}}};
                if (vm.runInNewContext('typeof require', sandbox) !== 'undefined') throw Error('nonbrowser closure');
                const rect = vm.runInNewContext('(function(){' + input.script + '}).call(null, element)', sandbox);
                return {point, rect};
            });
            process.stdout.write(JSON.stringify(results));
        """
        result = subprocess.run(["node", "-e", program], input=json.dumps({"script": script, "cases": cases}), capture_output=True, text=True, check=True)
        self.assertEqual(json.loads(result.stdout), [{"point": case["point"], "rect": case["rect"]} for case in cases])

    def test_selection_changes_or_empty_poll_require_two_new_selected_polls(self):
        first, second = object(), object()
        driver = types.SimpleNamespace()
        namespace = action_namespace()
        ready = actual_function("_stable_pointer_receiver", namespace)()
        namespace["_pointer_receiver_rect"] = lambda _driver, _element: [0, 0, 10, 10]
        self.assertFalse(ready(driver, [first]))
        self.assertFalse(ready(driver, [second]))
        self.assertIs(ready(driver, [second]), second)
        self.assertFalse(ready(driver, []))
        self.assertFalse(ready(driver, [second]))
        self.assertIs(ready(driver, [second]), second)

    def test_duplicate_aliases_probe_each_exact_candidate_once_per_poll(self):
        probes, clicks = [], []
        button = types.SimpleNamespace(is_displayed=lambda: True, is_enabled=lambda: True, click=lambda: clicks.append(True))
        def probe(_script, element):
            probes.append(element)
            return [0, 0, 10, 10]
        driver = types.SimpleNamespace(tick=lambda: None, find_elements=lambda *_: [button, button], execute_script=probe)
        actual_function("click_required", action_namespace())(driver, PollWait(driver), ["first", "duplicate"], "label")
        self.assertEqual(len(probes), 2)
        self.assertEqual(clicks, [True])

    def test_script_failure_propagates_original_without_native_click(self):
        clicks = []
        original = RuntimeError("webdriver script failed")
        button = types.SimpleNamespace(is_displayed=lambda: True, is_enabled=lambda: True, click=lambda: clicks.append(True))
        def failed(*_): raise original
        driver = types.SimpleNamespace(tick=lambda: None, find_elements=lambda *_: [button], execute_script=failed)
        with self.assertRaises(RuntimeError) as caught:
            actual_function("click_required", action_namespace())(driver, PollWait(driver), ["first"], "label")
        self.assertIs(caught.exception, original)
        self.assertEqual(clicks, [])

    def test_field_selects_later_eligible_alias_without_preselecting_blocked_field(self):
        actions = []
        class Field:
            def __init__(self, eligible): self.eligible = eligible
            def is_displayed(self): return True
            def is_enabled(self): return True
            def click(self): actions.append("click")
            def clear(self): actions.append("clear")
            def send_keys(self, _value): actions.append("type")
        rejected, selected = Field(False), Field(True)
        driver = types.SimpleNamespace(tick=lambda: None, find_elements=lambda _by, selector: [rejected] if selector == "first" else [selected],
                                       execute_script=lambda _script, element: [0, 0, 10, 10] if element.eligible else None)
        wait = PollWait(driver)
        actual_function("type_required", action_namespace())(driver, wait, ["first", "second"], "unlogged", "label")
        self.assertEqual(actions, ["click", "clear", "type"])
        self.assertEqual(wait.calls, 1)

    def test_aab_never_substitutes_later_eligible_product_for_blocked_exact_a(self):
        clicks = []
        driver = BasketDriver(clicks)
        driver.execute_script = lambda _script, element: None if element is driver.buttons[0] else [0, 0, 10, 10]
        with self.assertRaises(TimeoutError):
            actual_function("add_products_to_basket", action_namespace())(driver, PollWait(driver, polls=4))
        self.assertEqual(clicks, [])

    def test_multiple_aliases_with_no_eligible_candidate_never_click(self):
        clicks = []
        class Candidate:
            def __init__(self, state): self.state = state
            def is_displayed(self):
                if self.state == "stale": raise StaleElementReferenceException()
                return self.state != "hidden"
            def is_enabled(self): return self.state != "disabled"
            def click(self): clicks.append(True)
        candidates = [Candidate(state) for state in ("blocked", "hidden", "disabled", "stale")]
        driver = types.SimpleNamespace(tick=lambda: None, find_elements=lambda *_: candidates, execute_script=lambda *_: None)
        wait = PollWait(driver, polls=4)
        with self.assertRaises(TimeoutError):
            actual_function("click_required", action_namespace())(driver, wait, ["first", "duplicate"], "label")
        self.assertEqual(clicks, [])
        self.assertEqual(wait.calls, 1)

    def test_late_welcome_rejects_blocked_or_stale_first_and_closes_eligible_later(self):
        for state in ("blocked", "stale"):
            clicks, closes = [], []
            driver = BasketDriver(clicks)
            popup = {"visible": True}
            class Rejected:
                def is_displayed(self):
                    if state == "stale": raise StaleElementReferenceException()
                    return True
                def is_enabled(self): return True
                def click(self): raise AssertionError("rejected close clicked")
            rejected = Rejected()
            def close():
                closes.append(True)
                popup["visible"] = False
            selected = types.SimpleNamespace(is_displayed=lambda: True, is_enabled=lambda: True, click=close)
            original_find = driver.find_elements
            driver.find_elements = lambda by, selector: ([rejected, selected] if popup["visible"] else []) if "Close Welcome Banner" in selector else original_find(by, selector)
            driver.execute_script = lambda _script, element: None if element is rejected else [0, 0, 10, 10]
            wait = PollWait(driver)
            with contextlib.redirect_stdout(io.StringIO()):
                actual_function("add_products_to_basket", action_namespace())(driver, wait)
            self.assertEqual(closes, [True])
            self.assertEqual(clicks, [0, 0, 1])
            self.assertEqual(wait.calls, 1)

    def test_candidate_admission_table_selects_later_eligible_across_aliases_and_elements(self):
        class Candidate:
            def __init__(self, state): self.state, self.clicks = state, 0
            def is_displayed(self):
                if self.state == "stale": raise StaleElementReferenceException()
                return self.state != "hidden"
            def is_enabled(self): return self.state != "disabled"
            def click(self): self.clicks += 1
        for state in ("blocked", "hidden", "disabled", "stale"):
            for reversed_order in (False, True):
                for same_selector in (False, True):
                    with self.subTest(state=state, reversed=reversed_order, same_selector=same_selector):
                        rejected, selected = Candidate(state), Candidate("eligible")
                        candidates = [selected, rejected] if reversed_order else [rejected, selected]
                        aliases = ["both", "duplicate"] if same_selector else ["first", "second", "duplicate"]
                        def find(_by, selector):
                            if selector == "both": return candidates
                            if selector == "duplicate": return [selected]
                            return [candidates[0 if selector == "first" else 1]]
                        driver = types.SimpleNamespace(tick=lambda: None, find_elements=find,
                                                       execute_script=lambda _script, element: [0, 0, 10, 10] if element.state == "eligible" else None)
                        wait = PollWait(driver, polls=4)
                        actual_function("click_required", action_namespace())(driver, wait, aliases, "fixed label")
                        self.assertEqual(selected.clicks, 1)
                        self.assertEqual(rejected.clicks, 0)
                        self.assertEqual(wait.calls, 1)

    def test_actual_basket_helper_performs_a_a_b_using_only_native_clicks(self):
        calls = []
        driver = BasketDriver(calls)
        wait = PollWait(driver)
        namespace = action_namespace()
        add = actual_function("add_products_to_basket", namespace)
        with contextlib.redirect_stdout(io.StringIO()) as output:
            add(driver, wait)
        self.assertEqual(calls, [0, 0, 1])
        self.assertEqual(wait.calls, 1)
        self.assertEqual(output.getvalue().splitlines(), [
            f"Canonical basket acknowledgement: step={step} cartCount={step}" for step in (1, 2, 3)])
        with self.assertRaises(RuntimeError): add(driver, wait, count=2)

    def test_actual_click_helper_does_not_bypass_a_failed_native_click(self):
        calls = []
        original = RuntimeError("not actionable")
        def rejected():
            calls.append("click")
            raise original
        button = types.SimpleNamespace(click=rejected, is_displayed=lambda: True, is_enabled=lambda: True)
        driver = types.SimpleNamespace(tick=lambda: None, find_elements=lambda *_: [button], execute_script=lambda *_: [0, 0, 10, 10])
        wait = PollWait(driver)
        click = actual_function("click_required", action_namespace())
        with self.assertRaises(RuntimeError) as caught:
            click(driver, wait, ["selector"], "required step")
        self.assertIs(caught.exception, original)
        self.assertEqual(calls, ["click"])
        self.assertEqual(wait.calls, 1)

    def test_click_waits_for_receiver_and_two_identical_clipped_rectangles(self):
        calls, probes = [], iter([None, [0, 0, 10, 10], [1, 0, 11, 10], [1, 0, 11, 10]])
        button = types.SimpleNamespace(click=lambda: calls.append("click"), is_displayed=lambda: True, is_enabled=lambda: True)
        def probe(script, element):
            self.assertIs(element, button)
            self.assertIn("document.elementFromPoint", script)
            self.assertIn("element.contains(hit)", script)
            self.assertIn("Math.min(innerWidth", script)
            calls.append("probe")
            return next(probes)
        driver = types.SimpleNamespace(tick=lambda: None, find_elements=lambda *_: [button], execute_script=probe)
        wait = PollWait(driver)
        actual_function("click_required", action_namespace())(driver, wait, ["selector"], "private label")
        self.assertEqual(calls, ["probe"] * 4 + ["click"])
        self.assertEqual(wait.calls, 1)

    def test_replaced_element_or_blocked_receiver_resets_stability(self):
        clicks = []
        buttons = [types.SimpleNamespace(click=lambda: clicks.append(True), is_displayed=lambda: True, is_enabled=lambda: True) for _ in range(2)]
        elements = iter([buttons[0], buttons[1], buttons[1], buttons[1]])
        results = iter([[0, 0, 10, 10], None, [0, 0, 10, 10], [0, 0, 10, 10]])
        driver = types.SimpleNamespace(tick=lambda: None, find_elements=lambda *_: [next(elements)], execute_script=lambda *_: next(results))
        actual_function("click_required", action_namespace())(driver, PollWait(driver), ["selector"], "step")
        self.assertEqual(clicks, [True])

    def test_blocked_receiver_never_dispatches_native_click(self):
        calls = []
        button = types.SimpleNamespace(click=lambda: calls.append(True), is_displayed=lambda: True, is_enabled=lambda: True)
        driver = types.SimpleNamespace(tick=lambda: None, find_elements=lambda *_: [button], execute_script=lambda *_: None)
        wait = PollWait(driver, polls=3)
        with self.assertRaises(TimeoutError):
            actual_function("click_required", action_namespace())(driver, wait, ["selector"], "secret label")
        self.assertEqual(calls, [])
        self.assertEqual(wait.calls, 1)

    def test_same_rectangle_on_replacement_element_is_not_two_stable_polls(self):
        clicks = []
        class Button:
            def is_displayed(self): return True
            def is_enabled(self): return True
            def click(self): clicks.append(True)
        first, replacement = Button(), Button()
        elements = iter([first, replacement, replacement])
        probes = []
        def probe(*_):
            probes.append(True)
            return [0, 0, 10, 10]
        driver = types.SimpleNamespace(tick=lambda: None, find_elements=lambda *_: [next(elements)], execute_script=probe)
        actual_function("click_required", action_namespace())(driver, PollWait(driver), ["selector"], "step")
        self.assertEqual(len(probes), 3)
        self.assertEqual(clicks, [True])

    def test_missing_basket_ack_uses_one_budget_and_never_retries_or_clicks_b(self):
        calls = []
        driver = BasketDriver(calls, acknowledge=False)
        wait = PollWait(driver, polls=5)
        with self.assertRaises(TimeoutError), contextlib.redirect_stdout(io.StringIO()):
            actual_function("add_products_to_basket", action_namespace())(driver, wait)
        self.assertEqual(calls, [0])
        self.assertEqual(wait.calls, 1)

    def test_nonempty_or_overshooting_basket_is_not_accepted(self):
        for initial in (1, 2, 3):
            calls = []
            driver = BasketDriver(calls, initial=initial)
            with self.assertRaisesRegex(RuntimeError, "out of sequence"):
                actual_function("add_products_to_basket", action_namespace())(driver, PollWait(driver))
            self.assertEqual(calls, [])
        calls = []
        driver = BasketDriver(calls)
        def overshoot():
            if calls: driver.count = 2
        driver.tick = overshoot
        with self.assertRaisesRegex(RuntimeError, "out of sequence"):
            actual_function("add_products_to_basket", action_namespace())(driver, PollWait(driver))
        self.assertEqual(calls, [0])

    def test_basket_native_click_error_is_original_and_not_retried(self):
        driver = BasketDriver([])
        original = RuntimeError("native failure")
        calls = []
        def fail():
            calls.append(True)
            raise original
        driver.button = lambda _: types.SimpleNamespace(is_displayed=lambda: True, is_enabled=lambda: True, click=fail)
        driver.buttons = [driver.button(0), driver.button(1)]
        with self.assertRaises(RuntimeError) as caught:
            actual_function("add_products_to_basket", action_namespace())(driver, PollWait(driver))
        self.assertIs(caught.exception, original)
        self.assertEqual(calls, [True])

    def test_unreadable_counter_never_prints_page_text_or_dispatches_click(self):
        secret = "private-page-value"
        calls = []
        driver = BasketDriver(calls)
        driver.find_elements = lambda _by, selector: [] if "Close Welcome Banner" in selector else [types.SimpleNamespace(text=secret, is_displayed=lambda: True)]
        wait = PollWait(driver, polls=3)
        with contextlib.redirect_stdout(io.StringIO()) as output, self.assertRaises(TimeoutError) as caught:
            actual_function("add_products_to_basket", action_namespace())(driver, wait)
        self.assertEqual(output.getvalue(), "")
        self.assertNotIn(secret, str(caught.exception))
        self.assertEqual(calls, [])
        self.assertEqual(wait.calls, 1)

    def test_normal_dismiss_uses_durable_welcome_close_not_backdrop_or_escape(self):
        actions = []
        state = {"welcome": True, "dismissCookie": False}
        def close():
            actions.append("welcome-close")
            state.update(welcome=False, dismissCookie=True)
        close_button = types.SimpleNamespace(is_displayed=lambda: state["welcome"], click=close)
        def find(_by, selector):
            self.assertNotIn("backdrop", selector)
            return [close_button] if "Close Welcome Banner" in selector else []
        driver = types.SimpleNamespace(find_elements=find)
        namespace = action_namespace()
        actual_function("click_if_present", namespace)
        actual_function("dismiss_overlays", namespace)(driver)
        self.assertEqual(actions, ["welcome-close"])
        self.assertTrue(state["dismissCookie"])
        # Simulated Angular recreation follows the source's cookie decision.
        state["welcome"] = not state["dismissCookie"]
        namespace["dismiss_overlays"](driver)
        self.assertEqual(actions, ["welcome-close"])

    def test_backdrop_alone_never_substitutes_for_missing_normal_close(self):
        actions = []
        backdrop = types.SimpleNamespace(is_displayed=lambda: True, click=lambda: actions.append("backdrop"))
        driver = types.SimpleNamespace(find_elements=lambda _by, selector: [backdrop] if "backdrop" in selector else [])
        namespace = action_namespace()
        actual_function("click_if_present", namespace)
        actual_function("dismiss_overlays", namespace)(driver)
        self.assertEqual(actions, [])

    def test_actual_home_return_dismisses_new_document_banner_after_card_presence(self):
        for popup in (False, True):
            actions = []
            state = {"popup": False, "dismissCookie": False}
            def navigate(*_):
                actions.append("home-native-click")
                state["popup"] = popup
            def close():
                actions.append("welcome-close")
                state.update(popup=False, dismissCookie=True)
            driver = types.SimpleNamespace(find_elements=lambda _by, selector: [types.SimpleNamespace(is_displayed=lambda: state["popup"], click=close)] if "Close Welcome Banner" in selector else [])
            def cards(_):
                actions.append("new-document-cards-present")
                return True
            namespace = {**action_namespace(), "click_required": navigate,
                         "EC": types.SimpleNamespace(presence_of_element_located=lambda _: cards)}
            actual_function("click_if_present", namespace)
            actual_function("dismiss_overlays", namespace)
            actual_function("go_home", namespace)(driver, types.SimpleNamespace(until=lambda predicate: predicate(driver)), "unused")
            self.assertEqual(actions, ["home-native-click", "new-document-cards-present"] + (["welcome-close"] if popup else []))
            self.assertEqual(state["dismissCookie"], popup)

    def test_late_welcome_closes_once_before_aab_within_same_wait(self):
        clicks, actions = [], []
        driver = BasketDriver(clicks)
        state = {"popup": True, "cookie": False}
        def close():
            actions.append("welcome-close")
            state.update(popup=False, cookie=True)
        welcome = types.SimpleNamespace(is_displayed=lambda: state["popup"], is_enabled=lambda: True, click=close)
        original_find = driver.find_elements
        driver.find_elements = lambda by, selector: ([welcome] if state["popup"] else []) if "Close Welcome Banner" in selector else original_find(by, selector)
        def probe(_script, element):
            if state["popup"] and element is not welcome: return None
            return [0, 0, 10, 10]
        driver.execute_script = probe
        for index, button in enumerate(driver.buttons):
            original_click = button.click
            def clicked(original=original_click, index=index):
                self.assertTrue(state["cookie"])
                actions.append(f"add{index}")
                original()
            button.click = clicked
        wait = PollWait(driver)
        with contextlib.redirect_stdout(io.StringIO()):
            actual_function("add_products_to_basket", action_namespace())(driver, wait)
        self.assertEqual(actions, ["welcome-close", "add0", "add0", "add1"])
        self.assertEqual(clicks, [0, 0, 1])
        self.assertEqual(wait.calls, 1)

    def test_modal_without_close_never_allows_visible_aab_button_to_click(self):
        clicks = []
        driver = BasketDriver(clicks)
        driver.execute_script = lambda *_: None
        wait = PollWait(driver, polls=5)
        with self.assertRaises(TimeoutError):
            actual_function("add_products_to_basket", action_namespace())(driver, wait)
        self.assertEqual(clicks, [])
        self.assertEqual(wait.calls, 1)

    def test_blocked_or_undismissed_welcome_does_not_retry_close_or_click_a(self):
        for blocked in (True, False):
            clicks, closes = [], []
            driver = BasketDriver(clicks)
            welcome = types.SimpleNamespace(is_displayed=lambda: True, is_enabled=lambda: True, click=lambda: closes.append(True))
            original_find = driver.find_elements
            driver.find_elements = lambda by, selector: [welcome] if "Close Welcome Banner" in selector else original_find(by, selector)
            driver.execute_script = lambda *_: None if blocked else [0, 0, 10, 10]
            wait = PollWait(driver, polls=6)
            with self.assertRaises(TimeoutError):
                actual_function("add_products_to_basket", action_namespace())(driver, wait)
            self.assertEqual(closes, [] if blocked else [True])
            self.assertEqual(clicks, [])
            self.assertEqual(wait.calls, 1)

    def test_native_late_welcome_close_exception_is_not_swallowed_or_retried(self):
        clicks, closes = [], []
        driver = BasketDriver(clicks)
        original = StaleElementReferenceException("original native close failure")
        def fail():
            closes.append(True)
            raise original
        welcome = types.SimpleNamespace(is_displayed=lambda: True, is_enabled=lambda: True, click=fail)
        original_find = driver.find_elements
        driver.find_elements = lambda by, selector: [welcome] if "Close Welcome Banner" in selector else original_find(by, selector)
        with self.assertRaises(StaleElementReferenceException) as caught:
            actual_function("add_products_to_basket", action_namespace())(driver, PollWait(driver))
        self.assertIs(caught.exception, original)
        self.assertEqual(closes, [True])
        self.assertEqual(clicks, [])

    def test_field_native_click_uses_shared_receiver_guard_in_one_wait(self):
        actions = []
        field = types.SimpleNamespace(is_displayed=lambda: True, is_enabled=lambda: True,
                                      click=lambda: actions.append("click"), clear=lambda: actions.append("clear"),
                                      send_keys=lambda _: actions.append("type"))
        probes = iter([None, [0, 0, 10, 10], [0, 0, 10, 10]])
        driver = types.SimpleNamespace(tick=lambda: None, find_elements=lambda *_: [field], execute_script=lambda *_: next(probes))
        wait = PollWait(driver)
        namespace = {**action_namespace(), "first_visible_selector": lambda *_: "input"}
        actual_function("type_required", namespace)(driver, wait, ["input"], "unlogged value", "label")
        self.assertEqual(actions, ["click", "clear", "type"])
        self.assertEqual(wait.calls, 1)

    def test_modal_after_first_a_prevents_next_click_without_new_dismiss_workflow(self):
        clicks = []
        driver = BasketDriver(clicks)
        driver.execute_script = lambda *_: None if clicks else [0, 0, 10, 10]
        wait = PollWait(driver, polls=8)
        with self.assertRaises(TimeoutError), contextlib.redirect_stdout(io.StringIO()):
            actual_function("add_products_to_basket", action_namespace())(driver, wait)
        self.assertEqual(clicks, [0])
        self.assertEqual(wait.calls, 1)

    def test_field_native_exception_is_original_with_no_clear_type_or_retry(self):
        actions = []
        original = RuntimeError("native input click failed")
        def fail():
            actions.append("click")
            raise original
        field = types.SimpleNamespace(is_displayed=lambda: True, is_enabled=lambda: True, click=fail,
                                      clear=lambda: actions.append("clear"), send_keys=lambda _: actions.append("type"))
        driver = types.SimpleNamespace(tick=lambda: None, find_elements=lambda *_: [field], execute_script=lambda *_: [0, 0, 10, 10])
        wait = PollWait(driver)
        namespace = {**action_namespace(), "first_visible_selector": lambda *_: "input"}
        with self.assertRaises(RuntimeError) as caught:
            actual_function("type_required", namespace)(driver, wait, ["input"], "not logged", "label")
        self.assertIs(caught.exception, original)
        self.assertEqual(actions, ["click"])
        self.assertEqual(wait.calls, 1)

    def test_actual_measured_entry_excludes_synthetic_fetch_and_reset_and_checks_rows(self):
        entry = next(item for item in TREE.body if isinstance(item, ast.FunctionDef) and item.name == "test_juice_shop_search")
        calls = [node.func.id for node in ast.walk(entry) if isinstance(node, ast.Call) and isinstance(node.func, ast.Name)]
        self.assertNotIn("exercise_jwt_cookie_surface", calls)
        self.assertNotIn("clear_basket", calls)
        self.assertEqual(calls.count("assert_basket_rows"), 2)
        functions = {node.name for node in TREE.body if isinstance(node, ast.FunctionDef)}
        self.assertNotIn("exercise_jwt_cookie_surface", functions)
        self.assertNotIn("clear_basket", functions)
        actual_function("assert_smoke_stop_duration", namespace := {})
        namespace["assert_smoke_stop_duration"](450)
        with self.assertRaises(AssertionError): namespace["assert_smoke_stop_duration"](10000)

    def test_executed_actual_journey_statements_preserve_canonical_order(self):
        entry = next(item for item in TREE.body if isinstance(item, ast.FunctionDef) and item.name == "test_juice_shop_search")
        body = next(item for item in entry.body if isinstance(item, ast.With)).body
        def call_name(node):
            return node.value.func.id if isinstance(node, ast.Expr) and isinstance(node.value, ast.Call) and isinstance(node.value.func, ast.Name) else None
        start = next(index for index, node in enumerate(body) if call_name(node) == "dismiss_overlays")
        end = next(index for index, node in enumerate(body) if call_name(node) == "type_into_search")
        order = []
        added = []
        driver = BasketDriver(added)
        original_button = driver.button
        def button(index):
            result = original_button(index)
            original_click = result.click
            def click():
                original_click()
                order.append(f"add{index}")
            result.click = click
            return result
        driver.button = button
        driver.buttons = [driver.button(0), driver.button(1)]
        wait = PollWait(driver)
        namespace = {"driver": driver, "wait": wait, "base_url": "http://localhost:3001", "login_email": "test-account",
                     "login_password": "test-value", "search_term": "test", "config": object(), "scan_started_at": 0,
                     "findings_limit": 500, "ptk": types.SimpleNamespace(get_findings=lambda **_: {}),
                     **action_namespace(), "live_sast_checkpoint": lambda *_: {},
                     "write_json_artifact": lambda *_: order.append("checkpoint")}
        for name, label in (("dismiss_overlays", "dismiss"), ("run_login_flow", "login"), ("open_profile_page", "profile"),
                            ("go_home", "home"), ("open_basket_page", "basket"), ("remove_one_item_from_basket", "remove"),
                            ("type_into_search", "search")):
            namespace[name] = lambda *_, label=label, **__: order.append(label)
        namespace["assert_basket_rows"] = lambda _driver, _wait, count: order.append(f"rows{count}")
        actual_function("add_products_to_basket", namespace)
        exec(compile(ast.Module(body=body[start:end + 2], type_ignores=[]), str(SOURCE), "exec"), namespace)
        self.assertEqual(order, ["dismiss", "login", "profile", "checkpoint", "home", "add0", "add0", "add1", "basket", "rows2", "remove", "rows1", "search"])


if __name__ == "__main__": unittest.main()
