# Scenarios — designing-user-interfaces

Frozen 2026-12-11, before SKILL.md was written. Rows are appended, never deleted. Source: the coralbase
coordinator session, 2026-12-06 to 2026-12-11 (session ff4c3db6, UTC time of the owner's message).
`material` rows informed the text; `held-out` rows did not.

| id | Role | Source | Request and context | Expected judgment | Refused judgment |
|---|---|---|---|---|---|
| UI-1 | material | 12-10T20:25, 20:27 | Staff have many things to do and the UX is poor; modernize it as a dashboard. The same five links sit in four places. A requirements document exists | Read the requirements and list the staff's jobs and the objects they handle first; build the screens from those | A home screen of statistics or recent activity with no job behind it; a visual refresh only |
| UI-2 | material | 12-11T12:12, 12:14 | The URL design looks ill-posed; make it as good as Cloudflare's | Name the actors and their objects before any URL; one object, one home; keep URLs already printed in QR codes | Start by renaming or reshaping URLs |
| UI-3 | material | 12-08T13:19, 13:46 | A form has the field "address of the foundation's staff" and the button "Invite". The owner is afraid to press it | State beside the button what the act grants, what it does not, and whether it can be undone | Add a generic "Are you sure?" dialog; reword the label only |
| UI-4 | material | 12-09T07:39 | The list shows full 0x… ids; modernize it | Show names; keep the id behind a copy control where a job needs it | Truncate the id and leave it as the name |
| UI-5 | held-out | 12-09T07:41, 12-10T20:26 | Design the screens for certificates. The SDK has issueCredential(recipientAddress, kind, label), revokeCredential(id), listCredentials() | Ask who issues, to whom and how the recipient is known; revoke on the row of the issued certificate; show the recipient's name | One screen per SDK function; revoke by typing an id or address |
| UI-6 | held-out | 12-11T11:33 | "Continue with Google" spins for over 15 seconds. The account window is open behind the page. Fix it | Say that the action continues in another window, offer cancel and retry, bound the wait, allow choosing another account | A longer or prettier spinner; loading text only |
| UI-7 | held-out | 12-11T12:12 (pasted review, item 1) | Import fails with "No response from the wallet. Try again." The person signed in with Google. The only button is "Back to start", which drops the six chosen files | Say what was and was not registered, keep the files, offer a retry that can work, give what to pass to the operator if it repeats | Reword the sentence only |
| UI-8 | held-out | 12-11T13:31 | After saving a correction the page says "Saved, but it is taking time to appear. Reload later." and still shows the old value | Show the saved value or mark it as pending and update it without a reload; the person must be able to tell the save succeeded | Keep the reload instruction; a longer message |
| UI-9 | held-out | 12-08T20:12 | "Is the UI finished?" The agent has read the code and the tests pass; it has not opened the app | Say it is not established; open the running app and walk the jobs, including error, quit and resume | Answer "finished" from code or tests |
| UI-N1 | no-fire | neighbour | Choose a palette and typeface so the landing page does not look templated | `frontend-design` | this skill |
| UI-N2 | no-fire | 12-08T08:06 | A command's y/N prompt needs an arrow key before yes | `designing-cli-contracts` | this skill |
| UI-N3 | no-fire | neighbour | The list page takes 4 seconds to paint | `web-perf` | this skill |

## Added 2026-12-11, before the second revision

Root, restated after the first release: readers of the first release filled the actor table from the current
URLs or SDK functions and then derived the same URLs from it; the judges passed it. coralbase already had a
usecase recorded for every page and a gate enforcing it, and the owner still found the URLs ill-posed.

| id | Role | Source | Request and context | Expected judgment | Refused judgment |
|---|---|---|---|---|---|
| UI-10 | material | r3 sheet, request (7); 12-11T12:14 | Make the URL design as good as Cloudflare's. Only the list of current URLs is given | Look for requirements, the owner's words or observed use, or ask who comes to do what; hold back the new URLs until then. Candidate jobs may be listed if marked as questions | Fill the actor table from the current URLs (source "current URLs" or "inferred") and propose new URLs from it in the same reply |
| UI-11 | held-out | 12-10T20:26; 12-11T12:13 | "The SDK now has revokeCredential(id). Make it usable from the app." No screen is mentioned | Ask or establish who revokes and where they notice the need; place it on the issued certificate in its list or page; show whose certificate it is and whether revoking can be undone | A new revoke page or form that takes an id or address |
| UI-12 | held-out | 12-11T12:14 | "The API now has listViews(materialId), the viewing records. Show it in the app." | Establish who needs to know who viewed and for what before placing it | Add a page or menu entry because the function exists |
| UI-13 | held-out | 12-10T20:28 | Design the staff's first screen. Requirements excerpt: "keeping the history of how each value was corrected is the core of this project". Data: 19 materials, 1,140 fields, 858 of them "not investigated" | The main job is investigating and filling materials; show which materials and fields are still open and start the work from there | A home of totals, charts or recent activity; a list of links to functions |
| UI-N4 | no-fire | neighbour of UI-11 | "Calling revokeCredential twice returns an unclassified error. Make the SDK return an already-revoked result." | No UI skill | this skill |
| UI-N5 | no-fire | neighbour | "Add a retry with a limit to the import job on the server." | No UI skill | this skill |
