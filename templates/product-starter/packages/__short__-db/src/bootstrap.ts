import pg from 'pg';

/**
 * Creates the __SHORT__ database and its least-privilege roles (CLAUDE.md §4, ADR 0004 of SUNTEK). Idempotent.
 * - `__short___owner`: owns every object; used only by migrations.
 * - `__short___app` (API) and `__short___worker` (worker): LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEROLE NOCREATEDB,
 *   own nothing, and are bound by FORCE ROW LEVEL SECURITY.
 * Role names are product-prefixed because roles are cluster-global: no two planes share a credential.
 * Must run with a cluster admin connection; never used by the application at runtime.
 */
export const __SHORT___RUNTIME_ROLES = ['__short___app', '__short___worker'] as const;
export type __Short__RuntimeRole = (typeof __SHORT___RUNTIME_ROLES)[number];
export const __SHORT___OWNER_ROLE = '__short___owner';
export type __Short__Role = __Short__RuntimeRole | typeof __SHORT___OWNER_ROLE;

export interface BootstrapOptions {
  adminUrl: string;
  databaseName: string;
  passwords: Record<__Short__Role, string>;
}

const DB_NAME = /^[a-z][a-z0-9_]{2,62}$/;

export async function bootstrap__Short__Database(options: BootstrapOptions): Promise<void> {
  if (!DB_NAME.test(options.databaseName)) throw new Error('invalid database name');
  for (const [role, pw] of Object.entries(options.passwords)) {
    if (pw.length < 12) throw new Error(`password for ${role} must be at least 12 characters`);
  }
  const admin = new pg.Client({
    connectionString: options.adminUrl,
    application_name: '__short__-bootstrap',
  });
  await admin.connect();
  try {
    const roles = [__SHORT___OWNER_ROLE, ...__SHORT___RUNTIME_ROLES] as const;
    const ident = (v: string) => admin.escapeIdentifier(v);
    const literal = (v: string) => admin.escapeLiteral(v);
    for (const role of roles) {
      const exists = await admin.query('select 1 from pg_roles where rolname = $1', [role]);
      if (exists.rowCount === 0) {
        await admin.query(
          `create role ${ident(role)} login password ${literal(options.passwords[role])}`,
        );
      }
      await admin.query(
        `alter role ${ident(role)} with login nosuperuser nocreatedb nocreaterole noreplication nobypassrls password ${literal(options.passwords[role])}`,
      );
    }
    const dbExists = await admin.query('select 1 from pg_database where datname = $1', [
      options.databaseName,
    ]);
    if (dbExists.rowCount === 0) {
      await admin.query(
        `create database ${ident(options.databaseName)} owner ${ident(__SHORT___OWNER_ROLE)}`,
      );
    }
    await admin.query(`revoke all on database ${ident(options.databaseName)} from public`);
    for (const role of __SHORT___RUNTIME_ROLES) {
      await admin.query(
        `grant connect on database ${ident(options.databaseName)} to ${ident(role)}`,
      );
    }
    const check = await admin.query<{ rolname: string }>(
      'select rolname from pg_roles where rolname = any($1) and (rolsuper or rolbypassrls or rolcreaterole)',
      [[...roles]],
    );
    if (check.rowCount !== 0) {
      throw new Error(`privileged roles detected: ${check.rows.map((r) => r.rolname).join(',')}`);
    }
  } finally {
    await admin.end();
  }
}

export function passwordsFromEnv(env: Record<string, string | undefined>): Record<__Short__Role, string> {
  const read = (name: string): string => {
    const v = env[name];
    if (!v) throw new Error(`${name} is required`);
    return v;
  };
  return {
    __short___owner: read('__SHORT___OWNER_PASSWORD'),
    __short___app: read('__SHORT___APP_PASSWORD'),
    __short___worker: read('__SHORT___WORKER_PASSWORD'),
  };
}
