import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/** What the user switches on and off from the Paseo Real Chrome extension. */
export interface Settings {
  /** Agents can only see and use tabs their project opened. */
  restrictToOwnTabs: boolean;
  /** Scripts and file uploads need the user's approval instead of being preapproved. */
  askBeforeRiskyTools: boolean;
  /** Whether a project seen for the first time gets Chrome tools. */
  newProjectsEnabled: boolean;
  /** Every project that has started an agent, and whether it gets Chrome tools. */
  projects: Record<string, boolean>;
}

export type SettingsPatch = Partial<Omit<Settings, "projects">> & { projects?: Record<string, boolean> };

const DEFAULTS: Settings = {
  restrictToOwnTabs: true,
  askBeforeRiskyTools: true,
  newProjectsEnabled: false,
  projects: {},
};

const FLAGS = ["restrictToOwnTabs", "askBeforeRiskyTools", "newProjectsEnabled"] as const;

/**
 * Settings kept in `<paseo home>/real-chrome/settings.json`. They're read from memory on every
 * request, so a change from the extension applies to running agents straight away.
 */
export class SettingsStore {
  private readonly file: string;
  private current: Settings;

  constructor(home: string) {
    this.file = join(home, "real-chrome", "settings.json");
    this.current = this.load();
  }

  get(): Settings {
    return { ...this.current, projects: { ...this.current.projects } };
  }

  isProjectEnabled(project: string): boolean {
    return this.current.projects[project] ?? this.current.newProjectsEnabled;
  }

  /** Adds a project to the list the extension shows, switched on or off per `newProjectsEnabled`. */
  remember(project: string): void {
    if (project in this.current.projects) return;
    this.current.projects[project] = this.current.newProjectsEnabled;
    this.save();
  }

  update(patch: unknown): Settings {
    const next = this.get();
    if (patch && typeof patch === "object") {
      const input = patch as Record<string, unknown>;
      for (const flag of FLAGS) {
        if (typeof input[flag] === "boolean") next[flag] = input[flag] as boolean;
      }
      if (input.projects && typeof input.projects === "object") {
        for (const [project, enabled] of Object.entries(input.projects as Record<string, unknown>)) {
          // Only projects Paseo has seen can be switched, so the extension can't add arbitrary names.
          if (project in next.projects && typeof enabled === "boolean") next.projects[project] = enabled;
        }
      }
    }
    this.current = next;
    this.save();
    return this.get();
  }

  private load(): Settings {
    if (!existsSync(this.file)) return { ...DEFAULTS, projects: {} };
    try {
      const raw = JSON.parse(readFileSync(this.file, "utf8")) as Record<string, unknown>;
      const settings: Settings = { ...DEFAULTS, projects: {} };
      for (const flag of FLAGS) {
        if (typeof raw[flag] === "boolean") settings[flag] = raw[flag] as boolean;
      }
      if (raw.projects && typeof raw.projects === "object") {
        for (const [project, enabled] of Object.entries(raw.projects as Record<string, unknown>)) {
          if (typeof enabled === "boolean") settings.projects[project] = enabled;
        }
      }
      return settings;
    } catch {
      // An unreadable file falls back to the safe defaults rather than to everything switched on.
      return { ...DEFAULTS, projects: {} };
    }
  }

  private save(): void {
    mkdirSync(dirname(this.file), { recursive: true });
    const temp = `${this.file}.tmp`;
    writeFileSync(temp, JSON.stringify(this.current, null, 2) + "\n", { mode: 0o600 });
    renameSync(temp, this.file);
  }
}
