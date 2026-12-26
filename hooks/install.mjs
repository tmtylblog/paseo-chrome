// Adds the block-ad-screens hook to every Claude settings file on this PC, or takes it out again.
//   node install.mjs --check   says what it would do, changes nothing
//   node install.mjs           adds it, after a backup next to each file it changes
//   node install.mjs --undo    takes only this hook out
// Each file's other settings stay as they are. Running it again changes nothing.
import { copyFileSync, existsSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { MATCHER } from "./block-ad-screens.mjs";

const NAME = "block-ad-screens.mjs";
const script = fileURLToPath(new URL(NAME, import.meta.url)).replaceAll("\\", "/");
const home = process.env.HOOK_TEST_HOME ?? homedir();
const undo = process.argv.includes("--undo");
const check = process.argv.includes("--check");

const accounts = join(home, ".claude-accounts");
const folders = [join(home, ".claude"), ...(existsSync(accounts) ? readdirSync(accounts).filter((name) => !name.startsWith("_")).map((name) => join(accounts, name)).filter((path) => statSync(path).isDirectory()) : [])];
const entry = { matcher: MATCHER, hooks: [{ type: "command", command: `node "${script}"`, timeout: 20 }] };
const stamp = new Date().toISOString().replace(/[-:]/g, "").slice(0, 15);

let failed = false;
for (const folder of folders) {
  const file = join(folder, "settings.json");
  const isNew = !existsSync(file);
  if (isNew && undo) continue;
  try {
    // An account without settings of its own gets a file with just this.
    const settings = isNew ? {} : JSON.parse(readFileSync(file, "utf8"));
    const others = (settings.hooks?.PreToolUse ?? []).filter((group) => !(group.hooks ?? []).some((hook) => String(hook.command).includes(NAME)));
    const next = structuredClone(settings);
    const groups = undo ? others : [...others, entry];
    if (groups.length || settings.hooks?.PreToolUse) next.hooks = { ...next.hooks, PreToolUse: groups };
    if (JSON.stringify(next) === JSON.stringify(settings)) {
      console.log(`already right: ${file}`);
      continue;
    }
    if (check) {
      console.log(`would ${isNew ? "create" : "change"}: ${file}`);
      continue;
    }
    if (!isNew) copyFileSync(file, `${file}.bak-${stamp}-ad-screens`);
    writeFileSync(`${file}.tmp`, JSON.stringify(next, null, 2) + "\n");
    renameSync(`${file}.tmp`, file);
    JSON.parse(readFileSync(file, "utf8"));
    console.log(`${undo ? "taken out of" : "added to"}: ${file}`);
  } catch (error) {
    failed = true;
    console.log(`FAILED, left as it was: ${file}: ${error.message}`);
  }
}
console.log(`${hostname()}: done`);
if (failed) process.exitCode = 1;
