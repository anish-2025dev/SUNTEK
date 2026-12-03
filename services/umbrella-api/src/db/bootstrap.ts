import pg from 'pg';

/**
 * Creates the Umbrella database and its least-privilege roles (V4 §7, ADR 0004). Idempotent.
 * - `umbrella_owner`: owns every object; used only by migrations.
 * - runtime roles: LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEROLE NOCREATEDB, own nothing.
 * Must run with a cluster admin connection; never used by the application at runtime.
 */
export const UMBRELLA_RUNTIME_ROLES = [
  'umbrella_control_svc',
  'umbrella_tenant_svc',
  'umbrella_auth_svc',
  'umbrella_worker_svc',
] as const;
export type UmbrellaRuntimeRole = (typeof UMBRELLA_RUNTIME_ROLES)[number];
export const UMBRELLA_OWNER_ROLE = 'umbrella_owner';

export interface BootstrapOptions {
  adminUrl: string;
  databaseName: string;
  passwords: Record<typeof UMBRELLA_OWNER_ROLE | UmbrellaRuntimeRole, string>;
}

const DB_NAME = /^[a-z][a-z0-9_]{2,62}$/;

export async function bootstrapUmbrellaDatabase(options: BootstrapOptions): Promise<void> {
  if (!DB_NAME.test(options.databaseName)) throw new Error('invalid database name');
  for (const [role, pw] of Object.entries(options.passwords)) {
    if (pw.length < 12) throw new Error(`password for ${role} must be at least 12 characters`);
  }
  const admin = new pg.Client({
    connectionString: options.adminUrl,
    application_name: 'suntek-bootstrap',
  });
  await admin.connect();
  try {
    const roles = [UMBRELLA_OWNER_ROLE, ...UMBRELLA_RUNTIME_ROLES] as const;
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
        `create database ${ident(options.databaseName)} owner ${ident(UMBRELLA_OWNER_ROLE)}`,
      );
    }
    await admin.query(`revoke all on database ${ident(options.databaseName)} from public`);
    for (const role of UMBRELLA_RUNTIME_ROLES) {
      await admin.query(
        `grant connect on database ${ident(options.databaseName)} to ${ident(role)}`,
      );
    }
    const check = await admin.query<{ rolname: string }>(
      `select rolname from pg_roles where rolname = any($1) and (rolsuper or rolbypassrls or rolcreaterole)`,
      [[...roles]],
    );
    if (check.rowCount !== 0)
      throw new Error(`privileged roles detected: ${check.rows.map((r) => r.rolname).join(',')}`);
  } finally {
    await admin.end();
  }
}

export function passwordsFromEnv(
  env: Record<string, string | undefined>,
): BootstrapOptions['passwords'] {
  const read = (name: string): string => {
    const v = env[name];
    if (!v) throw new Error(`${name} is required`);
    return v;
  };
  return {
    umbrella_owner: read('UMBRELLA_OWNER_PASSWORD'),
    umbrella_control_svc: read('UMBRELLA_CONTROL_PASSWORD'),
    umbrella_tenant_svc: read('UMBRELLA_TENANT_PASSWORD'),
    umbrella_auth_svc: read('UMBRELLA_AUTH_PASSWORD'),
    umbrella_worker_svc: read('UMBRELLA_WORKER_PASSWORD'),
  };
}
