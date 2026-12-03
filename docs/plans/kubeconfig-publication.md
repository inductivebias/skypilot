# Publish SSH kubeconfig updates without interrupting discovery

Adding or reconnecting one SSH machine can prevent unrelated jobs from starting. SkyPilot keeps cluster addresses, credentials and a selected default in a shared file called kubeconfig. Each named connection is a context. If an update leaves that file incomplete, cluster discovery can fail even when the other machines are healthy.

## What happens

Before this fix, SSH attachment changed the shared file in several steps: remove the old context, merge its replacement, select the default, then configure the tunnel address and authentication. The writer lock kept attachment writers apart during the merge, but discovery readers did not take that lock. A reader could see the gap after deletion, when the default still named the removed context. Kubernetes rejected that configuration, and SkyPilot caught the error and returned an empty list of contexts. So a job targeting another cluster could fail with `Context ... not found in kubeconfig` and `Available contexts: []`.

There was a second race after the merge. Attachment A released its lock before writing its tunnel settings. Attachment B could copy the file before those settings were complete and later publish its older copy over A's changes. The context could then exist but have the wrong connection settings. A lock around the merge alone does not protect the complete attachment operation.

The old merge also changed the server process's `KUBECONFIG` environment variable. Other threads could therefore read the temporary attachment files instead of the intended shared configuration.

## Impact

Jobs can fail during cluster selection or connection, before a worker starts. For GPU CI, this means no test executes and no pytest report exists. Retries can exhaust while the configuration remains invalid. As discovery uses shared configuration, the affected job does not have to target the SSH machine being attached. CPU jobs and other GPU jobs using that discovery path can also be affected. These failures do not establish that a GPU test assertion failed or that an already running worker stopped.

[Investigation #3894](https://github.com/inductivebias/flourish/issues/3894) recorded 49 failed launch calls across 17 jobs on 30 November 2026, from 20:13 to 20:35 UTC. Two GPU CI attempts for [Flourish PR #3652](https://github.com/inductivebias/flourish/pull/3652) each exhausted three launches before a worker started. The configuration failure and attachment races are reproduced locally, but the exact writer responsible for that incident is unconfirmed. This fix addresses those reproduced defects; live recovery still needs qualification.

## Change

Prepare the merge, default selection and tunnel endpoint/authentication on a private file beside the destination under the existing writer lock. Require both tunnel commands to succeed, validate the selected context, then publish once with `os.replace`. Readers opening the file see either the previous complete configuration or the new one, without the intermediate edits. Keep the lock until publication so the next attachment copies the completed tunnel settings. Run the merge with a subprocess-local `KUBECONFIG`. Preserve raw credentials and relative certificate paths, and leave the published file unchanged on failure. Remote provisioning stays outside this local configuration lock.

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
