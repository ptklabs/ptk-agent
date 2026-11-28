import json
import os
import time
from pathlib import Path

from ptk_selenium import PTKConfig, PTKSessionError, PTKTimeoutError, ptk_session
from selenium.common.exceptions import ElementClickInterceptedException, StaleElementReferenceException, TimeoutException
from selenium.webdriver.common.by import By
from selenium.webdriver.common.keys import Keys
from selenium.webdriver.support import expected_conditions as EC
from selenium.webdriver.support.ui import WebDriverWait

def _env(*names, default=None):
    for name in names:
        value = os.getenv(name)
        if value and value.strip():
            return value.strip()
    return default


def _truthy_env(*names, default=""):
    value = _env(*names, default=default) or ""
    return value.lower() in {"1", "true", "yes", "on"}


def _safe_artifact_name(value: str) -> str:
    return "".join(ch if ch.isalnum() or ch in {"-", "_", "."} else "_" for ch in value)


def write_json_artifact(config: PTKConfig, name: str, payload: dict):
    artifacts_dir = Path(config.artifacts_dir or os.getcwd()).expanduser().resolve()
    artifacts_dir.mkdir(parents=True, exist_ok=True)
    path = artifacts_dir / _safe_artifact_name(name)
    path.write_text(json.dumps(payload, indent=2, sort_keys=True), encoding="utf-8")
    print(f"Artifact written: {path}")
    return path


def finding_text(value) -> str:
    parts = []

    def visit(item):
        if item is None:
            return
        if isinstance(item, (str, int, float, bool)):
            parts.append(str(item))
            return
        if isinstance(item, dict):
            for key, nested in item.items():
                parts.append(str(key))
                visit(nested)
            return
        if isinstance(item, list):
            for nested in item:
                visit(nested)

    visit(value)
    return " ".join(parts)


def finding_label(finding: dict) -> str:
    if not isinstance(finding, dict):
        return str(finding)[:160]
    for key in [
        "name",
        "title",
        "moduleName",
        "module_name",
        "attackName",
        "attack_name",
        "vulnerability",
        "ruleName",
        "rule_name",
        "type",
        "id",
    ]:
        value = finding.get(key)
        if isinstance(value, str) and value.strip():
            return value.strip()[:220]
    return finding_text(finding)[:220]


def finding_engine(finding: dict) -> str:
    if not isinstance(finding, dict):
        return ""
    metadata = finding.get("metadata") if isinstance(finding.get("metadata"), dict) else {}
    aggregate = (
        finding.get("presentationAggregate")
        if isinstance(finding.get("presentationAggregate"), dict)
        else {}
    )
    for candidate in [
        finding.get("engine"),
        finding.get("engineId"),
        finding.get("engine_id"),
        metadata.get("engine"),
        aggregate.get("engine"),
    ]:
        normalized = str(candidate or "").strip().upper()
        if normalized.startswith("PTK_"):
            normalized = normalized[4:]
        if normalized in {"DAST", "IAST", "SAST", "SCA"}:
            return normalized
    return ""


def assert_smoke_stop_duration(elapsed_ms):
    if not isinstance(elapsed_ms, (int, float)) or not 0 <= elapsed_ms < 10000:
        raise AssertionError("All-engine Stop exceeded 10 seconds or duration is unavailable")


def live_sast_checkpoint(findings_payload, scan_started_at, checkpoint):
    findings = findings_payload.get("findings", [])
    actionable = []
    for finding in findings:
        if finding_engine(finding) != "SAST":
            continue
        kind = str(finding.get("findingKind") or (finding.get("evidence") or {}).get("sast", {}).get("findingKind") or (finding.get("metadata") or {}).get("findingKind") or "").lower()
        if kind not in {"hint", "artifact"}:
            actionable.append(finding)
    gate = evaluate_required_findings(actionable)
    required = [item for item in gate.get("requirements", []) if str(item.get("key", "")).startswith("sast_")]
    return {"checkpoint": checkpoint, "observedAt": iso_now(), "elapsedMs": int((time.time() - scan_started_at) * 1000),
            "sastFindingCount": len(actionable), "requiredSastSatisfied": bool(required) and all(item.get("ok") for item in required)}


def evaluate_required_findings(findings) -> dict:
    matched = {
        "dast_sql_login": [],
        "dast_jwt_none_cookie": [],
        "dast_jwt_none_authorization": [],
        "dast_spa_dom_xss": [],
        "iast_innerhtml": [],
        "sast_angular_innerhtml": [],
    }

    for finding in findings or []:
        text = finding_text(finding)
        lower = text.lower()
        label = finding_label(finding)
        engine = finding_engine(finding)

        if engine == "DAST" and ("sql" in lower or "sqli" in lower) and (
            "login" in lower or "/rest/user/login" in lower or "rest/user/login" in lower
        ):
            matched["dast_sql_login"].append(label)

        if engine == "DAST" and "jwt" in lower and "none" in lower and "cookie" in lower:
            matched["dast_jwt_none_cookie"].append(label)

        if engine == "DAST" and "jwt" in lower and "none" in lower and (
            "authorization" in lower or "authz" in lower or "bearer" in lower
        ):
            matched["dast_jwt_none_authorization"].append(label)

        if engine == "DAST" and (("spa" in lower and "dom" in lower and "xss" in lower) or (
            "spa hash" in lower and "xss" in lower
        )):
            matched["dast_spa_dom_xss"].append(label)

        if engine == "IAST" and (
            "dom xss via element.innerhtml" in lower
            or ("element.innerhtml" in lower and "dom xss" in lower)
            or ("dom.innerhtml" in lower and "iast" in lower)
        ):
            matched["iast_innerhtml"].append(label)

        if engine == "SAST" and (
            "dom xss via innerhtml (angular)" in lower
            or ("angular" in lower and "innerhtml" in lower and "sast" in lower)
            or ("dom:angular_property_innerhtml" in lower)
            or ("dom:angular_renderer_setproperty" in lower)
        ):
            matched["sast_angular_innerhtml"].append(label)

    specs = [
        ("dast_sql_login", "DAST SQL injection on login", 1),
        ("dast_jwt_none_cookie", "DAST JWT None Cookie", 1),
        ("dast_jwt_none_authorization", "DAST JWT None Authorization Header", 1),
        ("dast_spa_dom_xss", "DAST SPA DOM XSS", 1),
        ("iast_innerhtml", "IAST DOM XSS via Element.innerHTML", 1),
        ("sast_angular_innerhtml", "SAST DOM XSS via innerHTML (Angular)", 2),
    ]
    requirements = []
    for key, description, minimum in specs:
        samples = matched[key]
        requirements.append({
            "key": key,
            "description": description,
            "minimum": minimum,
            "count": len(samples),
            "ok": len(samples) >= minimum,
            "samples": samples[:8],
        })

    return {
        "ok": all(item["ok"] for item in requirements),
        "totalFindings": len(findings or []),
        "requirements": requirements,
    }


def print_finding_gate(gate: dict):
    print("Required finding gate:")
    for item in gate.get("requirements", []):
        status = "OK" if item.get("ok") else "MISSING"
        print(f"  [{status}] {item['description']}: {item['count']}/{item['minimum']}")
        for sample in item.get("samples", [])[:3]:
            print(f"    - {sample}")


def build_semantic_findings_export(export_result: dict) -> dict:
    findings = []
    scans = export_result.get("scans", []) if isinstance(export_result, dict) else []
    for descriptor in scans if isinstance(scans, list) else []:
        if not isinstance(descriptor, dict):
            continue
        engine = str(descriptor.get("engine") or "").upper()
        scan = descriptor.get("scan") if isinstance(descriptor.get("scan"), dict) else {}
        for finding in scan.get("findings", []) if isinstance(scan.get("findings"), list) else []:
            if isinstance(finding, dict):
                findings.append({**finding, "engine": str(finding.get("engine") or engine).upper()})
    return {
        "schemaVersion": 1,
        "source": "native-scan-exports",
        "findings": findings,
    }


def iso_now() -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())


def required_engines(config: PTKConfig):
    return [str(engine).strip().upper() for engine in (config.engines or []) if str(engine).strip()]


def evaluate_engine_gate(progress: dict, engines) -> dict:
    progress_engines = progress.get("engines", {}) or {}
    observed = sorted(str(name).upper() for name in progress_engines.keys())
    required = sorted(set(str(engine).strip().upper() for engine in engines if str(engine).strip()))
    missing = [engine for engine in required if engine not in observed]
    error_engines = []
    for name, payload in progress_engines.items():
        if isinstance(payload, dict) and payload.get("status") == "error":
            error_engines.append(str(name).upper())
    return {
        "requiredEngines": required,
        "observedEngines": observed,
        "missingEngines": missing,
        "errorEngines": sorted(error_engines),
        "passed": not missing and not error_engines,
    }


def write_browser_launch_artifact(config: PTKConfig, base_url: str):
    write_json_artifact(
        config,
        "browser-launch.json",
        {
            "browserName": config.browser,
            "browserVersion": None,
            "executablePath": (
                config.chrome_binary
                if config.browser.lower() == "chrome"
                else config.edge_binary
                if config.browser.lower() == "edge"
                else config.firefox_binary
            ),
            "headless": bool(config.headless),
            "extensionPath": (
                config.extension_xpi_path
                if config.browser.lower() == "firefox"
                else config.extension_path
            ),
            "profileMode": "firefox-profile" if config.browser.lower() == "firefox" else "preinstalled-profile",
            "profileDir": config.profile_dir,
            "launchArgs": [],
            "targetUrl": base_url,
        },
    )


def write_framework_run_artifact(
    config: PTKConfig,
    base_url: str,
    started_at: str,
    status: str,
    failure_reason=None,
):
    write_json_artifact(
        config,
        "framework-run.json",
        {
            "framework": "selenium",
            "browser": config.browser,
            "mode": os.getenv("PTK_RELEASE_TEST_MODE", "source"),
            "packageRoot": os.getenv("PTK_PACKAGE_ROOT"),
            "sdkRoot": str(Path(__file__).resolve().parents[1]),
            "extensionPath": config.extension_xpi_path if config.browser.lower() == "firefox" else None,
            "targetUrl": base_url,
            "profileDir": config.profile_dir,
            "artifactsDir": config.artifacts_dir,
            "startedAt": started_at,
            "endedAt": iso_now() if status != "started" else None,
            "status": status,
            "failureReason": failure_reason,
        },
    )


def summarize_progress(progress: dict) -> str:
    engines = progress.get("engines", {}) or {}
    parts = []
    for name, eng in engines.items():
        status = eng.get("status", "?")
        running = "running" if eng.get("isRunning") else "idle"
        phase = eng.get("phase")
        done = eng.get("progress", {}).get("done")
        total = eng.get("progress", {}).get("total")
        remaining = eng.get("progress", {}).get("remaining", eng.get("remaining"))
        findings = eng.get("findingsCount", 0)
        part = f"{name}:{status}:{running}"
        if phase:
            part += f":{phase}"
        part += f":{done if done is not None else '?'}/{total if total is not None else '?'}"
        if remaining is not None:
            part += f":remaining={remaining}"
        part += f":findings={findings}"
        parts.append(part)
    return " | ".join(parts)


def get_required_findings_max_wait_seconds() -> float:
    raw = _env("PTK_REQUIRED_FINDINGS_TIMEOUT", "PTK_MAX_SCAN_SECONDS")
    if raw:
        try:
            return max(60.0, float(raw))
        except Exception:
            pass
    return 300.0


def wait_for_required_finding_gate(
    ptk,
    scan_started_at: float,
    min_scan_seconds: float,
    findings_limit: int,
):
    floor_deadline = scan_started_at + max(15.0, float(min_scan_seconds))
    hard_deadline = scan_started_at + get_required_findings_max_wait_seconds()
    last_progress_summary = None
    last_missing = None
    latest_payload = {"findings": [], "truncated": False}
    latest_gate = evaluate_required_findings([])

    while time.time() < hard_deadline:
        try:
            progress = ptk.get_session_progress(timeout=10)
            summary = summarize_progress(progress)
            if summary and summary != last_progress_summary:
                print(f"[finding-gate] {summary}")
                last_progress_summary = summary
        except Exception as err:
            print(f"[finding-gate] progress unavailable: {err}")

        if time.time() >= floor_deadline:
            latest_payload = ptk.get_findings(limit=findings_limit, timeout=60)
            latest_gate = evaluate_required_findings(latest_payload.get("findings", []))
            missing = [
                item["description"]
                for item in latest_gate.get("requirements", [])
                if not item.get("ok")
            ]
            if not missing:
                return latest_payload, latest_gate
            missing_key = ", ".join(missing)
            if missing_key != last_missing:
                print(f"[finding-gate] waiting for: {missing_key}")
                last_missing = missing_key

        time.sleep(5)

    return latest_payload, latest_gate


def ensure_bridge_automation_ready(driver, config: PTKConfig):
    timeout = max(5, int(os.getenv("PTK_AUTOMATION_BOOTSTRAP_TIMEOUT_MS", str(config.ready_timeout * 1000))) // 1000)
    deadline = time.time() + timeout
    last_result = None

    script = """
    const callback = arguments[arguments.length - 1];
    const bridge = window.PTK_AUTOMATION;
    if (!bridge) {
        callback({ ok: false, error: 'bridge_not_found' });
        return;
    }

    Promise.resolve(typeof bridge.ping === 'function' ? bridge.ping() : {})
        .then(async (before) => {
            if (before && before.ok) {
                callback({ ok: true, reason: 'already_enabled', ping: before });
                return;
            }

            if (before && before.error === 'automation_disabled' && typeof bridge.requestActivation === 'function') {
                const activation = await bridge.requestActivation({ reason: 'selenium_sdk_smoke' });
                const after = typeof bridge.ping === 'function' ? await bridge.ping() : {};
                callback({
                    ok: !!(after && after.ok),
                    error: after && after.error,
                    reason: activation && activation.reason,
                    activation,
                    before,
                    ping: after,
                });
                return;
            }

            callback({ ok: false, error: (before && before.error) || 'bridge_not_ready', before, ping: before });
        })
        .catch((error) => callback({ ok: false, error: error && error.message ? error.message : String(error) }));
    """

    while time.time() < deadline:
        try:
            driver.set_script_timeout(10)
            last_result = driver.execute_async_script(script)
            if last_result and last_result.get("ok"):
                ping = last_result.get("ping") or {}
                print(
                    "PTK Chromium automation enabled:",
                    {
                        "reason": last_result.get("reason"),
                        "version": ping.get("version"),
                        "automationEnabled": ping.get("automationEnabled"),
                    },
                )
                return
        except Exception as err:
            last_result = {"ok": False, "error": str(err)}
        time.sleep(0.5)

    raise RuntimeError(
        "PTK automation bridge was not ready. The smoke test expects an "
        f"automation-enabled extension artifact: {last_result}"
    )


def clear_site_state(driver, base_url: str):
    driver.get(f"{base_url}/")
    driver.delete_all_cookies()

    try:
        driver.execute_script("window.localStorage.clear();")
        driver.execute_script("window.sessionStorage.clear();")
    except Exception:
        pass

    try:
        driver.execute_cdp_cmd("Network.clearBrowserCookies", {})
        driver.execute_cdp_cmd("Network.clearBrowserCache", {})
    except Exception:
        pass


def print_progress(progress: dict):
    if progress.get("error"):
        print(f"  [Progress error: {progress.get('error')}]")
        return

    status = progress.get("status", "unknown")
    elapsed = progress.get("elapsedMs", 0) / 1000
    summary = progress.get("summary", {})

    print(f"[{elapsed:.1f}s] Status: {status}")

    engines = progress.get("engines", {})
    for name, eng in engines.items():
        eng_status = eng.get("status", "?")
        done = eng.get("progress", {}).get("done")
        total = eng.get("progress", {}).get("total")
        findings = eng.get("findingsCount", 0)

        progress_str = ""
        if done is not None:
            progress_str = f" ({done}/{total if total is not None else '?'})"

        print(f"  {name}: {eng_status}{progress_str} - {findings} findings")

    total_findings = summary.get("findingsCount", 0)
    print(f"  Total findings: {total_findings}")
    print()


def first_visible_selector(driver, selectors):
    for selector in selectors:
        try:
            elements = driver.find_elements(By.CSS_SELECTOR, selector)
        except Exception:
            continue

        for element in elements:
            try:
                if element.is_displayed():
                    return selector
            except Exception:
                continue
    return None


def click_if_present(driver, selector):
    try:
        elements = driver.find_elements(By.CSS_SELECTOR, selector)
        for element in elements:
            if element.is_displayed():
                element.click()
                return True
    except Exception:
        pass
    return False


def dismiss_overlays(driver):
    for selector in [
        "button[aria-label='Close Welcome Banner']",
        "a.cc-btn.cc-dismiss",
        "button[aria-label='Close Dialog']",
    ]:
        click_if_present(driver, selector)

    # Only normal dismissal controls: backdrop/Escape can close Welcome without
    # invoking closeWelcome(), which records its durable dismissal cookie.


def _pointer_receiver_rect(current, element):
    try:
        if element is not None and element.is_displayed() and element.is_enabled():
            return current.execute_script("""
                        const element = arguments[0];
                        const rects = element.getClientRects();
                        if (!rects.length) return null;
                        const rect = rects[0];
                        const left = Math.max(0, Math.min(rect.x, rect.x + rect.width));
                        const top = Math.max(0, Math.min(rect.y, rect.y + rect.height));
                        const right = Math.min(innerWidth, Math.max(rect.x, rect.x + rect.width));
                        const bottom = Math.min(innerHeight, Math.max(rect.y, rect.y + rect.height));
                        if (right <= left || bottom <= top) return null;
                        const hit = document.elementFromPoint(Math.floor((left + right) / 2), Math.floor((top + bottom) / 2));
                        return hit && (hit === element || element.contains(hit)) ? [left, top, right, bottom] : null;
            """, element)
    except StaleElementReferenceException:
        pass
    return None


def _stable_pointer_receiver():
    previous = None

    def pointer_ready(current, elements):
        nonlocal previous
        admitted = []
        for element in elements:
            rect = _pointer_receiver_rect(current, element)
            if rect is not None:
                admitted.append((element, rect))
        candidate = admitted[0] if admitted else None
        settled = candidate is not None and previous == candidate
        previous = candidate
        return candidate[0] if settled else False

    return pointer_ready


def _wait_pointer_target(driver, wait, selectors):
    ready = _stable_pointer_receiver()

    def pointer_ready(current):
        candidates = []
        for selector in selectors:
            for element in current.find_elements(By.CSS_SELECTOR, selector):
                if element not in candidates:
                    candidates.append(element)
        return ready(current, candidates)

    return wait.until(pointer_ready)


def click_required(driver, wait, selectors, label):

    # One existing wait budget; never retry a dispatched native click.
    _wait_pointer_target(driver, wait, selectors).click()

def type_required(driver, wait, selectors, value, label):
    field = _wait_pointer_target(driver, wait, selectors)
    field.click()
    field.clear()
    field.send_keys(value)


def type_into_search(driver, wait, text):
    click_required(driver, wait, ["button[aria-label='Search']", ".mat-search_icon-search"], "search control")
    type_required(driver, wait, ["input#searchQuery", "#searchQuery input", "input[type='search']"], text, "search input")
    driver.switch_to.active_element.send_keys(Keys.ENTER)

def run_login_flow(driver, wait, email, password, base_url=None):
    click_required(driver, wait, ["#navbarAccount", "button[aria-label='Show/hide account menu']"], "account menu")
    click_required(driver, wait, ["a[aria-label='Go to login page']", "#navbarLoginButton"], "login link")
    type_required(driver, wait, ["#email", "input[type='email']"], email, "email input")
    type_required(driver, wait, ["#password", "input[type='password']"], password, "password input")
    click_required(driver, wait, ["#loginButton", "button[type='submit']"], "login submit")
    wait.until(lambda current: "login" not in current.current_url.lower())

def open_profile_page(driver, wait, base_url=None):
    click_required(driver, wait, ["#navbarAccount", "button[aria-label='Show/hide account menu']"], "account menu")
    click_required(driver, wait, ["a[aria-label='Go to user profile']", "button[aria-label='Go to user profile']", "#navbarUser"], "profile link")
    wait.until(lambda current: "profile" in current.current_url.lower())


def go_home(driver, wait, base_url):
    click_required(driver, wait, ["button[aria-label='Back to homepage']", "#navbarLogo", "a[href='./#/']", "a[href='/#/']"], "Juice Shop logo")
    wait.until(EC.presence_of_element_located((By.CSS_SELECTOR, "button[aria-label='Add to Basket']")))
    dismiss_overlays(driver)

def add_products_to_basket(driver, wait, count=3):
    if count != 3:
        raise RuntimeError("Canonical smoke requires exactly the A → A → B actions")
    selector = "button[aria-label='Add to Basket']"
    counter_selector = "button[aria-label='Show the shopping cart'] .fa-layers-counter"
    step = 0
    awaiting_ack = False
    ready = _stable_pointer_receiver()
    welcome_closed = False

    def acknowledged(current):
        nonlocal step, awaiting_ack, welcome_closed
        # Welcome config can finish after card presence on this new document.
        # Close its actual UI control once, never its backdrop or the A click.
        if step == 0:
            try:
                welcome = []
                for item in current.find_elements(By.CSS_SELECTOR, "button[aria-label='Close Welcome Banner']"):
                    try:
                        if item.is_displayed():
                            welcome.append(item)
                    except StaleElementReferenceException:
                        continue
            except StaleElementReferenceException:
                return False
            if welcome:
                welcome_target = ready(current, welcome) if not welcome_closed else False
                if not welcome_target:
                    return False
                welcome_target.click()
                welcome_closed = True
                return False
        try:
            counters = [item for item in current.find_elements(By.CSS_SELECTOR, counter_selector) if item.is_displayed()]
            if len(counters) != 1:
                return False
            text = counters[0].text.strip()
            if not text.isascii() or not text.isdecimal():
                return False
            observed = int(text)
            expected = step
            if observed > expected:
                raise RuntimeError("Canonical basket acknowledgement is out of sequence")
            if observed != expected:
                return False
            if awaiting_ack:
                print(f"Canonical basket acknowledgement: step={step} cartCount={observed}")
                awaiting_ack = False
                if step == 3:
                    return True
            buttons = current.find_elements(By.CSS_SELECTOR, selector)
            if len(buttons) < 2:
                return False
            button = buttons[(0, 0, 1)[step]]
            if not ready(current, [button]):
                return False
        except StaleElementReferenceException:
            return False
        # Keep the native click outside the transient DOM-read exception guard.
        button.click()
        step += 1
        awaiting_ack = True
        return False

    # The complete A/A/B sequence shares the original helper's single wait.
    wait.until(acknowledged)

def open_basket_page(driver, wait, base_url):
    click_required(driver, wait, ["button[aria-label='Show the shopping cart']", "button[aria-label='Show cart']", "a[href*='/basket']"], "basket control")
    wait.until(lambda current: "/basket" in current.current_url)
    wait.until(EC.presence_of_element_located((By.CSS_SELECTOR, "app-purchase-basket mat-row")))


def remove_one_item_from_basket(driver, wait):
    click_required(driver, wait, ["app-purchase-basket button[aria-label='Remove from Basket']", "app-purchase-basket .cdk-column-remove button", "app-purchase-basket mat-cell.cdk-column-remove button"], "basket remove control")


def assert_basket_rows(driver, wait, expected):
    def verified(current):
        rows = [row for row in current.find_elements(By.CSS_SELECTOR, "app-purchase-basket mat-row") if row.is_displayed()]
        signatures = [" ".join(row.text.split()) for row in rows]
        return len(rows) == expected and all(signatures) and len(set(signatures)) == expected
    wait.until(verified)

def test_juice_shop_search():
    base_url = os.getenv("JUICE_SHOP_URL", "http://localhost:3001")
    clean_state = _truthy_env("PTK_CLEAN_STATE", default="1")
    min_scan_seconds = float(os.getenv("PTK_MIN_SCAN_SECONDS", "30"))
    login_email = os.getenv("PTK_LOGIN_EMAIL", "YOUR_USERNAME")
    login_password = os.getenv("PTK_LOGIN_PASSWORD", "YOUR_PASSWORD")
    search_term = os.getenv("PTK_SEARCH_TERM", "test")
    require_findings = _truthy_env("PTK_REQUIRE_FINDINGS", default="1")
    findings_limit = int(os.getenv("PTK_FINDINGS_LIMIT", "500"))

    config = PTKConfig.from_env()
    config.engines = ["DAST", "IAST", "SAST", "SCA"]
    started_at = iso_now()
    write_browser_launch_artifact(config, base_url)
    write_framework_run_artifact(config, base_url, started_at, "started")

    with ptk_session(config, target_url=None) as (driver, ptk):
        if clean_state:
            clear_site_state(driver, base_url)

        driver.get(f"{base_url}/")
        driver.set_window_size(1433, 990)

        wait = WebDriverWait(driver, 15)
        wait.until(
            EC.presence_of_element_located((By.CSS_SELECTOR, ".mat-grid-tile, .mat-search_icon-search"))
        )

        ensure_bridge_automation_ready(driver, config)

        bridge_info = ptk.wait_ready(config.ready_timeout)
        print(
            "PTK bridge ready:",
            {
                "version": bridge_info.get("version"),
                "capabilities": bridge_info.get("capabilities", []),
            },
        )

        start_result = ptk.start_session(
            project=config.project,
            engines=config.engines,
            policy_code=config.policy_code,
        )
        scan_started_at = time.time()
        write_json_artifact(
            config,
            "session_start.json",
            {
                "status": "started",
                "startedAt": iso_now(),
                "sessionId": ptk.session_id,
                "response": start_result,
            },
        )

        dismiss_overlays(driver)

        run_login_flow(driver, wait, login_email, login_password, base_url)
        open_profile_page(driver, wait, base_url)
        write_json_artifact(config, "sast-journey-checkpoint.json", live_sast_checkpoint(
            ptk.get_findings(limit=findings_limit, timeout=60), scan_started_at, "profile-before-home"))
        go_home(driver, wait, base_url)
        add_products_to_basket(driver, wait, count=3)
        open_basket_page(driver, wait, base_url)
        assert_basket_rows(driver, wait, 2)
        remove_one_item_from_basket(driver, wait)
        assert_basket_rows(driver, wait, 1)
        type_into_search(driver, wait, search_term)
        wait.until(lambda d: "search" in d.current_url.lower())

        elapsed = time.time() - scan_started_at
        if elapsed < min_scan_seconds:
            remaining = min_scan_seconds - elapsed
            print(
                f"Keeping scan session open for {remaining:.1f}s "
                f"(min window: {min_scan_seconds:.0f}s)"
            )
            time.sleep(remaining)

        print("Ending session (with progress tracking)...")
        print("=" * 50)

        if require_findings:
            findings_payload, finding_gate = wait_for_required_finding_gate(
                ptk,
                scan_started_at=scan_started_at,
                min_scan_seconds=min_scan_seconds,
                findings_limit=findings_limit,
            )
        else:
            findings_payload = ptk.get_findings(limit=findings_limit, timeout=60)
            finding_gate = evaluate_required_findings(findings_payload.get("findings", []))
        write_json_artifact(config, "findings.json", findings_payload)
        write_json_artifact(config, "finding_gate.json", finding_gate)
        print_finding_gate(finding_gate)
        live_sast = live_sast_checkpoint(findings_payload, scan_started_at, "before-stop")
        write_json_artifact(config, "sast-pre-stop-checkpoint.json", live_sast)
        try:
            progress_summary = ptk.get_session_progress(timeout=10)
        except Exception as err:
            progress_summary = {"ok": False, "error": str(err), "engines": {}}
        write_json_artifact(config, "progress-summary.json", progress_summary)
        engine_gate = evaluate_engine_gate(progress_summary, required_engines(config))
        write_json_artifact(config, "engine_gate.json", engine_gate)

        try:
            stop_timeout = int(os.getenv("PTK_STOP_TIMEOUT", "45"))
            stop_started = time.time()
            result = ptk.end_session(
                wait=True,
                poll_interval=2.0,
                max_wait=600,
                stuck_threshold=60,
                on_progress=print_progress,
                timeout=stop_timeout,
                immediate_analysis=config.immediate_analysis,
            )
            stop_elapsed_ms = int((time.time() - stop_started) * 1000)
            write_json_artifact(
                config,
                "scan_stop.json",
                {
                    "requestedImmediateAnalysis": config.immediate_analysis,
                    "stopSucceeded": bool(result.get("ok", True)),
                    "stopResponse": result,
                    "elapsedMs": stop_elapsed_ms,
                },
            )
            write_json_artifact(config, "session_stats.json", result.get("summary", result))
            assert_smoke_stop_duration(stop_elapsed_ms)

            native_exports = ptk.export_scan_payload(
                engine="ALL",
                include_bodies=True,
                include_evidence=True,
                max_export_bytes=int(os.getenv("PTK_COVERAGE_MAX_EXPORT_BYTES", str(25 * 1024 * 1024))),
                timeout=int(os.getenv("PTK_COVERAGE_EXPORT_TIMEOUT", "60")),
            )
            write_json_artifact(config, "native-exports.json", native_exports)
            write_json_artifact(
                config,
                "findings-semantic.json",
                build_semantic_findings_export(native_exports),
            )

            print("=" * 50)
            print("Session completed!")
            print(f"Summary: {json.dumps(result.get('summary'), indent=2)}")
            assert result.get("ok", True)
            if require_findings and not finding_gate.get("ok"):
                raise AssertionError("Required Juice Shop findings were not all observed")
            if require_findings and "SAST" in required_engines(config) and not live_sast["requiredSastSatisfied"]:
                raise AssertionError("Required SAST findings were absent before Stop; final-only findings cannot satisfy this gate")
            write_framework_run_artifact(config, base_url, started_at, "passed")

        except PTKTimeoutError as e:
            write_framework_run_artifact(config, base_url, started_at, "failed", str(e))
            print(f"Timeout: {e}")
            raise
        except PTKSessionError as e:
            write_framework_run_artifact(config, base_url, started_at, "failed", str(e))
            print(f"Session error: {e}")
            raise
        except Exception as e:
            write_framework_run_artifact(config, base_url, started_at, "failed", str(e))
            raise


if __name__ == "__main__":
    test_juice_shop_search()
