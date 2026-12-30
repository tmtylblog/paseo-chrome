# Paseo Chrome

A Paseo plugin that lets your agents drive the Chrome you already use, with your logins, cookies and extensions, through [Chrome DevTools MCP](https://github.com/ChromeDevTools/chrome-devtools-mcp). It's for sites that block embedded or automated browsers and only accept a regular Chrome.

It comes in two parts:

- **`plugin/`**: the Paseo plugin. It runs one Chrome DevTools MCP server, shares it with your agents through a local endpoint, and enforces your settings.
- **`extension/`**: the Paseo Chrome extension. Its popup is where you switch things on and off, and it puts each project's tabs in their own tab group.

![The extension popup](docs/popup.png)

The plugin also has a second, separate mode, **[Agent Chrome](#agent-chrome)**: a Chrome that only agents use, with one window per account, built so websites can't tell it's automated. It doesn't touch your own Chrome. Where Agent Chrome runs, it's where agents do all their web work, and your everyday Chrome is off for every project until you switch it on for one.

## What this can access

Read this before you install it.

An agent with these tools is using **your** browser session. In the tabs it opens it can read anything you're logged in to, click, type, and submit forms as you. A web page it reads can try to talk it into doing something you didn't ask for (prompt injection). The plugin limits how far that can go, but it can't make a signed-in browser safe to hand to an agent that's reading untrusted pages.

What's enforced:

| Setting | Default | What it does |
| --- | --- | --- |
| Per-project switch | Off | Chrome is only added to agents in projects you switch on. Switching a project off refuses its agents' calls straight away. An update on 2026-12-14 switched every existing project off once, and new projects with it; your choices after that stick. |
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

- Google's ad screens (Google Ads, Ad Manager, AdSense, AdMob, Campaign Manager 360, Display & Video 360, Search Ads 360, Authorized Buyers) are refused, here and in Agent Chrome, because Google's platform policies ban AI agents there from January 2027. An agent can't open one, and no tool works in a tab that's on one, whoever opened it. If a redirect, a click or a script leads there, the agent gets the refusal instead of the page, and a tab it opened itself is emptied. Your own use of these pages isn't affected. The list is in `plugin/server/ad-screens.ts`. Browsers the plugin does not control (Claude in Chrome, Claude's own, Paseo's, Playwright's) need the hook in `hooks/`: `node hooks/install.mjs` adds it to every Claude settings file on the PC, `--check` only says what it would change and `--undo` takes it out. It refuses going to such a page, but can't see a click on a link that leads there.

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

## Agent Chrome

A second browser for agents only, next to the mode above, which it doesn't change. Nobody browses in it by hand. Each account has its own Chrome profile, window, logins and theme colour, and several can be open side by side, for example one web app signed in as two different people at once.

**One window per account.** An account's browser opens one window, and every page any agent opens on that account after that is a new tab in it, in either focus mode. Agents sharing an account share its browser and window. There's no limit on tabs, but free ones are reused first (see [Tabs belong to sessions](#tabs-belong-to-sessions)). If a profile is already open in another Chrome (from its sign-in shortcut, say), Agent Chrome doesn't try to start it, and the agent is told to ask you to close that window.

**Popups become tabs.** A page's popup that opens in a window of its own (a `window.open` with a size, which is how sign-in and "open in a small window" popups work) is moved into the account's window as a tab and becomes its showing tab. It keeps its link to the page that opened it, so sign-in popups still report back. Links that open a new tab were already tabs in the same window. The helper extension (see focus "never" below) does the move with Chrome's `chrome.tabs.move`, since DevTools can't move tabs between windows. Nothing is closed: Chrome closes the emptied popup window by itself. A normal window you open yourself (Ctrl+N) is left alone. With focus "never", Chrome's popup window still flashes once as it appears, as before, then goes.

**No "Restore pages?" window.** Agent Chrome closes each account's browser cleanly when Paseo stops or restarts. If a browser is killed instead (Paseo killed from Task Manager, a crash), Chrome would come back with its "Restore pages?" bubble, a separate window of its own. So before starting a browser, Agent Chrome marks the profile's last session as ended cleanly (`profile.exit_type` in its Preferences file). Chrome's own restoring of old tabs isn't used: the plugin keeps its own list.

It's the real Google Chrome installed on the PC, started by [Patchright](https://github.com/Kaliiiiiiiiii-Vinyzu/patchright-nodejs) (a patched Playwright) with settings measured against an untouched Chrome:

- No "controlled by automated test software" or debugging bar, and `navigator.webdriver` is false.
- Nothing automation leaves behind is visible to the page.
- Mouse moves, clicks and scrolling are posted to the account's window as Windows messages, so Chrome treats them like a real mouse.
- Mouse paths follow [SigmaDrift](https://github.com/ck0i/SigmaDrift)'s motor model (MIT): Fitts's-law durations, bell-shaped speed, the odd overshoot and correction, hand drift and tremor, uneven report rate.
- Typing has a person's rhythm, with the odd typo put right.

In testing, Agent Chrome got the same result as an untouched Chrome on Fingerprint.com's demo, Pixelscan, a PerimeterX site and a Kasada site, and the debugging-based mode above was caught by all four.

Windows only, on the PCs named in its accounts file.

### Accounts and who can use them

Accounts live in a local file on each Agent Chrome PC, `%LOCALAPPDATA%\AgentChrome\accounts.json`. It's never in this repo, since it names your accounts and projects. Copy [`plugin/agent-chrome.accounts.example.json`](plugin/agent-chrome.accounts.example.json) there and fill it in. With several PCs, keep one copy somewhere they all reach and have each PC copy it over (keeping its last copy when the shared one can't be read), so they share one list:

- `hosts`: the computer names of the PCs Agent Chrome runs on. On any other PC that has the file, Agent Chrome stays off and says where it runs, so one shared list is also each PC's off switch. Leave it out to run on every PC that has the file. The older single `host` still works. A PC without the file has no Agent Chrome at all.
- `accounts`: each account's `name`, window `color`, the `projects` that may use it, and optionally the `sites` it should stay signed in to (for `account_health`). Projects are the names Paseo shows in its sidebar; `*` matches anything and case doesn't matter. Names only: no passwords or cookies go in this file.
- `keepOpen` (optional): sites that always keep a tab open, as host names with an optional path, such as `play.google.com/console`. Leave it out for the usual ones.
- `tabsFolder` (optional): a folder each PC writes its list of open tabs to.
- `downloadsFolder` (optional): the folder every PC saves downloads in.
- `paseoBrowserProjects` (optional): projects whose new agents keep Paseo's built-in browser tools (see **Paseo's built-in browser is off** below). Leave it out and they're off everywhere Agent Chrome runs.

A project no account lists gets **scratch**: a profile with no logins, shared by all such projects and wiped every time its browser starts. So does every project if the file can't be read, which hands out no account. `scratch` is reserved as an account name.

Edits apply to the next tool call. Profiles live in `%LOCALAPPDATA%\AgentChrome\Profiles\<account>`.

### A PC someone works at: focus "never"

Normally Agent Chrome brings the account's window to the front before acting, so the page sees real focus. On a PC someone uses, put `{ "focus": "never" }` in that PC's own `%LOCALAPPDATA%\AgentChrome\settings.json` (not the shared accounts list). Then:

- Tabs open in the background in the account's one window, through DevTools. To act in a tab, the plugin makes it the showing tab with a tiny helper extension it loads into each account's browser. The extension calls Chrome's `chrome.tabs.update`, which switches the tab strip without activating the window. Every DevTools way of switching tabs also activates the window, so Chrome asks Windows for the foreground. Measured, each one flashed the window in the taskbar, and Windows grants that request when nobody has used the PC for a while. The helper has no content scripts and nothing a page can reach, so pages can't see it. It's loaded on every PC (so switching a PC to "never" needs no restart) and stays in each profile's extension list as "Agent Chrome tabs", which you'll also see when you open a profile from its shortcut; leave it there. If it ever fails, an action on a tab that isn't showing is refused and the agent is told to ask you to click that tab. Nothing calls Windows to activate a window.
- Mouse paths are still posted to the window. Presses and the wheel go over DevTools at the same spot: a posted press makes Chrome take the foreground, and a posted wheel goes to whatever window is under the pointer, which may be yours. A `drag` goes over DevTools from press to release (press, moves with the button held, release), because a DevTools press followed by posted moves isn't a drag to Chrome. Keys always went over DevTools. A minimised window is restored without being activated.
- After each action the plugin stops the window flashing in the taskbar. If an Agent Chrome window took the foreground anyway while nobody had touched the keyboard or mouse since the action began, the plugin hands it straight back.
- `autofill_login` is refused, since 1Password's shortcut needs keyboard focus. Browser and extension shortcuts can't be sent over DevTools. Agents are told to hand you the sign-in page with `show_window` (below), which does bring a window forward on these PCs too, because it's a deliberate handoff.
- `document.hasFocus()` is false in a page until the agent first clicks in it, then true, although the window never comes to the front. A page can tell its window isn't the active one in other ways too, so this mode is a little easier to spot than the default.
- Measured on a real display: clicks, typing and scrolling all landed in a covered window and the foreground never moved. With two agents opening five tabs on one account at once and then clicking in each in turn, there was one window, five tabs, every tab was switched to, and the window never flashed or took the foreground. The one exception is starting an account's browser, once per Paseo run. If you haven't used the PC for a while, Windows lets Chrome's first window take the foreground, and the plugin hands it back in about 0.15 seconds. While you're working, Windows doesn't let it.
- A missing settings file means the default ("front"); one that can't be read is treated as "never".

### Tabs belong to sessions

A tab stays open as long as the Paseo session that opened it does. Agents don't close tabs; the plugin looks after them.

- **Reuse first.** `new_page` uses a free tab before opening another: the agent's own tab on that page, another free one of its session there, the account's shared tab for a keep-open site, or one left on that site by a session that has ended. It loads the page fresh, and the reply says which tab it used. `newTab: true` always opens another.
- **One session at a time.** A tab another session is using is refused. While that session is open, others may look at its tab but not use it, however long it's been idle. Agents in one session share its tabs, but have to look (`take_snapshot`) before acting in one another agent has used since.
- **Keep-open sites.** Consoles that are a chore to sign in to keep one tab per account that never sleeps or closes and that every session shares: Google Cloud, the Google Workspace admin console, the Google Play console, Apple Developer and App Store Connect. `keepOpen` in the accounts file replaces that list. If two sessions need one at once a spare opens, and it goes when its session does.
- **Sleep.** A tab nobody has used for 30 minutes is put to sleep: it stays in the tab strip, its memory is freed, and it loads again when it's next used. Not the tab that's showing, one that's playing sound, or one with something typed or unsaved in it.
- **Closing.** A tab is closed about 10 minutes after its session is archived. If it has something unsaved in it, that's put off until a day after it was last used. Agents made before sessions were tracked can't be followed, so their tabs are only closed after a week unused.
- **Yours are left alone.** Tabs you open yourself, and ones handed to you with `show_window`, are never reused, put to sleep or closed.
- **Restarts.** The list is saved, so after a Paseo restart each session still has its tabs under the same IDs, and each opens again when it's next used. Keep-open sites open as soon as their account's browser does. Closing an account's window yourself works the same way. Tabs you opened by hand don't come back.
- **Sign-ins.** Some sites sign you in only until the browser closes. Agent Chrome's browsers close with every Paseo restart, so before a browser starts, those cookies are marked in the closed profile as lasting 30 days (only their expiry; values are never read). A site can still end a sign-in itself, and closing the account's window with its X makes Chrome drop the ones made since that browser last started, before the plugin can keep them. Ones that have been through a restart survive that too.
- **No blank tabs.** `use_account` only picks the account; its browser starts with the agent's first page, and every tab opens straight at its page. A page that opens an alert while it loads is held for `handle_dialog`.

The waiting times are in `plugin/server/agent-chrome/tab-policy.ts`.

**Several PCs.** Each PC has its own browsers, sign-ins and tabs. With `tabsFolder` in the accounts file set to a folder they all reach, each PC writes its list there as `<PC>.json` about once a minute: title, site and path, project, session, and whether it's in use, idle, asleep or yours. Parameters, sign-in details and long codes are left out of addresses, and tabs you opened yourself are listed by site only.

### 1Password in every browser

Every Agent Chrome browser has 1Password's extension. Install it from the Chrome Web Store in at least one account on the PC; when a browser starts without it, the plugin gives it a copy of the newest one it finds in the other accounts (its program files only, never anything about who is signed in). An account that gets it this way still has to be signed in to 1Password once.

The scratch profile gets it each time it starts, **for you only**: if 1Password's desktop app is unlocked, the extension may connect to it by itself. In scratch, `autofill_login` is refused, agents are told not to use 1Password, and its menus are taken off the page before each thing an agent does. That's a strong guard rather than a guarantee.

### Downloads

Everything downloaded in Agent Chrome, by an agent or by you, is saved under its own name in one folder: `downloadsFolder` in the accounts file, which can be a folder all your PCs reach, or `Downloads\Paseo Browser Downloads` on the PC if that isn't set. Chrome saves them there itself, so its own Downloads list and "Show in folder" are right too; if Chrome asks whether to keep a file, only you can answer, in that window. (Patchright would otherwise keep downloads under random names in a temporary folder and delete them when the browser closes.)

- Nothing is overwritten: a second `invoice.pdf` becomes `invoice (1).pdf`, also when two PCs save one at the same moment. A file only appears once it's complete.
- If the folder can't be reached, the file waits in `%LOCALAPPDATA%\AgentChrome\Downloads` and is moved within a minute of the folder being back; Chrome's own list then shows it under a random name as "Deleted". If the folder goes away while a browser is open, the first download fails and the agent is told to try again.
- The agent whose tab it came from gets the file's path in its next reply. An address that turns out to be a file downloads it.
- A download still running when Paseo stops or the browser is closed is lost.
- Every account and project shares the folder, so anyone who can open it can see all of them. Files come from websites: treat them as untrusted.

### Handing a page to you: show_window

When you have to do something in a page yourself (sign in, a 2FA code, a CAPTCHA, or checking something), the agent opens that page in Agent Chrome and calls `show_window`. It works on every PC, focus "never" included.

- It makes the tab the showing one, restores the window if it's minimised, maximises it if it covers under 60% of the screen across or down, brings it to the front and flashes its taskbar button. If Windows won't let it take the front, the flashing button is still there to click.
- Its reply gives the PC's name, the window ("Agent Chrome - <account>") and the tab's title. The agent then asks you in a popup, naming them, with Done / Not now options.
- Until then, the tab takes no clicks, typing or navigation from agents. The agent reads the page again with `take_snapshot` once you say you're done, and carries on. This is a guard against carrying straight on, not a lock: the agent decides when to read the page again.
- On a focus "never" PC, the usual "give the foreground back" step is skipped for that window, including for an action that was still finishing when the window was shown.
- Bot checks and sites that unexpectedly want a sign-in now tell the agent to do exactly this.

### Paseo's built-in browser is off

Paseo has its own browser tools (`browser_new_tab` and the rest), whose tabs sit in a pane of the agent's workspace that you often can't see and that can't be brought to the front. Wherever Agent Chrome runs, the plugin takes those tools away from every new Claude agent: it sets Claude Code's `disallowedTools` for them through the agent's provider options, so the agent doesn't have them at all. Paseo stores the setting with the agent, so it still applies after a restart. Agents made before this change keep the tools until they're recreated, but their guidance already sends web work to Agent Chrome. Agents on other providers (Codex and the like) don't accept that option, so they're told firmly not to use Paseo's browser unless you ask.

To let a project use Paseo's browser after all, add it to `paseoBrowserProjects` in the accounts list (same patterns as an account's `projects`); new agents in that project then keep the tools and are told to use them only when you ask. Paseo's own setting `tools.groups.browser: false` in its config switches the tools off for every agent and provider on a PC, if you ever want that instead.

### Checking sign-ins: account_health

`account_health` (read-only) reports, per account on this PC, whether key sites still look signed in. That covers sites whose sign-in cookie it knows by name (Google, Microsoft, Slack, GitHub, LinkedIn, X, Instagram, TikTok, Pinterest, Claude and Amazon Seller Central) and each account's `sites`; for a listed site it doesn't know, any cookie whose name looks like a session counts. It reads only cookie names and expiry dates, never values, from a copy of the profile's cookie database, and only while the profile is closed. Open profiles show the last check. The plugin runs the same check a couple of minutes after the daemon starts and then daily, and writes it to `%LOCALAPPDATA%\AgentChrome\health.json`, which you can collect from several PCs. A listed site that isn't signed in is marked `EXPECTED SIGNED IN`. A cookie can look valid after the site has ended the session, so "signed in" means "probably".

### Setting up the Agent Chrome PC

- **View it with Moonlight/Sunshine, not Remote Desktop.** Remote Desktop swaps in its own display and graphics, which changes what pages see (screen, GPU), so a desktop you've viewed over RDP no longer looks like an ordinary PC.
- **Keep a monitor or an HDMI dummy plug attached,** so Windows always has a real display and GPU.
- **Keep agent windows visible:** not minimised (Agent Chrome restores them, but it shows). With focus "never" they can be behind other windows, but not minimised for long.
- **Update Chrome and Patchright together.** Patchright is pinned in `plugin/package.json`; when Chrome updates, check Patchright has a matching release.
- **Use the home connection,** with no VPN or proxy.

### First-run steps (once per account)

1. Restart Paseo after the update reaches the PC, so the plugin prepares the profiles.
2. Make the sign-in shortcuts: `powershell -ExecutionPolicy Bypass -File plugin\scripts\agent-chrome-shortcuts.ps1` (add `-Desktop` for desktop shortcuts too). They appear in the Start menu under **Agent Chrome**.
3. Open **Agent Chrome - &lt;account&gt;**. This is plain Chrome with no automation attached. Sign in to the sites the account needs. Several mail accounts in one profile use Google's and Microsoft's own account switchers.
4. In the same window, install 1Password from the Chrome Web Store and sign it in to the vault agents may use for that account.
5. Close the window. Agents can't open a profile while a window from its shortcut is open, and they'll say so.

Logins stay in the profile. Google ties its Windows sessions to the device, so profiles can't be copied to another PC.

### What agents get

- An `agent_chrome` MCP server on every new agent on a PC where Agent Chrome runs, with guidance to use it for all web work and naming the project's accounts (or explaining scratch). It's preapproved like the chrome tools, and **Ask before scripts and uploads** applies to it too. If you switch your everyday Chrome on for a project, its agents are told to use it only when you ask for it, or when a task needs a login none of the project's accounts has.
- `list_accounts` and `use_account`, and tools shaped like the chrome ones: `list_pages`, `new_page` (takes an optional `account`), `navigate_page`, `take_snapshot`, `take_screenshot`, `click`, `hover`, `fill`, `type_text`, `press_key`, `scroll`, `wait_for`, `handle_dialog`, `evaluate_script`, `upload_file`, `autofill_login`, `show_window` and `account_health`.
- `click_at`, `drag` and `scroll_at` act at a spot in the page (CSS pixels from its top-left corner, the same as pixels in `take_screenshot`, which captures at CSS scale) for canvases, videos and streamed screens such as BrowserStack's devices. They use the same input as `click` and `scroll`: by default the moves, press, held-button moves, release and wheel are all posted to the window; on focus "never" the paths are posted and the press and wheel go over DevTools, and a drag goes over DevTools throughout. Points are mapped to the screen with the page's `devicePixelRatio`, so Windows scaling and page zoom are allowed for. A point outside the visible page is refused. There are no touch events: streamed devices take mouse input.
- Elements inside frames have refs like `f1e3` in `take_snapshot`, including cross-site frames running in their own process and open shadow roots. `click`, `fill`, `hover`, `upload_file`, `scroll` and `take_screenshot` take them like any other ref. `type_text` and `press_key` go to whatever has focus, frames included, and `type_text` looks through every frame and shadow root for a password field before typing.
- `evaluate_script` runs in an isolated world by default: it sees the DOM but not the page's variables, and leaves no trace. `mainWorld: true` runs it in the page's own world, where it sees the page's variables but can be noticed. It runs in the frame of the refs passed in `args`, or in the frame named by `frame` (its name attribute, or its number among the page's frames), or else the top page.
- `click` refuses an element that something else is covering at the spot it would press (an open panel or overlay), names what's on top, and doesn't move the mouse there. The check runs in the isolated world, in the element's own frame and through shadow roots.
- No tool limits how many tabs an account has open; `new_page` reuses free ones and reminds an agent that has five or more.

### A browser per session

You can pick the browser for one Paseo session (workspace) instead of the whole project. Another plugin (the folder tree) stores the pick in the workspace's metadata, and Paseo Chrome reads it when an agent is created there. It needs Paseo 0.21.6 or later; on older hosts, or if the metadata can't be read, agents get the project's default.

| `paseo-chrome.browser` | What agents in the session get |
| --- | --- |
| absent, or anything else | The project's default, as before |
| `everyday` | Only your everyday Chrome, even if it's switched off for the project, with the guidance to use it for all web work. No Agent Chrome. |
| `account:<name>` | Agent Chrome with only that account, even one whose list leaves the project out. No everyday Chrome. An unknown name gets the project's default. |
| `scratch` | Agent Chrome with only the scratch profile. No everyday Chrome. |

After deciding, the plugin writes what it applied to `paseo-chrome.applied` on the workspace, for the folder tree to show: the same values, or `project:<accounts>` / `everyday+project:<accounts>` (comma separated) when the project's default applied, or `none` when no browser tools were added. The choice also holds for agents already running in the session, from their next browser call: Agent Chrome is kept to the new account, the agent is told once that its browser changed, and `paseo-chrome.applied` is updated. Two limits: an agent keeps the tools it was started with, so one started without the everyday Chrome can't get it later (it's told to say so), and agents made before 25 December 2026 don't say which session they're in, so they stay on what they started with.

What's enforced:

- **Account access.** A project only reaches accounts whose list includes it, checked on every call. A broken accounts file gives every project only scratch, not everything. A session you set to one account (see [A browser per session](#a-browser-per-session)) reaches only that account, also checked on every call.
- **Scratch holds no logins.** It's wiped every time it starts, `autofill_login` refuses it, it has no sign-in shortcut, and agents are told never to sign in or enter personal details there. That last part is guidance: an agent could still type into a sign-in form, and the login would last until scratch next starts.
- **Signing in.** Passwords are never typed: `fill` and `type_text` refuse password fields. `autofill_login` clicks into the login field and presses 1Password's autofill shortcut (`Ctrl+\`) as real keyboard input.
- **Bot checks.** When a page shows a CAPTCHA, Turnstile, press-and-hold or similar check, input on that tab is refused. The agent is told to stop, bring the window to you with `show_window`, and ask you in a popup to solve it, naming the PC and the window; it must never use a solving service.
- **A person's pace.**
  - Pages get a moment to settle after loading.
  - After a snapshot, the next action waits for a reading time in proportion to the text.
  - Actions have idle gaps between them, and elements are scrolled into view with the wheel before clicking.
  - Agents are told not to hammer sites: one thing at a time, no rapid repeats.
  - Typos are only made in prose, never in emails, URLs, codes, numbers or when an agent asks for `exact`.
- **Screenshots** show only what's on screen. Full-page screenshots resize the page, which sites can notice, so there aren't any.
- **Tabs and pages.** **Keep agents in their own tabs** applies: projects sharing an account only see and use the tabs they opened, and popups from them. A free tab can pass to another project (a keep-open site's, or one whose session has ended); its back history is cleared and its old address isn't shown. Agents can only open web pages (`http`, `https`, `data:`, `about:blank`). Agents can't close tabs; the plugin does (see [Tabs belong to sessions](#tabs-belong-to-sessions)).
- **Windows.** A minimised window is restored before any action. If it won't restore, the action is refused. Actions on one account's window run one at a time. With focus "never", see above.
- **Console.** Console tools answer with a clear error: Agent Chrome never switches on the console DevTools uses, because that's one of the things sites detect.

### What it can't promise

Nothing is invisible to every site. Measured and known:

- **IP and behaviour still count.** Some sites challenged an untouched Chrome on the same IP too. Agent Chrome can't do better than the IP and the account's history allow, and an agent acting faster or more regularly than a person can still be spotted.
- **Profiles on one PC share a device fingerprint.** Fingerprint.com gave two different profiles the same visitor ID, so sites that fingerprint devices can tell that two accounts are used from the same computer.
- **Bringing a window forward takes the focus on that PC's desktop.** By default Agent Chrome puts the account's window in front before acting, so the page sees real focus. On a desktop someone is using, that interrupts them, so use focus "never" there. `autofill_login` sends real keystrokes, so typing on that PC at the same moment would mix in.
- **The window has to stay where Windows can draw it.** Coordinates are worked out from the window's position and the screen's scaling; this was tested at 100% on one monitor. If someone moves the real mouse over an agent's window, that movement mixes in.
- **Choosing an option in a select box** sets it directly (the mouse goes to the box, but Chrome's own dropdown isn't used), so the page sees a scripted change event there.
- **Smaller things:** console messages aren't available.
- **Not tested:**
  - Fingerprint.com's full model (only its reduced public demo).
  - Akamai's sensor validation against an untouched Chrome.
  - Long sessions, other monitors and scaling.
  - 1Password's autofill on a signed-in 1Password. The shortcut reaches the window, but it hasn't been checked filling a real login.

## Develop

```sh
cd plugin
npm ci
npm run typecheck
npm test
```

The tests drive a throwaway headless Chrome, never your own, and need network access the first time to download Chrome DevTools MCP. Agent Chrome's tests run Patchright against the installed Google Chrome, headless and on temporary profiles; its Windows-message input and focus "never" are checked by hand on a real display, since they need visible windows.

The extension's ID is fixed by the public `key` in `extension/manifest.json`, so the plugin can trust requests from it. There's no private key in this repo. If you publish the extension to the Chrome Web Store, it gets a new ID, and `TAB_GROUPS_EXTENSION_ORIGIN` in `plugin/server/tab-groups.ts` needs to match.

## License

MIT. See [LICENSE](LICENSE).
