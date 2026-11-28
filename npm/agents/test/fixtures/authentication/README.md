# Authentication baseline inventory

Test specification only. No production credentials or public scan authorization.
Source categories: https://authenticationtest.com/ ; broader discovery index:
https://www.zaproxy.org/docs/scans/auth/ . Consult the workspace plan for its
complete dated resource-link inventory. Listing a site does not authorize login.

`test/unit/scenario/auth_baseline.test.cjs` is a network-free source
characterization suite using page/response doubles. It is not browser acceptance.
Tests explicitly named CHARACTERIZATION encode known current gaps and must be
revisited when the corresponding behavior is deliberately changed.

## Local fixture specification and implemented subset

All fixture services must bind loopback on allocated ports, contain no external
resources, keep synthetic identities server-side, and reset sessions between
cases. Never accept an arbitrary target URL from a downloaded scenario. Use a
second controlled origin for rejection tests; no internet egress is needed.

| Case | Stages / decisive success oracle | Negative control |
| --- | --- | --- |
| Simple form | email/password → protected identity matches account | rejected password; misleading account text |
| Complex form | credentials + explicit select/checkbox → protected identity | missing or wrong selection; no silent consent |
| Delayed login | submit once → delayed identity within declared budget | no response; prove no duplicate submission |
| Multi-page | username → password → identity | username-only stage; missing next stage |
| Dynamic fields | rediscover semantic inputs each run → identity | ambiguous duplicate labels; regenerated IDs |
| CSRF | fresh live form token → identity | consumed token; recorded stale literal |
| Popup | owned popup login → parent identity | unrelated window; close before completion |
| Iframe | selected frame login → identity | frame replacement; cross-origin secret destination |
| Security question | configured synthetic answer → identity | missing answer must not be guessed |
| Text/OCR challenge | explicit capability or handoff → identity | no claim of universal CAPTCHA support |
| TOTP | explicitly supplied local seed → fresh code → identity | wrong, expired, clock-boundary code |
| Interactive MFA | explicit human/test resolver → identity | headless unavailable; cancellation |
| Basic HTTP | approved browser adapter auth → protected response | credential leakage to another origin |
| NTLM | separately verified adapter capability | unsupported adapter must not report success |
| Session reuse | synthetic fixture session → correct identity | expired session and different user's session |
| Bearer token | exact recipient-bound header → identity | redirect must not receive header |

`server.cjs` implements the Gate B subset: ordinary form, reused/anonymous/wrong
session, delayed DOM identity, hidden/ambiguous/negative DOM, JSON/HTML response,
redirect, compressed oversized body and stalled headers/body. These are original
loopback-only fixtures. The remaining category rows are browser NOT RUN, not
supported/unsupported verdicts. For each
implemented row record local URL, exact scenario, adapter/artifact, reset method,
first and second fresh/reused runs, submissions, verification result and secret
leak checks. Public-site account/terms approval is independent. Do not copy any
third-party source/assets without licence review. No external OTP services.

Run the explicit browser suite from the Agent repository:

```sh
PTK_PLAYWRIGHT_MODULE=/absolute/path/to/installed/playwright \
PTK_BROWSER_PATH=/absolute/path/to/browser \
node npm/scripts/test-auth-verification-browser.cjs
```

It creates a temporary browser context, blocks every non-fixture origin, uses no
PTK scanner and closes its browser/server in `finally`. It never installs a browser
or dependency. `PTK_AGENT_SOURCE_ROOT` can select an installed candidate's `agents`
directory for the same acceptance tests. Source and installed acceptance are
separate results; this is not Full/Auto all-engine smoke or public-site coverage.

`npm/scripts/test-auth-scan-lifecycle.cjs` is a separate installed-package
scan-lifecycle harness. It requires an explicit `PTK_INSTALLED_PACKAGE_ROOT`,
the reviewed OS loopback-only containment wrapper, and Chromium sandbox enabled.
It uses this same local fixture, requests all four engines and checks verified/
rejected authentication with stop and resolved report collection. It has no
authenticated-only vulnerability oracle: even a passing lifecycle run would
not establish finding coverage. DAST can submit additional attack requests;
server POST totals in this harness are not a count of Agent login attempts.
September 14 execution is BLOCKED before login: persistent Edge under the
macOS process containment fails sandbox initialization. Do not disable the
browser sandbox or remove containment to turn this into a passing test.

## Gate A source evidence

Source doubles reproduce:

- ordinary login with successful probe (positive);
- submission without auth signals fails (negative);
- rejected probe does not veto inferred auth success;
- already-authenticated text is trusted even when probe rejects;
- unsupported probe origin/method is silently omitted (no request is made);
- username-only page is not discovered as an auth form.

The last four are limitations, not fixes. No engine or live scan was started.
