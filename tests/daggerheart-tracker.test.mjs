import { test } from 'node:test';
import assert from 'node:assert/strict';
import { findBlocks, locateKey, legacyStates, statusPath, makeStatusMarkdown, readStatus, updateStatus, saveChange } from '../src/view/daggerheart-tracker-state.mjs';

const source = 'layout: Daggerheart Adversary\nname: Bear\nqty: 4\nhp: 4\nstress: 3';
const fence = '```statblock\n' + source + '\n```';
const path = 'example.md';
const change = (individual, type, index, checked = true) => ({ individual, type, index, checked });

test('marks and clears HP/Stress independently for each opponent', () => {
    const key = locateKey(fence, source, null);
    let saved = makeStatusMarkdown(path, {});
    saved = updateStatus(saved, path, key, change('2', 'hp', 1)).markdown;
    saved = updateStatus(saved, path, key, change('4', 'stress', 2)).markdown;
    saved = updateStatus(saved, path, key, change('2', 'hp', 0)).markdown;
    saved = updateStatus(saved, path, key, change('2', 'hp', 1, false)).markdown;
    assert.deepEqual(readStatus(saved, path)[key], {
        '2': { hp: [0], stress: [] }, '4': { hp: [], stress: [2] }
    });
});

test('identical statblocks have different keys, and ambiguous writes fail safely', () => {
    const note = '# Example\n\n' + fence + '\n\n' + fence;
    const [first, second] = findBlocks(note);
    assert.throws(() => locateKey(note, source, null));
    const firstKey = locateKey(note, source, { lineStart: first.start, lineEnd: first.end });
    const secondKey = locateKey(note, source, { lineStart: second.start, lineEnd: second.end });
    assert.notEqual(firstKey, secondKey);
    const saved = updateStatus(makeStatusMarkdown(path, {}), path, secondKey, change('1', 'hp', 0));
    assert.equal(readStatus(saved.markdown, path)[firstKey], undefined);
    assert.deepEqual(readStatus(saved.markdown, path)[secondKey], { '1': { hp: [0], stress: [] } });
});

test('explicit and copied tracker IDs remain independent', () => {
    const def = source + '\ndh_tracker_id: "bear-group"';
    const block = '```statblock\n' + def + '\n```';
    const note = block + '\n\n' + block;
    const [first, second] = findBlocks(note);
    assert.equal(locateKey(note, def, { lineStart: first.start, lineEnd: first.end }), 'id:bear-group');
    assert.equal(locateKey(note, def, { lineStart: second.start, lineEnd: second.end }), 'id:bear-group:2');
    const revised = def.replace('qty: 4', 'qty: 5');
    assert.equal(locateKey('```statblock\n' + revised + '\n```', revised, null), 'id:bear-group');
});

test('legacy inline state is imported and survives creating the companion', () => {
    const def = source + '\ndh_tracker_id: "old"\ndh_tracker_state: {"1":{"hp":[0],"stress":[1]}}';
    const note = '```statblock\n' + def + '\n```';
    const states = legacyStates(note);
    const saved = updateStatus(makeStatusMarkdown(path, states), path, 'id:old', change('2', 'stress', 0));
    assert.deepEqual(readStatus(saved.markdown, path)['id:old'], { '1': { hp: [0], stress: [1] }, '2': { hp: [], stress: [0] } });
});

test('quoted statblocks and CRLF remain readable; a different note owns its own status', () => {
    const quoted = fence.split('\n').map(line => '> ' + line).join('\r\n');
    const note = '```text\r\nSome text\r\n```\r\n' + quoted;
    assert.equal(locateKey(note, source, null), locateKey(fence, source, null));
    const state = makeStatusMarkdown(path, {}).replaceAll('\n', '\r\n');
    assert.throws(() => updateStatus(state, 'other.md', 'id:bear', change('1', 'hp', 0)));
    const updated = updateStatus(state, path, 'id:bear', change('1', 'hp', 0));
    assert.ok(!updated.markdown.replaceAll('\r\n', '').includes('\n'));
});

test('saving writes only the companion Markdown file, even for multiple changes', async () => {
    const note = { path, extension: 'md' };
    const files = new Map([[path, { file: note, text: fence }]]);
    const writes = [];
    const vault = {
        getAbstractFileByPath: p => files.get(p)?.file ?? null,
        async create(p, text) {
            if (files.has(p)) throw new Error('Already exists');
            const file = { path: p, extension: 'md' };
            files.set(p, { file, text });
            writes.push(p);
            return file;
        },
        async process(file, apply) {
            const entry = files.get(file.path);
            entry.text = apply(entry.text);
            writes.push(file.path);
        }
    };
    const key = locateKey(fence, source, null);
    await Promise.all([
        saveChange(vault, note, {}, key, change('1', 'hp', 0)),
        saveChange(vault, note, {}, key, change('3', 'stress', 2))
    ]);
    assert.equal(files.get(path).text, fence);
    assert.ok(writes.every(p => p === statusPath(path)));
    assert.deepEqual(readStatus(files.get(statusPath(path)).text, path)[key], {
        '1': { hp: [0], stress: [] }, '3': { hp: [], stress: [2] }
    });
});
