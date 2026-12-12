/**
 * PM2 process definition for MohoBot (resident Discord gateway).
 *
 * Design notes:
 *  - script points straight at tsx's ESM CLI entry (node_modules/tsx/dist/cli.mjs)
 *    and passes src/index.ts as an argument. node runs .mjs natively, so there is
 *    no "unknown file extension" / shebang guessing involved.
 *  - watch is DISABLED on purpose. MohoBot ships its own HotReloader
 *    (data/config/global.yaml -> hotReload, paths: data/config + plugins, debounceMs: 300).
 *    Letting pm2 also watch would kill/respawn the process on every edit and drop
 *    the Discord gateway connection. pm2 here is only an OS-level process guard.
 *  - autorestart stays ON: it is complementary to the in-process Supervisor.
 *    Supervisor handles bot-level faults, pm2 handles a real process death.
 *  - instances: 1 / fork mode: a Discord gateway must never be clustered.
 *  - .env is read by the app's own ConfigLoader (rootDir/data/.env + rootDir/.env), so DISCORD_TOKEN
 *    and KILO_API_KEY are NOT duplicated here.
 *  - MOHO_ROOT pins the project root absolutely so config discovery never depends
 *    on the pm2 daemon's cwd (which can differ from this app's cwd after a daemon
 *    restart and would otherwise break bot config loading).
 *  - MOHO_DATA_DIR (process env at `pm2 start` time, e.g.
 *    `MOHO_DATA_DIR=/data pm2 start ecosystem.config.cjs`) moves all mutable
 *    state - including the pm2 log files below - onto that volume
 *    (`<DATA_DIR>/logs/`). Unset keeps the historical in-tree layout
 *    (`<APP_ROOT>/data` state, `<APP_ROOT>/logs` pm2 logs) byte-for-byte.
 *    It must be a process env var: the app resolves DATA_DIR before reading
 *    any .env file, so putting it in data/.env.local has no effect.
 */
const MOHO_DATA_DIR = (process.env.MOHO_DATA_DIR || '').trim() || undefined;
const LOG_DIR = MOHO_DATA_DIR
  ? require('node:path').resolve('/home/workspace/Projects/mohobot', MOHO_DATA_DIR, 'logs')
  : '/home/workspace/Projects/mohobot/logs';
module.exports = {
  apps: [
    {
      name: 'mohobot',
      cwd: '/home/workspace/Projects/mohobot',
      script: 'node_modules/tsx/dist/cli.mjs',
      args: 'src/index.ts',
      interpreter: 'node',
      exec_mode: 'fork',
      instances: 1,

      // Framework owns hot reload; pm2 must not fight it.
      watch: false,
      ignore_watch: ['node_modules', 'data', 'logs', '.git'],

      // OS-level crash guard.
      autorestart: true,
      max_restarts: 20,
      min_uptime: '20s',
      restart_delay: 3000,
      exp_backoff_restart_delay: 1000,

      // Graceful shutdown: global.yaml shutdownTimeoutMs is 10000.
      kill_timeout: 15000,
      listen_timeout: 30000,

      env: {
        MOHO_ADAPTER: 'discord',
        MOHO_ROOT: '/home/workspace/Projects/mohobot',
        ...(MOHO_DATA_DIR ? { MOHO_DATA_DIR } : {}),
      },

      time: true,
      merge_logs: true,
      out_file: `${LOG_DIR}/mohobot-out.log`,
      error_file: `${LOG_DIR}/mohobot-err.log`,
    },
  ],
};
