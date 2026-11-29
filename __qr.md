<h3>Code Review by Qodo</h3>

<br/>

<details><summary><ins><strong>View medium (2)</strong></ins></summary><br/>
<img src="https://img.shields.io/badge/Medium-634FD1?style=flat-square" height="20px" alt="Remediation recommended">

<details>
<summary>  1.  Unsaved games cannot enter the lab <code>🐞 Bug</code> <code>⭐ New</code></summary>

<br/>

> <details>
><summary>Description</summary>
><br/>
>
><pre>
><b><i>durableGameIds</i></b> treats a game absent from the stored profile as deleted, even when <b><i>ProfileContext</i></b>
>still holds it because its profile write failed. Review refuses to send that game with a deletion
>message, and Sync skips its cached review despite the game remaining available in the current tab.
></pre>
></details>

> <details>
><summary>Agent prompt</summary>
><br/>
>
>```
>The issue below was found during a code review. Follow the provided context and guidance below and implement a solution
>
>## Issue description
>A failed profile write leaves a valid game in memory but absent from durable storage. The new deletion gate rejects that game from Review and Sync as though another tab deleted it.
>
>## Fix Focus Areas
>- src/lib/mistakeLab.ts[482-511]
>- src/lib/mistakeLab.ts[645-652]
>- src/state/ProfileContext.tsx[58-66]
>
>## Recommended Fix
>Distinguish a known unsaved game in the current tab from a game removed by another tab. Permit the former through both send and sync without weakening the guard against confirmed deletions, and cover the failed-profile-write case with tests.
>```
> <code>ⓘ Copy this prompt and use it to remediate the issue with your preferred AI generation tools</code>
></details>

[Dismiss ↗](https://app.qodo.ai/findings/3794b11d-d025-42bc-8c15-e6bf937c79d3?action=dismiss&origin=git) | [View ↗](https://app.qodo.ai/findings/3794b11d-d025-42bc-8c15-e6bf937c79d3)

</details>


<details>
<summary>  2.  Sync leaves deleted games&#x27; drills behind <code>🐞 Bug</code> <code>⭐ New</code></summary>

<br/>

> <details>
><summary>Description</summary>
><br/>
>
><pre>
><b><i>harvestAll</i></b> skips games absent from the durable profile but still uses the caller&#x27;s potentially
>stale <b><i>profile.games</i></b> to decide which existing exercises to retain. If another tab deletes a game
>but its lab purge fails, Sync in a tab with the old profile leaves that game&#x27;s stored drills in
>place even after lab writes recover.
></pre>
></details>

> <details>
><summary>Agent prompt</summary>
><br/>
>
>```
>The issue below was found during a code review. Follow the provided context and guidance below and implement a solution
>
>## Issue description
>Sync uses durable game IDs to skip deleted games during scanning, but its final exercise cleanup uses the stale in-memory list. A failed deletion-time lab purge can therefore leave deleted-game drills behind.
>
>## Fix Focus Areas
>- src/lib/mistakeLab.ts[509-511]
>- src/lib/mistakeLab.ts[532-536]
>- src/state/ProfileContext.tsx[196-202]
>
>## Recommended Fix
>Use confirmed durable deletions when filtering existing exercises and sanitizing the session at the end of Sync. Preserve the separate case of games known to be unsaved in the current tab, and test recovery after a failed deletion-time purge.
>```
> <code>ⓘ Copy this prompt and use it to remediate the issue with your preferred AI generation tools</code>
></details>

[Dismiss ↗](https://app.qodo.ai/findings/1d6b7491-c027-4735-8afe-e7f3a0e71414?action=dismiss&origin=git) | [View ↗](https://app.qodo.ai/findings/1d6b7491-c027-4735-8afe-e7f3a0e71414)

</details>


</details>

<br/>

<!-- qodo-self-review-slot -->
<!-- https://github.com/sayed710/gambit/commit/4d745b8ba82099b0dbec04e897720d9fb28ae18a -->

