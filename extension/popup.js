// Settings for the Paseo Chrome plugin. They live with the plugin on the Paseo daemon, so this popup
// only shows and changes them.

const SETTINGS_URL = "http://127.0.0.1:47222/settings";

const status = document.getElementById("status");
const settingsView = document.getElementById("settings");
const projectList = document.getElementById("projects");
const noProjects = document.getElementById("no-projects");

for (const input of document.querySelectorAll("[data-flag]")) {
  input.addEventListener("change", () => save({ [input.dataset.flag]: input.checked }, input));
}

load();

async function load() {
  try {
    render(await post({}));
  } catch {
    showError("Can't reach Paseo. Check that the daemon is running with the Paseo Chrome plugin.");
  }
}

async function save(patch, input) {
  input.disabled = true;
  try {
    render(await post(patch));
  } catch {
    input.checked = !input.checked;
    showError("Couldn't save that change. Check that Paseo is running.");
  } finally {
    input.disabled = false;
  }
}

// Always POST: Paseo checks the request comes from this extension, and Chrome only says so on POSTs.
// An empty patch just reads the settings.
async function post(patch) {
  const response = await fetch(SETTINGS_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(patch),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

function render(settings) {
  status.textContent = "Connected to Paseo on this computer.";
  status.classList.remove("error");
  settingsView.hidden = false;

  for (const input of document.querySelectorAll("[data-flag]")) {
    input.checked = Boolean(settings[input.dataset.flag]);
  }

  const projects = Object.entries(settings.projects ?? {}).sort(([a], [b]) =>
    a.localeCompare(b, undefined, { sensitivity: "base" }),
  );
  noProjects.hidden = projects.length > 0;
  projectList.replaceChildren(...projects.map(([name, enabled]) => projectRow(name, enabled)));
}

function projectRow(name, enabled) {
  const item = document.createElement("li");
  const label = document.createElement("label");
  label.className = "row";
  const text = document.createElement("span");
  const title = document.createElement("strong");
  title.textContent = name;
  title.title = name;
  text.append(title);
  const input = document.createElement("input");
  input.type = "checkbox";
  input.setAttribute("role", "switch");
  input.setAttribute("aria-label", `Chrome for ${name}`);
  input.checked = enabled;
  input.addEventListener("change", () => save({ projects: { [name]: input.checked } }, input));
  label.append(text, input);
  item.append(label);
  return item;
}

function showError(message) {
  status.textContent = message;
  status.classList.add("error");
}
