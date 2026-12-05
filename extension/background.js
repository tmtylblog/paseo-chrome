// Groups tabs that Paseo agents open, one tab group per project, so they stay apart from your own
// tabs. The Paseo Chrome plugin tells us which project each agent-opened tab belongs to.

const CLAIM_URL = "http://127.0.0.1:47222/tab-groups/claim";
const COLORS = ["blue", "red", "yellow", "green", "pink", "purple", "cyan", "orange"];
const GROUPS_KEY = "paseoGroupIds";

// Grouping is serialised so two tabs from one project can't each create a group.
let queue = Promise.resolve();

chrome.tabs.onCreated.addListener((tab) => {
  queue = queue
    .then(() => groupNewTab(tab))
    .catch((error) => console.warn("Paseo tab grouping failed", error));
});

async function groupNewTab(tab) {
  const fromOpener = await openerPaseoGroup(tab);
  if (fromOpener !== null) {
    // Popups and links an agent opens from its own tabs stay with that project.
    await chrome.tabs.group({ groupId: fromOpener, tabIds: [tab.id] });
    return;
  }

  // Agents open blank tabs and then navigate. New Tab pages and links have other URLs.
  const url = tab.pendingUrl || tab.url || "";
  if (tab.openerTabId !== undefined || (url !== "" && url !== "about:blank")) return;

  const project = await claimProject();
  if (!project) return;
  await addToProjectGroup(tab, project);
}

async function openerPaseoGroup(tab) {
  if (tab.openerTabId === undefined) return null;
  const opener = await chrome.tabs.get(tab.openerTabId).catch(() => null);
  if (!opener || opener.groupId === chrome.tabGroups.TAB_GROUP_ID_NONE) return null;
  const groupIds = await paseoGroupIds();
  return groupIds.includes(opener.groupId) ? opener.groupId : null;
}

async function claimProject() {
  try {
    const response = await fetch(CLAIM_URL, { method: "POST" });
    if (!response.ok) return null;
    const { project } = await response.json();
    return typeof project === "string" && project ? project : null;
  } catch {
    // Paseo isn't running on this machine.
    return null;
  }
}

async function addToProjectGroup(tab, project) {
  const [existing] = await chrome.tabGroups.query({ windowId: tab.windowId, title: project });
  if (existing) {
    await chrome.tabs.group({ groupId: existing.id, tabIds: [tab.id] });
    await rememberGroup(existing.id);
    return;
  }

  const groupId = await chrome.tabs.group({ tabIds: [tab.id], createProperties: { windowId: tab.windowId } });
  await chrome.tabGroups.update(groupId, { title: project, color: colorFor(project) });
  await rememberGroup(groupId);
}

function colorFor(project) {
  let hash = 0;
  for (const char of project) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return COLORS[hash % COLORS.length];
}

async function paseoGroupIds() {
  const stored = await chrome.storage.session.get(GROUPS_KEY);
  return stored[GROUPS_KEY] ?? [];
}

async function rememberGroup(groupId) {
  const groupIds = await paseoGroupIds();
  if (!groupIds.includes(groupId)) {
    await chrome.storage.session.set({ [GROUPS_KEY]: [...groupIds, groupId] });
  }
}
