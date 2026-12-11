# Jira Board Lens

A small Chrome extension for Jira Cloud boards:

- **Focus view** (the **Lens** tab next to *Active sprints*, or Alt+Shift+L): a decluttered full-screen board with the same columns as the board, showing only issue type, key, summary, assignee initials and age. Stats at the top (in progress, stale, aging, flagged, median age), filters per assignee, and sorting by board order or oldest first.
  - **Sub-tasks** are folded into their parent card ("▸ 3 sub-tasks · 1 done"); click to expand them.
  - **Sprint goal and progress** (scrum boards) in the title bar: day of the sprint, share of time used, and share of work done. Click it for a **burndown chart**. It uses the board's estimation field, else Story Points, else original estimate in hours, else issue count. It is computed from the sprint's current issues and the day each reached done, so scope changes during the sprint are not shown the way Jira's own burndown report shows them.
  - **Focus an issue** by clicking its card (or a sub-task). That closes any other opened issue, shows its details and lets you move it to another column. Columns without a workflow transition from the current status are greyed out.
  - **Drag and drop** a card or sub-task onto another column to move it. Columns it can't move to fade out while you drag.
  - **Moving a story or bug to done** asks which fix version to add it to. Leave it empty for none. The fix version is set before the move, because many workflows make Done issues read-only.
  - Esc closes the prompt, then the focused issue, then the lens.
  - The lens opens in the board area below the project tabs. Clicking any other tab closes it. If the extension can't find the *Active sprints* / *Board* tab (for example in an older Jira layout or another language), it shows a floating **Lens** button instead and the lens covers the whole window.
- **Age badges** next to issue keys on the normal board, colored green, orange or red.

Age is the time since an issue entered its current status *category* (To Do / In Progress / Done), from Jira's `statuscategorychangedate`. Only In Progress items get the orange or red marking. A switch between two In Progress statuses (e.g. In Progress → Review) does not reset the age.

All data comes from Jira's REST API on your own Atlassian site, using your existing login. Nothing is sent anywhere else.

## Install in Chrome

1. Open `chrome://extensions` and turn on **Developer mode**.
2. Click **Load unpacked** and select this folder.
3. Open a board on `*.atlassian.net`.

Chrome warns about the unrecognized `browser_specific_settings` key. That key is for Firefox, and Chrome ignores it.

## Install in Firefox

1. Open `about:debugging#/runtime/this-firefox`.
2. Click **Load Temporary Add-on…** and select `manifest.json` in this folder.
3. Go to `about:addons` → Jira Board Lens → Permissions, and allow access to `atlassian.net` sites. Firefox doesn't grant this automatically for Manifest V3 extensions.

Temporary add-ons are removed when Firefox restarts. To keep it installed, sign it for free as an "unlisted" add-on on addons.mozilla.org (e.g. `npx web-ext sign --channel=unlisted`), or use Firefox Developer Edition with `xpinstall.signatures.required` set to `false`.

## Options

Open the extension's options (Chrome: right-click the icon → Options; Firefox: about:addons → Jira Board Lens → Options) to set the aging and stale thresholds and turn off the done columns or board badges.

## License

CC0 1.0 Universal. See [LICENSE](LICENSE).
