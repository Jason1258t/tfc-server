# Canonical consume receipt read seam

`openDev({ authorityReceiptPrincipal })` explicitly enables
`GET tasks/:id/authority-consume-receipt?claimIdentity=<uuid>&invocation=<uuid>`.
The production HTTP bootstrap does not enable this option. Without it the route returns 404.
The caller must have `via=key`, `role=authority` and the exact dedicated principal, distinct from
the historical admission, controller and operator. This principal cannot use other Dev routes.
This internal role is not registered in the ordinary keys pool. A future dedicated private HTTP authenticator must independently establish this identity; request JSON is not authentication.

The response describes committed consume history with launch/control openness checked at the read snapshot. Current task revision, checklist and result acceptance are not inferred by this endpoint. It is **not**
a fresh dispatch authorization, root permit, exclusion proof, or a solution to a read-to-start race.
A future permit producer must independently compose root reservation, ordered cancellation/revocation,
host custody and receipt verification. No producer or deployment is provided by this read seam.

Schema 1 has exactly these fields: `schema`, `kind=consumed`, `startReceipt`, `invocation`,
`admissionDigest`, `stateVersion`, `consumedAt`, `historicalScope`, `controllerSpkiDerBase64`,
`controllerSpkiSha256`, `pairProofSha256`, `receiptSha256`.
`historicalScope` is the existing 18-element admission-pair-v1 scope, without reinterpretation.
Controller SPKI is the historical canonical DER base64 in scope element 15, never the current key.
Its fingerprint is SHA-256 of DER bytes. Both persisted phase signatures are verified using the
historical controller and observer public keys; changed scope, owner, digest, state version,
control identity, launch identity, closed/revoked/completing launch or absent consume is refused.

Canonical JSON recursively sorts object keys, preserves array order and uses JSON primitive
encoding without whitespace. `pairProofSha256` hashes the canonical JSON array in **start, consume**
order, each item exactly `{phase,statement,controllerSignature,observerSignature}` with persisted
statement strings and signatures encoded as base64. `receiptSha256` hashes canonical JSON of
the response excluding `receiptSha256` itself. Hashes identify bytes; they do not authenticate
an untrusted endpoint. The future producer must query the authenticated canonical endpoint itself.

The split-role test in `ordinary-launch.test.mjs` exercises this route through an isolated HTTP
adapter, including role rejection, repeat reads, restart/key configuration changes, committed
tampering and closed/revoked state. It uses disposable fixture identities, not production credentials.
