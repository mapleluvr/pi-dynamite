import assert from 'node:assert/strict';
import test from 'node:test';
import { blankVisibleText, reduceToolCallArguments } from '../src/entries.ts';

const marker = '...[dynamite-truncated]';

test('large arrays retain a bounded prefix of recursively truncated strings', () => {
  const args = { files: Array.from({ length: 100 }, (_, i) => `${i}:` + 'x'.repeat(1000)) };
  const reduced = reduceToolCallArguments(args, 512);
  assert.ok(reduced.files.length >= 2);
  assert.ok(reduced.files.length < args.files.length);
  for (const [i, value] of reduced.files.entries()) {
    assert.ok(value.startsWith(`${i}:`));
    assert.ok(value.endsWith(marker));
    assert.ok(value.length < args.files[i].length);
  }
  assert.ok(JSON.stringify(reduced).length <= 512);
  assert.deepEqual(reduceToolCallArguments(reduced, 512), reduced);
});

test('object arrays keep truncated fields instead of empty objects', () => {
  const args = {
    items: Array.from({ length: 20 }, (_, index) => ({
      content: `${index}:${'x'.repeat(1000)}`,
      path: `src/${index}.ts`,
    })),
  };
  const reduced = reduceToolCallArguments(args, 512);
  assert.ok(reduced.items.length >= 2);
  assert.ok(reduced.items.every((item) => Object.keys(item).length > 0));
  assert.ok(reduced.items.every((item) => typeof item.content === 'string' && item.content.endsWith(marker)));
  assert.ok(JSON.stringify(reduced).length <= 512);
});

test('option 2: every retained element keeps a truncated string, not only small fields', () => {
  const args = {
    items: Array.from({ length: 40 }, (_, index) => ({
      note: `${index}:${'y'.repeat(4000)}`,
      id: index,
      path: `packages/app/src/feature-${index}/index.ts`,
    })),
  };
  const reduced = reduceToolCallArguments(args, 512);
  assert.ok(reduced.items.length >= 2);
  assert.ok(
    reduced.items.every((item) => typeof item.note === 'string' && item.note.endsWith(marker)),
    JSON.stringify(reduced.items.slice(0, 3)),
  );
  assert.ok(JSON.stringify(reduced).length <= 512);
  assert.deepEqual(reduceToolCallArguments(reduced, 512), reduced);
});

test('prefix budgets account for JSON escaping and retain complete Unicode characters', () => {
  for (const text of ['😀'.repeat(2000), '"\\\n\t'.repeat(2000)]) {
    const args = { text };
    for (let budget = 40; budget <= 75; budget += 1) {
      const reduced = reduceToolCallArguments(args, budget);
      assert.ok(JSON.stringify(reduced).length <= budget);
      assert.ok(reduced.text.endsWith(marker));
      assert.ok(reduced.text.isWellFormed(), `budget=${budget}`);
      assert.ok(text.startsWith(reduced.text.slice(0, -marker.length)));
      assert.deepEqual(JSON.parse(JSON.stringify(reduced)), reduced);
    }
  }
});

test('reducing a JSON __proto__ field preserves data without modifying object prototypes', () => {
  const args = JSON.parse('{"__proto__":{"text":"' + 'x'.repeat(2000) + '"},"ok":true}');
  const reduced = reduceToolCallArguments(args, 128);
  assert.equal(Object.getPrototypeOf(reduced), Object.prototype);
  assert.ok(Object.hasOwn(reduced, '__proto__'));
  assert.equal({}.text, undefined);
  assert.ok(JSON.stringify(reduced).length <= 128);
});

test('native reduce drops stale thought signatures and preserves call identity and metadata', () => {
  const source = {
    role: 'assistant',
    content: [
      { type: 'thinking', thinking: 'private reasoning', thinkingSignature: 'reasoning-token' },
      { type: 'text', text: 'explanation', textSignature: 'text-token' },
      { type: 'toolCall', id: 'call-1', name: 'write', namespace: 'workspace',
        arguments: { text: 'x'.repeat(5000) }, thoughtSignature: 'opaque-original-thought' },
    ],
  };
  const before = structuredClone(source);
  const reduced = blankVisibleText(source, '[reduced]');
  assert.equal(reduced.content.length, 1);
  const [call] = reduced.content;
  assert.equal(call.type, 'toolCall');
  assert.equal(call.id, 'call-1');
  assert.equal(call.name, 'write');
  assert.equal(call.namespace, 'workspace');
  assert.equal(Object.hasOwn(call, 'thoughtSignature'), false);
  // Arguments are executable input, not recallable payload: the reduced call
  // must still carry the exact arguments the model emitted.
  assert.deepEqual(call.arguments, before.content[2].arguments);
  assert.equal(call.arguments.text.length, 5000);
  assert.deepEqual(source, before);
});

test('non-native arguments fail open without throwing or manufacturing a JSON prefix', () => {
  const cyclic = {};
  cyclic.self = cyclic;
  for (const args of ['{"bad":', undefined, cyclic, { value: 1n }]) {
    const part = { type: 'toolCall', id: 'call-1', name: 'legacy', arguments: args };
    const reduced = blankVisibleText({ role: 'assistant', content: [part] }, '[reduced]');
    assert.equal(reduced.content[0].arguments, args);
  }
});
