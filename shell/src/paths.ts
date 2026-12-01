// Where the app lives: every page and API path is under one
// path on akshayprabhakant.com, set up by the portfolio-app tool (README
// "Cloudflare Access"). The Worker route is `akshayprabhakant.com/chief-of-staff*`
// (wrangler.jsonc), which also matches sibling paths such as
// `/chief-of-staff.html` or `/chief-of-staffx`; those are not the app's and
// go to the origin untouched (index.ts).
//
// Every absolute path the Worker serves or renders is built from BASE_PATH
// here, so the prefix is written once. Its value is the deployment's, written
// into the Worker when it is built: `define.COS_BASE_PATH` in wrangler.jsonc
// (`/chief-of-staff`, which the tests use too), and `/sandbox/chief-of-staff`
// in the sandbox (wrangler.sandbox.jsonc; README "The sandbox").

declare const COS_BASE_PATH: string;
export const BASE_PATH = COS_BASE_PATH;

// `/chief-of-staff` itself or anything under `/chief-of-staff/`; never a
// sibling such as `/chief-of-staffx`.
export const isAppPath = (pathname: string): boolean => pathname === BASE_PATH || pathname.startsWith(`${BASE_PATH}/`);

// The app's home: `/chief-of-staff` and `/chief-of-staff/`.
export const isHomePath = (pathname: string): boolean => pathname === BASE_PATH || pathname === `${BASE_PATH}/`;

export const HEALTH_PATH = `${BASE_PATH}/health`;
export const ADMIN_PATH = `${BASE_PATH}/admin`;
export const PRICE_TABLE_PATH = `${BASE_PATH}/admin/price-table`;
export const STORAGE_CHECK_PATH = `${BASE_PATH}/admin/checks/run-storage`;
export const REPLY_CONTROL_PATH = `${BASE_PATH}/admin/runs`;
// The remote view of a browser run's Chrome (src/objects/remote-view.ts).
export const REMOTE_VIEW_PATH = `${REPLY_CONTROL_PATH}/view`;
export const REMOTE_VIEW_SOCKET_PATH = `${REMOTE_VIEW_PATH}/socket`;
export const REMOTE_VIEW_DONE_PATH = `${REMOTE_VIEW_PATH}/done`;
export const USAGE_CHECK_PATH = `${BASE_PATH}/admin/checks/usage`;
export const PROVIDERS_PATH = `${BASE_PATH}/models/setup/providers`;
export const BUDGETS_PATH = `${BASE_PATH}/models/setup/budgets`;
export const ADD_MODEL_PATH = `${BASE_PATH}/models/setup/add`;
export const TASK_MODELS_PATH = `${BASE_PATH}/models/setup/tasks`;
export const USAGE_PATH = `${BASE_PATH}/models/usage`;
export const PLATFORM_USAGE_PATH = `${BASE_PATH}/platform-usage`;
export const ADMIN_USERS_PATH = `${BASE_PATH}/admin/users`;
export const ADMIN_NODEMAVEN_PATH = `${BASE_PATH}/admin/nodemaven`;
