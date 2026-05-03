import { writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';

export function writeJSON(filePath, data) {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf8');
}

export function ensureDir(dir) {
  mkdirSync(dir, { recursive: true });
}
