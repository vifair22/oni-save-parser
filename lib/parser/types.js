"use strict";
// Avoid Node's util.isObject (removed in modern Node versions)
Object.defineProperty(exports, "__esModule", { value: true });
exports.isMetaInstruction = void 0;
function isMetaInstruction(inst) {
    return inst != null && typeof inst === "object" && !!inst.isMeta;
}
exports.isMetaInstruction = isMetaInstruction;
//# sourceMappingURL=types.js.map