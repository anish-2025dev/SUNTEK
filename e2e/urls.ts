export const GATEWAY_URL = process.env.GATEWAY_URL ?? 'http://127.0.0.1:4300';
export const UMBRELLA_API_URL = process.env.UMBRELLA_API_URL ?? 'http://127.0.0.1:4100';
export const IDENTITY_API_URL = process.env.IDENTITY_API_URL ?? 'http://127.0.0.1:4200';
/** The workspace shell behind the edge (Caddy). `localhost`, so `__Host-` Secure cookies work. */
export const SHELL_URL = process.env.SHELL_URL ?? 'http://localhost:8080';
/** The operator console behind the edge (its own origin and `__Host-suntek_op` cookie). */
export const CONSOLE_URL = process.env.CONSOLE_URL ?? 'http://localhost:8081';
