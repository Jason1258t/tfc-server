# GH-only actual TaskService composition

Fork `test/task-authority-composition-cli.mjs` with an IPC channel, no arguments or execArgv, from
the exact pinned server checkout. The required environment is PATH, GITHUB_ACTIONS=true,
RUNNER_ENVIRONMENT=github-hosted, OCW_AUTHORITY_COMPOSITION=disposable-v1 and
OCW_AUTHORITY_FIXTURE_CONTROLLER_KEY_FILE=<absolute ephemeral private key path>.
Linux, root and systemd PID1 are mandatory. This entry point is not a local/native acceptance command.
It refuses ordinary environments before starting services. The wrapper forwards only these explicit
environment variables to the isolated split-profile child; production configuration is not inherited.

The Worker GH harness creates the temporary Ed25519 PKCS8 file: root-owned0600, regular single-link,
at most4096 bytes, no symlink. The fixture derives its controller public key before admission/consume.
The key is shared only for disposable protocol composition and broker signing. This is **not** evidence
of independent production controller custody. The Pack server never receives the private key;
the split-profile test harness signs its fixture admission statements.

The helper reuses the split profile to create canonical paired consumed history, then starts actual
Pack and OCW server processes with private fixture credentials and fresh loopback ports. It does not
read an authority response, copy a normalized receipt or create a synthetic responder. The existing
split-profile exclusion/attestation sources remain fixture-only. A root broker reserve composed later
does not retroactively make those test sources production authority.

IPC ready message:

```js
{
  protocol: 'task-authority-composition/v1', type: 'ready',
  origin: 'http://127.0.0.1:<OCW-port>',
  ref: 'tfc:pack/pack:<id>', taskId: 1,
  request: { /* exact frozen request, with nonempty fixture audit note */ },
  controllerSpkiDerBase64: '<expected public DER>', stateVersion: 5,
  clientFile: '<private root0600 file>',
  fixtureOnly: true, authorityReadPerformed: false
}
```

The client file is exactly `{schema:1,token:'ocwu_...'}`. The parent reads it privately and supplies it to
its root-only fixture producer configuration; it must never log/archive the credential or file contents.
The other fields are public expected scope, prepared independently of any authority read. The parent
pins this scope in enrollment, puts a GH-only byte-preserving TLS relay before the actual loopback OCW
origin, and exercises the real Worker producer. The relay must not manufacture/normalize authority JSON.
No kernel dispatch, model call or real task is performed by this helper.

Commands are IPC objects with exactly `{protocol,id,command}`. Protocol is the value above, id is
1–64 ASCII alphanumeric/hyphen characters, command is `revoke` or `shutdown`. Commands are serial.
Revoke calls the actual canonical Pack reconciliation control, responding
`{protocol,type:'revoked',id,state:'stop-pending'}`. It never writes a substitute receipt response.
Shutdown first responds `{protocol,type:'stopping',id}`. The parent must then await
`{protocol,type:'closed',clean:true}` and child exit0: only this establishes service and temporary DB cleanup.
There is no stdout/JSON-lines command protocol. The wrapper bounds and drains child stdout/stderr.

Readiness has a60-second deadline; composition has a10-minute lifetime, and wrapper termination has
a bounded graceful shutdown followed by forced termination. Parent disconnect or unknown commands
fail the fixture; they never authorize a production action. Successful shutdown waits for both actual
service processes before the split-profile database is removed. Failures are not accepted as clean closure.

This verifies actual protocol composition only when the separate Worker GH harness consumes the live
endpoint over verified TLS. Source checks on this helper do not establish that acceptance. Production
authority signer/exclusion integration, ordered dispatch/revocation, stop/release producers and installed
version rollback remain separate gates.

## Optional canonical closure lifecycle

`OCW_AUTHORITY_FIXTURE_CLOSURE_KIND=stopped|terminal` explicitly selects the GH-only closure fixture.
When absent, consume-only IPC and behavior remain unchanged. The wrapper forwards only this optional
extra variable; no runtime/production flag or caller-supplied task scope is introduced.
The fixture allocates completionId before canonical consume and before any authority read. Ready then
additionally contains `{closureKind,completionId}`. The Worker harness must pin both before preparing
root enrollment or accepting any closure response.

The selected mode accepts only its matching `close-stopped` or `close-terminal` command with the existing
exact `{protocol,id,command}` shape. It invokes the extracted, unchanged paired fixture writer sequence:
reports/check acceptance and independent fixture evidence, then actual stop-evidence commit or terminal
reconciliation commit. Positive closed/evidence rows are never fabricated by SQL. The helper does not
construct a normalized closure response. Local reader/HTTP assertions are suppressed only for this
strict GH composition path, so the parent producer remains the first authority-read consumer.

After commit the helper reads canonical control and the pinned completion identity, responding
`{protocol,type:'closed-canonical',id,kind,completionId,state:'stopped'|'committed'}`. A repeat command
never reruns the writer; it rechecks the durable canonical state/completion before repeating this public
ACK. Writer failure or unknown/mismatched completion closes the fixture as failed instead of reporting
memory-only success. The ACK is not a root release authorization: the producer must independently fetch
the authenticated canonical closure endpoint over its pinned TLS origin.

The parent performs its owned root reserve/cancellation or physical fixture dispatch followed by natural
drain and signed inspect before asking for canonical closure. `close-stopped` performs the fixture's
own canonical arm/revoke/stop-evidence sequence; issuing the separate legacy revoke beforehand may
make that prepared sequence refuse rather than retargeting it. Services remain alive until explicit
shutdown and clean exit. The consumed history still precedes the parent's local root reserve; shared
fixture keys, effect attestations and exclusion callbacks are not independent production role/custody
proofs. This extension does not remove that acceptance limitation or enable a real task/model call.
