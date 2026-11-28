import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { ConsoleActivity } from '../src/console/activity.js';

const directories: string[] = [];

function fixture(): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'console-activity-'));
  directories.push(directory);
  return directory;
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

it('preserves recent events and call counts across a restart', () => {
  const directory = fixture();
  const activity = new ConsoleActivity(directory);
  activity.success('writer');
  for (let index = 0; index < 105; index++) activity.record('writer', 'Tool call', String(index));
  activity.flush();

  const restored = new ConsoleActivity(directory).read('writer');
  expect(restored.successes).toBe(1);
  expect(restored.events.map(event => event.detail)).toEqual(
    Array.from({ length: 100 }, (_, index) => String(104 - index))
  );
});

it('rejects an invalid saved activity entry', () => {
  const directory = fixture();
  fs.writeFileSync(path.join(directory, 'activity.json'), JSON.stringify({ writer: { successes: 'broken', events: [] } }));
  expect(() => new ConsoleActivity(directory)).toThrow('Invalid console activity file');
});

it('keeps activity in memory if the snapshot cannot be written', () => {
  const directory = fixture();
  const activity = new ConsoleActivity(directory);
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  activity.success('writer');
  fs.mkdirSync(path.join(directory, 'activity.json.tmp'));

  activity.flush();

  expect(activity.read('writer').successes).toBe(1);
  expect(log).toHaveBeenCalledWith('mcp-hub: could not persist console activity');
});
