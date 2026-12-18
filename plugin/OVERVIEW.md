Paseo Chrome gives Paseo agents tools to drive the Chrome browser you already use, with your profile, logins, cookies and extensions. Use it for sites that block embedded or automated browsers and only accept a regular Chrome.

The plugin runs one Chrome DevTools MCP 1.12.0 server in auto-connect mode and shares it with every agent through a local endpoint, so Chrome asks you to approve the connection once per daemon start rather than once per agent. The connection opens when the first agent starts.

## Setup

- Chrome 144 or later on the daemon machine.
- Node.js with `npx` on the daemon's PATH. The plugin downloads the MCP package on first start.
- In Chrome, open `chrome://inspect/#remote-debugging` and switch on remote debugging.
- Load the Paseo Chrome extension in Chrome (`chrome://extensions`, Developer mode, Load unpacked). It's where you choose which projects get Chrome and what agents may do, and it puts each project's tabs in their own tab group.

## Settings

All of these are switches in the extension's popup.

- **Projects.** Chrome is off for every project until you switch it on (an update on 2026-12-14 switched every existing project off once; where Agent Chrome runs, agents do their web work there). A project shows up in the list once it has started an agent. Switching a project off applies right away; switching one on applies to agents started after. **Turn on for new projects** decides what projects you haven't seen yet get.
- **Keep agents in their own tabs** (on by default). Agents only see and use tabs their project opened, plus popups those tabs open. Your own tabs and other projects' tabs are hidden from them and refused. Applies right away.
- **Ask before scripts and uploads** (on by default). Running JavaScript in a page and uploading a file need your approval; other Chrome tools run without asking. The approval applies to agents started after you change it. While it's on, `javascript:` URLs and scripts set to run as pages load are refused straight away, so navigation can't be used to get round it.

Whatever the settings, agents can only open web pages (`http`, `https`, `data:` and `about:blank`), not Chrome's own pages, extension pages, `view-source:` or local files.

## What agents get

- A `chrome` MCP server on new agents in projects where Chrome is on.
- No permission prompts for Chrome tools on Claude, Codex and OpenCode agents, including custom providers that extend them, except the ones you've asked to approve. Other providers ask as usual.
- Instructions to use these tools for all browsing instead of Paseo's built-in browser or other browser tools, to work only in tabs they opened, and not to post, message, buy, delete or change settings unless you asked.
- Their tabs go into a tab group named after the Paseo project. Tabs they open from those tabs join the same group.

## Limits

- Agents act in your real browser session, so inside their own tabs they can see and change anything you're logged in to. A page an agent reads can try to talk it into doing something you didn't ask for. The instructions about posting, buying and deleting are guidance, not enforcement.
- The endpoint listens on 127.0.0.1:47222 and needs a token stored in `~/.paseo/real-chrome/token`. Requests from web pages are refused. Settings live in `~/.paseo/real-chrome/settings.json`. Programs running as you on this computer can read the token and change the settings, just as they could read your Chrome profile, and any local program can fake the extension's origin to change settings. One token covers every project, so anything holding it, including an agent with shell access, can act as any project.
- Agents can write files to the system temp folder without asking, and read them back with tools that ask first while scripts and uploads need approval. One agent can hold up the others for up to 60 seconds a call.
- Tab ownership is kept in memory and starts afresh whenever the Chrome DevTools MCP server restarts, so agents can't reach tabs they opened before a restart.
- A tab that opens on its own while an agent's tool is running on one of its tabs can be counted as that agent's popup.
- A blank tab you open yourself at the moment an agent opens one can be grouped with the agent's tabs.
- Google usage statistics for Chrome DevTools MCP are switched off, and so is sending traced URLs to Google's Chrome UX Report.
- If a second Paseo project gets the same name as an existing one, both are listed with their folder added, and they start out switched on or off per **Turn on for new projects**.

## Agent Chrome

A second, separate mode: a Chrome only agents use, with one profile and window per account, so websites can't tell it's automated. It doesn't touch your own Chrome or the mode above. Windows only, on the PCs its accounts file names. Where it runs, every agent gets it and is told to use it for all web work.

- **What it is.** The installed Google Chrome, started by Patchright with settings measured against an untouched Chrome: no automation or debugging bar, `navigator.webdriver` false, nothing left in the page, real window focus. Mouse moves, clicks and the wheel are posted to the window as Windows messages along human paths (SigmaDrift's motor model: Fitts's-law timing, overshoot and correction, tremor, uneven report rate), which Chrome handles like a real mouse. Typing has a person's rhythm, with the odd typo put right in prose. Each account's window has its name in the title ("Agent Chrome - <account>") and its own colour, and several can run side by side.
- **One window per account.** Every page any agent opens on an account is a new tab in that account's one window, in either focus mode; agents sharing an account share its browser. No tab limit. A profile already open in another Chrome (its sign-in shortcut) is refused before Chrome is started. A page's popup that opens in a window of its own (`window.open` with a size or `popup`, a tab with an opener in another window) is moved into the account's window as its showing tab by the helper extension (`chrome.tabs.move`), keeping its opener; Chrome closes the emptied popup window. A normal window opened by hand is left alone.
- **Clean exits.** The plugin's cleanup awaits `closeAll`, which closes each browser with Playwright's `context.close()` (Chrome writes `exit_type` "Normal" and exits in about 0.3 s, inside Paseo's 2 s before it kills a stopping plugin). Before a browser starts, `markCleanExit` sets `profile.exit_type` "Normal" and `exited_cleanly` in the profile's Preferences, so a browser that was killed comes back without the "Restore pages?" window. While that bubble is unanswered Chrome keeps "Crashed" even through a clean close, so without this it came back after every restart. No launch switch is used.
- **Accounts.** A local file, `%LOCALAPPDATA%\AgentChrome\accounts.json`, never in the repo (`plugin/agent-chrome.accounts.example.json` shows the shape). It names the PCs Agent Chrome runs on (`hosts`; the older single `host` still works), each account, the projects that may use it (sidebar names, `*` wildcards) and the sites it should stay signed in to, and optionally `paseoBrowserProjects`. An old `maxTabsPerSite` is ignored. Several PCs can each copy one shared list. Without the file, or on a PC the list leaves out, Agent Chrome is off. A project no account lists gets **scratch**: a profile with no logins, wiped every time it starts, which `autofill_login` refuses and agents are told never to sign in to. A broken file gives every project only scratch. Edits apply to the next call.
- **Focus "never".** For a PC someone works at, `{ "focus": "never" }` in that PC's own `%LOCALAPPDATA%\AgentChrome\settings.json`. Windows are never brought forward: tabs open in the background in the account's window and are switched to by a tiny helper extension (`chrome.tabs.update`, which doesn't activate the window, unlike every DevTools way of switching tabs), mouse paths are posted, presses and the wheel go over DevTools, a tab the helper can't switch to is refused, and `autofill_login` is unavailable (agents hand you the sign-in page with `show_window`, the one deliberate exception to "never brought forward"). After each action the window is stopped flashing, and if it took the foreground while nobody was using the PC, the foreground goes straight back. Measured: input lands in a covered window with the foreground unchanged, including two agents with five tabs in one window, except when an account's browser starts after the PC has been idle (handed back in about 0.15 s). `document.hasFocus()` is false until the first click in a page, then true.
- **Tabs stay open.** Agents never close Agent Chrome tabs; you close them. There's no close tool (`close_page` is refused with that message), and nothing in the plugin closes a page on its own: not account switches, idle time or focus "never". No blank tabs: `use_account` only picks the account, the browser starts with the agent's first page in it, Chrome's startup tab is closed once that page is open, and every tab opens straight at its page. Tabs go only when you close them or Paseo stops (a clean close).
- **Handing a page to you.** When you must act in a page (sign in, 2FA, a CAPTCHA, a check), the agent opens it in Agent Chrome and calls `show_window`, which works in either focus mode: it shows that tab, restores the window if minimised, maximises it if small, brings it to the front and flashes its taskbar button. The reply names the PC, the window and the tab, and the agent asks you in a popup. The tab takes no agent input until the agent reads it again with `take_snapshot` after you say you're done. Bot checks and unexpected sign-in pages send agents down this path.
- **Paseo's built-in browser is off.** Its tabs sit in a pane you often can't see. Wherever Agent Chrome runs, new Claude agents don't get Paseo's `browser_*` tools at all (Claude Code's `disallowedTools`, set through the agent's provider options and kept across restarts); agents on other providers are told not to use them. A project listed under `paseoBrowserProjects` in the accounts list keeps them, for use only when you ask.
- **Sign-in health.** `account_health` (read-only) says per account whether key sites (well-known ones such as Google, Microsoft, Slack and GitHub, and the account's `sites`) still look signed in, from cookie names and expiry dates only, read from a copy while the profile is closed. The plugin runs the check after the daemon starts and daily, into `%LOCALAPPDATA%\AgentChrome\health.json`.
- **Signing in.** `plugin\scripts\agent-chrome-shortcuts.ps1` makes a Start menu shortcut per account that opens the profile as plain Chrome. Sign in there, and to 1Password from the Chrome Web Store, then close the window; agents can't open a profile while that window is open.
- **What agents get.** An `agent_chrome` MCP server on every agent where Agent Chrome runs: `list_accounts`, `use_account`, and tools shaped like the chrome ones (`new_page` takes an optional `account`), plus `scroll`, `click_at`, `drag`, `scroll_at`, `autofill_login`, `show_window` and `account_health`. Refs inside frames (`f1e3`, out-of-process frames and open shadow roots included) work in every tool that takes a uid. `click_at`, `drag` and `scroll_at` take CSS pixels in the visible page (screenshots are captured at CSS scale to match) and use the same input paths as `click` and `scroll`, except that a drag on focus "never" goes over DevTools from press to release. There are no touch events. `click` refuses an element something else covers, naming what's on top. No tool caps an account's tabs. If you also switch the everyday Chrome on for a project, its agents are told to use it only when you ask or a login is missing from Agent Chrome.
- **Rules agents work under.**
  - Passwords are never typed; `autofill_login` has 1Password fill the login.
  - A bot check stops input on that tab; the agent brings it to you with `show_window` and asks you to solve it, and never uses a solving service.
  - Pages settle after loading, reading takes time in proportion to the text, and actions have idle gaps between them. Agents are told not to hammer sites.
  - Screenshots show only what's on screen.
  - Keep-to-own-tabs and ask-before-scripts apply; only web pages open; agents leave their tabs open for you to close.
  - `evaluate_script` runs in an isolated world unless `mainWorld` is set (the page's own world, which pages can detect), in the frame of its element refs or the one named by `frame`; console tools explain they aren't available.
- **The PC.** View it with Moonlight/Sunshine rather than Remote Desktop, keep a monitor or dummy plug attached and agent windows visible, update Chrome and Patchright together, and use the home connection with no VPN or proxy.
- **Windows.** A minimised window is restored before acting, or the action is refused. By default the window is brought to the front before acting, which takes the focus on that desktop; focus "never" avoids that. Actions on one account run one at a time.
- **Limits.**
  - IP reputation and behaviour still count.
  - Profiles on one PC share a device fingerprint, so sites can link the accounts to one computer.
  - Coordinates were tested at 100% scaling on one monitor; the real mouse over an agent window mixes in.
  - Untested: 1Password autofill on a signed-in 1Password, Fingerprint.com's full model, Akamai's sensor validation and long sessions.
  - Nothing is invisible to every site.
