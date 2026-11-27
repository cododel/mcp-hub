import fs from 'node:fs';
import path from 'node:path';

interface Activity {
  successes: number;
  events: Array<{ at: string; stage: string; detail: string }>;
}

/** Diagnostics contain counters and operator-visible events, never call payloads. */
export class ConsoleActivity {
  private readonly file: string;
  private readonly servers = new Map<string, Activity>();
  private pending?: NodeJS.Timeout;

  constructor(directory: string) {
    this.file = path.join(directory, 'activity.json');
    if (!fs.existsSync(this.file)) return;
    const saved: Record<string, Activity> = JSON.parse(fs.readFileSync(this.file, 'utf8'));
    for (const [name, snapshot] of Object.entries(saved)) {
      if (!Number.isSafeInteger(snapshot.successes) || !Array.isArray(snapshot.events)) {
        throw new Error('Invalid console activity file');
      }
      this.servers.set(name, snapshot);
    }
  }

  read(server: string): Activity {
    return this.servers.get(server) ?? { successes: 0, events: [] };
  }

  private changed(server: string): Activity {
    const entry = this.read(server);
    this.servers.set(server, entry);
    this.pending ??= setTimeout(() => this.flush(), 1000).unref();
    return entry;
  }

  record(server: string, stage: string, detail: string): void {
    const entry = this.changed(server);
    entry.events.unshift({ at: new Date().toISOString(), stage, detail: detail.slice(0, 256) });
    entry.events.length = Math.min(entry.events.length, 100);
  }

  success(server: string): void {
    this.changed(server).successes++;
  }

  flush(): void {
    if (!this.pending) return;
    clearTimeout(this.pending);
    this.pending = undefined;
    try {
      fs.writeFileSync(this.file + '.tmp', JSON.stringify(Object.fromEntries(this.servers)), { mode: 0o600 });
      fs.renameSync(this.file + '.tmp', this.file);
    } catch {
      console.error('mcp-hub: could not persist console activity');
    }
  }
}
