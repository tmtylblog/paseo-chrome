Real Chrome gives Paseo agents tools to drive the Chrome browser you already use, with your profile, logins, cookies and extensions. Use it for sites that block embedded or automated browsers and only accept a regular Chrome.

The plugin runs one Chrome DevTools MCP 1.12.0 server in auto-connect mode and shares it with every agent through a local endpoint, so Chrome asks you to approve the connection once per daemon start rather than once per agent. The connection opens when the first agent starts.

## Setup

- Chrome 144 or later on the daemon machine.
- Node.js with `npx` on the daemon's PATH. The plugin downloads the MCP package on first start.
- In Chrome, open `chrome://inspect/#remote-debugging` and switch on remote debugging.
- Load the Paseo Real Chrome extension in Chrome (`chrome://extensions`, Developer mode, Load unpacked). It's where you choose which projects get Chrome and what agents may do, and it puts each project's tabs in their own tab group.

## Settings

All of these are switches in the extension's popup.

- **Projects.** Chrome is off for every project until you switch it on. A project shows up in the list once it has started an agent. Switching a project off applies right away; switching one on applies to agents started after. **Turn on for new projects** decides what projects you haven't seen yet get.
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
