# Publish SSH kubeconfig updates without interrupting discovery

Related investigation: inductivebias/flourish#3894. A dangling default can make Kubernetes' reader reject otherwise present contexts, and Sky discovery previously converted that failure to an empty list. The incident's exact writer is unconfirmed. The existing SSH teardown safeguard remains in place.

## Change

SSH attachment currently deletes the old entries in the published kubeconfig, merges a replacement, then selects its default and configures the SSH tunnel. Readers do not take its writer lock, so they can observe intermediate states; a concurrent attachment can also overwrite tunnel settings from an earlier snapshot. Prepare the merge, default selection and tunnel endpoint/authentication on a private file beside the destination under the existing writer lock. Require both tunnel commands to succeed, validate the selected context, then publish once with an atomic replacement. Run the merge with a subprocess-local KUBECONFIG. Preserve raw credentials and relative certificate paths, and leave the published file unchanged on failure. Remote provisioning stays outside this local configuration lock.

Clear the default on the private copy before removing old entries: attachment selects the incoming context after merging, so an unrelated dangling default must not prevent that recovery. Do not weaken the existing teardown guards on published configuration. This preserves the previous attachment behavior without exposing an invalid intermediate file.

Discovery must retain the useful configuration error when an existing context set cannot be loaded. Missing files, blank/comment-only files and deliberately empty context sets still allow the independent in-cluster fallback. Pass the destination kubeconfig explicitly through tunnel port selection and both tunnel authentication paths, so the caller does not depend on the removed process-wide environment change.

These changes repair a dangling default as part of explicit attachment; they do not add a background repair mechanism, alter workloads or change admission/provisioning limits. They fix reproduced configuration failures; they do not establish that attachment caused the historical outage. Asynchronous request-status diagnostics are an independent change.

## Tests and Dev qualification

Use synthetic credentials and the real Kubernetes reader/kubectl for tests of new attachment, replacement of current/non-current contexts, readers between each subprocess, and failure during merge/default selection/publication. Require the published file and unrelated contexts to survive, temporary credentials to be removed, and the replacement to remain private. Run the full attachment caller with an inherited kubeconfig different from its destination and both SSH authentication modes, including nonzero exits from each tunnel command. Require every local edit to finish before the published file changes. Hold one writer during tunnel configuration, start a second attachment, and require the real writer lock to remain held and both final tunnel configurations to survive with distinct ports. Check that attachment repairs a dangling default while teardown still refuses it. Check empty files with and without in-cluster credentials. Retain the existing teardown regressions.

The local tests never contact a cluster. Run them with the candidate's normal dependencies and a real kubectl on PATH:

```bash
python -m pytest tests/unit_tests/test_ssh_node_pools_deploy.py tests/unit_tests/kubernetes/test_kubernetes_utils.py tests/unit_tests/test_sky/adaptors/test_kubernetes_adaptor.py -o addopts='' -q
```

For Dev, build/publish this exact commit through the fork's normal immutable wheel process. Use a disposable controller process and copied Dev kubeconfig; never inject a malformed default into the shared controller file. Run the configuration regressions in that environment, then submit an explicitly Dev CPU smoke through the normal Deploy API and require application output, success and cleanup. After an interrupted disposable attachment, require the original Dev context to remain discoverable and a second smoke to succeed. Use matching client/server artifacts and coordinate with the current Dev owner before replacement. Capture both versions, wheel hash, run/attempt IDs, timestamps and PASS/FAIL/NOT RUN in the PR. No live qualification is implied by local regression results.
