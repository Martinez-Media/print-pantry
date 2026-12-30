import { expect, it } from 'vitest';
import { RequestError } from './print-core.js';
import { parseScadFields, scadDefines, validateScadValues } from './scad-parameters.js';

it('reads grouped scalar fields, descriptions, spaced ranges and typed choices in source order', () => {
  const fields = parseScadFields(`
    /* [Dimensions] */
    // Wall thickness
    wall_size = .3; // [ -0.5 : 0.1 : 1e1 ]
    height = 12; // [5 : 15]
    holes = 2; // [4]
    /* [Hidden] */
    internal = 42;
    /* [Style] */
    shape = "01"; // [01:Round, 02:Square]
    sides = 4; // [3:Triangle, 4:Square]
    cap = true; // [true:On, false:Off]
    title = "Test"; // 8
  `);
  expect(fields).toMatchObject([
    { key: 'wall_size', label: 'Wall thickness', group: 'Dimensions', defaultValue: 0.3, min: -0.5, step: 0.1, max: 10 },
    { key: 'height', min: 5, max: 15 },
    { key: 'holes', min: 0, max: 4 },
    { key: 'shape', group: 'Style', options: [{ value: '01', label: 'Round' }, { value: '02', label: 'Square' }] },
    { key: 'sides', options: [{ value: 3, label: 'Triangle' }, { value: 4, label: 'Square' }] },
    { key: 'cap', options: [{ value: true, label: 'On' }, { value: false, label: 'Off' }] },
    { key: 'title', maxLength: 8 },
  ]);
});

it('distinguishes comments, literal text and executable code without interpreting expressions', () => {
  const fields = parseScadFields(String.raw`
    // module fake() {} commented = 1;
    /* assignments = 3;
       also_fake = true; */
    text = "module { \"yes\"; /* [Hidden] */ //"; enabled = false;
    $fn = 80;
    size = 2 + 2; copied = size; vector = [1,2]; name = str("abc");
    nested = let(
      local = 7
    ) local;
    overflow = 1e500;
    module thing() { inside = 3; }
    later = 4;
  `);
  expect(validateScadValues(fields, {})).toEqual({ text: 'module { "yes"; /* [Hidden] */ //', enabled: false });
});

it.each(['module __Customizer_Limit__() {}', '// End of customizer', '/* [End Customizer] */', 'if (true) { inside = 1; }'])(
  'stops at %s', (marker) => {
    expect(parseScadFields(`a = 1;\n${marker}\nb = 2;`).map(({ key }) => key)).toEqual(['a']);
  },
);

it('omits ambiguous keys and malformed or oversized controls rather than weakening constraints', () => {
  const options = Array.from({ length: 65 }, (_, index) => index).join(',');
  expect(parseScadFields(`
    a = 1; a = 2; a = 3; b = 4; b = a + 1;
    __proto__ = 2; toString = false; constructor = "bad";
    zero = 1; // [0:0:10]
    reversed = 1; // [3:0]
    invalid = 1; // [0:foo:3]
    mixed = 1; // [1, false]
    bad = 0; // [${options}]
    ${'a'.repeat(65)} = true;
    long = "${'b'.repeat(257)}";
  `)).toEqual([]);
  expect(parseScadFields(Array.from({ length: 65 }, (_, i) => `f${i}=1;`).join(''))).toHaveLength(64);
});

it('fills missing defaults and enforces the exposed fields, decimal grid, types and limits', () => {
  const fields = parseScadFields(`
    width = 0.1; // [-0.1:0.2:1]
    style = "a"; // [a,b]
    cap = true;
    name = ""; // 4
    /* [Hidden] */
    internal = 2;
  `);
  const values = validateScadValues(fields, { cap: false, width: 0.3 });
  expect(scadDefines(values)).toEqual(['-D', 'width=0.3', '-D', 'style="a"', '-D', 'cap=false', '-D', 'name=""']);
  for (const input of [
    { internal: 2 }, { other: 1 }, { width: '0.3' }, { width: -0.3 }, { width: 1.1 }, { width: 0.2 },
    { width: NaN }, { width: Infinity }, { style: 'c' }, { cap: 0 }, { name: '12345' }, { name: '\0' },
    JSON.parse('{"__proto__":1}'),
  ]) expect(() => validateScadValues(fields, input)).toThrow(RequestError);
});

it('passes each define as one argument and quotes string data, not OpenSCAD expressions', () => {
  const text = 'A\\B"; cube(4); // $fn=3\n☃';
  expect(scadDefines({ text })).toEqual(['-D', String.raw`text="A\\B\"; cube(4); // $fn=3\n☃"`]);
  expect(() => scadDefines({ 'a=1;other': 42 })).toThrow(RequestError);
  expect(() => scadDefines({ title: 'x'.repeat(257) })).toThrow(RequestError);
});
