# Independent work-list dates

Today and All Tasks project each active task by its own work-list date. Same-day children stay nested. A different-day child starts a separate visible block with a breadcrumb to its existing parent. Projects keeps the complete hierarchy. Rendering does not change IDs, dates, parent links, or conversation history.

The Today action still moves the selected task and its entire descendant subtree to today. Applying it to a child leaves its ancestors and siblings unchanged. Tab changes hierarchy without overwriting the child's date. Watching remains its existing separate opt-in list.

Regression checks cover both directions (today parent/future child and future parent/today child), normalization after reload, collapse across date boundaries, three levels, repeated date groups, same-day nesting, and Today cascade scope.

Validation on 2026-12-06: 158 Node tests pass on the Next branch; 91 tests pass for the isolated patch applied to production baseline 9993ccf9392b3b26abf96f8190f77c8f4f527ba8. Node 24.15.0 used `--test --test-isolation=none` because this Windows environment rejects Node child-process output pipes. Staging build succeeds. GitHub CI separately runs the ordinary Node 22 npm test command.

Published and browser-verified on 2026-12-06: https://momentum-next-staging-nikita.workspace-755223.chatgpt.site/ (build qa-189dd1bed3e9; hosting commit b0a0b2b8320e26a8893e4a6b5778949e6212cda5). Both date directions passed in Today and All Tasks, including reload and a collapsed future parent. Projects retained the three-level hierarchy. Today on a child left its future parent unchanged; Today on the ancestor moved the entire branch to today and persisted after reload. Browser screenshots were inspected during the private staging check.

The Windows EPERM root cause was Node output-pipe creation, not Git execution or repository access. A workspace-local process-output adapter ran the unchanged Sites helper using temporary output files; credentials stayed in memory/stdin, the temporary files were removed, and permissions were unchanged. The adapter is operational tooling only and is not shipped to the Site. The existing owner-private audience, database binding and environment revision 4 were preserved.

## Undo after scheduling a branch

Follow-up verified on 2026-12-07: expanding or collapsing a branch previously pushed a full task snapshot onto the edit history. After Schedule today and an expansion, the first Undo restored the view-only snapshot, leaving the new dates intact. Zoom-in had the same problem and could also clear Redo.

Desktop/mobile collapse controls now leave edit history untouched. Zoom-in uses navigation history. One Undo restores the original dates of the entire scheduled branch; view changes do not consume Undo or clear Redo. The existing deep snapshots and restore queue remain unchanged.

Three new UI-handler regressions failed before this fix and pass after it. Two additional lifecycle tests verify original parent/child/grandchild dates on the simulated server and after reload, both when Undo occurs during a pending save and after its acknowledgement. The complete suite passes 163 tests.

Published private staging build qa-d6966a2b685b (hosting commit 0ef8949fa639a706642333e35fb33d9698feaf70) passed browser acceptance: mixed dates on three levels, Schedule today on the ancestor, collapse/reopen, one Undo restoring the original dates, collapse/reopen without clearing Redo, Redo scheduling the branch again, another Undo, and page reload preserving the restored dates and parent links. All Tasks groups also reflected the restored dates. Production was not changed.

## Release preparation

This PR is stacked on feature/private-qa-feedback, the source of the current staging feature set. After that prerequisite is integrated, retarget to dev/voice-capture-structure-milestone. Do not merge the feature stack wholesale to production for this fix.

A narrow production patch was prepared against the baseline above: app.js, sw.js (v35 to v36), tests/tree.test.js and CLAUDE.md. It needs no backend, database or Apps Script migration. Before production release, recheck main for drift, apply the patch to an isolated branch, run npm test and use the completed staging acceptance above as the behavior reference. Obtain explicit approval before merging/deploying production. A rollback reverts the frontend change and uses a fresh service-worker cache version.
