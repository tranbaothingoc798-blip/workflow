import { ask } from './stdin.js';

export async function confirm(question) {
  const ans = await ask(`\n${question} (y/n) `);
  if (ans !== 'y') throw new Error('Halted by user.');
}
