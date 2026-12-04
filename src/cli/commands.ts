// The commands, as text and JSON over the library interface (src/api). Everything a command does
// is in the interface; this file only decides what to print and the exit code.
import { writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import { refreshData, reindexHistory } from '../api/data.ts';
import { type CheckResult, type Finding, loadPlan, openProject, type Plan, type Project, type RestoreChange, type RunInfo, runOf, savePlan } from '../api/project.ts';
import { label } from '../core/money.ts';
import type { GlobalOptions } from '../run.ts';
import { planPage } from '../mcp/views/page.ts';
import { purgeRecordings } from '../storage.ts';
import { type PlanHeader, planJson, renderPlan, renderWrites, table, useColor, WARN } from './output.ts';

export { lastReclassification } from '../api/project.ts';

export interface CommandOptions extends GlobalOptions {
  json: boolean;
  yes: boolean;
  dryRun: boolean;
  out?: string;
  /** plan: also write the plan as one HTML page here. */
  html?: string;
  olderThan?: string;
  includeApplies: boolean;
}

/** Output channel: text goes to stdout as it's produced; with --json, one JSON document at the end. */
export class Out {
  private doc: Record<string, unknown> = {};
  readonly json: boolean;
  constructor(json: boolean) {
    this.json = json;
  }
  text(s = ''): void {
    if (!this.json) process.stdout.write(`${s}\n`);
  }
  set(fields: Record<string, unknown>): void {
    Object.assign(this.doc, fields);
  }
  flush(): void {
    if (this.json) process.stdout.write(`${JSON.stringify(this.doc, null, 2)}\n`);
  }
}

const open = (opts: CommandOptions): Project =>
  openProject({
    config: opts.config,
    store: opts.store,
    ...(opts.product !== undefined ? { product: opts.product } : {}),
    ...(opts.data !== undefined ? { data: opts.data } : {}),
    ...(opts.replay !== undefined ? { replay: opts.replay } : {}),
  });

const header = (plan: Plan, title: string): PlanHeader => ({
  title,
  configPath: plan.configPath,
  config: plan.config,
  bands: plan.bands,
  dataset: plan.dataset,
  stores: plan.stores,
  playByHand: plan.playByHand,
});

function datasetNote(plan: Plan, out: Out): void {
  if (plan.dataset.stale) out.text(`\nThe World Bank dataset is ${plan.dataset.ageDays} days old. Run \`worldwide data refresh\` to pin a current one.`);
}

/** Say where the run's recording went, and any problem adding it to history. */
function finish(run: RunInfo | undefined, out: Out): void {
  if (run?.recording) out.text(`Recorded: ${run.recording}`);
  if (run?.historyError) out.text(`${WARN} The run was recorded, but adding it to the history database failed: ${run.historyError}`);
  out.set({ recording: run?.recording ?? null, ...(run?.historyError ? { historyError: run.historyError } : {}) });
}

/** Print a failed run's recording before the error propagates. */
const reportFailure = (out: Out) => (e: unknown): never => {
  if (runOf(e)) finish(runOf(e), out);
  throw e;
};

async function confirm(command: 'apply' | 'restore', question: string, opts: CommandOptions): Promise<boolean> {
  if (opts.yes) return true;
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new Error(`${command} writes to the stores and needs confirmation: run it in a terminal, or pass --yes`);
  }
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return /^y(es)?$/i.test((await rl.question(`${question} [y/N] `)).trim());
  } finally {
    rl.close();
  }
}

// ---- plan ----

export async function planCommand(opts: CommandOptions, out: Out): Promise<number> {
  const project = open(opts);
  const plan = await project.plan();
  const h = header(plan, `worldwide plan: ${plan.app} / ${plan.product} (nothing is changed)`);
  out.text(renderPlan(h, plan.rows, useColor() && !opts.json));
  out.text(`\n${renderWrites(plan.writes)}`);
  out.set({ command: 'plan', app: plan.app, product: plan.product, ...planJson(h, plan.rows), writes: plan.writes });
  if (plan.summary.changes.apple + plan.summary.changes.google && !opts.out) out.text('\nRun `worldwide apply` to write them.');
  if (opts.out) {
    savePlan(plan, opts.out);
    out.text(`Plan saved to ${opts.out}. \`worldwide apply ${opts.out}\` writes exactly this plan.`);
    out.set({ savedPlan: opts.out });
  }
  if (opts.html) {
    writeFileSync(opts.html, planPage(plan));
    out.text(`Plan page written to ${opts.html}. Open it in a browser; it changes nothing.`);
    out.set({ page: opts.html });
  }
  datasetNote(plan, out);
  finish(plan.run, out);
  return 0;
}

// ---- apply ----

export async function applyCommand(opts: CommandOptions, planFile: string | undefined, out: Out): Promise<number> {
  if (opts.replay && !opts.dryRun) throw new Error('apply cannot run on a replay: it writes to the stores (add --dry-run to see what it would do)');
  const project = open(opts);
  const color = useColor() && !opts.json;
  const r = await project
    .apply({
      ...(planFile ? { plan: loadPlan(planFile) } : {}),
      dryRun: opts.dryRun,
      confirm: async ({ changes }) => {
        out.text('');
        const what = [changes.apple ? `${changes.apple} on the App Store` : '', changes.google ? `${changes.google} on Google Play` : ''].filter(Boolean).join(' and ');
        return confirm('apply', `Write ${what}?`, opts);
      },
      onProgress: (e) => {
        if (e.kind === 'planned') {
          const h = header(e.plan, `worldwide apply${opts.dryRun ? ' --dry-run' : ''}: ${e.plan.app} / ${e.plan.product}`);
          out.text(renderPlan(h, e.plan.rows, color));
          out.text(`\n${renderWrites(e.plan.writes)}`);
          out.set({ command: 'apply', dryRun: opts.dryRun, app: e.plan.app, product: e.plan.product, ...planJson(h, e.plan.rows), writes: e.plan.writes });
        } else if (e.kind === 'snapshot') {
          out.text(`Snapshot of the prices before this apply: ${e.path}`);
          out.set({ snapshot: e.path });
        } else if (e.store === 'apple') {
          out.text(e.written ? 'App Store: prices written, re-read.' : 'App Store: nothing to write.');
        } else {
          out.text(e.written ? 'Google Play: prices written, re-read.' : 'Google Play: nothing to write.');
        }
      },
    })
    .catch(reportFailure(out));

  const byHandNote = r.plan?.playByHand ? ` Google Play's prices are set by hand in Play Console (listed above).` : '';
  let code = 0;
  switch (r.outcome) {
    case 'stale':
      out.set({ command: 'apply', applied: false, stale: r.stale });
      out.text(`Live prices have changed since ${planFile} was saved, so it was not applied. Run plan again.\n  ${(r.stale ?? []).join('\n  ')}`);
      code = 1;
      break;
    case 'nothing-to-apply': {
      const w = r.plan?.writes;
      const nothing = !w?.apple && !w?.google && !w?.subscription ? 'no store here can be written through its API.' : r.plan?.playByHand ? 'the App Store already matches the plan.' : 'every store already matches the plan.';
      out.text(`\nNothing to apply: ${nothing}${byHandNote}`);
      out.set({ applied: false });
      break;
    }
    case 'dry-run':
      out.text('\nDry run: nothing was written.');
      out.set({ applied: false });
      break;
    case 'declined':
      out.text('Not applied.');
      out.set({ applied: false });
      code = 1;
      break;
    case 'applied':
      out.set({ applied: true, didNotTake: r.didNotTake, ...(r.notMoved ? { notMoved: r.notMoved } : {}) });
      if (r.notMoved) {
        out.text(`\n${WARN} ${r.notMoved}`);
        code = 1;
      }
      if (r.didNotTake.length) {
        out.text(`\n${WARN} DID NOT TAKE (${r.didNotTake.length}):\n  ${r.didNotTake.join('\n  ')}`);
        out.text(`Restore the previous prices with: worldwide restore ${r.snapshot}`);
        code = 1;
      } else {
        out.text(`\nVerified: every store written now matches the plan. Prices take a few hours to reach devices.${byHandNote}`);
      }
      break;
  }
  finish(r.run, out);
  return code;
}

// ---- restore ----

const changeText = (c: RestoreChange) =>
  `${c.code} ${c.store === 'apple' ? 'App Store' : 'Play'} ${c.from ? label(c.from) : '-'} -> ${label(c.to)}${c.automatic ? ' (automatic)' : ''}`;

export async function restoreCommand(opts: CommandOptions, target: string | undefined, out: Out): Promise<number> {
  const project = open(opts);
  const name = `${project.app} / ${project.product}`;
  if (!target) {
    const snapshots = project.snapshots();
    out.set({ command: 'restore', snapshots });
    out.text(snapshots.length ? `Snapshots for ${name}, oldest first:\n  ${snapshots.join('\n  ')}\n\nRestore one with: worldwide restore <path>` : `No snapshots for ${name} yet.`);
    return 0;
  }
  const r = await project
    .restore(target, {
      confirm: ({ changes }) => confirm('restore', `\nWrite ${changes.length} changes?`, opts),
      onProgress: (e) => {
        if (e.kind === 'planned') {
          const lines = e.changes.map(changeText);
          out.set({ command: 'restore', snapshot: e.snapshot, changes: lines });
          out.text(`worldwide restore: ${name} to the snapshot taken ${e.takenAt}\n\nChanges (${lines.length})`);
          for (const l of lines) out.text(`  ${l}`);
        } else {
          out.text(`Snapshot of the prices before this restore: ${e.path}`);
        }
      },
    })
    .catch((e: unknown) => {
      if (e instanceof Error && e.message.endsWith('is not a worldwide snapshot')) {
        e.message += `. Snapshots are listed by \`worldwide restore\` with no snapshot; a run recording (.json.gz) is not one.`;
      }
      return reportFailure(out)(e);
    });
  let code = 0;
  if (r.outcome === 'nothing-to-restore') out.text('\nNothing to restore: the stores already match the snapshot.');
  else if (r.outcome === 'declined') {
    out.text('Not restored.');
    code = 1;
  } else {
    out.set({ restored: true, didNotTake: r.didNotTake });
    if (r.didNotTake.length) {
      out.text(`\n${WARN} DID NOT TAKE (${r.didNotTake.length}):\n  ${r.didNotTake.join('\n  ')}`);
      code = 1;
    } else out.text('\nVerified: every store written now matches the snapshot.');
  }
  finish(r.run, out);
  return code;
}

// ---- data ----

export async function dataRefreshCommand(out: Out): Promise<number> {
  const r = await refreshData();
  out.set({ command: 'data refresh', path: r.path, previous: r.previous, incomeChanges: r.incomeChanges });
  out.text(`Pinned ${r.path}`);
  out.text(r.incomeChanges.length ? `Income groups changed since ${r.previous} (${r.incomeChanges.length}):\n  ${r.incomeChanges.join('\n  ')}` : `No income-group changes since ${r.previous}.`);
  out.text('Run `worldwide plan` to see what it changes.');
  return 0;
}

export function dataPurgeCommand(opts: CommandOptions, out: Out): number {
  if (!opts.olderThan) throw new Error('data purge needs --older-than, e.g. --older-than 90d (days), 12w or 6m');
  const removed = purgeRecordings(opts.olderThan, { includeApplies: opts.includeApplies });
  out.set({ command: 'data purge', removed });
  out.text(`Removed ${removed.length} recording${removed.length === 1 ? '' : 's'} older than ${opts.olderThan}${opts.includeApplies ? '' : ' (apply and restore runs kept; --include-applies removes them too)'}.`);
  return 0;
}

export async function dataReindexCommand(opts: CommandOptions, out: Out): Promise<number> {
  const r = await reindexHistory(opts.config);
  out.set({ command: 'data reindex', indexed: r.indexed, skipped: r.skipped });
  out.text(`Indexed ${r.indexed.length} run${r.indexed.length === 1 ? '' : 's'} into ${r.database}.`);
  if (r.skipped.length) out.text(`Skipped ${r.skipped.length}:\n  ${r.skipped.join('\n  ')}`);
  return 0;
}

// ---- check ----

/**
 * Drift and change detection: live prices outside tolerance (and whether they moved since the
 * last apply or the target did), countries whose band, status or income group changed since the
 * last apply, and an out-of-date dataset. Exit 3 when anything needs a look, 0 when nothing does.
 */
export async function checkCommand(opts: CommandOptions, out: Out): Promise<number> {
  const project = open(opts);
  const r: CheckResult = await project.check();
  if (r.historyReadError) out.text(`${WARN} Could not read the history database: ${r.historyReadError}`);
  const last = r.lastApply;
  out.set({
    command: 'check',
    app: project.app,
    product: project.product,
    dataset: { name: r.dataset.name, retrievedAt: r.dataset.retrievedAt, ageDays: r.dataset.ageDays },
    lastApply: last,
    findings: r.findings,
  });
  out.text(`worldwide check: ${project.app} / ${project.product}`);
  out.text(
    last
      ? `Last apply: ${last.at.slice(0, 16).replace('T', ' ')} UTC (${last.verified === false ? 'some prices did not take' : last.verified ? 'verified' : 'verification not recorded'}), dataset ${last.dataset}`
      : 'No apply recorded yet. Drift is measured against the plan alone.',
  );
  out.text(`Data: ${r.dataset.name}, retrieved ${r.dataset.retrievedAt.slice(0, 10)} (${r.dataset.ageDays} days ago)`);
  if (r.notes.length) {
    for (const n of r.notes) out.text(n);
    out.set({ notes: r.notes });
  }
  const color = useColor() && !opts.json;
  const sections: [Finding['kind'], string][] = [
    ['drift', 'Live prices outside the tolerance'],
    ['moved', 'Changed since the last apply'],
    ['did-not-take', 'Did not take'],
    ['warning', 'Warnings'],
    ['dataset', 'Data'],
  ];
  for (const [kind, title] of sections) {
    const list = r.findings.filter((f) => f.kind === kind);
    if (!list.length) continue;
    out.text(`\n${title} (${list.length})`);
    for (const f of list) out.text(kind === 'warning' && color ? `  \x1b[33m${WARN} ${f.message}\x1b[39m` : `  ${f.message}`);
  }
  const n = r.findings.length;
  out.text(n ? `\n${n} thing${n === 1 ? '' : 's'} to look at. \`worldwide plan\` shows what apply would change.` : '\nAll in sync. Nothing to do.');
  finish(r.run, out);
  return n ? 3 : 0;
}

// ---- history ----

const amt = (currency: string | null, amount: number | null) => (currency && amount !== null ? `${currency} ${Number(amount.toFixed(2))}` : '-');

export function historyCommand(opts: CommandOptions, country: string | undefined, out: Out): number {
  const project = open(opts);
  const { app, product } = project;
  if (!country) {
    const runs = project.runs();
    out.set({ command: 'history', app, product, runs });
    out.text(`Runs for ${app} / ${product}, newest first (${runs.length})`);
    out.text(
      table(
        runs.map((r) => [
          r.at.slice(0, 16).replace('T', ' '),
          r.command,
          r.dataset,
          r.applied ? (r.verified === false ? `applied, ${r.didNotTake.length} did not take` : r.verified ? 'applied, verified' : 'applied') : '',
          r.changes ? `${r.changes} change${r.changes === 1 ? '' : 's'} planned` : 'in sync',
        ]),
      ).join('\n'),
    );
    if (!runs.length) out.text('  (none yet: every plan, check and apply adds one)');
    return 0;
  }
  const rows = project.countryHistory(country);
  out.set({ command: 'history', app, product, country, rows });
  if (!rows.length) {
    out.text(`No history for ${country} in ${app} / ${product}.`);
    return 0;
  }
  out.text(`${rows[0]?.key} ${rows[0]?.name}, newest first`);
  const cell = (cur: string | null, now: number | null, target: number | null, after: number | null) => {
    if (now === null) return '';
    const s = `${amt(cur, now)}${target !== null && target !== now ? ` (target ${amt(cur, target)})` : ''}`;
    return after !== null && after !== now ? `${s} -> ${amt(cur, after)}` : s;
  };
  out.text(
    table(
      rows.map((r) => [
        r.at.slice(0, 16).replace('T', ' '),
        r.command,
        r.status === 'banded' || r.status === 'override' ? `$${r.band_price}` : r.status,
        r.level !== null ? `level ${r.level.toFixed(2)}` : '',
        r.apple_current !== null ? `App Store ${cell(r.apple_current_currency, r.apple_current, r.apple_target, r.apple_after)}` : '',
        r.google_current !== null ? `Play ${cell(r.google_current_currency, r.google_current, r.google_target, r.google_after)}` : '',
      ]),
    ).join('\n'),
  );
  return 0;
}
