import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const directory = path.dirname(fileURLToPath(import.meta.url));
const envPath = path.join(directory, '.env.local');
const localEnv = {};

if (fs.existsSync(envPath)) {
  for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const match = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (!match || match[1].startsWith('#')) continue;
    localEnv[match[1]] = match[2].replace(/^(['"])(.*)\1$/, '$2');
  }
}

const url = process.env.NEXT_PUBLIC_SUPABASE_URL || localEnv.NEXT_PUBLIC_SUPABASE_URL;
const publishableKey = process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY || localEnv.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY;

if (!url || !publishableKey || publishableKey.includes('replace_me')) {
  throw new Error('Укажите NEXT_PUBLIC_SUPABASE_URL и NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY в web/.env.local или переменных окружения сборки.');
}

const content = `window.METRIX_SUPABASE_CONFIG = ${JSON.stringify({ url, publishableKey }, null, 2)};\n`;
fs.writeFileSync(path.join(directory, 'supabase-config.js'), content, 'utf8');
console.log('Создан web/supabase-config.js из публичных параметров Supabase.');
