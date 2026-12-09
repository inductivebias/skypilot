# Preserve explicitly requested request-status error text

Deploy needs the cause of an asynchronous launch rejection to explain retry exhaustion. The request-ID branch of `api_status` calls `Request.readable_encode`, which currently emits null even when `fields` includes `error`. A consumer test supplying an error message does not prove that this producer supplies it.

## Change

Allow `readable_encode` to include only the stored error type and message when the request-ID status route explicitly requests error metadata. Ordinary display calls retain null, and the serialized exception object is never included. Reuse the existing response field and request; no schema, release pin or Kubernetes configuration changes are needed.

Flourish #3930 consumes this text and keeps a terminal-status fallback with an older server. The kubeconfig publication fix is independent; either SkyPilot change can be reviewed and merged first. Complete end-to-end diagnostic qualification requires this server capability plus the Deploy consumer.

## Tests and Dev qualification

Exercise the real route, request serializer and error serialization, isolating only database reads. Check no field selection, status-only selection and explicit status/error selection. Require the original FAILED status, exactly type/message for the explicit selection and null otherwise. Run the server suite and existing encoding tests:

```bash
python -m pytest tests/unit_tests/test_sky/server/test_server.py -o addopts='' -q
python -m pytest tests/unit_tests/test_sky/server/requests/test_requests.py -k 'readable or encode' -o addopts='' -q
```

Replay the real producer response through Deploy's adapter and require its cause in the final FAILED event. This local integration check substitutes database and transport boundaries; it is not live qualification.

Before rollout, publish the exact immutable wheel and coordinate a Dev server/client pair with its current owner. Submit a disposable CPU launch that is definitively rejected asynchronously, inspect `sky.api_status(request_ids=[request_id], fields=['status', 'error'])`, and require the text cause without an exception object. With the candidate Deploy consumer, verify the final failed run record retains that cause. Require a normal CPU application smoke to succeed afterward. Record versions, wheel hash, request/run IDs and PASS/FAIL/NOT RUN; do not inject a bad configuration into the shared controller or claim the old server supports the new response.
