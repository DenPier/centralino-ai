import 'dotenv/config';
import { readdir, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import pg from 'pg';

const { Pool } = pg;
const connectionString = process.env['DATABASE_URL'];
if (!connectionString) throw new Error('DATABASE_URL is required');

const pool = new Pool({ connectionString });
try {
  const directory = resolve('database/seeds');
  const files = (await readdir(directory)).filter((name) => name.endsWith('.sql')).sort();
  for (const filename of files) {
    await pool.query(await readFile(resolve(directory, filename), 'utf8'));
    process.stdout.write(`Loaded ${filename}\n`);
  }
} finally {
  await pool.end();
}
