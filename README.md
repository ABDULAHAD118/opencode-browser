# OpenCode Browser

OpenCode drives your real Chrome. A side panel runs the OpenCode client inside
the browser, an extension reads pages and performs the actions, and a small MCP
server connects the two. No remote-debugging flag, no manual relay, no second
browser.

```
┌──────────────────────────┐        chrome.debugger (CDP)
│ OpenCode Browser ext.    │ ──────────────────────────────▶  your tab
│  · accessibility tree    │                                  (clicks, typing,
│  · visible cursor        │                                   scrolling)
│  · tab groups            │
│  · side panel            │
└────────────┬─────────────┘
             │ WebSocket, 127.0.0.1, shared token
┌────────────▼─────────────┐
│ bridge (MCP server)      │ ◀── OpenCode sessions
│  one hub, extra sessions │
│  join as peers           │
└──────────────────────────┘
```

## What it does

| Capability | Tool |
| --- | --- |
| Check the connection | `browser_status` |
| List tabs and their groups | `browser_tabs` |
| Open a URL in a grouped tab | `browser_open` |
| Navigate an existing tab | `browser_navigate` |
| Read the page as an accessibility tree with refs | `browser_read` |
| Page text | `browser_text` |
| Move the cursor onto an element | `browser_hover` |
| Click by ref or selector | `browser_click` |
| Type, with optional submit | `browser_type` |
| Key and chords (`Enter`, `cmd+a`) | `browser_key` |
| Scroll | `browser_scroll` |
| Screenshot (viewport or full page) | `browser_screenshot` |
| Group tabs by name/URL | `browser_group` |
| Close a group this session created | `browser_close_group` |

Every element from `browser_read` carries `data-ocref="e12"`, so a later click
uses the exact node instead of a brittle CSS path. Password and hidden fields
are reported as `[redacted]` and never carry their value.

## Install

```sh
./setup.sh --with-config   # extension, bridge, native host, MCP entry
```

Then:

1. Restart Chrome. If the extension is not listed yet, open
   `chrome://extensions`, enable Developer mode, and load
   `~/.config/opencode/chrome-extension/opencode-browser`.
2. Click the extension icon → **Connect**. The dot turns green.
3. Restart OpenCode. `browser_*` tools appear.
4. Press **⌘⇧E** (Ctrl+Shift+E elsewhere) for the side panel. On first use,
   click **Password**, copy it, then *Use password* in the panel. The client
   remembers it.

`./setup.sh` without `--with-config` installs everything except the
`opencode.jsonc` entry, for when you manage that file by hand.

## Design notes

**One extension, one connection.** The extension owns `chrome.debugger`; the
bridge never touches the browser directly. That is what lets the extension be
the access boundary rather than a bystander.

**The hub/peer model.** Every OpenCode session starts its own MCP process. The
first one binds `127.0.0.1:9777` and owns the extension socket; later ones
connect to `/peer` and tunnel tool calls through the hub. Killing a session does
not drop the browser, and two sessions cannot steal each other's extension.

**Managed tabs.** A session may click, type, navigate and close only tabs it
opened or explicitly grouped. Acting on anything else is refused with an
explanation. Group names are tracked too, so `browser_close_group` cannot
accidentally close a group the session did not create. This is a code boundary,
not a prompt instruction.

**Pairing without secrets in the extension.** `chrome.runtime.sendNativeMessage`
asks the native host for the bridge URL and token; the host reads the 0600 state
file the bridge writes. Nothing listens beyond loopback, and a socket with the
wrong token is rejected.

**Motion, not teleporting.** The cursor duration grows with distance
(`80 + 70·log2(d/24)` ms, clamped to 140–380), the path bows, overshoots 3% and
settles, and the pointer leans while moving fast. Clicks ripple. The pointer
never fades on a timer, so you can always see where the agent last worked.

## Side panel

The panel frames the OpenCode server that is already running (`opencode service
status`), so it is the real client: sessions, projects, editor. It is not a
reimplementation and it does not need a build step. **Password** copies the
server password, **Reload** refreshes the frame.

Note: Chrome only opens a side panel from a user gesture. The toolbar button in
the popup opens it; the keyboard shortcut does too.

## Limitations

- **Per-site permission prompts** (allow once / always / skip) are not built
  yet. The boundary protects tabs, not domains. Until it exists, the MCP server
  is trusted the way any local MCP server is.
- **Loopback only.** No hosted bridge, so this works on this machine, not from
  a phone or another computer. That is a deliberate trade: no third party sees
  the pages.
- Unpacked extension: Chrome shows the developer-mode warning. Updates are local
  (`setup.sh`), not through the Web Store.
- `chrome.debugger` shows Chrome's "started debugging this browser" banner while
  a tab is attached. It detaches after 90 seconds idle.

## Tests

```sh
node test/harness.js status     # extension connected? tabs?
node test/harness.js smoke      # open, read, screenshot, close a group
node test/harness.js click      # find a link, click it, wait for navigation
node test/harness.js hover      # cursor lands on the link (screenshot)
node test/harness.js boundary   # refuses an unmanaged tab and an unknown group
```

The harness speaks MCP over stdio to the same bridge OpenCode launches, against
the real extension and real Chrome. It is not a mock.

## Layout

```
extension/    manifest, background (tabs/CDP/groups), a11y, cursor, panel, popup
bridge/       server.js (MCP + hub/peer relay), native-host.js, package.json
setup.sh      installs extension, bridge, native host, MCP entry
test/         harness.js
```

Logs: `~/.config/opencode/browser/bridge.log`.

## Checking an install

```sh
node ~/.config/opencode/browser/doctor.js
```

It verifies the extension files, the derived extension id, the native host
manifest and that the host answers, the bridge state and its permissions, a live
health check, and the MCP entry in `opencode.jsonc` — then prints what to fix.
