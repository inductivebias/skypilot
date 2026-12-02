# Publish SSH kubeconfig updates without interrupting discovery

Related investigation: inductivebias/flourish#3894. A dangling default can make Kubernetes' reader reject otherwise present contexts, and Sky discovery previously converted that failure to an empty list. The incident's exact writer is unconfirmed. The existing SSH teardown safeguard remains in place.

## Change

SSH attachment currently deletes the old entries in the published kubeconfig, merges a replacement, then selects its default. Readers do not take its writer lock, so they can observe an invalid default between those operations; a failed merge can leave that state behind. Move that sequence onto a private file beside the destination. Keep the existing writer lock, validate the selected context, then atomically replace the published file. Run the merge with a subprocess-local KUBECONFIG instead of changing the server process environment. Preserve raw credentials and relative certificate paths, and leave the old file unchanged on failure.

Discovery must retain the useful configuration error when an existing context set cannot be loaded. Missing files, blank/comment-only files and deliberately empty context sets still allow the independent in-cluster fallback. Pass the destination kubeconfig explicitly through tunnel port selection and both tunnel authentication paths, so the caller does not depend on the removed process-wide environment change.

These changes do not add automatic configuration repair, alter workloads or change admission/provisioning limits. They fix a reproduced configuration failure; they do not establish that attachment caused the historical outage. Asynchronous request-status diagnostics are an independent change.

## Tests and Dev qualification

Use synthetic credentials and the real Kubernetes reader/kubectl for tests of new attachment, replacement of current/non-current contexts, readers between each subprocess, and failure during merge/default selection/publication. Require the published file and unrelated contexts to survive, temporary credentials to be removed, and the replacement to remain private. Run the full attachment caller with an inherited kubeconfig different from its destination and both SSH authentication modes. Check empty files with and without in-cluster credentials. Retain the existing teardown and writer-lock regression tests.

The local tests never contact a cluster. Run them with the candidate's normal dependencies and a real kubectl on PATH:

```bash
python -m pytest tests/unit_tests/test_ssh_node_pools_deploy.py tests/unit_tests/kubernetes/test_kubernetes_utils.py tests/unit_tests/test_sky/adaptors/test_kubernetes_adaptor.py -o addopts='' -q
```

For Dev, build/publish this exact commit through the fork's normal immutable wheel process. Use a disposable controller process and copied Dev kubeconfig; never inject a malformed default into the shared controller file. Run the configuration regressions in that environment, then submit an explicitly Dev CPU smoke through the normal Deploy API and require application output, success and cleanup. After an interrupted disposable attachment, require the original Dev context to remain discoverable and a second smoke to succeed. Use matching client/server artifacts and coordinate with the current Dev owner before replacement. Capture both versions, wheel hash, run/attempt IDs, timestamps and PASS/FAIL/NOT RUN in the PR. No live qualification is implied by local regression results.
