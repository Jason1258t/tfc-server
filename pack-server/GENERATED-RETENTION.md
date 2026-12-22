# Generated output retention

`lib/generated-retention.mjs` provides a pure dry-run policy planner. Its evidence is supplied by the caller;
it is not a storage scanner or a deletion authorization. No scheduled GC is installed. `applyAllowed` is always false.
The target is current plus the newest completed distinct IDs up to three; activation rollback, pinned IDs,
and active/queued inputs are additional protections. Incomplete reference evidence holds every build.
The SHA256 covers the serialized plan excluding its own digest. Candidate allocated bytes are a forecast;
bytes reclaimed remain zero until physical purge is measured.

## Required integration before apply

Collect full job admission state, including accepting requests awaiting save, leases and queued inputs;
never infer quiescence from a bounded job list or two idle observations. Share a barrier across admission,
build, activation, generated readers and GC. Revalidate exact terminal receipts, namespace ownership,
manifest hashes, root-relative paths, device identity and absence of symlinks under that barrier.
A terminal job alone does not establish immutable output ownership: rebuilding can replace the same ID.

Persist and fsync a root-private same-filesystem quarantine receipt before rename, then record completion.
Recovery reconciles source/quarantine identity and fails closed on ambiguous or missing entries. Restore
must refuse overwrite. Quarantine does not reclaim bytes. Separate purge requires owner authorization,
current and actual activation rollback API byte checks and health checks; report allocated bytes before
and after purge, errors and holds. Sources, blobs, channel history, database, reports and backups are outside
this namespace. No live migration or deletion without an agreed root maintenance window.

## Separate generated CAS proposal

Use a separate immutable generated object namespace, never the source blob store. Stream SHA256 and size
while writing a temporary object; verify before atomic publication. Publish a per-build path/digest/size
manifest atomically only after all objects exist. Route the existing authorized historical GET through that
manifest; preserve exact bytes, content type, range and error behavior. Partial builds must not modify an
older manifest. Do not hardlink mutable generated paths. Account for readers, queued jobs, manifest roots
and a grace period before object GC. Recovery must preserve the previous manifest pointer.

Migration needs a measured temporary disk budget, full streamed verification, a shadow read comparison,
an atomic opt-in pointer switch and a retained directory fallback. Space estimates from historical cleanup
are motivation rather than proof of a current reclaim budget. CAS implementation and live migration remain
separate from this planner and require dedicated acceptance.
