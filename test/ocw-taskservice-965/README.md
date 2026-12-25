# #965: independent TaskService conformance

This is a test-only draft PR proposal for the same-repository head branch `ci/ocw-965-synthetic` in `Jason1258t/tfc-server`, not a deploy workflow. Opening or updating the draft starts a disposable GitHub-hosted Ubuntu runner. Do not merge this draft merely to get CI evidence. Do not configure production or hosted Supabase secrets. Everything written is synthetic and the stack is destroyed with the runner. Docker 28 or later and loopback-default test bridge are required.

The approved dual-profile harness is from tfc-plans 4155286ad83bd3988eb692e7ee1c05b7344a5aa5 (#851); the newer standalone #986 suite is SQLite-only. Four runtime files at tfc-server c4f3d68b are byte-identical to #851 server 2c36f147. The included 002 migration is the accepted current variant with explicit least-privilege service-role grants. Both source identity checks fail closed if server main advances. For a new release, repin only after reviewing the exact blob changes and securing equivalent CI evidence. Do not merely remove the stale check.

The first run was real hosted Supabase #851, 23/23. This proposed second run is independent real local Supabase/PostgREST, not a second hosted run. The project runbook recognizes the genuine local CLI gateway for reproducing the adapter. If the owner interprets the card as explicitly requiring a second hosted run, the paired evidence still does not satisfy that requirement. Do not mark done until the job actually passes and the review confirms that scope.

Official references: https://supabase.com/docs/reference/cli/supabase-start · https://supabase.com/docs/reference/cli/supabase-status · https://docs.docker.com/engine/network/port-publishing/
