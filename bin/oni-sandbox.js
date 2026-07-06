#!/usr/bin/env node
"use strict";

const fs = require("fs");
const path = require("path");

// Lazy-load parser to allow --help without deps installed
let parseSaveGame;

function usage() {
  const cmd = path.basename(process.argv[1] || "oni-sandbox");
  console.log(
    [
      `Usage: ${cmd} <save.sav> [--json] [--details] [--strict=minor|major|none] [--dump=header|gameData|settings|all] [--grep=pattern] [--grep-scope=header,gameData] [--set=on|off] [--out=path] [--backup]`,
      "",
      "Reads an Oxygen Not Included save and reports sandbox mode.",
      "",
      "Options:",
      "  --json                 Output machine-readable JSON",
      "  --details              Show extra fields (debugWasUsed, settings list)",
      "  --allow-unknown-minor  Accept newer minor versions (alias for --strict=major)",
      "  --no-version-check     Disable version checks (alias for --strict=none)",
      "  --dump=...             Dump parsed sections (safe; omits huge binary chunks)",
      "  --grep=pat             Search keys/strings for 'pat' in selected scopes",
      "  --grep-scope=...       header,gameData (default) or add gameObjects (slow)",
      "  --set=on|off           Force-enable or disable sandbox flags in save",
      "  --add=E:kg[:piles]     Add kg of element E by cloning existing E debris (e.g. Phosphorite:200000:20)",
      "  --at=x,y               Drop --add piles on cell x,y (e.g. a dupe's cell) so they're reachable",
      "  --out=path             Output file when using --set (defaults to <name>.sandbox.sav)",
      "  --backup               Write alongside original with .bak and modified .sav",
    ].join("\n")
  );
}

function toArrayBuffer(buf) {
  return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
}

function getSandboxFromHeader(save) {
  try {
    return Boolean(save && save.header && save.header.gameInfo && save.header.gameInfo.sandboxEnabled);
  } catch (_) {
    return undefined;
  }
}

function getSandboxFromQualitySettings(save) {
  try {
    const settings = save && save.gameData && save.gameData.customGameSettings;
    const list = settings && settings.CurrentQualityLevelsBySetting;
    if (!Array.isArray(list)) return undefined;
    const entry = list.find((kv) => Array.isArray(kv) && kv[0] === "SandboxMode");
    if (!entry) return undefined;
    const value = entry[1]; // "Enabled" | "Disabled"
    if (value === "Enabled") return true;
    if (value === "Disabled") return false;
    return undefined;
  } catch (_) {
    return undefined;
  }
}

function safeStringify(obj, { maxDepth = 6, maxArray = 200 } = {}) {
  const seen = new WeakSet();
  function fmt(value, depth) {
    if (value == null) return value;
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") return value;
    if (typeof Buffer !== "undefined" && Buffer.isBuffer && Buffer.isBuffer(value)) return { type: "Buffer", length: value.length };
    if (value instanceof ArrayBuffer) return { type: "ArrayBuffer", byteLength: value.byteLength };
    if (ArrayBuffer.isView && ArrayBuffer.isView(value)) return { type: value.constructor && value.constructor.name || "TypedArray", length: value.length };
    if (seen.has(value)) return { $ref: "[Circular]" };
    if (depth >= maxDepth) return { $truncated: true, type: Object.prototype.toString.call(value) };
    seen.add(value);
    try {
      if (Array.isArray(value)) {
        const out = [];
        for (let i = 0; i < Math.min(value.length, maxArray); i++) out.push(fmt(value[i], depth + 1));
        if (value.length > maxArray) out.push({ $omitted: value.length - maxArray });
        return out;
      }
      const out = {};
      for (const k of Object.keys(value)) out[k] = fmt(value[k], depth + 1);
      return out;
    } finally {
      // allow reuse for siblings at same level
    }
  }
  return JSON.stringify(fmt(obj, 0), null, 2);
}

function grepObject(obj, pattern, scopes) {
  const rx = new RegExp(pattern, "i");
  const hits = [];
  const seen = new WeakSet();
  function walk(node, path, depth) {
    if (node == null || typeof node === "function") return;
    if (typeof node === "string") {
      if (rx.test(node)) hits.push({ path, value: node });
      return;
    }
    if (typeof node === "number" || typeof node === "boolean") {
      // value-only matches don't apply to numbers/booleans, skip
      return;
    }
    if (typeof node !== "object") return;
    if (seen.has(node)) return; seen.add(node);
    if (node instanceof ArrayBuffer) return;
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length && hits.length < 200; i++) walk(node[i], `${path}[${i}]`, depth + 1);
      return;
    }
    for (const [k, v] of Object.entries(node)) {
      if (rx.test(k)) {
        let preview;
        if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') preview = v;
        hits.push({ path: path ? `${path}.${k}` : k, key: k, value: preview });
      }
      if (hits.length >= 200) break;
      walk(v, path ? `${path}.${k}` : k, depth + 1);
      if (hits.length >= 200) break;
    }
  }
  if (scopes.header) walk(obj.header, "header", 0);
  if (scopes.gameData) walk(obj.gameData, "gameData", 0);
  if (scopes.settings) walk(obj.settings, "settings", 0);
  if (scopes.version) walk(obj.version, "version", 0);
  if (scopes.gameObjects) walk(obj.gameObjects, "gameObjects", 0);
  return hits;
}

// Find the highest KPrefabID.InstanceID anywhere in the save so new objects get unique ids.
function maxInstanceId(node, seen) {
  seen = seen || new WeakSet();
  if (!node || typeof node !== "object" || node instanceof ArrayBuffer) return 0;
  if (seen.has(node)) return 0;
  seen.add(node);
  let max = 0;
  if (Array.isArray(node)) {
    for (const el of node) { const v = maxInstanceId(el, seen); if (v > max) max = v; }
    return max;
  }
  for (const [k, v] of Object.entries(node)) {
    if (k === "InstanceID" && typeof v === "number" && v > max) max = v;
    const nv = maxInstanceId(v, seen);
    if (nv > max) max = nv;
  }
  return max;
}

// Clone an existing loose-debris game object of `elementName` `piles` times, splitting
// `totalKg` across them. Reuses ONI's own object structure to avoid building one from scratch.
function addElementPiles(save, elementName, totalKg, piles, at) {
  const groups = save.gameObjects || [];
  const group = groups.find(g => g.name === elementName);
  if (!group || !group.gameObjects || !group.gameObjects.length) {
    throw new Error(
      `No existing '${elementName}' debris group in this save to clone from. ` +
      `Refusing to construct one from scratch (unsafe). Mine/produce a little '${elementName}' first, then re-run.`
    );
  }
  const template = group.gameObjects.find(go =>
    (go.behaviors || []).some(b => b.name === "PrimaryElement")
  );
  if (!template) {
    throw new Error(`'${elementName}' group has no PrimaryElement object to clone.`);
  }
  if (typeof structuredClone !== "function") {
    throw new Error("structuredClone unavailable (needs Node 17+); cannot deep-clone behaviors safely.");
  }

  let nextId = maxInstanceId(groups) + 1;
  const perPile = totalKg / piles;
  const created = [];
  for (let i = 0; i < piles; i++) {
    const clone = structuredClone(template);
    const kp = (clone.behaviors || []).find(b => b.name === "KPrefabID");
    if (kp && kp.templateData) kp.templateData.InstanceID = nextId++;
    const pe = (clone.behaviors || []).find(b => b.name === "PrimaryElement");
    if (pe && pe.templateData) {
      pe.templateData.Units = perPile;
      pe.templateData.diseaseCount = 0;
      pe.templateData.diseaseID = { hash: 0 };
    }
    // Placement. Without --at, keep the template's own cell (only safe if that cell
    // is itself reachable). With --at=x,y, drop all piles on a chosen accessible cell
    // (e.g. a duplicant's position). ONI pools same-element debris per cell on load.
    if (at) {
      clone.position = { x: at.x, y: at.y, z: template.position.z };
    }
    group.gameObjects.push(clone);
    created.push(clone);
  }
  return { elementName, created: created.length, perPile, totalKg };
}

// Serialize `save` to disk, honoring --out and --backup. Shared by mutation modes.
function writeMutatedSave(save, file, outArg, doBackup, json, defaultSuffix) {
  const { writeSaveGame } = require("..");
  const bytes = writeSaveGame(save);
  let outPath = outArg;
  if (!outPath) {
    const ext = path.extname(file);
    const base = file.slice(0, file.length - ext.length);
    outPath = `${base}.${defaultSuffix}${ext || ".sav"}`;
  }
  if (doBackup) {
    const bak = `${file}.bak`;
    try { fs.copyFileSync(file, bak); } catch (_) {}
  }
  fs.writeFileSync(outPath, new Uint8Array(bytes));
  if (json) console.log(JSON.stringify({ wrote: path.resolve(outPath) }));
  else console.log(`Wrote: ${path.resolve(outPath)}`);
  return outPath;
}

function main(argv) {
  const args = argv.slice(2);
  if (args.length === 0 || args.includes("-h") || args.includes("--help")) {
    usage();
    process.exit(0);
  }

  const json = args.includes("--json");
  const details = args.includes("--details");
  // Version strictness flags
  // --strict=minor|major|none, or aliases --allow-unknown-minor, --no-version-check
  const strictArg = (args.find(a => a.startsWith("--strict=")) || "").split("=")[1];
  let versionStrictness = (strictArg === "minor" || strictArg === "major" || strictArg === "none") ? strictArg : undefined;
  if (!versionStrictness && args.includes("--allow-unknown-minor")) versionStrictness = "major";
  if (!versionStrictness && args.includes("--no-version-check")) versionStrictness = "none";
  const file = args.find((a) => !a.startsWith("-"));
  if (!file) {
    console.error("Error: missing <save.sav> argument.\n");
    usage();
    process.exit(2);
  }

  let data;
  try {
    data = fs.readFileSync(file);
  } catch (err) {
    console.error(`Error: cannot read file: ${file}`);
    console.error(String((err && err.message) || err));
    process.exit(2);
  }

  let save;
  try {
    // Shim util.isObject for older compiled libs on newer Node
    try {
      const util = require("util");
      if (typeof util.isObject !== "function") {
        util.isObject = (v) => v !== null && typeof v === "object";
      }
    } catch (_) {}
    // Use local package entry (works in repo and when installed)
    ({ parseSaveGame } = require(".."));
    const opts = versionStrictness ? { versionStrictness } : undefined;
    save = parseSaveGame(toArrayBuffer(data), opts);
  } catch (err) {
    console.error("Error: failed to parse save file.");
    console.error(String((err && err.message) || err));
    process.exit(1);
  }

  const headerFlag = getSandboxFromHeader(save);
  const qualityFlag = getSandboxFromQualitySettings(save);

  // Optional dumps and grep
  const dumpArg = (args.find(a => a.startsWith("--dump=")) || "").split("=")[1];
  const grepArg = (args.find(a => a.startsWith("--grep=")) || "").split("=")[1];
  const grepScopeArg = (args.find(a => a.startsWith("--grep-scope=")) || "").split("=")[1];
  const setArg = (args.find(a => a.startsWith("--set=")) || "").split("=")[1];
  // --add=<Element>:<totalKg>[:<piles>]  (clones an existing in-save debris object of that element)
  const addArg = (args.find(a => a.startsWith("--add=")) || "").split("=").slice(1).join("=");
  const outArg = (args.find(a => a.startsWith("--out=")) || "").split("=")[1];
  const doBackup = args.includes("--backup");
  if (dumpArg) {
    const dumpHeader = dumpArg === "header" || dumpArg === "all";
    const dumpGameData = dumpArg === "gameData" || dumpArg === "all";
    const dumpSettings = dumpArg === "settings" || dumpArg === "all";
    if (dumpHeader) {
      console.log("# header");
      console.log(safeStringify(save.header));
    }
    if (dumpGameData) {
      console.log("# gameData");
      console.log(safeStringify(save.gameData));
    }
    if (dumpSettings) {
      console.log("# settings");
      console.log(safeStringify(save.settings));
    }
  }
  if (grepArg) {
    const scopes = { header: true, gameData: true, settings: false, version: false, gameObjects: false };
    if (grepScopeArg) {
      const parts = grepScopeArg.split(/[, ]+/);
      for (const k of Object.keys(scopes)) scopes[k] = false;
      for (const p of parts) if (p in scopes) scopes[p] = true;
      if (parts.includes("all")) { for (const k of Object.keys(scopes)) scopes[k] = true; }
    }
    const hits = grepObject(save, grepArg, scopes);
    console.log(`# grep '${grepArg}' (${hits.length} hits)`);
    for (const h of hits.slice(0, 200)) {
      console.log(`- ${h.path}: ${typeof h.value === 'string' ? JSON.stringify(h.value) : ''}`);
    }
  }

  // Setter mode: modify and write back
  if (setArg === "on" || setArg === "off") {
    const enable = setArg === "on";
    // Apply changes to all known locations
    try {
      // Header
      if (save && save.header && save.header.gameInfo) {
        save.header.gameInfo.sandboxEnabled = !!enable;
      }
      // CustomGameSettings: ensure entry exists and set value
      if (save && save.gameData) {
        if (!save.gameData.customGameSettings) save.gameData.customGameSettings = { is_custom_game: true, customGameMode: 255, CurrentQualityLevelsBySetting: [] };
        const cgs = save.gameData.customGameSettings;
        if (!Array.isArray(cgs.CurrentQualityLevelsBySetting)) cgs.CurrentQualityLevelsBySetting = [];
        const list = cgs.CurrentQualityLevelsBySetting;
        let idx = list.findIndex((kv) => Array.isArray(kv) && kv[0] === "SandboxMode");
        if (idx === -1) {
          list.push(["SandboxMode", enable ? "Enabled" : "Disabled"]);
        } else {
          list[idx][1] = enable ? "Enabled" : "Disabled";
        }
        // Optional: clear debugWasUsed when disabling
        if (!enable && typeof save.gameData.debugWasUsed === 'boolean') {
          save.gameData.debugWasUsed = false;
        }
      }
      // Deep scan behaviors for templateData.sandboxEnabled and flip
      function flipBehaviorFlags(node) {
        if (!node) return;
        if (Array.isArray(node)) {
          for (const el of node) flipBehaviorFlags(el);
          return;
        }
        if (node && typeof node === 'object') {
          if (node.templateData && typeof node.templateData === 'object' && Object.prototype.hasOwnProperty.call(node.templateData, 'sandboxEnabled')) {
            try { node.templateData.sandboxEnabled = !!enable; } catch (_) {}
          }
          for (const k of Object.keys(node)) flipBehaviorFlags(node[k]);
        }
      }
      flipBehaviorFlags(save.gameObjects);
    } catch (e) {
      console.error("Failed to set sandbox flags:", String((e && e.message) || e));
      process.exit(1);
    }

    // Write out
    try {
      const { writeSaveGame } = require("..");
      const bytes = writeSaveGame(save);
      let outPath = outArg;
      if (!outPath) {
        const ext = path.extname(file);
        const base = file.slice(0, file.length - ext.length);
        outPath = `${base}.sandbox.${enable ? 'on' : 'off'}${ext || '.sav'}`;
      }
      if (doBackup) {
        const bak = `${file}.bak`;
        try { fs.copyFileSync(file, bak); } catch (_) {}
      }
      fs.writeFileSync(outPath, new Uint8Array(bytes));
      if (!json) console.log(`Wrote: ${path.resolve(outPath)}`);
      if (json) console.log(JSON.stringify({ wrote: path.resolve(outPath) }));
    } catch (e) {
      console.error("Failed to write modified save:", String((e && e.message) || e));
      process.exit(1);
    }
  }

  // Add-element mode: clone existing debris to inject more of an element.
  // --add=<Element>:<totalKg>[:<piles>]  e.g. --add=Phosphorite:200000:20
  if (addArg) {
    const parts = addArg.split(":");
    const elementName = parts[0];
    const totalKg = Number(parts[1]);
    const piles = parts.length >= 3 ? Math.max(1, Math.floor(Number(parts[2]))) : 1;
    if (!elementName || !isFinite(totalKg) || totalKg <= 0) {
      console.error("Error: --add expects <Element>:<totalKg>[:<piles>], e.g. --add=Phosphorite:200000:20");
      process.exit(2);
    }
    // Optional placement: --at=x,y drops all piles on a chosen accessible cell.
    const atArg = (args.find(a => a.startsWith("--at=")) || "").split("=")[1];
    let at;
    if (atArg) {
      const xy = atArg.split(",").map(Number);
      if (xy.length !== 2 || !isFinite(xy[0]) || !isFinite(xy[1])) {
        console.error("Error: --at expects x,y (e.g. --at=139,211)");
        process.exit(2);
      }
      at = { x: xy[0], y: xy[1] };
    }
    let result;
    try {
      result = addElementPiles(save, elementName, totalKg, piles, at);
    } catch (e) {
      console.error("Failed to add element:", String((e && e.message) || e));
      process.exit(1);
    }
    try {
      const outPath = writeMutatedSave(save, file, outArg, doBackup, json, `add-${elementName}`);
      if (!json) {
        console.log(
          `Added ${(result.totalKg / 1000).toFixed(1)} t of ${result.elementName} ` +
          `as ${result.created} pile(s) of ${(result.perPile / 1000).toFixed(2)} t each.`
        );
      }
    } catch (e) {
      console.error("Failed to write modified save:", String((e && e.message) || e));
      process.exit(1);
    }
  }

  const effective =
    headerFlag !== undefined ? headerFlag :
    qualityFlag !== undefined ? qualityFlag :
    undefined;

  if (json) {
    const out = {
      file: path.resolve(file),
      sandbox: effective,
      sources: {
        header: headerFlag,
        qualitySetting: qualityFlag,
      },
      details: details ? {
        debugWasUsed: !!(save && save.gameData && save.gameData.debugWasUsed),
        rawSandboxSetting: (save && save.gameData && save.gameData.customGameSettings && save.gameData.customGameSettings.CurrentQualityLevelsBySetting) || undefined,
        headerGameInfo: save && save.header && save.header.gameInfo || undefined,
      } : undefined,
    };
    console.log(JSON.stringify(out, null, 2));
  } else {
    const status = effective === undefined ? "unknown" : (effective ? "enabled" : "disabled");
    console.log(`Sandbox: ${status}`);
    if (headerFlag !== undefined) console.log(`- header: ${headerFlag ? "enabled" : "disabled"}`);
    if (qualityFlag !== undefined) console.log(`- gameData: ${qualityFlag ? "enabled" : "disabled"}`);
    if (details) {
      const debugUsed = !!(save && save.gameData && save.gameData.debugWasUsed);
      console.log(`- debugWasUsed: ${debugUsed}`);
      const raw = save && save.gameData && save.gameData.customGameSettings && save.gameData.customGameSettings.CurrentQualityLevelsBySetting;
      if (Array.isArray(raw)) {
        const entry = raw.find((kv) => Array.isArray(kv) && kv[0] === "SandboxMode");
        console.log(`- raw SandboxMode entry: ${JSON.stringify(entry)}`);
      }
    }
  }
}

if (require.main === module) {
  main(process.argv);
}
