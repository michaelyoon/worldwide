// Editing a config file in place: the changes an editor (the desktop app) makes, applied to the YAML document so the
// user's comments, ordering and formatting survive. Every edit is validated as a whole config;
// nothing is written until `save`.
import { readFileSync } from 'node:fs';
import { isMap, isScalar, isSeq, parseDocument, type Document } from 'yaml';
import { z } from 'zod';
import { DEFAULT_METHOD, type BandSpec } from '../core/config.ts';
import { canonicalPrice } from '../core/money.ts';
import { writeFileAtomic } from '../storage.ts';
import { type ConfigFile, configSchema, type ProductConfig } from './schema.ts';

export type OverrideValue = string | 'default';

export class ConfigEditor {
  private doc: Document;
  /** The saved file as the yaml package prints it (it normalizes some spacing), for `dirty`. */
  private savedRender: string;
  private savedText: string;
  /** The document before each edit, for undo. */
  private history: Document[] = [];
  readonly productIndex: number;
  readonly path: string;

  private constructor(path: string, text: string, productId: string | undefined) {
    this.path = path;
    this.doc = parseDocument(text);
    if (this.doc.errors.length) throw new Error(`${path}: ${this.doc.errors[0]?.message}`);
    this.savedText = text;
    this.savedRender = this.text();
    const file = this.validate();
    if (!file.ok) throw new Error(`${path} is not a valid config:\n${file.error}`);
    const ids = file.config.products.map((p) => p.id);
    const i = productId === undefined ? 0 : ids.indexOf(productId);
    if (i < 0) throw new Error(`no product ${productId} in ${path} (have: ${ids.join(', ')})`);
    if (productId === undefined && ids.length > 1) throw new Error(`${path} has ${ids.length} products; choose one with --product (${ids.join(', ')})`);
    this.productIndex = i;
  }

  static open(path: string, productId?: string): ConfigEditor {
    return new ConfigEditor(path, readFileSync(path, 'utf8'), productId);
  }

  static fromText(path: string, text: string, productId?: string): ConfigEditor {
    return new ConfigEditor(path, text, productId);
  }

  /** The file as it would be saved now. */
  text(): string {
    // No line folding: a long flow map such as `google: { packageName: ..., productId: ... }` stays on its line.
    return this.doc.toString({ lineWidth: 0 });
  }

  get dirty(): boolean {
    return this.text() !== this.savedRender;
  }

  validate(): { ok: true; config: ConfigFile } | { ok: false; error: string } {
    const r = configSchema.safeParse(this.doc.toJS());
    return r.success ? { ok: true, config: r.data } : { ok: false, error: z.prettifyError(r.error) };
  }

  /** The validated config. Edits are checked before they are kept, so this holds after any edit. */
  config(): ConfigFile {
    const r = this.validate();
    if (!r.ok) throw new Error(r.error);
    return r.config;
  }

  product(): ProductConfig {
    const p = this.config().products[this.productIndex];
    if (!p) throw new Error('no product');
    return p;
  }

  /** Bands as the engine sees them: the file's, or the defaults when the file names none. */
  bands(): BandSpec[] {
    return this.config().method.bands ?? DEFAULT_METHOD.bands;
  }

  excludedIncome(): string[] {
    return this.config().method.excludedIncome ?? DEFAULT_METHOD.excludedIncome;
  }

  // ---- edits: each applies, validates, and rolls back with an error if the result is invalid ----

  private edit(change: () => void): void {
    const before = this.doc.clone();
    change();
    const r = this.validate();
    if (!r.ok) {
      this.doc = before;
      throw new Error(r.error);
    }
    this.history.push(before);
  }

  /** Undo the last edit. False when there is nothing to undo. */
  undo(): boolean {
    const prev = this.history.pop();
    if (!prev) return false;
    this.doc = prev;
    return true;
  }

  private productPath(...rest: (string | number)[]): (string | number)[] {
    return ['products', this.productIndex, ...rest];
  }

  /** Set a country's override: a base-currency price, "default" (the store's own price), or null to remove it. */
  setOverride(iso3: string, value: OverrideValue | null): void {
    this.edit(() => {
      if (value === null) {
        this.doc.deleteIn(this.productPath('overrides', iso3));
        const overrides = this.doc.getIn(this.productPath('overrides'));
        if (isMap(overrides) && overrides.items.length === 0) this.doc.deleteIn(this.productPath('overrides'));
        return;
      }
      if (!isMap(this.doc.getIn(this.productPath('overrides')))) this.doc.setIn(this.productPath('overrides'), this.doc.createNode({}));
      this.doc.setIn(this.productPath('overrides', iso3), value === 'default' ? 'default' : priceNode(value));
    });
  }

  /** The app's display name, or null to remove it and show `app` instead. */
  setName(name: string | null): void {
    this.edit(() => {
      if (name === null || !name.trim()) return void this.doc.delete('name');
      if (this.doc.has('name')) return this.doc.set('name', name.trim());
      // A new name goes right after `app`, where a reader looks for it.
      const map = this.doc.contents;
      if (!isMap(map)) return this.doc.set('name', name.trim());
      const at = map.items.findIndex((p) => isScalar(p.key) && p.key.value === 'app');
      map.items.splice(at + 1, 0, this.doc.createPair('name', name.trim()));
    });
  }

  setBasePrice(price: string): void {
    this.edit(() => this.doc.setIn(this.productPath('base', 'price'), priceNode(price)));
  }

  setFloor(price: string | null): void {
    this.edit(() => (price === null ? this.doc.deleteIn(this.productPath('floor')) : this.doc.setIn(this.productPath('floor'), priceNode(price))));
  }

  /** A subscription's: whether a lower price also moves people already subscribed. */
  setExistingSubscribers(value: 'keep' | 'lower'): void {
    if (this.product().type !== 'subscription') throw new Error('only a subscription has existing subscribers');
    this.edit(() => this.doc.setIn(this.productPath('existingSubscribers'), value));
  }

  setTolerance(share: number): void {
    this.edit(() => this.doc.setIn(['tolerance'], round(share, 4)));
  }

  /** Replace the bands. They are kept sorted by `below`; equal thresholds are an error. */
  setBands(bands: readonly BandSpec[]): void {
    const sorted = [...bands].sort((a, b) => a.below - b.below);
    for (let i = 1; i < sorted.length; i++) {
      if (sorted[i]?.below === sorted[i - 1]?.below) throw new Error(`two bands end at the same price level (${sorted[i]?.below})`);
    }
    if (sorted.length === 0) throw new Error('keep at least one band');
    this.edit(() => {
      if (!isMap(this.doc.get('method'))) this.doc.set('method', this.doc.createNode({}));
      const node = this.doc.createNode(
        sorted.map((b) => ('multiplier' in b ? { below: round(b.below, 4), multiplier: round(b.multiplier, 4) } : { below: round(b.below, 4), price: Number(b.price) })),
      );
      // One band per line, in flow style: `- { below: 0.2, multiplier: 0.2 }`.
      if (isSeq(node)) for (const item of node.items) if (isMap(item)) item.flow = true;
      this.doc.setIn(['method', 'bands'], node);
    });
  }

  setExcludedIncome(groups: readonly string[]): void {
    this.edit(() => {
      if (!isMap(this.doc.get('method'))) this.doc.set('method', this.doc.createNode({}));
      const node = this.doc.createNode([...groups]);
      if (isSeq(node)) node.flow = true;
      this.doc.setIn(['method', 'excludedIncome'], node);
    });
  }

  /**
   * Put the method, tolerance and lowest price back to the defaults, as one edit: removing
   * `method` leaves the default preset, `tolerance` goes back to 10% and the product's floor goes.
   * With `overrides`, the product's per-country prices go too. The base price and stores stay.
   */
  restoreDefaults(opts: { overrides: boolean }): void {
    this.edit(() => {
      this.doc.delete('method');
      this.doc.set('tolerance', DEFAULT_METHOD.tolerance);
      this.doc.deleteIn(this.productPath('floor'));
      if (opts.overrides) this.doc.deleteIn(this.productPath('overrides'));
    });
  }

  /** True once anything has been saved this session. */
  savedOnce = false;

  save(): void {
    const text = this.text();
    writeFileAtomic(this.path, text);
    this.savedOnce = true;
    this.savedText = text;
    this.savedRender = text;
  }

  /** Undo every edit since the last save. */
  revert(): void {
    this.doc = parseDocument(this.savedText);
    this.history = [];
  }
}

/** A price as a plain YAML number (4.99). The loader reads 1.1 back as "1.10". */
const priceNode = (price: string): number => Number(canonicalPrice(price));

const round = (n: number, places: number) => Number(n.toFixed(places));
