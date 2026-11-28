# Juice Shop macro release fixtures

This directory mirrors the authenticated OWASP Juice Shop fixtures from
`pentestkit/test/fixtures/macro/juice-shop`, which is the source of truth.

The journey is defined in `journey.json`. Every recording must represent that
same browser journey. `fixture-set.json` records the producer, format, expected
filename, and integrity hash once a recording has been accepted.

## Recordings

Accepted recordings live in `recordings/`:

- `ptk-flow.json` - native PTK Flow export from the PTK recorder.
- `ptk-xml.rec` - XML export from the same PTK recording.
- `zap-zest.zst` - Zest recording produced by the ZAP recorder.
- `chrome-recorder.json` - Chrome DevTools Recorder export.
- `katalon.xml` - supported Katalon/Selenese XML, with the unsupported initial
  `chrome://newtab/` navigation removed from the accepted fixture.
- `selenium.side` - copy of the Firefox Selenium IDE recording with a repaired
  second product-A click. Selenium IDE failed to save the new run, so this is
  not a newly saved native recording.

The earlier Katalon-derived `.side` file is retained as historical fixture data,
not a required release-matrix row.

The five updated producer recordings and one repaired SIDE fixture cover the
same login, profile, product A → A → B, basket removal and search sequence.
Search starts directly from the basket after removal. Historic Katalon and
Selenium files not listed in `fixture-set.json` are not release-matrix rows.

The six required recordings and their hashes must match the pentestkit fixture
inventory before replay qualification.

## Credentials and sanitisation

The fixture account is a deliberately public, local-only demo account. Literal
credentials remain in recordings because PTK import and automation must replay
the document exactly as supplied. These files must never contain production
credentials, session cookies, JWTs, browser-profile paths, or unrelated local
storage.

Before a recording is committed it must:

1. replay successfully in its producer when that producer supports replay;
2. import into PTK without required-step loss;
3. finish at the search result defined in `journey.json`;
4. pass the fixture integrity and sensitive-data checks (the only allowed
   literal credential is the public local demo account in `journey.json`); and
5. be copied, with matching hashes, into the standalone `ptk-agent` release
   test fixtures.
