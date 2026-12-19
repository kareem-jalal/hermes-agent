# All Sessions (desktop plugin)

One list of every session across every gateway and profile, with search, filters,
live status and paging.

- **Redesigned (Portal) interface:** shows as an "All Sessions" section at the top of
  the Chats drawer. Expanded, it fills the drawer and pushes Pinned, Group chats and
  Agents below it. Collapse it to get them back. This needs the `sidebar.section`
  area from this branch (upstream request: NousResearch/hermes-agent#172791).
- **Stock Portal build without that patch:** falls back to an "All Sessions" page in
  the left rail.
- **Classic interface:** docks as a tab next to Sessions.

## Install

```sh
mkdir -p ~/.hermes/desktop-plugins/all-sessions
cp plugin.js ~/.hermes/desktop-plugins/all-sessions/
```

Then Ctrl+K → "Reload desktop plugins" (or restart the app).

## Test

```sh
node --test plugin.test.cjs
```
