import { MarkdownRenderChild, Notice, TFile } from "obsidian";
import { locateKey, legacyStates, statusPath, readStatus, applyChange, saveChange, sidecarSuffix } from "./daggerheart-tracker-state.mjs";

async function readSource(plugin, file) {
    const sourceView = plugin.app.workspace.getLeavesOfType('markdown').map(leaf => leaf.view).find(view =>
        view.file?.path === file.path && view.getMode?.() === 'source' && view.editor
    );
    return sourceView ? sourceView.editor.getValue() : plugin.app.vault.cachedRead(file);
}

function checkboxInfo(input, container) {
    if (!input.matches('input[type="checkbox"].stat-value')) return null;
    const row = input.closest('.stat-line');
    const group = row?.closest('.adversary-block');
    if (!group || !container.contains(group)) return null;
    const property = Array.from(input.classList).find(name => /^(hp|stress)-\d+$/.test(name));
    if (!property) return null;
    const [type, index] = property.split('-');
    const individual = Array.from(group.children).filter(element => element.classList.contains('stat-line')).indexOf(row) + 1;
    return individual ? { individual: String(individual), type, index: Number(index), checked: input.checked } : null;
}

function restore(container, state, ready) {
    for (const input of container.querySelectorAll('input[type="checkbox"].stat-value')) {
        const info = checkboxInfo(input, container);
        if (info) {
            input.checked = (state[info.individual]?.[info.type] ?? []).includes(info.index);
            input.disabled = !ready;
        }
    }
}

export function attachDaggerheartTracker(plugin, container, context, source) {
    const vault = plugin.app.vault;
    const file = vault.getAbstractFileByPath(context.sourcePath);
    if (!(file instanceof TFile) || file.extension !== 'md' || file.path.endsWith(sidecarSuffix)) return;
    let section = context.getSectionInfo?.(container);
    let initialized = false;
    let ready = false;
    let disposed = false;
    let key;
    let initialStates = {};
    let savedState = {};
    let pending = [];
    let queue = Promise.resolve();
    const applyVisibleState = () => {
        if (!disposed) restore(container, pending.reduce(applyChange, savedState), ready);
    };
    const loadState = async () => {
        const statusFile = vault.getAbstractFileByPath(statusPath(file.path));
        const states = statusFile ? readStatus(await vault.cachedRead(statusFile), file.path) : initialStates;
        savedState = states[key] ?? {};
        applyVisibleState();
    };
    const reportError = error => {
        console.error('Daggerheart tracker:', error);
        new Notice('Unable to save Daggerheart HP/Stress: ' + error.message, 7000);
    };
    const render = () => {
        if (!container.querySelector('input[type="checkbox"].stat-value')) return;
        if (!initialized) {
            initialized = true;
            section = section ?? context.getSectionInfo?.(container);
            queue = queue.then(async () => {
                const markdown = await readSource(plugin, file);
                key = locateKey(markdown, source, section);
                initialStates = legacyStates(markdown);
                await loadState();
                ready = true;
                applyVisibleState();
            }).catch(reportError);
        }
        applyVisibleState();
    };
    const observer = new container.ownerDocument.defaultView.MutationObserver(render);
    observer.observe(container, { childList: true, subtree: true });

    const onChange = event => {
        if (!ready || !event.target?.matches) return;
        const change = checkboxInfo(event.target, container);
        if (!change) return;
        pending.push(change);
        applyVisibleState();
        queue = queue.then(async () => {
            savedState = await saveChange(vault, file, initialStates, key, change);
        }).catch(reportError).finally(() => {
            pending = pending.filter(item => item !== change);
            applyVisibleState();
        });
    };
    container.addEventListener('change', onChange);
    const cleanup = new MarkdownRenderChild(container);
    cleanup.registerEvent(vault.on('modify', changed => {
        if (ready && !disposed && changed.path === statusPath(file.path)) {
            queue = queue.then(loadState).catch(reportError);
        }
    }));
    cleanup.register(() => {
        disposed = true;
        observer.disconnect();
        container.removeEventListener('change', onChange);
    });
    context.addChild(cleanup);
    render();
}
