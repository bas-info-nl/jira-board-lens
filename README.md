# Jira Board Lens

A small Chrome extension for Jira Cloud boards:

- **Focus view** (the blue **Lens** button, or Alt+Shift+L): a decluttered full-screen board with only key, summary, assignee initials and age. Stats at the top (in progress, stale, aging, flagged, median age), filters per assignee, and sorting by board order or oldest first. Esc closes it.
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
