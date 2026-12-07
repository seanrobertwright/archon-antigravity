import { describe, expect, test } from 'bun:test';
import {
  catalogHasModel,
  modelFamilyLabel,
  parseModelCatalog,
  selectModel,
} from '../src/models';

// The layout `agy models` prints: `id<TAB>label`, CRLF on Windows, with stray lines around it.
const LISTING = [
  'Available models:',
  'gemini-4-carbon-low\tGemini 4 Carbon (Low)',
  'gemini-4-carbon-high\tGemini 4 Carbon (High)',
  'gemini-4-carbon-max\tGemini 4 Carbon (Max)',
  'gemini-4-neon-medium\tGemini 4 Neon (Medium)',
  'gemini-4-neon-high\tGemini 4 Neon (High)',
  'gemini-4-hydrogen-low\tGemini 4 Hydrogen (Low)',
  'orchestrator\tOrchestrator',
  'bare-id',
  '',
].join('\r\n');
const catalog = parseModelCatalog(LISTING);

describe('parseModelCatalog', () => {
  test('reads ids and labels and skips lines that are not a model', () => {
    expect(catalog.models).toHaveLength(8);
    expect(catalog.models[0]).toEqual({ id: 'gemini-4-carbon-low', label: 'Gemini 4 Carbon (Low)' });
    expect(catalog.models.at(-1)).toEqual({ id: 'bare-id' });
  });

  test('groups effort-suffixed ids under their base, weakest effort first', () => {
    expect(catalog.efforts.get('gemini-4-carbon')).toEqual(['low', 'high', 'max']);
    expect(catalog.efforts.get('gemini-4-neon')).toEqual(['medium', 'high']);
    expect(catalog.efforts.has('orchestrator')).toBe(false);
  });

  test('an empty listing is an empty catalog', () => {
    expect(parseModelCatalog('')).toEqual({ models: [], efforts: new Map() });
  });
});

describe('catalogHasModel', () => {
  test.each([
    ['gemini-4-neon', true],
    ['gemini-4-neon-high', true],
    ['orchestrator', true],
    ['gemini-4-neon-low', false],
    ['not-a-real-model', false],
  ])('%s: %p', (model, expected) => {
    expect(catalogHasModel(catalog, model)).toBe(expected);
  });
});

describe('modelFamilyLabel', () => {
  test.each([
    ['gemini-4-neon', 'Gemini 4 Neon'],
    ['gemini-4-neon-high', 'Gemini 4 Neon'],
    ['gemini-4-carbon-max', 'Gemini 4 Carbon'],
    ['orchestrator', 'Orchestrator'],
  ])('%s is %s', (model, label) => {
    expect(modelFamilyLabel(catalog, model)).toBe(label);
  });

  test('is unknown for a model without a label or outside the catalog', () => {
    expect(modelFamilyLabel(catalog, 'bare-id')).toBeUndefined();
    expect(modelFamilyLabel(catalog, 'not-a-real-model')).toBeUndefined();
  });
});

describe('selectModel', () => {
  const codes = (selection: ReturnType<typeof selectModel>): string[] =>
    selection.warnings.map(warning => warning.code);

  test('passes the model on untouched when no effort is asked for', () => {
    expect(selectModel('gemini-4-neon-high', undefined, catalog)).toEqual({
      model: 'gemini-4-neon-high',
      warnings: [],
    });
    expect(selectModel(undefined, undefined, catalog)).toEqual({ model: undefined, warnings: [] });
  });

  test('applies an effort the model lists, dropping an effort suffix from the id', () => {
    expect(selectModel('gemini-4-carbon', 'high', catalog)).toEqual({
      model: 'gemini-4-carbon',
      effort: 'high',
      warnings: [],
    });
    expect(selectModel('gemini-4-carbon-low', 'max', catalog)).toEqual({
      model: 'gemini-4-carbon',
      effort: 'max',
      warnings: [],
    });
  });

  test('clamps an effort the model does not list and says so', () => {
    const selection = selectModel('gemini-4-carbon', 'medium', catalog);
    expect(selection.model).toBe('gemini-4-carbon');
    expect(selection.effort).toBe('low');
    expect(codes(selection)).toEqual(['agy.effort_clamped']);

    const above = selectModel('gemini-4-neon', 'max', catalog);
    expect(above.effort).toBe('high');
    expect(codes(above)).toEqual(['agy.effort_clamped']);
  });

  test('ignores an effort for a model that lists none, or when no model is set', () => {
    const orchestrator = selectModel('orchestrator', 'high', catalog);
    expect(orchestrator).toMatchObject({ model: 'orchestrator' });
    expect(orchestrator.effort).toBeUndefined();
    expect(codes(orchestrator)).toEqual(['agy.effort_ignored']);

    const custom = selectModel('my-custom-model', 'high', catalog);
    expect(custom.model).toBe('my-custom-model');
    expect(custom.effort).toBeUndefined();

    const unset = selectModel(undefined, 'high', catalog);
    expect(unset.model).toBeUndefined();
    expect(unset.effort).toBeUndefined();
    expect(codes(unset)).toEqual(['agy.effort_ignored']);
  });

  test('ignores an effort that is not on the ladder', () => {
    const selection = selectModel('gemini-4-neon', 'turbo', catalog);
    expect(selection).toMatchObject({ model: 'gemini-4-neon' });
    expect(selection.effort).toBeUndefined();
    expect(codes(selection)).toEqual(['agy.effort_unrecognized']);
  });

  test('without a catalog the request is passed on as written', () => {
    expect(selectModel('gemini-4-neon', 'max', undefined)).toEqual({
      model: 'gemini-4-neon',
      effort: 'max',
      warnings: [],
    });
    expect(selectModel('gemini-4-neon-low', 'high', undefined)).toEqual({
      model: 'gemini-4-neon',
      effort: 'high',
      warnings: [],
    });
  });
});
