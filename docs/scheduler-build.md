# Manual Linux scheduler builds

This build pins the reviewed source and Git tree. It has read-only repository access and does not publish to a hosting service. Review both pins, the tag prefix, expected source count and output name before targeting another candidate.

When the workflow is on the default branch, use Run workflow. Until then manually push a new, unique lightweight tag pointing to the reviewed workflow branch. Example from a clean checkout of build/linux-scheduler:

    git push origin HEAD:refs/tags/scheduler-build-c9168ba-002

Branch pushes do not trigger this build. The workflow commit identifies the recipe. The checkout is pinned separately to the candidate. The artifact contains scheduler.zip, SHA256SUMS, build.txt, dependencies.txt and source.sha256. Extract the outer archive and run sha256sum -c SHA256SUMS. Check the inner ZIP hash against the job log and verify the source and tree in build.txt. The startup check imports the timer with inert settings, outside the Functions host.

GitHub retention is 90 days, subject to repository policy. Archive a verified copy separately before expiry. Do not assume GitHub will retain the artifact until August. Reassess dependencies before using an older build.
