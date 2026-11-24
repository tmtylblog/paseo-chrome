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
 *
 * Projects are kept in a Map because their names come from folder names, and a project called
 * `constructor` or `__proto__` must behave like any other.
 */
export class SettingsStore {
  private readonly file: string;
  private flags: Omit<Settings, "projects">;
  private projects: Map<string, boolean>;

  constructor(home: string) {
    this.file = join(home, "real-chrome", "settings.json");
    const { projects, ...flags } = this.load();
    this.flags = flags;
    this.projects = new Map(projects);
  }

  get(): Settings {
    return { ...this.flags, projects: Object.fromEntries(this.projects) };
  }

  isProjectEnabled(project: string): boolean {
    return this.projects.get(project) ?? this.flags.newProjectsEnabled;
  }

  /** Adds a project to the list the extension shows, switched on or off per `newProjectsEnabled`. */
  remember(project: string): void {
    if (this.projects.has(project)) return;
    this.projects.set(project, this.flags.newProjectsEnabled);
    this.save();
  }

  update(patch: unknown): Settings {
    if (patch && typeof patch === "object") {
      const input = patch as Record<string, unknown>;
      for (const flag of FLAGS) {
        if (typeof input[flag] === "boolean") this.flags[flag] = input[flag] as boolean;
      }
      if (input.projects && typeof input.projects === "object") {
        for (const [project, enabled] of Object.entries(input.projects as Record<string, unknown>)) {
          // Only projects Paseo has seen can be switched, so the extension can't add arbitrary names.
          if (this.projects.has(project) && typeof enabled === "boolean") this.projects.set(project, enabled);
        }
      }
    }
    this.save();
    return this.get();
  }

  private load(): { projects: [string, boolean][] } & Omit<Settings, "projects"> {
    const { projects: _, ...defaults } = DEFAULTS;
    if (!existsSync(this.file)) return { ...defaults, projects: [] };
    try {
      const raw = JSON.parse(readFileSync(this.file, "utf8")) as Record<string, unknown>;
      const flags = { ...defaults };
      for (const flag of FLAGS) {
        if (typeof raw[flag] === "boolean") flags[flag] = raw[flag] as boolean;
      }
      const projects =
        raw.projects && typeof raw.projects === "object"
          ? Object.entries(raw.projects as Record<string, unknown>).filter(
              (entry): entry is [string, boolean] => typeof entry[1] === "boolean",
            )
          : [];
      return { ...flags, projects };
    } catch {
      // An unreadable file falls back to the safe defaults rather than to everything switched on.
      return { ...defaults, projects: [] };
    }
  }

  private save(): void {
    mkdirSync(dirname(this.file), { recursive: true });
    const temp = `${this.file}.tmp`;
    writeFileSync(temp, JSON.stringify(this.get(), null, 2) + "\n", { mode: 0o600 });
    renameSync(temp, this.file);
  }
}
