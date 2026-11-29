// The Cron Triggers in wrangler.jsonc: 06:00 UTC daily, and every minute.
//
// Kept out of src/index.ts: every export of the Worker's main module is one
// of its entrypoints to the runtime (`ctx.exports`), and workerd refuses to
// start a Worker that exports a plain value there ("Incorrect type for map
// entry 'DAILY_CRON': the provided value is not of type 'function or
// ExportedHandler'", local `wrangler dev`, wrangler 4.168.0).
export const DAILY_CRON = "0 6 * * *";
export const HOST_READ_CRON = "* * * * *";
