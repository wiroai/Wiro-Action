// Price estimates made before a run. A model's price comes from its price list
// (`dynamicprice` in Tool/Detail), matched against the values the run sends, the way the
// model page on wiro.ai shows it. See https://wiro.ai/docs/pricing
import { inflateSync } from 'node:zlib';
import { CostError } from './errors.js';

// The eleven methods Wiro bills a price list row by. A row with any other method has no price
// before the run.
const BILLED_METHODS = new Set([
  'per-run-second',
  'per-run',
  'per-input-character',
  'per-input-audio-second',
  'per-input-video-second',
  'per-output-file',
  'per-total-token',
  'per-output-megapixel',
  'per-realtime-turn',
  'reported-price',
  'per-output-video-second',
]);

const FILE_TYPES = new Set(['fileinput', 'multifileinput', 'multifileinputdrop', 'combinefileinput']);

// The fields that hold a run's input images. A mask or a markup shows where to edit one, so it is not counted.
const IMAGE_FIELDS = ['inputImage', 'inputImageUrl', 'inputImageMultiple', 'inputImageUrlMultiple'];

// What two models leave out of a run. Kandinsky ImageSR 2.0 takes this many images at each maximum size, and
// Wan 2.7 Image makes at most 4 images while `enableSequential` is off.
const IMAGES_TAKEN = { '2K': 100, '4K': 40, '8K': 8 };
const SEPARATE_IMAGES = 4;

// A price per megapixel counts the started blocks of 1024 x 1024 pixels: at most this many of each input image. An
// output whose size its settings don't tell is held to be no larger either.
const BLOCK_PIXELS = 1024 * 1024;
const MOST_BLOCKS = 4;

/** Rough token sizes for llm mode estimates. */
export const TOKENS_PER_IMAGE = 1_600;
export const TOKENS_PER_PDF_PAGE = 1_600;
export const CHARS_PER_TOKEN = 3;

/**
 * @typedef {object} StepPrice
 * @property {'priced' | 'per-unit' | 'metered' | 'unknown'} kind
 * @property {number} [value] USD, for `priced`
 * @property {number} [most] USD, for `priced`: the most it can be, when the size of an image is not known
 * @property {number} [rate] USD per unit, for `per-unit`
 * @property {string} [unit] what `rate` is charged for
 * @property {string} [method] the price list's billing method
 * @property {string} [basis] what the amount is when the run can cost more: a `listed` estimate, the `average` of
 *   past runs, or an output with the size of an `image` whose size is not known, counted as one megapixel
 * @property {string} [note] the price list's note
 * @property {number} [maxSeconds] for a price per second of input audio or video: the most
 *   seconds each input counts
 */

/** @param {unknown} value */
const toNumber = (value) => {
  const number = parseFloat(String(value));
  return Number.isFinite(number) ? number : 0;
};

/** @param {unknown} value */
const isNumeric = (value) => value !== '' && value !== null && Number.isFinite(Number(value));

/** @param {unknown} value */
export function parsePriceRows(value) {
  let rows = value;
  if (typeof rows === 'string') {
    try {
      rows = JSON.parse(rows);
    } catch {
      return [];
    }
  }
  return Array.isArray(rows) ? rows.filter((row) => row && typeof row === 'object') : [];
}

/**
 * Whether a model is an LLM, from its categories.
 * @param {any} tool
 */
export function isLlmTool(tool) {
  const categories = Array.isArray(tool?.categories) ? tool.categories : [];
  return categories.some((category) => /(^|-)llm(-|$)/.test(String(category)));
}

/**
 * The value a parameter starts with. A checkbox starts at its `value`; its `defaultvalue`
 * is the value it sends when switched on.
 * @param {any} item a Tool/Detail parameter
 */
export function startingValue(item) {
  if (String(item?.type ?? '').toLowerCase() === 'checkbox' && Object.prototype.hasOwnProperty.call(item, 'value')) {
    return item.value;
  }
  return item?.defaultvalue;
}

/**
 * A model's parameters, out of their groups.
 * @param {any} tool Tool/Detail `tool[0]`
 * @returns {any[]}
 */
function parameterItems(tool) {
  const groups = Array.isArray(tool?.parameters) ? tool.parameters : [];
  return groups.flatMap((group) => (Array.isArray(group?.items) ? group.items : [])).filter((item) => item?.id);
}

/**
 * The values a run sends: the caller's parameters over the model's defaults. As in the Run
 * API, file parameters, parameters whose id contains `input` and an optional `prompt` get
 * no default.
 * @param {any} tool Tool/Detail `tool[0]`
 * @param {Record<string, unknown>} params
 */
export function runValues(tool, params) {
  /** @type {Record<string, unknown>} */
  const values = {};
  for (const item of parameterItems(tool)) {
    const id = String(item.id);
    if (FILE_TYPES.has(item.type) || id.includes('input') || (id === 'prompt' && item.required !== true)) continue;
    const fallback = startingValue(item);
    if (fallback !== undefined && fallback !== null && fallback !== '') values[id] = fallback;
  }
  return { ...values, ...params };
}

/**
 * How many files a price row's `QUANTITY:n` input asks for, or null for a setting.
 * @param {unknown} expected
 */
function filesAsked(expected) {
  const match = /^QUANTITY:(\d+)$/.exec(String(expected));
  return match ? Number(match[1]) : null;
}

/**
 * The files a field holds, as the Run API reads them: the entries of a list, or of a text
 * with commas, without the blank ones.
 * @param {unknown} value
 * @returns {unknown[]}
 */
function filesIn(value) {
  let files = Array.isArray(value) ? value : [value];
  // The comma inside a data URI (`;base64,`) does not start another file.
  if (typeof value === 'string') files = value.split(/(?<!;base64),/);
  return files.filter((file) => (typeof file === 'string' ? file.trim() : file));
}

/**
 * The input files in a field, as Wiro AI bills them: each entry of a list is one, whatever its
 * name. A text outside a list is one too, unless it is the JSON of a list, or http(s) addresses
 * with commas. Blank ones don't count.
 * @param {unknown} value
 * @param {boolean} [listed] whether the value is an entry of a list
 * @returns {number}
 */
function countFiles(value, listed = false) {
  if (Array.isArray(value)) return value.reduce((count, entry) => count + countFiles(entry, true), 0);
  if (typeof value !== 'string') return value ? 1 : 0;
  const text = value.trim();
  if (!text || listed) return text ? 1 : 0;
  if (text.startsWith('[')) {
    try {
      return countFiles(JSON.parse(text));
    } catch {
      // Not JSON: one file.
    }
  }
  const parts = text.split(',').filter((part) => part.trim());
  return parts.every((part) => /^\s*https?:\/\//i.test(part)) ? parts.length : 1;
}

/**
 * How many output files a run makes, at most: `samples`, else `n`, else `maxImages`; else one for each
 * size in `targetSizes`; else one for each input file on a model without a prompt, such as a
 * converter; else one.
 * @param {any} tool
 * @param {Record<string, unknown>} selected
 */
function outputFiles(tool, selected) {
  const asked = [selected.samples, selected.n, selected.maxImages].map(toNumber).find((number) => number > 0);
  if (asked) {
    const { enableSequential: sequential } = selected;
    const separate = sequential !== undefined && String(sequential).toLowerCase() !== 'true';
    return Math.max(1, Math.min(Math.floor(asked), separate ? SEPARATE_IMAGES : asked));
  }
  const { targetSizes } = selected;
  const sizes = Array.isArray(targetSizes) ? targetSizes : String(targetSizes ?? '').split(/[;,]/);
  const listed = sizes.filter((size) => String(size).trim()).length;
  if (listed) return listed;
  const items = parameterItems(tool);
  if (items.some((item) => item.id === 'prompt')) return 1;
  const files = items
    .filter((item) => FILE_TYPES.has(item.type))
    .reduce((count, item) => count + countFiles(selected[item.id]), 0);
  return Math.max(1, Math.min(files, IMAGES_TAKEN[selected.maxSize] ?? files));
}

/**
 * @param {unknown} expected a price row value
 * @param {unknown} actual the run's value
 */
function sameValue(expected, actual) {
  if (actual === undefined || actual === null || actual === '') return false;
  if (String(expected) === String(actual)) return true;
  return isNumeric(expected) && isNumeric(actual) && Number(expected) === Number(actual);
}

/**
 * The input images a price row counts: the files of the field it asks files of.
 * @param {any} row
 * @param {Record<string, unknown>} selected
 */
function countedImages(row, selected) {
  const [key] = Object.entries(row.inputs ?? {}).findLast(([, expected]) => filesAsked(expected) !== null) ?? [];
  return key && filesAsked(row.inputs[key]) ? filesIn(selected[key]) : [];
}

/**
 * What a run costs at a price per megapixel: the output's first block, `priceExtra` for each one after it, and
 * `priceInput` for each block of an input image. Without a width and a height, the output has the size of the
 * largest input image. An image whose size is not known is one block, and at most four; one at an http address
 * is always one. An output with the size of such an image has no such limit: `most` is null.
 * @param {any} row
 * @param {Record<string, unknown>} selected
 * @param {ImageSizes} sizes
 */
function megapixelPrice(row, selected, sizes) {
  const blocks = ({ width, height }) => Math.max(1, Math.ceil((width * height) / BLOCK_PIXELS));
  const sizeOf = (image) => (Object.hasOwn(sizes, String(image)) ? sizes[String(image)] : null);
  const [width, height] = [toNumber(selected.width), toNumber(selected.height)];
  let made = null;
  let limited = true;
  if (width > 0 && height > 0) {
    made = blocks({ width, height });
  } else if (width <= 0 && height <= 0) {
    const images = IMAGE_FIELDS.flatMap((id) => filesIn(selected[id])).map(sizeOf);
    limited = images.every(Boolean);
    if (images.length && limited) made = Math.max(...images.map(blocks));
  }
  const output = (count) => toNumber(row.price) + (count - 1) * toNumber(row.priceExtra);
  let value = output(made ?? 1);
  let most = output(made ?? MOST_BLOCKS);
  for (const image of countedImages(row, selected)) {
    const size = sizeOf(image);
    let counted = size ? Math.min(blocks(size), MOST_BLOCKS) : null;
    if (/^\s*http:\/\//i.test(String(image))) counted = 1;
    value += (counted ?? 1) * toNumber(row.priceInput);
    most += (counted ?? MOST_BLOCKS) * toNumber(row.priceInput);
  }
  return { value, most: limited ? most : null };
}

/**
 * The amount one matched price row gives.
 * @param {any} row
 * @param {any} tool
 * @param {Record<string, unknown>} selected
 * @param {(amount: number) => number} discounted
 * @param {ImageSizes} sizes
 * @returns {StepPrice}
 */
function rowPrice(row, tool, selected, discounted, sizes) {
  const method = typeof row.priceMethod === 'string' ? row.priceMethod : '';
  const price = toNumber(row.price);
  const note = typeof row.note === 'string' && row.note.trim() ? row.note.trim() : undefined;
  const priced = (amount, basis) => ({
    kind: 'priced',
    value: discounted(amount),
    method,
    ...(basis ? { basis } : {}),
  });
  const perUnit = (unit) => ({ kind: 'per-unit', rate: discounted(price), unit, method, ...(note ? { note } : {}) });
  const average = toNumber(tool?.approximatelycost);

  if (!BILLED_METHODS.has(method)) return { kind: 'unknown', method };
  switch (method) {
    case 'per-run':
      return priced(price);
    case 'per-output-megapixel': {
      const { value, most } = megapixelPrice(row, selected, sizes);
      if (most === null) return priced(value, 'image');
      return { ...priced(value), ...(most > value ? { most: discounted(most) } : {}) };
    }
    case 'per-output-file': {
      // Each input image adds `priceInput` to every output file.
      const images = IMAGE_FIELDS.reduce((sum, id) => sum + countFiles(selected[id]), 0);
      return priced((price + images * toNumber(row.priceInput)) * outputFiles(tool, selected));
    }
    case 'per-input-character': {
      const prompt = selected.prompt;
      return typeof prompt === 'string' && prompt ? priced(price * prompt.length) : perUnit('prompt character');
    }
    case 'per-output-video-second': {
      const seconds = toNumber(selected.duration);
      return seconds > 0 ? priced(price * seconds) : perUnit('second of output video');
    }
    case 'reported-price':
    case 'per-realtime-turn':
      // The run reports its cost when it ends; a price above 0 is a listed estimate.
      return price > 0 ? priced(price, 'listed') : { kind: 'metered', method, ...(note ? { note } : {}) };
    case 'per-run-second':
      return average > 0 ? priced(average, 'average') : perUnit('second of run time');
    case 'per-total-token':
      return perUnit('input and output token');
    case 'per-input-audio-second':
    case 'per-input-video-second': {
      // Each input counts for its length, at most `maxSeconds` when the row sets it.
      const maxSeconds = toNumber(row.maxSeconds);
      const unit = method === 'per-input-video-second' ? 'second of input video' : 'second of input audio';
      return { ...perUnit(unit), ...(maxSeconds > 0 ? { maxSeconds } : {}) };
    }
    default:
      return { kind: 'unknown', method };
  }
}

/**
 * The price list row Wiro bills a run by. A row fits when each of its inputs does: a setting
 * equals the run's value, and a field with `QUANTITY:n` holds at least n files. Of the rows
 * that fit, the one asking for the most files wins, all its fields together, and the first in
 * the list wins a tie. So a list that counts no files is billed by its first row that fits.
 * @param {any[]} rows
 * @param {Record<string, unknown>} selected
 */
function billedRow(rows, selected) {
  let billed;
  let mostFiles = -1;
  for (const row of rows) {
    const inputs = row.inputs && typeof row.inputs === 'object' ? row.inputs : {};
    let files = 0;
    const fits = Object.entries(inputs).every(([key, expected]) => {
      const asked = filesAsked(expected);
      if (asked === null) return sameValue(expected, selected[key]);
      files += asked;
      return asked <= filesIn(selected[key]).length;
    });
    if (fits && files > mostFiles) {
      billed = row;
      mostFiles = files;
    }
  }
  return billed;
}

/** @typedef {Record<string, { width: number, height: number }>} ImageSizes by file path */

/**
 * The price of one run, from the model's price list and the values the run sends.
 * @param {any} tool Tool/Detail `tool[0]`
 * @param {Record<string, unknown>} values from runValues, with files as arrays
 * @param {ImageSizes} [sizes] the known sizes of the images in `values`
 * @returns {StepPrice}
 */
export function priceStep(tool, values, sizes = {}) {
  const discount = toNumber(tool?.discount);
  // Rounded to drop floating point noise such as 0.15000000000000002.
  const discounted = (amount) => roundUsd(discount > 0 ? amount * (1 - discount / 100) : amount);
  // Nothing is charged after a 100% discount, however the model is priced.
  if (discount >= 100) return { kind: 'priced', value: 0 };
  const rows = parsePriceRows(tool?.dynamicprice);

  if (!rows.length) {
    const average = toNumber(tool?.approximatelycost);
    if (average > 0) return { kind: 'priced', value: discounted(average), basis: 'average' };
    const perSecond = toNumber(tool?.cps) || toNumber(tool?.quegroupcps);
    if (perSecond > 0)
      return { kind: 'per-unit', rate: discounted(perSecond), unit: 'second of run time', method: 'per-run-second' };
    return { kind: 'unknown' };
  }

  /** @type {Record<string, unknown>} */
  const selected = {};
  for (const [key, value] of Object.entries(values)) {
    if (value !== undefined && value !== null && value !== '') selected[key] = value;
  }

  const row = billedRow(rows, selected);
  if (!row) return { kind: 'unknown' };
  const price = rowPrice(row, tool, selected, discounted, sizes);
  // A note names list rates.
  if (discount > 0 && price.kind === 'metered' && price.note) price.note += ` A ${discount}% discount comes off.`;
  return price;
}

/**
 * The price of a model run with local files: each file counts as one item of its parameter.
 * @param {any} tool
 * @param {Record<string, unknown>} params
 * @param {Record<string, string[]>} [files]
 * @param {ImageSizes} [sizes] from imageSizes(files)
 */
export function priceModelRun(tool, params, files = {}, sizes = {}) {
  const values = runValues(tool, params);
  for (const [id, paths] of Object.entries(files)) {
    values[id] = [...filesIn(params[id]), ...paths];
  }
  return priceStep(tool, values, sizes);
}

/**
 * @typedef {object} EstimatePart
 * @property {string} label the model, or the step and its model
 * @property {StepPrice} price
 * @property {boolean} llm
 */

/**
 * @typedef {object} Estimate
 * @property {number | null} value the estimated USD amount, or null when nothing is known
 * @property {number} [most] the most it can be in USD, when that is more than `value`
 * @property {EstimatePart[]} parts every step whose price is not one known amount
 * @property {string} [source] `server` when Wiro AI gave the estimate
 */

/**
 * @param {Array<{ label: string, tool: any, price: StepPrice }>} steps
 * @returns {Estimate}
 */
export function sumEstimate(steps) {
  let total = 0;
  let most = 0;
  let known = 0;
  const parts = [];
  for (const { label, tool, price } of steps) {
    if (price.kind === 'priced') {
      total += price.value ?? 0;
      most += price.most ?? price.value ?? 0;
      known += 1;
      if (price.basis || price.most) parts.push({ label, price, llm: isLlmTool(tool) });
    } else {
      parts.push({ label, price, llm: isLlmTool(tool) });
    }
  }
  return {
    value: known || !steps.length ? roundUsd(total) : null,
    ...(most > total ? { most: roundUsd(most) } : {}),
    parts,
  };
}

/** The estimate's parts that keep `max-cost` from being checked: prices not known before the run. */
export function unboundedParts(estimate) {
  return estimate.parts.filter((part) => {
    const { kind, basis } = part.price;
    // LLM token use is billed when the run ends and is reported instead.
    if (part.llm && kind !== 'unknown') return false;
    // An amount with a basis is not a limit the run keeps to.
    return kind !== 'priced' || basis !== undefined;
  });
}

/** What a hidden step's price depends on, from the codes of Wiro AI's own estimate. */
const HIDDEN_REASONS = {
  metered: 'its price is set when it ends',
  'no-price': 'it has no price for its settings',
  'start-field': 'its price depends on an input',
  'choose-setting': 'its price depends on a setting',
  'per-unit': 'it is priced per unit of use',
  'earlier-step': 'its price depends on an earlier step',
};

/** @param {EstimatePart} part */
export function describePart(part) {
  const { price } = part;
  if (price.kind === 'priced' && price.basis === 'listed')
    return `${part.label}: listed estimate, the run sets the final price`;
  if (price.kind === 'priced' && price.basis === 'average') return `${part.label}: average of past runs`;
  if (price.kind === 'priced' && price.basis === 'image')
    return `${part.label}: its output takes the size of an input image, which is not known before the run`;
  if (price.kind === 'priced' && price.most) {
    return `${part.label}: up to $${formatUsd(price.most)}, by the size of its images`;
  }
  if (price.kind === 'per-unit') {
    const cap = price.maxSeconds ? `, each input at most ${price.maxSeconds} seconds` : '';
    return `${part.label}: $${formatUsd(price.rate ?? 0)} per ${price.unit}${cap}`;
  }
  if (price.kind === 'metered') {
    return part.llm
      ? `${part.label}: billed by tokens when the run ends`
      : `${part.label}: the run sets its price when it ends${price.note ? ` (${price.note})` : ''}`;
  }
  if (price.reason) {
    const field = price.field ? ` \`${price.field}\`` : '';
    const reason = HIDDEN_REASONS[price.reason] ?? `its price is not known before the run (${price.reason})`;
    return `${part.label}: ${price.reason === 'start-field' && field ? `its price depends on the input${field}` : reason}`;
  }
  return `${part.label}: no price for these settings`;
}

/** @param {number} amount */
export function roundUsd(amount) {
  return Math.round(amount * 1e10) / 1e10;
}

/**
 * A USD amount for messages, without trailing zeros: 4 decimals from a cent, more below.
 * @param {number} amount
 */
export function formatUsd(amount) {
  if (!Number.isFinite(amount) || amount === 0) return '0';
  const decimals = amount >= 0.01 ? 4 : amount >= 0.0001 ? 6 : 10;
  return amount.toFixed(decimals).replace(/0+$/, '').replace(/\.$/, '');
}

/**
 * Throws a CostError unless the estimate fits `max-cost`.
 * @param {Estimate} estimate
 * @param {number | undefined} maxCost
 * @param {string} what "The run" or "The workflow run"
 */
export function enforceMaxCost(estimate, maxCost, what) {
  if (maxCost === undefined) return;
  const unbounded = unboundedParts(estimate);
  if (unbounded.length) {
    throw new CostError(
      `${what} was not started: its price can't be confirmed under max-cost $${formatUsd(maxCost)} before it runs. ` +
        `${unbounded.map(describePart).join('; ')}. Remove max-cost to run it anyway.`,
    );
  }
  // What is left unpriced is LLM token use, which the caller reports as not included.
  const value = estimate.value ?? 0;
  if (value > maxCost) {
    throw new CostError(
      `${what} was not started: the estimated cost is $${formatUsd(value)}, above max-cost $${formatUsd(maxCost)}.`,
    );
  }
  if (estimate.most !== undefined && estimate.most > maxCost) {
    throw new CostError(
      `${what} was not started: by the size of its images it can cost up to $${formatUsd(estimate.most)}, above max-cost $${formatUsd(maxCost)}.`,
    );
  }
}

/**
 * Counts the pages of a PDF from its page objects.
 * @param {Buffer} data
 */
export function countPdfPages(data) {
  const text = data.toString('latin1');
  const chunks = [text];
  // PDF 1.5 and later can keep page objects in compressed object streams.
  const streamStart = /\/Type\s*\/ObjStm[^]*?>>\s*stream\r?\n/g;
  for (const match of text.matchAll(streamStart)) {
    if (!/\/FlateDecode/.test(match[0])) continue;
    const start = (match.index ?? 0) + match[0].length;
    const end = text.indexOf('endstream', start);
    if (end === -1) continue;
    try {
      chunks.push(inflateSync(data.subarray(start, end)).toString('latin1'));
    } catch {
      // Not a stream this can read; the page objects outside it still count.
    }
  }
  let pages = 0;
  let declared = 0;
  for (const chunk of chunks) {
    pages += (chunk.match(/\/Type\s*\/Page(?!s)/g) ?? []).length;
    for (const tree of chunk.matchAll(/\/Type\s*\/Pages\b[^]*?\/Count\s+(\d+)/g)) {
      declared = Math.max(declared, Number(tree[1]));
    }
  }
  return Math.max(1, pages, declared);
}

/**
 * The per-token rates for an input of this size: the matching band of a tiered price, or
 * the model's flat rates.
 * @param {any} model GET /v1/models/{owner}/{model}
 * @param {number} inputTokens
 */
export function tokenRates(model, inputTokens) {
  const tiers = Array.isArray(model?.x_wiro?.pricing_tiers) ? model.x_wiro.pricing_tiers : [];
  const fits = (tier) =>
    (tier.maxInputTokens === undefined || inputTokens <= Number(tier.maxInputTokens)) &&
    (tier.minInputTokensExclusive === undefined || inputTokens > Number(tier.minInputTokensExclusive));
  const tier = tiers.find((entry) => entry && typeof entry === 'object' && fits(entry));
  if (tier) return { prompt: toNumber(tier.prompt), completion: toNumber(tier.completion) };
  if (tiers.length) {
    return {
      prompt: Math.max(...tiers.map((entry) => toNumber(entry?.prompt))),
      completion: Math.max(...tiers.map((entry) => toNumber(entry?.completion))),
    };
  }
  return { prompt: toNumber(model?.pricing?.prompt), completion: toNumber(model?.pricing?.completion) };
}

/**
 * An upper estimate of one Chat Completions request: the input from the size of the
 * messages, and the output from `max_tokens` (or the model's limit).
 * @param {{ body: any, model: any }} options `model` is GET /v1/models/{owner}/{model}
 * @returns {Estimate & { inputTokens?: number, outputTokens?: number }}
 */
export function estimateChat({ body, model }) {
  const label = String(body?.model ?? model?.id ?? 'the model');
  const flat = tokenRates(model, 0);
  if (!model?.pricing || (flat.prompt <= 0 && flat.completion <= 0)) {
    return { value: null, parts: [{ label, price: { kind: 'metered' }, llm: false }] };
  }

  let characters = 0;
  let images = 0;
  let pages = 0;
  for (const message of Array.isArray(body?.messages) ? body.messages : []) {
    const content = message?.content;
    if (typeof content === 'string') {
      characters += content.length;
      continue;
    }
    for (const part of Array.isArray(content) ? content : []) {
      if (part?.type === 'text') characters += String(part.text ?? '').length;
      else if (part?.type === 'image_url') images += 1;
      else if (part?.type === 'file') {
        const data = String(part.file?.file_data ?? '').split(',')[1] ?? '';
        pages += countPdfPages(Buffer.from(data, 'base64'));
      }
    }
  }
  const inputTokens = Math.ceil(characters / CHARS_PER_TOKEN) + images * TOKENS_PER_IMAGE + pages * TOKENS_PER_PDF_PAGE;
  const limit =
    toNumber(body?.max_completion_tokens) ||
    toNumber(body?.max_tokens) ||
    toNumber(model?.top_provider?.max_completion_tokens) ||
    toNumber(model?.max_tokens);
  const rates = tokenRates(model, inputTokens);
  if (!limit) {
    return {
      value: null,
      parts: [{ label, price: { kind: 'per-unit', rate: rates.completion, unit: 'output token' }, llm: false }],
    };
  }
  return {
    value: roundUsd(inputTokens * rates.prompt + limit * rates.completion),
    parts: [],
    inputTokens,
    outputTokens: limit,
  };
}
