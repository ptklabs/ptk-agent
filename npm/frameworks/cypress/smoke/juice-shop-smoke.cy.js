/**
 * PTK Cypress SDK - Juice Shop workflow example
 *
 * This mirrors the Playwright SDK lifecycle:
 *   wait_ready -> start_session -> user flow -> finding gate -> end_session (+ stats)
 */

function truthyEnv(name, defaultValue) {
  const raw = Cypress.env(name);
  const value = raw == null || String(raw).trim() === "" ? defaultValue : String(raw);
  return /^(1|true|yes|on)$/i.test(value);
}

function optionalBoolEnv(name) {
  const raw = Cypress.env(name);
  if (raw == null || String(raw).trim() === "") {
    return undefined;
  }
  const value = String(raw).trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(value)) return true;
  if (["0", "false", "no", "off"].includes(value)) return false;
  return undefined;
}

const DEFAULT_ENGINES = "DAST,IAST,SAST,SCA";
const MIN_SCAN_SECONDS = Number(Cypress.env("PTK_MIN_SCAN_SECONDS") || 30);
const FINDINGS_LIMIT = Number(Cypress.env("PTK_FINDINGS_LIMIT") || 500);
const LOGIN_EMAIL = String(Cypress.env("PTK_LOGIN_EMAIL") || "YOUR_USERNAME");
const LOGIN_PASSWORD = String(Cypress.env("PTK_LOGIN_PASSWORD") || "YOUR_PASSWORD");
const SEARCH_TERM = String(Cypress.env("PTK_SEARCH_TERM") || "test");
const IMMEDIATE_ANALYSIS = optionalBoolEnv("PTK_IMMEDIATE_ANALYSIS");
const STOP_MAX_WAIT_SECONDS = Number(Cypress.env("PTK_STOP_MAX_WAIT_SECONDS") || 300);

let scanStartedAt = 0;
let latestFindingGate = null;
let latestFindingPayload = null;
let frameworkStartedAt = new Date().toISOString();
let sessionEnded = false;
let preStopFindingGate = null;
let progressSummary = null;
let engineGate = null;
let stopArtifact = null;
let sessionStats = null;
let sessionStartArtifact = null;
let frameworkFailed = false;

// Keep the aggregate verdict when a later lifecycle test succeeds.
Cypress.on("test:after:run", (test) => {
  if (test.state === "failed") frameworkFailed = true;
});

function requiredEngines() {
  return String(Cypress.env("PTK_ENGINES") || DEFAULT_ENGINES)
    .split(",")
    .map((engine) => engine.trim().toUpperCase())
    .filter(Boolean);
}

function evaluateEngineGate(progress) {
  const engines = (progress && progress.engines) || {};
  const observed = Object.keys(engines).map((name) => name.toUpperCase()).sort();
  const required = Array.from(new Set(requiredEngines())).sort();
  const missing = required.filter((engine) => !observed.includes(engine));
  const errorEngines = Object.keys(engines)
    .filter((name) => engines[name] && engines[name].status === "error")
    .map((name) => name.toUpperCase())
    .sort();
  return {
    requiredEngines: required,
    observedEngines: observed,
    missingEngines: missing,
    errorEngines,
    passed: missing.length === 0 && errorEngines.length === 0,
  };
}

function summarizeProgress(progress) {
  const source = progress && typeof progress === "object" ? progress : {};
  const engines = {};
  Object.entries(source.engines || {}).forEach(([name, engine]) => {
    const value = engine && typeof engine === "object" ? engine : {};
    engines[name] = {
      status: value.status || null,
      progress: value.progress || null,
      findingsCount: Number.isFinite(value.findingsCount) ? value.findingsCount : null,
      lastActivityAt: value.lastActivityAt || null,
      error: value.error ? String(value.error).slice(0, 1000) : null,
    };
  });
  return {
    sessionId: source.sessionId || null,
    status: source.status || null,
    lastUpdatedAt: source.lastUpdatedAt || source.lastActivityAt || null,
    summary: source.summary || null,
    engines,
  };
}

function findingText(value) {
  const parts = [];

  function visit(item) {
    if (item == null) {
      return;
    }
    if (["string", "number", "boolean"].includes(typeof item)) {
      parts.push(String(item));
      return;
    }
    if (Array.isArray(item)) {
      item.forEach(visit);
      return;
    }
    if (typeof item === "object") {
      Object.keys(item).forEach((key) => {
        parts.push(key);
        visit(item[key]);
      });
    }
  }

  visit(value);
  return parts.join(" ");
}

function findingLabel(finding) {
  if (!finding || typeof finding !== "object") {
    return String(finding).slice(0, 160);
  }

  const labelKeys = [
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
  ];
  for (const key of labelKeys) {
    const value = finding[key];
    if (typeof value === "string" && value.trim()) {
      return value.trim().slice(0, 220);
    }
  }
  return findingText(finding).slice(0, 220);
}

function evaluateRequiredFindings(findings) {
  const matched = {
    dast_security_header: [],
    iast_dom_xss: [],
    sca_vulnerable_component: [],
  };

  (findings || []).forEach((finding) => {
    const text = findingText(finding);
    const lower = text.toLowerCase();
    const label = findingLabel(finding);
    const engine = String(finding && finding.engine ? finding.engine : "").toUpperCase();

    if (
      engine === "DAST" &&
      (lower.includes("content-security-policy") ||
        lower.includes("security header") ||
        lower.includes("header_csp_missing"))
    ) {
      matched.dast_security_header.push(label);
    }

    if (
      engine === "IAST" &&
      lower.includes("dom") &&
      lower.includes("xss")
    ) {
      matched.iast_dom_xss.push(label);
    }

    if (engine === "SCA" && (lower.includes("jquery") || lower.includes("vulnerable_component"))) {
      matched.sca_vulnerable_component.push(label);
    }
  });

  const specs = [
    ["dast_security_header", "DAST security header finding", 1],
    ["iast_dom_xss", "IAST DOM XSS finding", 1],
  ];

  const requirements = specs.map(([key, description, minimum]) => {
    const samples = matched[key] || [];
    return {
      key,
      description,
      minimum,
      count: samples.length,
      ok: samples.length >= minimum,
      samples: samples.slice(0, 8),
    };
  });

  return {
    ok: requirements.every((item) => item.ok),
    totalFindings: (findings || []).length,
    requirements,
  };
}

function missingRequirementDescriptions(gate) {
  return (gate.requirements || [])
    .filter((item) => !item.ok)
    .map((item) => item.description);
}

function logFindingGate(gate) {
  cy.log("Required finding gate: " + (gate.ok ? "passed" : "failed"));
  (gate.requirements || []).forEach((item) => {
    const status = item.ok ? "OK" : "MISSING";
    cy.log(`[${status}] ${item.description}: ${item.count}/${item.minimum}`);
  });
}

function writeJsonArtifact(fileName, payload) {
  const safeName = String(fileName || "artifact.json").replace(/[^a-zA-Z0-9_.-]/g, "_");
  const endpoint = String(Cypress.env("PTK_ARTIFACTS_ENDPOINT") || "");
  if (endpoint && typeof fetch === "function") {
    return Cypress.Promise.resolve(fetch(endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ fileName: safeName, payload }),
    }))
      .then((response) => response.json())
      .then((result) => {
        if (!result || result.ok !== true) {
          throw new Error("Artifact write failed: " + String(result && result.error ? result.error : "unknown"));
        }
        return result.path;
      });
  }
  return cy.task("ptkWriteJsonArtifact", { fileName: safeName, payload }, {
    log: false,
    timeout: 60000,
  }).then((outPath) => {
    Cypress.log({
      name: "ptkArtifact",
      message: outPath,
      consoleProps: () => ({ path: outPath }),
    });
    return outPath;
  });
}

function writeFrameworkRunArtifact(status, failureReason) {
  if (status === "passed" && frameworkFailed) {
    status = "failed";
    failureReason = failureReason || "A Cypress test or hook failed";
  }
  return writeJsonArtifact("framework-run.json", {
    framework: "cypress",
    browser: String(Cypress.browser && Cypress.browser.name ? Cypress.browser.name : Cypress.env("PTK_BROWSER") || "unknown"),
    mode: String(Cypress.env("PTK_RELEASE_TEST_MODE") || "source"),
    packageRoot: Cypress.env("PTK_PACKAGE_ROOT") || null,
    sdkRoot: null,
    extensionPath: Cypress.env("PTK_EXTENSION_PATH") || null,
    targetUrl: Cypress.config("baseUrl"),
    profileDir: Cypress.env("PTK_PROFILE_DIR") || null,
    artifactsDir: Cypress.env("PTK_ARTIFACTS_DIR") || null,
    startedAt: frameworkStartedAt,
    endedAt: status === "started" ? null : new Date().toISOString(),
    status,
    failureReason: failureReason || null,
  });
}

// The caller must first complete an independent UI-only, server-verified empty-basket preflight.
function dismissOverlays(initial = false) {
  const welcome = "button[aria-label='Close Welcome Banner']";
  if (initial) {
    // Fresh profiles render this asynchronously. Do not permanently skip it from a one-shot snapshot.
    cy.get(welcome, { timeout: 15000 }).should("be.visible").click();
    cy.get(welcome).should("not.exist");
  } else {
    cy.get("body").then(($body) => {
      if ($body.find(welcome).filter(":visible").length) cy.get(welcome).filter(":visible").first().click();
    });
  }
  cy.get("body").then(($body) => {
    if ($body.find("a.cc-dismiss").filter(":visible").length) cy.get("a.cc-dismiss").filter(":visible").first().click();
  });
}

function clickRequired(selectors, label) {
  return cy.get(selectors.join(", "), { timeout: 15000 }).filter(":visible").first()
    .should("be.visible").click();
}

function typeRequired(selectors, value, label) {
  return cy.get(selectors.join(", "), { timeout: 15000 }).filter(":visible").first()
    .should("be.visible").click().clear().type(value, { log: false });
}

function typeIntoSearch(text) {
  clickRequired(["button[aria-label='Search']", ".mat-search_icon-search"], "search control");
  typeRequired(["#searchQuery input", "app-mat-search-bar input", "input[aria-label='Search']", "input[type='search']"],
    text + "{enter}", "search input");
  cy.location("hash", { timeout: 15000 }).should("include", "/search");
}

function isApplicationRequest(request) {
  return request.resourceType === "xhr"
    && new URL(request.url).origin === new URL(Cypress.config("baseUrl")).origin;
}

function observeApplicationRequest(method, pathname, alias) {
  cy.intercept({ method, pathname }, (request) => {
    // Angular's XHR only: PTK's fetch attacks are not journey evidence.
    if (isApplicationRequest(request)) request.alias = alias;
  });
}

function waitForApplicationResponse(alias) {
  return cy.wait("@" + alias, { timeout: 15000 }).then((interception) => {
    const status = Number(interception.response && interception.response.statusCode) || 0;
    expect(status, alias + " status").to.be.within(200, 399);
    return { method: interception.request.method, status };
  });
}

function runLoginFlow() {
  observeApplicationRequest("POST", "/rest/user/login", "ptkUserLogin");
  clickRequired(["#navbarAccount"], "account menu");
  clickRequired(["#navbarLoginButton"], "login menu item");
  cy.location("hash", { timeout: 15000 }).should("include", "/login");
  typeRequired(["#email", "input#emailControl"], LOGIN_EMAIL, "email input");
  typeRequired(["#password", "input#passwordControl"], LOGIN_PASSWORD, "password input");
  clickRequired(["#loginButton"], "login submit button");
  waitForApplicationResponse("ptkUserLogin");
  cy.window({ log: false, timeout: 15000 }).should((win) => {
    expect(Boolean(win.localStorage.getItem("token")), "authenticated state").to.equal(true);
    expect(win.location.hash).not.to.include("/login");
  });
}

function openProfilePage() {
  clickRequired(["#navbarAccount"], "account menu");
  clickRequired(["button[aria-label='Go to user profile']"], "profile control");
  cy.location("pathname", { timeout: 15000 }).should("equal", "/profile");
}

function goHome() {
  clickRequired(["button[aria-label='Back to homepage']", "#navbarLogo", "a[href='./#/']", "a[href='/#/']"], "home control");
  dismissOverlays();
  cy.get("button[aria-label='Add to Basket']", { timeout: 15000 }).should("have.length.at.least", 2);
}

function addProductsToBasket() {
  const evidence = [];
  observeApplicationRequest("POST", "/api/BasketItems/", "ptkBasketPost");
  observeApplicationRequest("GET", /\/api\/BasketItems\/[^/]+$/, "ptkBasketGet");
  observeApplicationRequest("PUT", /\/api\/BasketItems\/[^/]+$/, "ptkBasketPut");
  cy.get("button[aria-label='Add to Basket']").eq(0).click();
  waitForApplicationResponse("ptkBasketPost").then((item) => evidence.push(item));
  cy.get("button[aria-label='Add to Basket']").eq(0).click();
  waitForApplicationResponse("ptkBasketGet").then((item) => evidence.push(item));
  waitForApplicationResponse("ptkBasketPut").then((item) => evidence.push(item));
  cy.get("button[aria-label='Add to Basket']").eq(1).click();
  waitForApplicationResponse("ptkBasketPost").then((item) => evidence.push(item));
  cy.then(() => writeJsonArtifact("journey-basket-traffic.json", { responses: evidence }));
}

function assertBasketRows(expected) {
  cy.get("app-purchase-basket mat-row", { timeout: 15000 }).filter(":visible").should(($rows) => {
    expect($rows.length, "visible basket rows").to.equal(expected);
    const signatures = [...$rows].map((row) => String(row.innerText || "").replace(/\s+/g, " ").trim());
    expect(signatures.every(Boolean), "nonempty rows").to.equal(true);
    expect(new Set(signatures).size, "distinct rows").to.equal(expected);
  });
}

function visitBasketAndRemoveOne() {
  cy.get("button[aria-label='Show the shopping cart']", { timeout: 15000 }).scrollIntoView();
  clickRequired(["button[aria-label='Show the shopping cart']"], "basket control");
  assertBasketRows(2);
  clickRequired(["app-purchase-basket mat-row button[aria-label='Remove from Basket']",
    "app-purchase-basket mat-row .cdk-column-remove button"], "basket remove control");
  assertBasketRows(1);
}

describe("Juice Shop Security Scan", () => {
  before(() => {
    frameworkStartedAt = new Date().toISOString();
    writeFrameworkRunArtifact("started");

    if (!LOGIN_EMAIL || !LOGIN_PASSWORD || LOGIN_EMAIL === "YOUR_USERNAME" || LOGIN_PASSWORD === "YOUR_PASSWORD") {
      throw new Error("Prepared PTK_LOGIN_EMAIL/PTK_LOGIN_PASSWORD are required");
    }
    // Fresh measured context; the independent no-PTK basket preflight is caller-owned.
    cy.clearCookies();
    cy.clearLocalStorage();
    cy.viewport(1433, 990);
    cy.ptkWaitReady(30000);
    cy.ptkStartSession({
      project: Cypress.env("PTK_PROJECT") || "juice-shop",
      engines: Cypress.env("PTK_ENGINES") || DEFAULT_ENGINES,
    }).then((result) => {
      scanStartedAt = Date.now();
      sessionStartArtifact = {
        status: "started",
        startedAt: new Date(scanStartedAt).toISOString(),
        response: result,
      };
      return null;
    });
    cy.visit("/");
  });

  it("runs the unified SDK workflow", () => {
    dismissOverlays(true);
    runLoginFlow();
    openProfilePage();
    goHome();
    addProductsToBasket();
    visitBasketAndRemoveOne();
    typeIntoSearch(SEARCH_TERM);
    cy.url({ timeout: 15000 }).should("include", "search");
  });

  it("validates engine findings and completes the PTK session", () => {
    return cy.then(() => {
      const minMs = Math.max(0, Math.trunc(MIN_SCAN_SECONDS * 1000));
      const elapsedMs = scanStartedAt > 0 ? Date.now() - scanStartedAt : 0;
      if (elapsedMs < minMs) {
        cy.log("Keeping scan session open for " + Math.ceil((minMs - elapsedMs) / 1000) + "s");
        return cy.wait(minMs - elapsedMs);
      }
      return null;
    })
      .then(() => cy.ptkGetFindings(FINDINGS_LIMIT))
      .then((payload) => {
        const findings = (payload && payload.findings) || [];
        const gate = evaluateRequiredFindings(findings);
        latestFindingGate = gate;
        latestFindingPayload = payload;
        preStopFindingGate = gate;
        return null;
      })
      .then(() => cy.ptkGetSessionProgress())
      .then((progress) => {
        progressSummary = summarizeProgress(progress);
        engineGate = evaluateEngineGate(progress);
        return null;
      })
      .then(() => {
        const stopStartedAt = Date.now();
        return cy.ptkEndSession({
          wait: true,
          maxWait: STOP_MAX_WAIT_SECONDS,
          pollInterval: 2000,
          immediateAnalysis: IMMEDIATE_ANALYSIS,
        }).then((result) => {
          stopArtifact = {
            requestedImmediateAnalysis: IMMEDIATE_ANALYSIS,
            stopSucceeded: true,
            stopResponse: result,
            elapsedMs: Date.now() - stopStartedAt,
          };
          return result;
        });
      })
      .then((result) => {
        sessionEnded = true;
        cy.log("Session ended: " + JSON.stringify(result));
      })
      .then(() => cy.ptkGetFindings(FINDINGS_LIMIT))
      .then((payload) => {
        const finalPayload =
          payload && Array.isArray(payload.findings) ? payload : latestFindingPayload;
        const finalFindings = (finalPayload && finalPayload.findings) || [];
        const finalGate = evaluateRequiredFindings(finalFindings);
        latestFindingGate = finalGate;
        latestFindingPayload = finalPayload;
        logFindingGate(finalGate);
        return null;
      })
      .then(() => cy.ptkGetStats())
      .then((stats) => {
        sessionStats = stats;
        return stats;
      })
      .then((stats) => {
        cy.log("Total findings: " + stats.findingsCount);
        if (stats.bySeverity) {
          Object.keys(stats.bySeverity).forEach((sev) => {
            cy.log("  " + sev + ": " + stats.bySeverity[sev]);
          });
        }
      })
      .then(() => writeJsonArtifact("finding_gate_pre_stop.json", preStopFindingGate))
      .then(() => writeJsonArtifact("session_start.json", sessionStartArtifact))
      .then(() => writeJsonArtifact("progress-summary.json", progressSummary))
      .then(() => writeJsonArtifact("engine_gate.json", engineGate))
      .then(() => writeJsonArtifact("scan_stop.json", stopArtifact))
      .then(() => writeJsonArtifact("findings.json", latestFindingPayload))
      .then(() => writeJsonArtifact("finding_gate.json", latestFindingGate))
      .then(() => writeJsonArtifact("session_stats.json", sessionStats))
      .then(() => {
        if (latestFindingGate && !latestFindingGate.ok) {
          throw new Error(
            "Required Juice Shop findings were not all observed: " +
              missingRequirementDescriptions(latestFindingGate).join(", ")
          );
        }
      })
      .then(() => writeFrameworkRunArtifact("passed"));
  });

  after(() => {
    if (scanStartedAt <= 0 || sessionEnded) {
      return null;
    }
    return cy.ptkEndSession({
      wait: true,
      immediateAnalysis: IMMEDIATE_ANALYSIS,
    }).then(
      () => {
        sessionEnded = true;
        return null;
      },
      (error) => {
        cy.log("PTK cleanup after Cypress failure failed: " + String(error && error.message ? error.message : error));
        return null;
      }
    );
  });
});
