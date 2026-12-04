# effect-build-git

`Git` runs native `git` commands as a typed Effect service. Import it from `effect-build-git`; its schemas, input types
and options are available at `effect-build-git/Git`.

`Git.layer` resolves `git` once and captures its platform services. Methods accept optional `Tool.CallHooks` for
timeouts and redacted live line taps, and keep `Redacted` URLs and environment variables out of diagnostics.
