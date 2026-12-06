# Independent work-list dates

Today and All Tasks project each active task by its own work-list date. Same-day children stay nested. A different-day child starts a separate visible block with a breadcrumb to its existing parent. Projects keeps the complete hierarchy. Rendering does not change IDs, dates, parent links, or conversation history.

The Today action still moves the selected task and its entire descendant subtree to today. Applying it to a child leaves its ancestors and siblings unchanged. Tab changes hierarchy without overwriting the child's date. Watching remains its existing separate opt-in list.

Regression checks cover both directions (today parent/future child and future parent/today child), normalization after reload, collapse across date boundaries, three levels, repeated date groups, same-day nesting, and Today cascade scope.

Validation on 2026-12-06: 158 Node tests pass on the Next branch; 91 tests pass for the isolated patch applied to production baseline 9993ccf9392b3b26abf96f8190f77c8f4f527ba8. Node 24.15.0 used `--test --test-isolation=none` because this Windows environment denies child-process spawning. Staging build succeeds. GitHub CI separately runs the ordinary Node 22 npm test command.

Publication remains pending: the Sites source-opening helper failed with a local child-process EPERM limitation before source checkout. No new hosted staging build or browser screenshots were produced. The existing private staging URL is https://momentum-next-staging-nikita.workspace-755223.chatgpt.site/ and still needs the corrected build and UI acceptance checks.

## Release preparation

This PR is stacked on feature/private-qa-feedback, the source of the current staging feature set. After that prerequisite is integrated, retarget to dev/voice-capture-structure-milestone. Do not merge the feature stack wholesale to production for this fix.

A narrow production patch was prepared against the baseline above: app.js, sw.js (v35 to v36), tests/tree.test.js and CLAUDE.md. It needs no backend, database or Apps Script migration. Before production release, recheck main for drift, apply the patch to an isolated branch, run npm test and confirm the two date scenarios plus Today cascade in the published private staging build. Obtain explicit approval before merging/deploying production. A rollback reverts the frontend change and uses a fresh service-worker cache version.
