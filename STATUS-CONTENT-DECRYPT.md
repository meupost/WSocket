# Encrypted content on status stanzas

This branch ports only the encrypted status-content handler from Renato Freitas's
[commit 8f36fbdc6044f787651ae9ed9da0ba0649745ec3](https://github.com/renatoiub/Hineken/commit/8f36fbdc6044f787651ae9ed9da0ba0649745ec3).
Its base is `8f0d3682cf08b0b8a26641ae040b12430c09946f`, preserving the existing
per-socket device cache, token persistence and offline queue recovery.

## Behavior

- `CB:status` with an `enc` child is decoded under the existing processing mutex,
  cleaned and published through `upsertMessage` (`notify` online, `append` offline).
- Ignored senders and stanzas without `enc` still receive an ACK without decoding.
- Ordinary decoding or event-publication errors are acknowledged, following the
  upstream policy. A Signal decryption failure may produce a `CIPHERTEXT` stub
  through the existing decoder; this is not a guarantee of content recovery.
- ACK errors are reported once and do not block subsequent offline nodes. Unlike
  the upstream implementation, a failed ACK does not trigger a second ACK attempt
  in the same handler invocation.
- A typed key-store failure is an intentional exception to the ACK policy:
  the existing bounded retry mechanism is used, leaving the stanza unacknowledged
  until storage recovers. Server redelivery cancels the pending retry. This keeps
  the fork's existing persistence guarantees when enabling the new decode path.

Only `handleStatus` changes in production source. There are no dependency, cache,
queue implementation, application, deployment or default-branch changes.

## Validation

Synthetic tests exercise the actual receive handler, stanza decoder, protobuf
parsing and message cleaning; transport and Signal cryptography are mocked.
They cover text/media, online/offline delivery, broadcast identity, ignored and
empty statuses, malformed input, crypto failure, event-publication failure,
ACK failure, key-store retry, server redelivery and identity across reception paths.

Before the implementation, the new suite had 12 failures and 2 passes, because the
base handler only acknowledged statuses. After implementation, the new suite and
the existing ACK/offline, device-cache and receive-store-failure suites pass
(48 tests across 4 suites, including 14 new tests):

```text
jest --runInBand --coverage=false --runTestsByPath
  src/Tests/test.status-decrypt.js
  src/Tests/test.status-ack.js
  src/Tests/test.devices-cache-shared.js
  src/Tests/test.receive-store-failure.js
```

Type checking: `tsc --noEmit` passed. The normalized LF lint comparison found
the same 111 errors and 4 warnings before and after, with no additional findings.

## Limits

- No live account, customer content or real Signal keys were used in these tests.
- This is library-level validation, not application or production validation.
- Message identity is preserved across `CB:message` and `CB:status`; the handler
  does not add cross-event deduplication. Applications must retain their existing
  message-identity checks before triggering side effects.
- Broadcast stories retain `status@broadcast` and `broadcast: true`; application
  filters remain responsible for deciding whether to display them.
- ACK after ordinary decoding/publication failure follows upstream behavior and
  does not guarantee that content reaches durable application storage.
- The existing lint baseline is not clean. Compare normalized LF source against
  the base to distinguish existing findings from changes; do not claim full lint success.

Publishing this branch does not change an application's dependency pin or running
installation. Integration and live validation are separate steps.
