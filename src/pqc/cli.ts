/**
 * `rosetack pqc` - key generation, sealing, signing and migration from the
 * command line. The library is the source of truth; this file only maps files
 * and flags onto it so a deploy script can rotate keys without writing code.
 */
import * as fs from 'node:fs';
import {
  capabilities,
  generateKeyPair,
  inspect,
  migrateSealed,
  open,
  parseKey,
  publicKey,
  seal,
  serializeKey,
  sign,
  verify,
  type PqcKeyPair,
  type PqcKind,
  type PqcMode,
} from './index.js';

const USAGE = `Usage: rosetack pqc <command> [options]

  keygen   --kind kem|sign [--mode classic|hybrid|pqc] [--out <file>]
  pub      --key <private.json> [--out <public.json>]
  seal     --key <public.json> --in <file> [--out <file>]
  open     --key <private.json> --in <file> [--out <file>]
  sign     --key <private.json> --in <file> [--out <file>]
  verify   --key <public.json> --in <file> --sig <file>
  inspect  --in <file>
  migrate  --key <old-private.json> --to-key <new-public.json> --in <file> [--out <file>] [--allow-downgrade]
  info

  --in - reads stdin. --out - writes stdout. Keys and envelopes are JSON;
  open writes the raw plaintext bytes. Defaults: kind kem, mode hybrid.`;

function flag(argv: string[], name: string): string | undefined {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === name) {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) return '';
      return next;
    }
    if (arg.startsWith(name + '=')) return arg.slice(name.length + 1);
  }
  return undefined;
}

function has(argv: string[], name: string): boolean {
  return argv.includes(name) || argv.some((arg) => arg.startsWith(name + '='));
}

function required(argv: string[], name: string): string {
  const value = flag(argv, name);
  if (!value) throw new Error(`${name} is required`);
  return value;
}

function kind(argv: string[]): PqcKind {
  const value = flag(argv, '--kind') ?? 'kem';
  if (value !== 'kem' && value !== 'sign') throw new Error('--kind must be kem or sign');
  return value;
}

function mode(argv: string[]): PqcMode {
  const value = flag(argv, '--mode') ?? 'hybrid';
  if (value !== 'classic' && value !== 'hybrid' && value !== 'pqc') {
    throw new Error('--mode must be classic, hybrid or pqc');
  }
  return value;
}

function read(file: string | undefined, label: string): Buffer {
  if (!file || file === '-') return fs.readFileSync(0);
  try {
    return fs.readFileSync(file);
  } catch {
    throw new Error(`${label} file not found: ${file}`);
  }
}

function write(file: string | undefined, data: string | Uint8Array): void {
  if (!file || file === '-') {
    process.stdout.write(typeof data === 'string' ? data : Buffer.from(data));
    return;
  }
  fs.writeFileSync(file, data);
}

function readKey(file: string): PqcKeyPair {
  try {
    return parseKey(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    throw new Error(`could not read key ${file}: ${(err as Error).message}`);
  }
}

function json(value: unknown): string {
  return JSON.stringify(value, null, 2) + '\n';
}

export async function pqcCmd(argv: string[]): Promise<void> {
  const sub = argv[0];
  try {
    if (!sub || sub === 'help' || sub === '--help' || sub === '-h') {
      console.log(USAGE);
      return;
    }

    if (sub === 'info') {
      write(flag(argv, '--out'), json(capabilities()));
      return;
    }

    if (sub === 'keygen') {
      if (has(argv, '--public')) {
        throw new Error('--public is not valid for keygen; run `rosetack pqc pub --key <private.json>` to export a public key');
      }
      const key = generateKeyPair(kind(argv), mode(argv));
      write(flag(argv, '--out'), serializeKey(key));
      return;
    }

    if (sub === 'pub') {
      const key = readKey(required(argv, '--key'));
      write(flag(argv, '--out'), serializeKey(publicKey(key), { includeSecret: false }));
      return;
    }

    if (sub === 'seal') {
      const key = readKey(required(argv, '--key'));
      const payload = read(flag(argv, '--in'), 'input');
      write(flag(argv, '--out'), json(seal(payload, key)));
      return;
    }

    if (sub === 'open') {
      const key = readKey(required(argv, '--key'));
      const envelope = read(flag(argv, '--in'), 'input').toString('utf8');
      write(flag(argv, '--out'), open(envelope, key));
      return;
    }

    if (sub === 'sign') {
      const key = readKey(required(argv, '--key'));
      const payload = read(flag(argv, '--in'), 'input');
      write(flag(argv, '--out'), json(sign(payload, key)));
      return;
    }

    if (sub === 'verify') {
      const key = readKey(required(argv, '--key'));
      const payload = read(flag(argv, '--in'), 'input');
      const signature = fs.readFileSync(required(argv, '--sig'), 'utf8');
      const valid = verify(payload, signature, key);
      console.log(valid ? 'valid' : 'invalid');
      if (!valid) process.exitCode = 1;
      return;
    }

    if (sub === 'inspect') {
      const envelope = read(flag(argv, '--in'), 'input').toString('utf8');
      write(flag(argv, '--out'), json(inspect(envelope)));
      return;
    }

    if (sub === 'migrate') {
      const from = readKey(required(argv, '--key'));
      const to = readKey(required(argv, '--to-key'));
      const envelope = read(flag(argv, '--in'), 'input').toString('utf8');
      const migrated = migrateSealed(envelope, from, to, { allowDowngrade: has(argv, '--allow-downgrade') });
      write(flag(argv, '--out'), json(migrated));
      return;
    }

    throw new Error(`unknown command '${sub}'`);
  } catch (err) {
    console.error(`rosetack pqc: ${(err as Error).message}`);
    process.exitCode = 1;
  }
}
