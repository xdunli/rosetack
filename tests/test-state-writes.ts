import assert from 'node:assert/strict';
import { derivedWrite, rewriteStateWrites } from '../src/compiler/state-writes.js';

const isState = (name: string): boolean => name === 'count' || name === 'n';

// a) An arrow parameter that shadows a $derived name is a binding, not a write.
assert.equal(
  derivedWrite('let d = $derived(1); const f = (d) => { d = 2; return d; };'),
  null,
  'a parenthesized parameter shadowing a $derived name is not a derived write',
);
assert.equal(
  derivedWrite('let d = $derived(1); const f = d => { d = 2; return d; };'),
  null,
  'a single unparenthesized arrow parameter shadowing a $derived name is not a write',
);
assert.equal(
  derivedWrite('let d = $derived(1); function f(d) { d = 2; return d; }'),
  null,
  'a function declaration parameter shadowing a $derived name is not a write',
);

// b) A parameter shadowing a $state name keeps its assignment/increment local.
const shadowWrite = 'let count = $state(0); const f = (count) => { count = 99; count++; return count; };';
const shadowOut = rewriteStateWrites(shadowWrite, isState);
assert.ok(!shadowOut.includes('$setState'), 'state parameter writes are not rewritten');
assert.ok(shadowOut.includes('count = 99') && shadowOut.includes('count++'), 'local parameter writes stay verbatim');

// c) A block-level let shadows state within that block.
const localLet = 'let n = $state(0); function f() { let n = 1; n += 2; return n; }';
const localOut = rewriteStateWrites(localLet, isState);
assert.ok(!localOut.includes('$setState'), 'a block-scoped let shadow is not rewritten');
assert.ok(localOut.includes('n += 2'), 'the shadowed local compound assignment stays verbatim');

// d) A normal $state write still goes through the canonical setter, including ++ and +=.
const realState = 'let count = $state(0); count = 1; count++; count += 2;';
const stateOut = rewriteStateWrites(realState, isState);
assert.ok(stateOut.includes("$setState('count', 1)"), 'plain state assignment is rewritten');
assert.ok(stateOut.includes("$setState('count', count() + 1)"), 'state increment is rewritten');
assert.ok(stateOut.includes("$setState('count', count() + (2))"), 'compound state assignment is rewritten');

// e) Both arms of a ternary are writes: the `?` arm stops at its `:` so the
//    `:` arm is rewritten too, and each keeps the outer expression intact.
const armSpell = (name: string, expr: string): string => `set${name[0].toUpperCase()}${name.slice(1)}(${expr})`;
const ternaryOut = rewriteStateWrites('flag ? flag = false : flag = true;', (n) => n === 'flag', armSpell);
assert.equal(ternaryOut, 'flag ? setFlag(false) : setFlag(true);', 'both ternary arms are rewritten');
const armParen = rewriteStateWrites('flag ? (count += 1) : (count -= 1);', isState, armSpell);
assert.equal(armParen, 'flag ? (setCount(count() + (1))) : (setCount(count() - (1)));', 'parenthesized arms keep their closing parens');
assert.equal(rewriteStateWrites('f(count = 1);', isState, armSpell), 'f(count = 1);', 'a call argument is not a ternary arm');

// f) A real write to a $derived is still refused.
assert.equal(
  derivedWrite('let d = $derived(1); d = 2;'),
  'd',
  'a real derived write is still reported',
);

// The declaration itself is not a shadow: writes after it are still detected.
assert.equal(
  derivedWrite('let d = $derived(1); const f = (x) => { d = 2; return x + d; };'),
  'd',
  'an unrelated parameter does not hide a real derived write',
);

console.log('state-writes scope shadow tests passed');
