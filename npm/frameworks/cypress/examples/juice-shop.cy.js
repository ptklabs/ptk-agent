import "pentestkit/cypress";

describe("Juice Shop with PTK", () => {
  let session = null;
  let project = null;
  let engines = null;

  before(() => {
    cy.visit("/");
    cy.ptkWaitReady(30000);
    project = Cypress.env("PTK_PROJECT") || "juice-shop-cypress-example";
    engines = Cypress.env("PTK_ENGINES") || ["DAST", "IAST", "SAST"];
    cy.ptkStartSession({ project, engines }).then((started) => {
      session = started;
    });
  });

  after(() => {
    if (!session) return;
    let stop;
    let findings;
    return cy.ptkEndSession({
      wait: true,
      immediateAnalysis: Cypress.env("PTK_IMMEDIATE_ANALYSIS")
    }).then((settled) => {
      stop = settled;
      return cy.ptkGetFindings(500);
    }).then((payload) => {
      findings = payload;
      return cy.ptkGetStats();
    }).then((stats) => {
      const selectedEngines = Array.isArray(engines)
        ? engines
        : String(engines).split(",").map((engine) => engine.trim()).filter(Boolean);
      return cy.task("ptkWriteExampleResults", {
        result: {
          ok: true,
          lifecycleStatus: "stopped",
          scanStarted: true,
          sessionStarted: true,
          sessionStopped: true,
          session,
          stop,
          afterStop: { findings, stats }
        },
        project,
        engines: selectedEngines
      });
    }).then((files) => {
      cy.log(`PTK results: ${files.join(", ")}`);
    });
  });

  it("searches the shop", () => {
    cy.visit("/");
    ["button[aria-label='Close Welcome Banner']", "a.cc-dismiss"].forEach((selector) => {
      cy.get("body").then(($body) => {
        const found = $body.find(selector).filter(":visible");
        if (found.length) cy.wrap(found.first()).click();
      });
    });
    cy.get("button[aria-label='Search'], .mat-search_icon-search").first().click();
    cy.get("input#searchQuery, input[type='search'], input[aria-label='Search'], #searchQuery input", { timeout: 10000 })
      .first()
      .type("test{enter}", { force: true });
  });
});
