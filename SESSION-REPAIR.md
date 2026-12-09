# Controlled pairwise session repair

Based on `969b825c63e0bd5924f7902e0c9191d6fcb1eb51`. Inspired by Renato's
`29cce96` and `2afbf7e` in `renatoiub/Hineken`; this is a selective adaptation,
not a merge of the upstream branch.

When pairwise Signal decryption reports a recognized session failure, the receiver
requests a fresh key bundle for the exact PN/LID and device used by the decoder.
This gives subsequent traffic a chance to use a fresh session. It does not claim
to recover the failed ciphertext or deliver an application message by itself.

## Behavior

- Handles `msg` and `pkmsg` in the existing message and status receive paths.
  Group sender-key (`skmsg`) failures do not trigger this repair.
- Matches only `Bad MAC`, `Invalid PreKey ID`, `No session record`,
  `No sessions available`, and `No matching sessions found for message`, thrown
  by the pairwise decrypt call. Protobuf parsing failures and explicit
  `MessageCounterError`, `UntrustedIdentityKeyError`, or `KeyStoreError` are excluded.
- Each socket has its own 60-second cooldown per exact peer/device. In-flight
  work is coalesced even after cooldown expiry. At most 5,000 live cooldowns are
  retained; a full map skips new repairs without evicting existing cooldowns.
  Closing the connection disables new repairs.
- Uses the existing `assertSessions` and Signal `SessionBuilder` path. It never
  deletes the previous session record. Signal archives the old receiving session,
  allowing delayed messages to use it, subject to Signal's own retention limits.
- The key-bundle query has a 5-second response timeout. This is not a timeout for
  the entire storage operation. Ordinary callers retain their existing timeout.
- Storage failures during repair propagate into the existing bounded key-store
  retry path, without acknowledging the stanza or publishing its event first.
  Their cooldown is cleared so that persistence can be retried.
- Ordinary query failures retain the cooldown and the existing ciphertext-stub,
  acknowledgment and retry policy. No application-message resend, new NACK policy,
  retry-count change, or global cache is added.

## Validation (2026-11-11)

Tests use synthetic peers and in-memory key stores, with no real WhatsApp account.
The integration suite uses the actual Signal implementation, parser and receiver,
mocking transport. It checks usable replacement sessions, delayed decryption with
the old session, and persistence failure before acknowledgment.

- Before implementation: the new receiver suite failed 18 tests; 9 passed.
- Before forwarding the query timeout: integration failed 1 test; 3 passed.
- Final targeted run: 6 suites, 80 tests passed, exit 0 (32 new tests and 48
  existing regression tests).
- Full-suite run before adding the last close-event test: 18 suites passed,
  3 failed; 172 tests passed and 12 failed. The same three failing suites and
  12 failures were reproduced on clean base `969b825` with the same dependencies:
  `test.event-buffer.ts` (10 failures), `test.app-state-sync.ts` (test compilation
  errors), `test.media-download.ts` (2 HTTP 400 failures from remote fixtures).
  The full suite is therefore not green; these failures were not changed here.
- TypeScript build: exit 0, with a 768 MiB V8 heap limit.
- `git diff --check`: exit 0.

Commands from the repository root:

```powershell
node --max-old-space-size=768 .\node_modules\typescript\bin\tsc --pretty false
.\node_modules\.bin\jest.cmd --runInBand --coverage=false --silent --runTestsByPath src/Tests/test.session-repair.js src/Tests/test.session-repair-integration.js src/Tests/test.status-decrypt.js src/Tests/test.status-ack.js src/Tests/test.receive-store-failure.js src/Tests/test.devices-cache-shared.js
.\node_modules\.bin\jest.cmd --runInBand --coverage=false --silent
```

## Limits before deployment

The dependency can collapse underlying causes into `No matching sessions found
for message`; that generic error does not prove the stored session is corrupt.
Cooldown bounds repeated repair attempts, but live recovery effectiveness still
needs controlled validation. The existing repository identity-trust policy is
unchanged.

The currently installed `libsignal` dependency prints session objects from
`SessionRecord.closeSession`/`openSession` directly to the console, including key
material. This predates the change, but forced refresh can exercise that path
more often. The new receiver logs contain only fixed strings; they do not prevent
those dependency logs. Address the dependency's logging before production adoption.
Tests suppress that console output only for synthetic fixtures. No global console
override or dependency modification is included in production code.

Publishing this branch does not install or activate it in WorkZap. The running
application, its database, dependencies, backups and main branch are outside this
change. No real-account validation has been performed for this new behavior.
