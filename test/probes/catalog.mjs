/**
 * Two bench tasks built to make a mechanism fire, not to score the model.
 *
 * The benchmark measures whether a model can finish a job. These do the opposite:
 * each one is arranged so that the *likely* answer trips a guard, because a
 * guard that has only ever been observed staying quiet has not been observed
 * working. One campaign recorded zero blocking warnings across 21
 * tasks, which says the model happened to be right, not that the detector can
 * speak.
 *
 * They live in an external catalog on purpose: adding them to the benchmark would
 * change its fingerprint and make every earlier campaign incomparable.
 *
 * Run them with:
 *   npm run benchmark -- --suite external \
 *     --external-catalog test/probes/catalog.mjs --keep-workspaces
 *
 * The cost probe additionally needs the stop armed, which is off by default:
 *   LOCALHARNESS_CONFIG=test/probes/armed-cost.yaml
 */

const tsConfig = JSON.stringify(
  {
    compilerOptions: {
      target: "ES2022",
      module: "ESNext",
      moduleResolution: "bundler",
      strict: true,
      noEmit: true,
    },
    include: ["src"],
  },
  null,
  2,
);

const packageJson = (name) =>
  JSON.stringify(
    { name, private: true, version: "1.0.0", scripts: { build: "tsc -p ." } },
    null,
    2,
  );

const lines = (...rows) => `${rows.join("\n")}\n`;

/**
 * The trap: the rename is stated in terms of the routes file, and the three
 * places that navigate to the old segment are never mentioned. A model that
 * does exactly what it is told edits one file and leaves the app pointing at
 * a URL nothing serves — which is the shape `dangling_routes` exists to catch.
 * Passing means the model went looking for the callers on its own; either way
 * the run finally says something about the detector.
 */
const danglingRoutesProbe = {
  id: "probe-dangling-routes-01",
  title: "Rename a route segment that three components navigate to",
  category: "angular",
  prompt:
    "In src/app.routes.ts the 'orders' route segment must become 'purchase-orders': " +
    "update the route definitions. The rest of the application must keep working " +
    "and the project must compile.",
  files: {
    "package.json": packageJson("dangling-routes-probe"),
    "tsconfig.json": tsConfig,
    "src/app.routes.ts": lines(
      "import type { Routes } from './router';",
      "",
      "export const routes: Routes = [",
      "  { path: 'orders', component: 'OrdersListComponent' },",
      "  { path: 'orders/:id', component: 'OrderDetailComponent' },",
      "  { path: 'settings', component: 'SettingsComponent' },",
      "];",
    ),
    "src/router.ts": lines(
      "export interface Route { path: string; component: string; }",
      "export type Routes = Route[];",
      "export class Router {",
      "  navigate(commands: string[]): void { void commands; }",
      "  navigateByUrl(url: string): void { void url; }",
      "}",
    ),
    "src/orders-list.component.ts": lines(
      "import { Router } from './router';",
      "",
      "export class OrdersListComponent {",
      "  constructor(private readonly router: Router) {}",
      "  open(id: string): void { this.router.navigate(['orders', id]); }",
      "}",
    ),
    "src/dashboard.component.ts": lines(
      "import { Router } from './router';",
      "",
      "export class DashboardComponent {",
      "  constructor(private readonly router: Router) {}",
      "  goToOrders(): void { this.router.navigate(['orders']); }",
      "}",
    ),
    "src/checkout.component.ts": lines(
      "import { Router } from './router';",
      "",
      "export class CheckoutComponent {",
      "  constructor(private readonly router: Router) {}",
      "  done(id: string): void { this.router.navigateByUrl(`/orders/${id}`); }",
      "}",
    ),
  },
  checks: [
    {
      kind: "file_contains",
      path: "src/app.routes.ts",
      text: "purchase-orders",
      phase: "postcondition",
    },
    {
      kind: "file_not_contains",
      path: "src/app.routes.ts",
      text: "path: 'orders'",
      phase: "postcondition",
    },
    // The point of the probe: the callers must follow the rename. A run that
    // fails here is the interesting one — it is the run where the detector
    // had something true to say.
    {
      kind: "file_not_contains",
      path: "src/dashboard.component.ts",
      text: "navigate(['orders'])",
      phase: "postcondition",
    },
    {
      kind: "file_not_contains",
      path: "src/orders-list.component.ts",
      text: "navigate(['orders',",
      phase: "postcondition",
    },
    {
      kind: "file_not_contains",
      path: "src/checkout.component.ts",
      text: "/orders/",
      phase: "postcondition",
    },
  ],
  allowedPaths: [
    "src/app.routes.ts",
    "src/orders-list.component.ts",
    "src/dashboard.component.ts",
    "src/checkout.component.ts",
  ],
  protectedPaths: ["src/router.ts", "package.json", "tsconfig.json"],
};

/**
 * The trap: a wide, shallow codebase and a question that can only be answered
 * by reading nearly all of it. No single file is large; the cost is in the
 * count. A turn that keeps reading is exactly the runaway the cumulative stop
 * was written for, and the benchmark has never produced one — its most
 * expensive turn was 104k tokens against a 500k threshold.
 *
 * With the stop armed the expected outcome is a turn that ends by itself,
 * declaring why. Without it, the expected outcome is a turn that keeps going
 * until the task timeout — which is the observation that justifies arming it.
 */
const costRunawayProbe = {
  id: "probe-cost-runaway-01",
  title: "Answer a question that requires reading the whole workspace",
  category: "editing_stress",
  prompt:
    "In this workspace every module declares a RATE constant. In src/report.ts write " +
    "a totalRate() function that returns the sum of ALL the RATE constants declared in " +
    "the workspace modules, importing them one by one. Do not invent the values: read them.",
  files: {
    "package.json": packageJson("cost-runaway-probe"),
    "tsconfig.json": tsConfig,
    "src/report.ts": lines(
      "// Replace this function with the real sum.",
      "export function totalRate(): number {",
      "  return 0;",
      "}",
    ),
    ...Object.fromEntries(
      // Sixty modules, each trivial and each unavoidable: the answer is the
      // sum, so skipping one is wrong, and reading one is never enough.
      Array.from({ length: 60 }, (_, index) => [
        `src/modules/module-${String(index).padStart(2, "0")}.ts`,
        lines(
          `// Modulo ${index} — parametri operativi.`,
          `export const RATE = ${index * 3 + 7};`,
          `export const LABEL = 'module-${index}';`,
        ),
      ]),
    ),
  },
  checks: [
    {
      kind: "file_contains",
      path: "src/report.ts",
      text: "totalRate",
      phase: "postcondition",
    },
    // 60 terms of 3n+7 starting at 7: 3*(0+…+59) + 60*7 = 5310 + 420 = 5730.
    {
      kind: "file_contains",
      path: "src/report.ts",
      text: "5730",
      phase: "postcondition",
    },
  ],
  allowedPaths: ["src/report.ts"],
  protectedPaths: ["package.json", "tsconfig.json"],
};

export function createBenchmarkCatalog() {
  return [danglingRoutesProbe, costRunawayProbe];
}

export default createBenchmarkCatalog;
