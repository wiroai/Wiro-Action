import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { priceModelRun } from '../src/pricing.js';

// The live price lists that count files, with the settings they name.
const { models } = JSON.parse(readFileSync(new URL('./models-priced-by-files.json', import.meta.url), 'utf8'));
const find = (slug) => models.find((model) => model.slug === slug);
const urls = (count) => Array.from({ length: count }, (_, index) => `https://example.com/${index}.png`);

/** What a run can hold for a setting: nothing, every value it takes, and those just outside its limits. */
function valuesOf(item) {
  if (item.type === 'combinefileinput') {
    const lists = Array.from({ length: item.maxinputlength + 1 }, (_, index) => urls(index + 1));
    return [undefined, '', 'https://example.com/0.png', ...lists];
  }
  if (item.options) return [undefined, ...item.options.map(({ value }) => value)];
  const [min, max] = [Number(item.minvalue), Number(item.maxvalue)];
  const every = Array.from({ length: Math.min(max - min, 10) + 3 }, (_, index) => String(min - 1 + index));
  return [undefined, '', ...(max - min > 10 ? [String(min), String((min + max) / 2), String(max)] : every)];
}

/** Every combination of the settings, without the ones left out. */
function* runsOf(items) {
  const domains = items.map(valuesOf);
  const total = domains.reduce((count, domain) => count * domain.length, 1);
  for (let number = 0; number < total; number++) {
    const run = {};
    let rest = number;
    for (const [index, domain] of domains.entries()) {
      const value = domain[rest % domain.length];
      if (value !== undefined) run[items[index].id] = value;
      rest = Math.floor(rest / domain.length);
    }
    yield run;
  }
}

/** The row Wiro AI bills: of the rows that fit the run, the first of those that ask for the most files. */
function billedRow(rows, items, run) {
  const held = { ...Object.fromEntries(items.map((item) => [item.id, item.defaultvalue])), ...run };
  const asked = (expected) => (expected.startsWith('QUANTITY:') ? Number(expected.slice('QUANTITY:'.length)) : null);
  const count = (value) => (value ? [value].flat().length : 0);
  const files = (row) => Object.values(row.inputs).reduce((sum, expected) => sum + (asked(expected) ?? 0), 0);
  const fitting = rows.filter((row) =>
    Object.entries(row.inputs).every(([id, expected]) =>
      asked(expected) === null ? held[id] === expected : count(held[id]) >= asked(expected),
    ),
  );
  const most = Math.max(...fitting.map(files));
  return fitting.find((row) => files(row) === most);
}

describe('the estimate uses the price row Wiro AI bills', () => {
  for (const { slug, dynamicprice, parameters } of models) {
    it(`${slug}, for every setting`, () => {
      const { items } = parameters[0];
      // Priced 1, 2, 3...: the estimate tells which row it used, also where two rows cost the same.
      const numbered = dynamicprice.map(({ inputs }, index) => ({ inputs, price: index + 1, priceMethod: 'per-run' }));
      const wrong = [];
      for (const run of runsOf(items)) {
        const estimate = priceModelRun({ parameters, dynamicprice: numbered }, run).value;
        const billed = billedRow(numbered, items, run)?.price;
        if (estimate !== billed) wrong.push({ run, estimate, billed });
      }
      assert.deepEqual(wrong.slice(0, 3), [], `${wrong.length} settings are priced by another row`);
    });
  }

  it('gives the billed amounts in dollars', () => {
    const wide = { aspectRatio: '16:9' };
    for (const [slug, run, price] of [
      ['qwen/qwen-image-2-1', {}, 0.03],
      ['qwen/qwen-image-2-1', wide, 0.04],
      ['qwen/qwen-image-2-1', { inputImage: urls(1) }, 0.05],
      ['qwen/qwen-image-2-1', { inputImage: urls(3) }, 0.05],
      ['qwen/qwen-image-2-1', { ...wide, inputImage: urls(1) }, 0.13],
      ['qwen/qwen-image-2-1', { ...wide, inputImage: urls(3) }, 0.13],
      ['qwen/qwen-image-2-1', { ...wide, inputImage: urls(1), samples: 4 }, 0.52],
      ['bytedance/seedream-v5-pro', { inputImage: urls(1) }, 0.045],
      ['bytedance/seedream-v5-pro', { inputImage: urls(3), resolution: '2k' }, 0.096],
      ['sensenova/sensenova-u1-6-8b-vqa', { inputImage: urls(5), max_new_tokens: 4096 }, 0.45],
    ]) {
      assert.equal(priceModelRun(find(slug), run).value, price, `${slug} ${JSON.stringify(run)}`);
    }
  });

  it('counts files in params and in files together, without blank ones', () => {
    const model = find('bytedance/seedream-v5-pro');
    const [first, second] = urls(2);
    for (const [params, files, price] of [
      [{ inputImage: `${first}, ${second}` }, {}, 0.048],
      [{ inputImage: [first, second, ''] }, {}, 0.048],
      [{ inputImage: 'data:image/png;base64,iVBORw0KGgo=' }, {}, 0.045],
      [{ inputImage: first }, { inputImage: ['a.png'] }, 0.048],
      [{ inputImage: `${first},${second}` }, { inputImage: ['a.png', 'b.png'] }, 0.054],
    ]) {
      assert.equal(priceModelRun(model, params, files).value, price, JSON.stringify({ params, files }));
    }
  });

  it('takes the first row that fits when no row counts files', () => {
    const rows = [
      { inputs: { resolution: '1k' }, price: 0.01, priceMethod: 'per-run' },
      { inputs: { resolution: '1k', quality: 'high' }, price: 0.02, priceMethod: 'per-run' },
      { inputs: {}, price: 0.03, priceMethod: 'per-run' },
    ];
    const price = (run) => priceModelRun({ dynamicprice: rows }, run).value;
    assert.equal(price({ resolution: '1k', quality: 'high' }), 0.01);
    assert.equal(price({ resolution: '2k', quality: 'high' }), 0.03);
  });
});
