import { chmodSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { join } from 'node:path';

const directory = join(process.cwd(), 'secrets');

const names = [
  'postgres_admin_password.txt',
  'app_db_password.txt',
  'migrator_db_password.txt',
  'redis_password.txt',
  'redis_acl',
  'access_token_private_key.pem',
  'access_token_public_key.pem',
];

mkdirSync(directory, { recursive: true, mode: 0o700 });

if (process.platform !== 'win32') {
  chmodSync(directory, 0o700);
}

const existing = names.filter((name) => existsSync(join(directory, name)));

if (existing.length > 0) {
  throw new Error(
    `Refusing to overwrite existing secret files: ${existing.join(', ')}`,
  );
}

function writeSecret(name, value) {
  const path = join(directory, name);
  writeFileSync(path, value, { flag: 'wx', mode: 0o444 });

  if (process.platform !== 'win32') {
    chmodSync(path, 0o444);
  }
}

const postgresAdminPassword = randomBytes(32).toString('hex');
const appDbPassword = randomBytes(32).toString('hex');
const migratorDbPassword = randomBytes(32).toString('hex');
const redisPassword = randomBytes(32).toString('hex');

const { privateKey, publicKey } = generateKeyPairSync('ed25519');

writeSecret('postgres_admin_password.txt', `${postgresAdminPassword}\n`);
writeSecret('app_db_password.txt', `${appDbPassword}\n`);
writeSecret('migrator_db_password.txt', `${migratorDbPassword}\n`);
writeSecret('redis_password.txt', `${redisPassword}\n`);
writeSecret('redis_acl', `user default on >${redisPassword} ~* &* +@all\n`);

writeSecret(
  'access_token_private_key.pem',
  privateKey.export({ type: 'pkcs8', format: 'pem' }),
);

writeSecret(
  'access_token_public_key.pem',
  publicKey.export({ type: 'spki', format: 'pem' }),
);

console.log('Generated seven production secret files in ./secrets.');
console.log('Secret values were not printed. Keep this directory private and out of Git.');