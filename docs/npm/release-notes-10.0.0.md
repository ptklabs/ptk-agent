# PentestKit Agent 10.0.0 release notes

PentestKit Agent 10.0.0 packages the PTK Auto 10.0.0 browser extensions for supported automation workflows. The npm package includes the signed Chromium CRX and Firefox XPI alongside the automation ZIPs.

## Known limitation: partial SAST collection

In some automated browser journeys, native SAST collection may finish with partial coverage. Available findings can still be exported and reviewed, but a partial result does not establish complete analysis. Inspect the lifecycle and selected engine completion states when complete coverage is required.

The CLI can exit successfully when the browser journey and findings export succeed while native SAST coverage is partial. CI consumers that require complete coverage should inspect lifecycle results separately. See [troubleshooting](troubleshooting.md#findings-exported-but-an-engine-is-incomplete).
