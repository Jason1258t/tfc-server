# Generated dependency-free module

`dev-refs.mjs` is the exact compiled `package/dist/dev-refs.js` from the canonical `@tfc/core` release `v0.1.2`.
Do not edit it here. Pack runs without npm dependencies; `../dev-refs.mjs` is a backwards-compatible entrypoint.
When upgrading core, download its immutable release tarball, verify the recorded SHA256, extract this module,
and update the pin in `test/verify-core-dev-refs.sh`. CI checks the bytes, not just exported names.
