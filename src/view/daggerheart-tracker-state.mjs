const idKey = 'dh_tracker_id';
const stateKey = 'dh_tracker_state';
const fields = [idKey, stateKey];

function lines(text) {
    return text.replace(/\r\n/g, '\n').split('\n');
}

function getField(source, key) {
    const row = lines(source).find(line => line.startsWith(key + ':'));
    if (!row) return undefined;
    const value = row.slice(key.length + 1).trim();
    if (key === idKey && /^[A-Za-z0-9_-]+$/.test(value)) return value;
    return JSON.parse(value);
}

export function readState(source) {
    const state = getField(source, stateKey) ?? {};
    if (!state || typeof state !== 'object' || Array.isArray(state)) {
        throw new Error('Invalid Daggerheart tracker state.');
    }
    return state;
}

function signature(source) {
    return lines(source).filter(line => !fields.some(key => line.startsWith(key + ':'))).join('\n').trim();
}

export function findBlocks(markdown) {
    const rows = lines(markdown);
    const result = [];
    let current = null;
    // Respect other fenced blocks, and support statblocks inside quoted callouts.
    for (let index = 0; index < rows.length; index++) {
        const row = rows[index];
        const fence = row.match(/^((?:[ \t]*>[ \t]?)*[ \t]*)(`{3,}|~{3,})(.*)$/);
        if (!fence) continue;
        if (!current) {
            current = { start: index, prefix: fence[1], fence: fence[2], info: fence[3].trim() };
            continue;
        }
        if (fence[2][0] !== current.fence[0] || fence[2].length < current.fence.length || fence[3].trim()) continue;
        if (current.info === 'statblock') {
            const source = rows.slice(current.start + 1, index).map(line =>
                line.startsWith(current.prefix) ? line.slice(current.prefix.length) : line
            ).join('\n');
            result.push({ ...current, end: index, source });
        }
        current = null;
    }
    return result;
}

function locateBlock(markdown, source, id, section) {
    const blocks = findBlocks(markdown);
    const withId = id ? blocks.filter(block => getField(block.source, idKey) === id) : [];
    if (withId.length === 1) return withId[0];
    const candidates = withId.length > 1 ? withId : blocks.filter(block => signature(block.source) === signature(source));
    if (candidates.length === 1) return candidates[0];
    if (section) {
        const exact = candidates.filter(block => block.start === section.lineStart || block.start + 1 === section.lineStart);
        if (exact.length === 1) return exact[0];
        const within = candidates.filter(block => block.start >= section.lineStart && block.end <= section.lineEnd);
        if (within.length === 1) return within[0];
    }
    throw new Error('Statblock could not be identified unambiguously. Add a unique dh_tracker_id to this block.');
}

function fingerprint(value) {
    // A deterministic key for older statblocks without an explicit tracker ID.
    let hash = 0xcbf29ce484222325n;
    for (const character of value) {
        hash ^= BigInt(character.codePointAt(0));
        hash = BigInt.asUintN(64, hash * 0x100000001b3n);
    }
    return hash.toString(16);
}

function blockKey(blocks, block) {
    const id = getField(block.source, idKey);
    const same = id
        ? candidate => getField(candidate.source, idKey) === id
        : candidate => signature(candidate.source) === signature(block.source);
    const occurrence = blocks.filter(candidate => candidate.start <= block.start && same(candidate)).length;
    return id ? `id:${id}${occurrence > 1 ? ':' + occurrence : ''}` : `block:${fingerprint(signature(block.source))}:${occurrence}`;
}

export function locateKey(markdown, source, section) {
    return blockKey(findBlocks(markdown), locateBlock(markdown, source, getField(source, idKey), section));
}

export function legacyStates(markdown) {
    const blocks = findBlocks(markdown);
    const states = {};
    for (const block of blocks) {
        if (getField(block.source, stateKey) !== undefined) states[blockKey(blocks, block)] = readState(block.source);
    }
    return states;
}

const sidecarStateKey = 'dh_tracker_states';
const sidecarSourceKey = 'dh_tracker_source';
export const sidecarSuffix = '.daggerheart-state.md';

export function statusPath(sourcePath) {
    return sourcePath.replace(/\.md$/i, sidecarSuffix);
}

export function makeStatusMarkdown(sourcePath, states) {
    return [
        '---',
        `${sidecarSourceKey}: ${JSON.stringify(sourcePath)}`,
        `${sidecarStateKey}: ${JSON.stringify(states)}`,
        '---',
        '# Daggerheart encounter state',
        '',
        'Fantasy Statblocks stores HP and Stress for each adversary here. Reset the encounter by setting `dh_tracker_states` to `{}`.',
        ''
    ].join('\n');
}

export function readStatus(markdown, sourcePath) {
    if (getField(markdown, sidecarSourceKey) !== sourcePath) throw new Error('The encounter status file belongs to a different note.');
    const states = getField(markdown, sidecarStateKey);
    if (!states || typeof states !== 'object' || Array.isArray(states)) throw new Error('Invalid encounter status file.');
    return states;
}

export function applyChange(state, change) {
    const result = { ...state };
    const individual = { hp: [], stress: [], ...result[change.individual] };
    const marked = new Set(individual[change.type]);
    if (change.checked) marked.add(change.index);
    else marked.delete(change.index);
    individual[change.type] = Array.from(marked).sort((a, b) => a - b);
    result[change.individual] = individual;
    return result;
}

export function updateStatus(markdown, sourcePath, key, change) {
    const states = readStatus(markdown, sourcePath);
    states[key] = applyChange(states[key] ?? {}, change);
    const newline = markdown.includes('\r\n') ? '\r\n' : '\n';
    const rows = lines(markdown);
    const row = rows.findIndex(line => line.startsWith(sidecarStateKey + ':'));
    rows[row] = `${sidecarStateKey}: ${JSON.stringify(states)}`;
    return { markdown: rows.join(newline), state: states[key] };
}

async function ensureStatusFile(vault, file, initialStates) {
    const path = statusPath(file.path);
    const existing = vault.getAbstractFileByPath(path);
    if (existing) {
        if (existing.extension !== 'md') throw new Error('The encounter status path is not a Markdown file.');
        return existing;
    }
    try {
        return await vault.create(path, makeStatusMarkdown(file.path, initialStates));
    } catch (error) {
        const concurrent = vault.getAbstractFileByPath(path);
        if (concurrent) return concurrent;
        throw error;
    }
}

export async function saveChange(vault, file, initialStates, key, change) {
    const status = await ensureStatusFile(vault, file, initialStates);
    let result;
    await vault.process(status, markdown => {
        result = updateStatus(markdown, file.path, key, change);
        return result.markdown;
    });
    return result.state;
}
