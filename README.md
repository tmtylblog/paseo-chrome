# Paseo Real Chrome

A Paseo plugin that lets your agents drive the Chrome you already use, with your logins, cookies and extensions, through [Chrome DevTools MCP](https://github.com/ChromeDevTools/chrome-devtools-mcp). It's for sites that block embedded or automated browsers and only accept a regular Chrome.

It comes in two parts:

- **`plugin/`**: the Paseo plugin. It runs one Chrome DevTools MCP server, shares it with your agents through a local endpoint, and enforces your settings.
- **`extension/`**: the Paseo Real Chrome extension. Its popup is where you switch things on and off, and it puts each project's tabs in their own tab group.

![The extension popup](docs/popup.png)

## What this can access

Read this before you install it.

An agent with these tools is using **your** browser session. In the tabs it opens it can read anything you're logged in to, click, type, and submit forms as you. A web page it reads can try to talk it into doing something you didn't ask for (prompt injection). The plugin limits how far that can go, but it can't make a signed-in browser safe to hand to an agent that's reading untrusted pages.

What's enforced:

| Setting | Default | What it does |
| --- | --- | --- |
| Per-project switch | Off | Chrome is only added to agents in projects you switch on. Switching a project off refuses its agents' calls straight away. |
| Keep agents in their own tabs | On | Agents only see and act on tabs their project opened (and popups from those tabs). Your tabs and other projects' tabs are hidden and refused. Which tab belongs to whom comes from Chrome DevTools MCP's structured output, never from text a web page could write. Applies right away. |
| Ask before scripts and uploads | On | `evaluate_script` and `upload_file` need your approval in Paseo; other Chrome tools run without prompting. While it's on, `javascript:` URLs and `navigate_page`'s `initScript` are refused, so navigation can't be used to run scripts instead. The approval prompt applies to agents started after you change it; the refusals apply right away. |

Other protections:

- The endpoint only listens on `127.0.0.1` and needs a random token kept in `~/.paseo/real-chrome/token`. Requests from web pages (any with an `Origin` header) are refused, so a site can't reach your browser through it.
- Agents can only open web pages: `http`, `https`, `data:` and `about:blank`. Chrome's own pages (such as `chrome://inspect`, which lists every tab, and `chrome://newtab`, which shows your top sites), extension pages, `view-source:` and local `file:` URLs are refused.
- Performance traces, which Chrome DevTools MCP keeps one of for everyone, can only be read by the project that recorded them while agents are kept to their own tabs, and can't be saved to a file, since the file would include every tab.
- Replies about the browser as a whole (listing, opening, closing and selecting tabs) are cut down to the page list, so they can't carry another tab's open dialog or emulation settings.
- Tool timeouts are capped at 60 seconds, and isolated-context names are tagged per project so projects don't share cookies through them.
- The plugin's settings are the Chrome DevTools MCP server's whole configuration: a `cd4a` config file you keep for other uses is ignored, and page tools always have to name their tab.
- Settings can only be changed by requests carrying the extension's origin, which web pages can't send, and agents can't open the extension's pages.
- Projects are told apart by Paseo's project, not just its name: two different projects with the same name are kept separate.
- Chrome asks you to approve the debugging connection each time the Paseo daemon starts.
- The Chrome DevTools MCP version is pinned. Its Google usage statistics are switched off, and so is sending traced URLs to Google's Chrome UX Report (CrUX).

What isn't enforced:

- The instructions telling agents not to post, message, buy, delete or change account settings without being asked. They're guidance in the agent's system prompt.
- Anything a program already running on the computer could do. A program running as you can read the token and change the settings file, just as it could read your Chrome profile. One token covers every project, and each connection says which project it's from, so anything holding the token, including an agent with shell access, can act as any project. The settings endpoint checks only the extension's origin, which any local program, including one run by another user account on a shared computer, can fake. And if something else holds port 47222 when the daemon starts, the plugin moves to a temporary port, and agents resumed from before send their token to whatever holds 47222.
- `data:` URLs still run their own scripts. They run in a blank origin, but like any website they can send requests that carry the cookies sites allow on cross-site requests.
- Files in the system temp folder. Snapshot, screenshot, network and recording tools can write files there without asking, and `upload_file` and `evaluate_script` (which ask first while that setting is on) can read anything there, including another project's saved files.
- A busy agent slowing others down. Several tools share one queue in the server, so one agent can hold it for up to 60 seconds a call.
- A tab that opens on its own while an agent's tool is running on one of its tabs, for example one you open by hand at that moment, can be counted as a popup of the agent's tab.
- A new project that takes the name of a deleted one inherits its switch, and until the Chrome DevTools MCP server restarts, its tabs.

## Install

1. **Chrome 144 or later.** Open `chrome://inspect/#remote-debugging` and switch on remote debugging.
2. **The extension.** Open `chrome://extensions`, switch on Developer mode, choose **Load unpacked**, and pick the `extension` folder.
3. **The plugin.** Node.js with `npx` must be on the Paseo daemon's PATH. Add the `plugin` folder as a local plugin in Paseo, then restart the daemon.
4. **Choose projects.** Start an agent in a project so it shows up, then click the extension's toolbar icon and switch the project on. Agents started after that get Chrome.

The first time an agent starts, Chrome asks whether to allow the debugging connection.

## Develop

```sh
cd plugin
npm ci
npm run typecheck
npm test
```

The tests drive a throwaway headless Chrome, never your own, and need network access the first time to download Chrome DevTools MCP.

The extension's ID is fixed by the public `key` in `extension/manifest.json`, so the plugin can trust requests from it. There's no private key in this repo. If you publish the extension to the Chrome Web Store, it gets a new ID, and `TAB_GROUPS_EXTENSION_ORIGIN` in `plugin/server/tab-groups.ts` needs to match.

## License

MIT. See [LICENSE](LICENSE).
