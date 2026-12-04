# effect-build-npm

`Npm` runs native `npm pack`, `npm view`, and `npm publish` commands as a typed Effect service. Import it from
`effect-build-npm`; its schemas, input types and options are available at `effect-build-npm/Npm`.

`Npm.layer` resolves `npm` once and captures its platform services. Methods accept optional `Tool.CallHooks` for
timeouts and redacted live line taps, validate coordinates and registry URLs without credentials, and distinguish
unpublished `E404` responses from registry errors.
