# Authenticated Scans

Authenticated scans let PTK observe login, authorization boundaries, account pages, and authenticated API traffic. Use dedicated test accounts and targets you are authorized to scan.

## Environment Variables

Prefer environment variables over command-line literals:

```bash
export PTK_SCAN_USERNAME='user@example.test'
export PTK_SCAN_PASSWORD='change-me'
```

Then run:

```bash
npx ptk-scan https://target.example \
  --engine DAST,IAST \
  --username-env PTK_SCAN_USERNAME \
  --password-env PTK_SCAN_PASSWORD \
  --include-secrets \
  --max-routes 100 \
  --output-dir .ptk/artifacts/authenticated
```

`--include-secrets` is required when browser execution needs the real values. The SDK still redacts credentials in artifacts and provider-visible prompts by default.

This command is credential-aware crawl, but it is not an automatic login command. Without a login scenario or authentication macro, PTK performs a safe crawl and leaves `crawler.forms.allowAuth=false`; login forms may be discovered, but they are not submitted. Use one of the explicit login workflows below when the scan must authenticate.

## Scenario Login

Supply the username and password using the environment variables above or a profile file. PTK uses those supplied credentials; it does not discover credentials from the login page.

Use a scenario to make login explicit:

```markdown
Log in with the provided credentials.
Search for "apple".
Add one visible product to the basket.
Open the basket.
Do not checkout or pay.
```

Run it:

```bash
npx ptk-scan https://target.example \
  --scenario authenticated-flow.md \
  --username-env PTK_SCAN_USERNAME \
  --password-env PTK_SCAN_PASSWORD \
  --include-secrets \
  --require-ptk-bridge \
  --require-ptk-findings-export \
  --wait-for-ptk-complete \
  --ptk-drain-timeout-ms 120000 \
  --output-dir .ptk/artifacts/auth-scenario
```

## Profile Files

For repeatable workflows, use a profile/crawl-data file:

```json
{
  "version": "ptk-crawl-data-v1",
  "activePersonaId": "buyer",
  "personas": [
    {
      "id": "buyer",
      "searchTerms": ["apple", "juice"],
      "workflowHints": ["open basket", "submit feedback"]
    }
  ]
}
```

Run:

```bash
npx ptk-scan https://target.example \
  --profile-file ptk-crawl-data.json \
  --persona buyer \
  --username-env PTK_SCAN_USERNAME \
  --password-env PTK_SCAN_PASSWORD \
  --include-secrets \
  --scenario authenticated-flow.md
```

## CLI and GitHub Action Setup by Authentication Type

The structured examples below use `ptk-scenario-v4` to describe login stages,
credential bindings and authentication verification. Use the same scenario file
from the CLI or GitHub Actions.

All selectors, routes and account markers below are examples for **your own
authorized target**. Replace them with your application's values. Do not run
these scan commands against Authentication Test: our tests there exercise
login only, without vulnerability scanning.

### Common CLI command

Save the scenario as `test/ptk-login.json`. Supply credentials through the
environment (prefer your secret manager over typing real secrets into shell
history), then run:

```bash
ptk-scan https://target.example \
  --scenario test/ptk-login.json \
  --username-env PTK_SCAN_USERNAME \
  --password-env PTK_SCAN_PASSWORD \
  --include-secrets \
  --engine DAST,IAST \
  --output-dir .ptk/artifacts/authenticated
```

For types requiring extra profile values, add
`--profile-file test/ptk-auth-profile.json --persona buyer` to this command.
Keep supplying username/password with the environment flags.

### Common GitHub Action configuration

Commit the scenario, but not credentials. Create repository/environment secrets
`PTK_SCAN_USERNAME` and `PTK_SCAN_PASSWORD`. Set `PTK_NPM_VERSION` to an exact
package version used by your workflow for reproducible runs.
Set `PTK_TARGET_URL` to your authorized test target, accessible from the runner.
If it is a local application, start it and wait for readiness in an earlier step.

```yaml
name: Authenticated PTK scan
on: workflow_dispatch
permissions:
  contents: read
jobs:
  scan:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@d23441a48e516b6c34aea4fa41551a30e30af803 # v6
      - name: Scan with an authentication scenario
        uses: ptklabs/ptk-action@v1
        env:
          PTK_SCAN_USERNAME: ${{ secrets.PTK_SCAN_USERNAME }}
          PTK_SCAN_PASSWORD: ${{ secrets.PTK_SCAN_PASSWORD }}
        with:
          target: ${{ vars.PTK_TARGET_URL }}
          pentestkit-version: ${{ vars.PTK_NPM_VERSION }}
          engines: DAST,IAST
          sarif: 'false'
          extra-args: |
            --scenario
            test/ptk-login.json
            --username-env
            PTK_SCAN_USERNAME
            --password-env
            PTK_SCAN_PASSWORD
            --include-secrets
```

Each argument occupies its own line. The scenario path is relative to the
Action's working directory and must remain inside the workspace. This example
disables SARIF; see the Action guide when enabling SARIF upload and its permissions.

**Authentication profiles in Actions:** pass
`--profile-file` through `extra-args`. Create the workspace-contained profile from
GitHub secrets, pass its path, and remove it with an `if: always()` cleanup step.
See the [profile workflow example](https://github.com/ptklabs/ptk-action#authentication-profiles).
An arbitrary environment variable does not
automatically create a profile value. Never put secrets directly in `extra-args`
or scenario JSON, or upload the profile as an artifact.

### Configuration overview

“Same scenario” below means use the common Action workflow with that JSON file.

| Type | CLI configuration | GitHub Action configuration |
| --- | --- | --- |
| [Authentication macro](#authentication-macro) | Login recording plus required verification file; then scenario/crawl. | Auth-macro file inputs and `PTK_MACRO_SECRET_<NAME>` environment secrets. |
| [Simple form](#simple-delayed-csrf-and-dynamic-name-forms) | Base scenario below; supplied username/password. | Same scenario and the two credential secrets. |
| [Delayed login](#simple-delayed-csrf-and-dynamic-name-forms) | Base scenario; set an adequate auth `timeoutMs`. | Same scenario; timeout is in JSON, not a secret. |
| [CSRF-protected form](#simple-delayed-csrf-and-dynamic-name-forms) | Base scenario; leave the live hidden token untouched. | Same scenario. |
| [Dynamic field names](#simple-delayed-csrf-and-dynamic-name-forms) | Base scenario with stable selectors. | Same scenario. |
| [Multi-page login](#multi-page-login) | Separate username and password stages. | Same staged scenario and credential secrets. |
| [Same-origin iframe](#iframe-and-new-window-login) | Frame surface and `verificationSurface: "current"`. | Same scenario and credential secrets. |
| [Same-origin popup](#iframe-and-new-window-login) | Popup opener, popup form and current-surface verification. | Same scenario and credential secrets. |
| [Page-displayed text code](#page-displayed-text-code) | Add a `dom` binding to read the fresh code. | Same scenario; no stored code secret. |
| [Complex form](#complex-forms-and-custom-profile-values) | Extra bindings plus custom profile values for selections/checkboxes. | Same scenario plus workspace `--profile-file` and `--persona`. |
| [Security question](#security-questions) | Question-to-profile-key map plus supplied answers in a protected profile. | Same scenario plus a profile generated from GitHub secrets. |
| [TOTP](#totp) | TOTP binding plus a protected profile seed; subject to seed constraints below. | Same scenario plus a profile generated from GitHub secrets; the same seed constraints apply. |
| [Image CAPTCHA/OCR](#ocr-http-authentication-and-other-integrations) | SDK challenge callback only; no normal CLI adapter setting yet. | Not exposed. |
| [HTTP Basic](#ocr-http-authentication-and-other-integrations) | Low-level browser-context configuration only; not normal form-login flags. | Not exposed. |
| [NTLM](#ocr-http-authentication-and-other-integrations) | No verified configuration to recommend yet. | No verified configuration to recommend yet. |
| [Bearer token / supplied session](#ocr-http-authentication-and-other-integrations) | Not qualified by this authentication matrix. | Not qualified by this authentication matrix. |

### Authentication Macro

An authentication macro performs login **while the selected scan engines are
running**, then hands the same browser session to the scenario, crawler and
optional Agent expansion. Login traffic is not excluded from scanning.

Unlike exclusive `--macro-file`, use `--auth-macro-file` for login followed by
exploration. Do not combine the two options. Every enabled recorded step runs:
supply a login-only recording, not an entire shopping journey.

The ordering is **start scans → replay login → verify authentication →
scenario/crawl → optional Agent expansion → stop/drain/export**. A failed scan
start prevents login replay. Login remains eligible for the selected engines;
this does not guarantee a finding or an attack against every recorded step.

Supported importer formats are PTK Flow JSON, PTK XML, ZAP Zest, Selenium IDE
SIDE and Chrome Recorder JSON. Use automatic detection or specify
`--auth-macro-format` (`ptk-flow`, `json`, `xml`, `zest`, `side`, or
`chrome-recorder`). Format support does not make a stale token or an OTP in a
recording reusable.

For example, save this as `login.json`, adapting the URL and selectors to your
own application's login form:

```json
{
  "schema": "ptk-flow/v1",
  "startUrl": "https://target.example/login",
  "variables": [
    { "name": "USERNAME", "secret": true },
    { "name": "PASSWORD", "secret": true }
  ],
  "steps": [
    { "id": "login-page", "type": "navigate", "url": "https://target.example/login" },
    { "id": "username", "type": "fill", "locators": [{ "type": "css", "value": "input[type=email]" }], "data": { "kind": "secret", "name": "USERNAME" } },
    { "id": "password", "type": "fill", "locators": [{ "type": "css", "value": "input[type=password]" }], "data": { "kind": "secret", "name": "PASSWORD" } },
    { "id": "submit", "type": "click", "locators": [{ "type": "css", "value": "#login button[type=submit]" }] }
  ]
}
```

An exported recording is also suitable after removing post-login business
actions and replacing recorded credentials with secret references. Explicit
navigation must remain on the configured target origin and within scan scope.

Save `auth-verification.json`, adapted to your authenticated account marker:

```json
{
  "kind": "dom",
  "selector": "[data-testid=account-email]",
  "identity": "username",
  "timeoutMs": 5000
}
```

For macro secret references named `USERNAME` and `PASSWORD`, supply
`PTK_MACRO_SECRET_USERNAME` and `PTK_MACRO_SECRET_PASSWORD` through your secret
manager. Macro references are not implicitly populated by persona credentials.
Reuse the username variable explicitly for identity verification:

Save the follow-on scenario as `after-login.md`. It must not repeat login:

```markdown
Visit /account.
```

```bash
ptk-scan https://target.example \
  --auth-macro-file login.json \
  --auth-verification-file auth-verification.json \
  --username-env PTK_MACRO_SECRET_USERNAME \
  --include-secrets \
  --scenario after-login.md \
  --engine DAST,IAST,SAST,SCA
```

Omit `--scenario` for normal crawling. Existing Agent options enable expansion
after the baseline. Failure blocks follow-on exploration and finalizes collected
scan evidence. No automatic replay retries; replay success alone is insufficient.

For the GitHub Action, use these step settings:

```yaml
env:
  PTK_MACRO_SECRET_USERNAME: ${{ secrets.PTK_SCAN_USERNAME }}
  PTK_MACRO_SECRET_PASSWORD: ${{ secrets.PTK_SCAN_PASSWORD }}
with:
  target: ${{ vars.PTK_TARGET_URL }}
  pentestkit-version: ${{ vars.PTK_NPM_VERSION }}
  engines: DAST,IAST,SAST,SCA
  sarif: 'false'
  extra-args: |
    --auth-macro-file
    test/login.json
    --auth-verification-file
    test/auth-verification.json
    --username-env
    PTK_MACRO_SECRET_USERNAME
    --include-secrets
    --scenario
    test/after-login.md
```

Commit only secret references and verification configuration, not credentials.
The existing macro importer and required DOM/HTTP verifier are reused. This
feature does not change Full-extension or ZAP configuration.

The Action example is a **step fragment**: use it under the scan step in the
complete workflow above, keeping its `uses` line. Place the three files in
`test/` for that example. CLI paths are relative to the working directory;
when using `--config`, auth macro and verification paths resolve relative to
that config file. Action file inputs remain workspace-contained.

### Simple, delayed, CSRF and dynamic-name forms

This is a complete base `test/ptk-login.json`:

```json
{
  "version": "ptk-scenario-v4",
  "steps": [{
    "id": "login",
    "type": "auth",
    "target": { "route": "/login" },
    "timeoutMs": 30000,
    "stages": [{
      "id": "credentials",
      "surface": { "kind": "main" },
      "form": "#login",
      "bindings": [
        { "selector": "input[type=email]", "source": { "kind": "profile", "key": "username" } },
        { "selector": "input[type=password]", "source": { "kind": "profile", "key": "password" } }
      ],
      "postcondition": { "selector": "[data-testid=account-email]" }
    }],
    "verificationSurface": "main",
    "verification": { "kind": "dom", "selector": "[data-testid=account-email]", "identity": "username", "timeoutMs": 5000 },
    "success": { "authState": "authenticated" }
  }]
}
```

The authenticated marker's trimmed visible text must equal the supplied username. Choose
a marker genuinely identifying the logged-in account, not a login form, generic
page heading or successful HTTP response. Stage postconditions indicate progress;
the final verification is what establishes login success.

- **Delayed response:** adjust `timeoutMs` to your application's expected response
  time (at most 60,000 ms). It is a deadline, not an unconditional sleep.
- **CSRF:** submit the live form. Do not record or overwrite its hidden CSRF token.
- **Dynamic names:** select stable IDs, types or application test attributes instead
  of a generated `name`. Selectors must identify the intended element unambiguously.

### Multi-page login

Replace the base scenario's `stages` array with the following. Keep final
verification configured for the authenticated page:

```json
[
  {
    "id": "username",
    "surface": { "kind": "main" },
    "form": "#username-form",
    "bindings": [{ "selector": "input[type=email]", "source": { "kind": "profile", "key": "username" } }],
    "postcondition": { "selector": "#password-form" }
  },
  {
    "id": "password",
    "surface": { "kind": "main" },
    "form": "#password-form",
    "bindings": [{ "selector": "input[type=password]", "source": { "kind": "profile", "key": "password" } }],
    "postcondition": { "selector": "[data-testid=account-email]" }
  }
]
```

### Iframe and new-window login

For an iframe, replace the base stage's `surface` with:

```json
{ "kind": "frame", "selector": "iframe#login-frame" }
```

For a popup, replace it with:

```json
{ "kind": "popup", "opener": "#open-login" }
```

later stages in the same popup use `{ "kind": "popup" }` without another opener.

Set `verificationSurface` to `"current"` when the authenticated marker is inside
that frame or popup. Form, binding and postcondition selectors refer to that
surface. These flows support **same-origin** frames/popups; they are not a claim
of general cross-origin SSO support. The popup is closed after authentication,
and the original page is preserved. Verify that your application shares the
resulting session with the page you intend to scan.

### Page-displayed text code

Add this binding to the stage that submits the code:

```json
{
  "selector": "#verification-code",
  "source": { "kind": "dom", "selector": "#displayed-code", "read": "text" }
}
```

The code is read from the selected surface during login. Use `read: "value"`
for a source input value. This is not OCR, SMS inbox access or email retrieval.
Username and password still come from the supplied credentials, not the page.

### Complex forms and custom profile values

Use a protected `test/ptk-auth-profile.json` with the required values:

```json
{
  "version": "ptk-crawl-data-v1",
  "activePersonaId": "buyer",
  "personas": [{
    "id": "buyer",
    "values": { "accountType": "customer", "acceptTerms": true }
  }]
}
```

Add bindings for the select and checkbox to the credential stage:

```json
[
  { "selector": "#account-type", "source": { "kind": "profile", "key": "accountType" } },
  { "selector": "#accept-terms", "source": { "kind": "profile", "key": "acceptTerms" } }
]
```

Use the actual option value for the select and a boolean for the checkbox.
Run the CLI command with `--profile-file` and `--persona buyer`, or pass those
arguments through the Action's `extra-args` as described above.

### Security questions

Add each supplied answer as a scalar value in the protected persona's `values`
object, then bind the answer field:

For example, `test/ptk-auth-profile.json` has the following structure. Replace
the placeholder locally and keep the completed file in protected, untracked storage:

```json
{
  "version": "ptk-crawl-data-v1",
  "activePersonaId": "buyer",
  "personas": [{ "id": "buyer", "values": { "firstSchool": "REPLACE_WITH_TEST_ACCOUNT_ANSWER" } }]
}
```

Add this binding to the stage containing the question:

```json
{
  "selector": "#answer",
  "source": {
    "kind": "question",
    "selector": "#question",
    "answers": { "What was your first school?": "firstSchool" }
  }
}
```

Here `firstSchool` references the profile value containing the answer; it is
not the answer itself. Unknown questions fail rather than being guessed. Keep
answer-bearing profiles out of Git and restrict their permissions. Use the
CLI profile-file command or the Action's profile workflow above.

### TOTP

Store the account's Base32 seed as a protected profile value named `totpSeed`.
The placeholder below is intentionally not a usable seed; replace it locally
with the test account's seed and never commit the completed file:

```json
{
  "version": "ptk-crawl-data-v1",
  "activePersonaId": "buyer",
  "personas": [{ "id": "buyer", "values": { "totpSeed": "REPLACE_WITH_ACCOUNT_BASE32_SEED" } }]
}
```

Add this binding to the OTP stage:

```json
{
  "selector": "#otp",
  "source": { "kind": "totp", "key": "totpSeed", "algorithm": "SHA1", "digits": 6, "period": 30 }
}
```

Use your account's actual algorithm, digits and period, and keep the machine's
clock synchronized. The implementation accepts decoded seeds of 16–128 bytes;
Authentication Test's 10-byte seed is not supported. Supply the seed through
the CLI profile file or the Action's profile workflow. Never commit the seed
or replace it with a permanently recorded OTP.

For complex forms, security questions or TOTP, the complete CLI invocation is:

```bash
ptk-scan https://target.example \
  --scenario test/ptk-login.json \
  --profile-file test/ptk-auth-profile.json \
  --persona buyer \
  --username-env PTK_SCAN_USERNAME \
  --password-env PTK_SCAN_PASSWORD \
  --include-secrets \
  --engine DAST,IAST
```

If the question/code appears after the password submission, use the multi-page
pattern: the password stage's postcondition waits for the challenge form; a new
stage binds the answer/code and waits for the authenticated marker. Do not put
selectors for a later page into the first stage.

### Required HTTP verification

DOM verification is not the only option. For a same-origin protected endpoint
returning `{ "user": { "email": "user@example.test" } }`, use:

```json
{
  "kind": "http-json",
  "url": "/api/me",
  "status": 200,
  "pointer": "/user/email",
  "identity": "username",
  "timeoutMs": 5000
}
```

For a protected text response, use a marker exclusive to authenticated users:

```json
{
  "kind": "http-text",
  "url": "/account/status",
  "status": 200,
  "equals": "Authenticated account",
  "loggedOutText": "Login required",
  "timeoutMs": 5000
}
```

Use either object as the auth step's `verification`, or as the contents of the
macro's verification file. CLI and Action invocation are unchanged. HTTP JSON
checks the selected value exactly; HTTP text checks for the marker's presence.
Prefer identity verification when testing a particular account. These checks
use a same-origin browser request with its credentials; they do not retrieve a
token from storage and inject a custom Authorization header. HTTP verification
is **not HTTP Basic/NTLM login**, and HTTP 200 alone is never enough.

### OCR, HTTP authentication and other integrations

**OCR:** the tested local adapter requires an SDK challenge callback. There is
no CLI flag or Action input that activates it. Ordinary username/password flags
do not solve CAPTCHA. The single successful public OCR run is not a reliability
guarantee; do not design unattended CI around it yet.

**HTTP Basic:** the tested low-level browser-context API accepts origin-scoped
HTTP credentials before navigation. It is not wired to the normal CLI/profile
login configuration or the Action. Do not use URL-embedded passwords or form
bindings as a substitute. **NTLM** has not been verified and cannot be inferred
from the Basic result.

Bearer-token injection and pre-authenticated session loading are separate from
these form scenarios. This matrix does not yet provide a qualified CLI or
Action recipe for them.

## Authentication Test Compatibility

We use [Authentication Test](https://authenticationtest.com/) to exercise different
login flows. The results below were recorded on **15 September 2026**, using
PTK Agent with Microsoft Edge. The matrix distinguishes scenario login from
SDK-only integrations and records limitations for each tested case.

**Of 12 public-site cases exercised, 11 have completed authentication:** ten
passed the form-authentication tests, and image CAPTCHA completed one successful
OCR-assisted login after earlier unsuccessful attempts. TOTP did not pass.
HTTP Basic also passed a separate browser-context integration test described
below. Bearer-token and supplied-session examples remain untested.
This is a count of cases, not a success rate across repeated login attempts.

| Authentication example | Public-site result | Configuration or limitation |
| --- | --- | --- |
| [Simple form](https://authenticationtest.com/simpleFormAuth/) | Passed | Username and password supplied through the profile. |
| [Complex form](https://authenticationtest.com/complexAuth/) | Passed | Configure the required selection and checkbox as well as credentials. |
| [Delayed login](https://authenticationtest.com/delayChallenge/) | Passed | Wait for the login response within the authentication timeout. |
| [Multi-page login](https://authenticationtest.com/multiStepAuth/) | Passed | Configure separate username and password stages. |
| [CSRF token](https://authenticationtest.com/xsrfChallenge/) | Passed | Preserve the live token already present in the form. |
| [Dynamic field names](https://authenticationtest.com/dynamicChallenge/) | Passed | Use stable selectors rather than generated field names. |
| [Security questions](https://authenticationtest.com/questionChallenge/) | Passed | Supply answers and map each expected question to its answer. |
| [Interactive code](https://authenticationtest.com/bootstrapAuth/) | Passed | Read the displayed text code. This does not demonstrate SMS or email retrieval. |
| [Image CAPTCHA](https://authenticationtest.com/ocrChallenge/) | One successful login; reliability not established | Optional local OCR through the SDK; not automatic CLI CAPTCHA support. Earlier attempts stopped before submission. |
| [TOTP](https://authenticationtest.com/totpChallenge/) | Not passed | The site's 10-byte decoded seed is below the implementation's 16-byte minimum. This is a compatibility limitation, not evidence that all TOTP is unsupported. |
| [New window](https://authenticationtest.com/newWindowChallenge/) | Passed | Configure the opener and popup form; verify the popup's authenticated content. PTK closes the login popup and preserves the original page. |
| [Iframe](https://authenticationtest.com/iframeChallenge/) | Passed | Configure the same-origin iframe and verify authenticated content inside it. |
| [HTTP Basic](https://authenticationtest.com/HTTPAuth/) | Passed through the low-level Agent browser-context API | Origin-scoped browser HTTP credentials produced HTTP 200 and the exact success marker. Not yet connected to the normal CLI/profile login settings. |
| NTLM | Not tested | This endpoint advertised Basic only; its result does not demonstrate NTLM support. |
| Bearer token | Not tested in this matrix | Not covered by the form-login results. |
| Supplied session (site's “Session Hijacking” example) | Not tested in this matrix | Not covered by the form-login results. |

The popup and iframe examples display different success messages from the main
login examples. Configure verification for the actual authenticated content in
the selected window or frame, rather than assuming every login redirects to the
same page or shows the same heading.

HTTP authentication is different from form login: credentials must be configured
on the browser context before opening the protected page. Supplying form-login
username/password settings alone does not enable HTTP Basic. The Basic result
above validates that integration path, not an end-to-end authenticated scan or
NTLM negotiation.

"Passed" means the configured journey reached the authenticated page and passed
the login verification check—not merely that the form was submitted. These were
authentication-only tests, not vulnerability scans or a guarantee of support for
every application using the same authentication pattern.

For your own application, supply credentials through environment variables or a
profile, configure its login journey, and verify the resulting authenticated
state. PTK should not obtain your credentials from page content. CAPTCHA and MFA
can require additional integration; do not assume the plaintext-code result
demonstrates support for arbitrary CAPTCHA, SMS, email or push-based challenges.

## Auth Preflight And Failures

When scenarios require login, failed authentication is treated differently from crawler failure. Common classifications include:

- credentials missing or placeholder
- target rejected credentials
- rate limited
- account locked
- captcha blocked
- CSRF missing
- network error

If login fails, confirm the account works in the browser and check that the selected environment variables or profile contain the correct credentials. Resolve any additional authentication requirements before relying on authenticated scan results.

## Protect Credentials And Evidence

- Supply credentials through environment variables or a CI secret manager.
- Use a dedicated test account with the minimum permissions needed for the scenario.
- Restrict access to browser profiles, cookies, traces, screenshots, videos, and replayable exports.
- Apply an appropriate retention policy to local and CI scan outputs.
- Agents and providers receive sanitised observations and redacted evidence by default.
- Replayable secret-bearing exports require an explicit privileged SDK path and should be encrypted and tightly access-controlled.
