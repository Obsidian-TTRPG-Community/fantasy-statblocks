import {
    addIcon,
    arrayBufferToBase64,
    MarkdownPostProcessorContext,
    Notice,
    ObsidianProtocolHandler,
    parseYaml,
    Plugin,
    requestUrl,
    WorkspaceLeaf
} from "obsidian";
import { getFontEmbedCSS, toPng } from "html-to-image";

import StatBlockRenderer from "./view/statblock";
import { nanoid } from "./util/util";
import type { Monster, StatblockParameters } from "../index";
import StatblockSettingTab from "./settings/settings";
import fastCopy from "fast-copy";

import type { HomebrewCreature } from "obsidian-overload";
import type {
    DefaultLayout,
    Layout,
    StatblockItem
} from "./layouts/layout.types";
import { Layout5e } from "./layouts/basic 5e/basic5e";
import { StatblockSuggester } from "./suggest";
import { DefaultLayouts } from "./layouts";
import type { StatblockData } from "index";
import LayoutManager from "./layouts/manager";
import { CREATURE_VIEW, CreatureView } from "./combatant";
import { API } from "./api/api";
import { Linkifier } from "./parser/linkify";
import { Bestiary } from "./bestiary/bestiary";
import { ExpectedValue } from "@javalent/dice-roller";

export const DICE_ROLLER_SOURCE = "FANTASY_STATBLOCKS_PLUGIN";

const DEFAULT_DATA: StatblockData = {
    monsters: [],
    defaultLayouts: {},
    layouts: [],
    default: Layout5e.name,
    useDice: true,
    renderDice: false,
    export: true,
    showAdvanced: false,
    version: {
        major: null,
        minor: null,
        patch: null
    },
    paths: ["/"],
    autoParse: false,
    disableSRD: false,
    tryToRenderLinks: true,
    debug: false,
    notifiedOfFantasy: false,
    hideConditionHelp: false,
    alwaysImport: false,
    defaultLayoutsIntegrated: false,
    atomicWrite: false
};

/** 1×1 transparent PNG, used for images that can't be loaded into an export. */
const TRANSPARENT_PIXEL =
    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

/**
 * html-to-image copies every computed style inline, including the used
 * `height`. A fixed height keeps a last child's bottom margin from collapsing
 * through its container, so e.g. the gap after the first trait of a section
 * vanished in exports. Let containers size to their content again; empty
 * elements (bars, spacers) keep their height.
 */
const EXPORT_CSS = "\n.statblock-content div:not(:empty) { height: auto !important; }";

/**
 * html-to-image fetches images with `fetch()`, which CORS blocks for most
 * online images, so they came out as the placeholder. Obsidian's `requestUrl`
 * isn't subject to CORS: load online images with it and swap them for data
 * URLs while the export runs. Returns a function that restores the sources.
 */
async function inlineRemoteImages(containerEl: Element): Promise<() => void> {
    const images = Array.from(
        containerEl.querySelectorAll<HTMLImageElement>("img")
    ).filter((img) => /^https?:/i.test(img.src));
    const restore: (() => void)[] = [];
    await Promise.all(
        images.map(async (img) => {
            const src = img.getAttribute("src");
            const srcset = img.getAttribute("srcset");
            try {
                const response = await requestUrl({ url: img.src });
                const contentType =
                    Object.entries(response.headers).find(
                        ([key]) => key.toLowerCase() == "content-type"
                    )?.[1] ?? "";
                const type = contentType.split(";")[0].trim();
                if (!type.startsWith("image/")) {
                    throw new Error(`not an image (${contentType || "no content type"})`);
                }
                img.removeAttribute("srcset");
                img.src = `data:${type};base64,${arrayBufferToBase64(response.arrayBuffer)}`;
                restore.push(() => {
                    if (src != null) img.setAttribute("src", src);
                    if (srcset != null) img.setAttribute("srcset", srcset);
                });
                await img.decode().catch(() => {});
            } catch (e) {
                console.warn(
                    `Fantasy Statblocks: could not load ${img.src} for the export.`,
                    e
                );
            }
        })
    );
    return () => restore.forEach((fn) => fn());
}

/**
 * Image-loading failures reject with a bare `Event`, which has no message.
 * Say which resource failed instead of showing "undefined".
 */
function describeError(e: unknown): string {
    if (e instanceof Error) return e.message;
    if (e instanceof Event) {
        const target = e.target as HTMLImageElement | null;
        const src = target?.src ?? "";
        const what = src.startsWith("data:image/svg+xml")
            ? "the rendered statblock"
            : src
              ? src.slice(0, 120)
              : "a resource";
        return `Could not load ${what} (${e.type}). See the developer console for details.`;
    }
    return String(e);
}

export default class StatBlockPlugin extends Plugin {
    settings: StatblockData;
    manager = new LayoutManager();
    api: API = new API(this);

    getRoller(str: string) {
        if (!this.canUseDiceRoller) return;
        const roller = window.DiceRoller.getRollerSync(str, DICE_ROLLER_SOURCE);
        return roller;
    }
    getRollerString(str: string) {
        if (!this.canUseDiceRoller) return str;
        return window.DiceRoller.getRollerString(str, DICE_ROLLER_SOURCE);
    }
    get diceRollerInstalled() {
        if (window.DiceRoller != null) {
            return true;
        }
        return false;
    }
    get canUseDiceRoller() {
        if (this.diceRollerInstalled) {
            return this.settings.useDice;
        }
        return false;
    }

    get creature_view() {
        const leaves = this.app.workspace.getLeavesOfType(CREATURE_VIEW);
        const leaf = leaves?.length ? leaves[0] : null;
        if (leaf && leaf.view && leaf.view instanceof CreatureView)
            return leaf.view;
    }
    async openCreatureView(newPane: boolean = false) {
        let leaf: WorkspaceLeaf;
        const existing = this.app.workspace.getLeavesOfType(CREATURE_VIEW);

        if (!newPane && existing?.length) {
            leaf = existing.shift();
        } else {
            if (newPane && existing?.length) {
                leaf = this.app.workspace.createLeafInParent(
                    existing[0].parent,
                    existing[0].parent.children.length
                );
            } else {
                leaf = this.app.workspace.getRightLeaf(true);
            }
            await leaf.setViewState({
                type: CREATURE_VIEW
            });
        }
        this.app.workspace.revealLeaf(leaf);
        return leaf.view as CreatureView;
    }

    #creaturePaneProtocolHandler: ObsidianProtocolHandler = (data) => {
        const name = data?.creature ?? data?.name ?? "";

        if (Bestiary.hasCreature(name)) {
            const creature = Bestiary.get(name);
            if (!this.creature_view) {
                this.openCreatureView().then((v) => v.render(creature));
            } else {
                this.creature_view.render(creature);
            }
        }
    };
    async onload() {
        console.log("Fantasy StatBlocks loaded");
        this.app.workspace.trigger("fantasy-statblocks:loaded", null);

        await this.loadSettings();
        await this.saveSettings();

        this.manager.initialize(this.settings);
        this.register(() => this.manager.unload());

        Bestiary.initialize(this);
        Linkifier.initialize(this.app.metadataCache, this.app);

        this.register(() => Linkifier.unload());

        this.registerHoverLinkSource(this.manifest.id, {
            display: this.manifest.name,
            defaultMod: false
        });

        this.addCommand({
            id: "open-creature-view",
            name: "Open Creature pane",
            checkCallback: (checking) => {
                const existing =
                    this.app.workspace.getLeavesOfType(CREATURE_VIEW);
                if (!existing.length) {
                    if (!checking) {
                        this.openCreatureView();
                    }
                    return true;
                }
                return false;
            }
        });
        this.addCommand({
            id: "reveal-creature-view",
            name: "Reveal Creature pane",
            checkCallback: (checking) => {
                const existing =
                    this.app.workspace.getLeavesOfType(CREATURE_VIEW);
                if (existing.length) {
                    if (!checking) {
                        this.openCreatureView();
                    }
                    return true;
                }
                return false;
            }
        });
        this.addCommand({
            id: "open-new-creature-view",
            name: "Open new Creature pane",
            callback: () => {
                this.openCreatureView(true);
            }
        });
        this.addRibbonIcon("skull", "Open Creature pane", async (evt) => {
            this.openCreatureView(evt.getModifierState("Meta"));
        });

        this.registerObsidianProtocolHandler(
            "creature-pane",
            this.#creaturePaneProtocolHandler.bind(this)
        );

        addIcon(
            "markdown-icon",
            `<svg fill="currentColor" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 640 512"><!--! Font Awesome Pro 6.2.1 by @fontawesome - https://fontawesome.com License - https://fontawesome.com/license (Commercial License) Copyright 2022 Fonticons, Inc. --><path d="M593.8 59.1H46.2C20.7 59.1 0 79.8 0 105.2v301.5c0 25.5 20.7 46.2 46.2 46.2h547.7c25.5 0 46.2-20.7 46.1-46.1V105.2c0-25.4-20.7-46.1-46.2-46.1zM338.5 360.6H277v-120l-61.5 76.9-61.5-76.9v120H92.3V151.4h61.5l61.5 76.9 61.5-76.9h61.5v209.2zm135.3 3.1L381.5 256H443V151.4h61.5V256H566z"/></svg>`
        );

        this.addSettingTab(new StatblockSettingTab(this.app, this));

        (window["FantasyStatblocks"] = this.api) &&
            this.register(() => delete window["FantasyStatblocks"]);

        this.registerMarkdownCodeBlockProcessor(
            "statblock",
            this.postprocessor.bind(this)
        );

        this.registerEditorSuggest(new StatblockSuggester(this));

        this.registerView(
            CREATURE_VIEW,
            (leaf: WorkspaceLeaf) => new CreatureView(leaf, this)
        );
        if (this.canUseDiceRoller) {
            window.DiceRoller.registerSource(DICE_ROLLER_SOURCE, {
                showDice: true,
                shouldRender: this.settings.renderDice,
                showFormula: false,
                showParens: false,
                expectedValue: ExpectedValue.Average,
                text: null
            });
        }
        this.registerEvent(
            this.app.workspace.on("dice-roller:loaded", () => {
                window.DiceRoller.registerSource(DICE_ROLLER_SOURCE, {
                    showDice: true,
                    shouldRender: this.settings.renderDice,
                    showFormula: false,
                    showParens: false,
                    expectedValue: ExpectedValue.Average,
                    text: null
                });
            })
        );
    }

    async loadSettings() {
        const settings: StatblockData = await this.loadData();
        this.settings = {
            ...DEFAULT_DATA,
            ...settings
        };
        if (!this.settings.defaultLayoutsIntegrated) {
            for (const layout of this.settings.layouts) {
                layout.id = nanoid();
            }
            this.settings.default = (
                this.layouts.find(
                    ({ name }) => name == this.settings.default
                ) ?? Layout5e
            ).id;

            this.settings.defaultLayoutsIntegrated = true;
        }
        if (Array.isArray(this.settings.defaultLayouts)) {
            const map: Record<string, DefaultLayout> = {};
            for (const layout of this.settings
                .defaultLayouts as DefaultLayout[]) {
                if (layout.removed || layout.edited) {
                    map[layout.id] = layout;
                }
            }
            this.settings.defaultLayouts = map;
        }
        for (const layout of DefaultLayouts) {
            if (!(layout.id in this.settings.defaultLayouts)) continue;
            if (layout.version == null) continue;
            const existing = this.settings.defaultLayouts[layout.id];
            if (existing.version >= layout.version) continue;
            if (existing.edited) {
                existing.updatable = true;
                continue;
            }
            existing.blocks = fastCopy(layout.blocks);
        }

        function fixSpells(...blocks: StatblockItem[]) {
            for (const block of blocks) {
                if (block.type == "spells") {
                    if (!block.properties.length)
                        block.properties.push("spells");
                }
                if ("nested" in block) {
                    fixSpells(...block.nested);
                }
            }
        }
        for (const layout of this.settings.layouts) {
            fixSpells(...layout.blocks);
        }

        const version = this.manifest.version.split(".");
        this.settings.version = {
            major: Number(version[0]),
            minor: Number(version[1]),
            patch: Number(version[2])
        };
    }
    async saveSettings() {
        this.app.workspace.trigger(
            "fantasy-statblocks:settings-change",
            this.settings
        );
        await this.saveData(this.settings);
    }
    async loadData(): Promise<StatblockData> {
        return (await super.loadData()) as StatblockData;
    }
    async saveData(settings: StatblockData) {
        /* if (this.settings.atomicWrite) {
            try {
                await this.app.vault.adapter.write(
                    `${this.manifest.dir}/temp.json`,
                    JSON.stringify(settings, null, null)
                );

                await this.app.vault.adapter.remove(
                    `${this.manifest.dir}/data.json`
                );
                await this.app.vault.adapter.rename(
                    `${this.manifest.dir}/temp.json`,
                    `${this.manifest.dir}/data.json`
                );
            } catch (e) {
                super.saveData(settings);
            }
        } else { */
        super.saveData(settings);
        /* } */
    }

    async saveMonster(monster: Monster, save: boolean = true) {
        if (!monster.name) return;
        if (Bestiary.isLocal(monster.name)) {
            //already exists, replace it
            const index = this.settings.monsters.findIndex(
                ([name]) => name === monster.name
            );
            if (index >= 0) {
                this.settings.monsters.splice(index, 1, [
                    monster.name,
                    monster
                ]);
            } else {
                this.settings.monsters.push([monster.name, monster]);
            }
        } else {
            this.settings.monsters.push([monster.name, monster]);
        }
        Bestiary.addLocalCreature(monster);

        if (save) {
            await this.saveSettings();
        }
    }
    async saveMonsters(monsters: Monster[]) {
        for (let monster of monsters) {
            await this.saveMonster(monster, false);
        }
        await this.saveSettings();
    }

    async updateMonster(oldMonster: Monster, newMonster: Monster) {
        await this.deleteMonsters(oldMonster.name);
        await this.saveMonster(newMonster);
    }

    async deleteMonsters(...monsters: string[]) {
        for (let monster of monsters) {
            Bestiary.removeLocalCreature(monster);
        }
        this.settings.monsters = this.settings.monsters.filter(
            ([name]) => !monsters.includes(name)
        );
        await this.saveSettings();
    }

    onunload() {
        console.log("Fantasy StatBlocks unloaded");

        this.app.workspace
            .getLeavesOfType(CREATURE_VIEW)
            .forEach((leaf) => leaf.detach());
    }

    async exportAsPng(name: string, containerEl: Element) {
        function filter(node: HTMLElement) {
            return !node.hasClass || !node.hasClass("clickable-icon");
        }
        const content =
            containerEl.querySelector<HTMLDivElement>(".statblock-content");
        if (content) delete content.style["boxShadow"];
        /**
         * html-to-image URI-encodes the whole SVG. dom-to-image only escaped
         * `#` and newlines, so percent-encoded data URIs in inherited CSS
         * variables (e.g. a theme's `--hr-image: url("data:image/svg+xml,%3Csvg…")`)
         * turned into raw `<` and broke every export.
         */
        const options = {
            filter: filter,
            // The image is sized without the element's outer margin, but the
            // copied margin would still shift the content and cut off the bottom.
            style: { height: "100%", margin: "0" },
            // Export without an image that can't be fetched (missing
            // attachment, server error) instead of failing.
            imagePlaceholder: TRANSPARENT_PIXEL
        };
        const restoreImages = await inlineRemoteImages(containerEl);
        try {
            const fontCSS = await getFontEmbedCSS(
                containerEl as HTMLElement,
                options
            );
            const url = await toPng(containerEl as HTMLElement, {
                ...options,
                fontEmbedCSS: fontCSS + EXPORT_CSS
            });
            const link = document.createElement("a");
            link.download = name + ".png";
            link.href = url;
            link.click();
            link.detach();
        } catch (e) {
            new Notice(
                `There was an error creating the image: \n\n${describeError(e)}`
            );
            console.error(e);
        } finally {
            restoreImages();
        }
    }

    get layouts() {
        return this.manager.getAllLayouts();
    }

    get defaultLayout() {
        return this.manager.getDefaultLayout();
    }

    getLayoutOrDefault(monster: Monster): Layout {
        return this.manager.getLayoutOrDefault(monster.layout);
    }

    async postprocessor(
        source: string,
        el: HTMLElement,
        ctx: MarkdownPostProcessorContext
    ) {
        try {
            /** Replace Links */
            source = Linkifier.transformSource(source);

            /** Get Parameters */
            let params: StatblockParameters = parseYaml(source);

            el.addClass("statblock-plugin-container");
            el.parentElement?.addClass("statblock-plugin-parent");

            let statblock = new StatBlockRenderer({
                container: el,
                plugin: this,
                params,
                context: ctx.sourcePath
            });

            ctx.addChild(statblock);
        } catch (e) {
            console.error(`Obsidian Statblock Error:\n${e}`);
            let pre = createEl("pre");
            pre.setText(`\`\`\`statblock
There was an error rendering the statblock:
${e.stack
    .split("\n")
    .filter((line: string) => !/^at/.test(line?.trim()))
    .join("\n")}
\`\`\``);
        }
    }
    //backwards-compat
    render(creature: HomebrewCreature, el: HTMLElement, display?: string) {
        this.api.render(creature, el, display);
    }
}
