// Fusion module emitter.
// Walks the post-processed Properties tree produced by LoopNodes/LoopChildren in main.js
// and emits a Lua ModuleScript source string that recreates the UI using Fusion's
// Scoped API (Fusion 0.3+): `s:New "ClassName" { Props, [Children] = { ... } }`.
//
// The module exports a single constructor function:
//     return function(s: Scope<any>, props: { Parent, Visible, ButtonPressed? })
// so the generated file is drop-in for codebases using the Scoped Fusion pattern
// where a parent scope creates the UI and supplies its own Parent/Visible/etc.
//
// The Properties tree is the same one used to emit the rbxmx XML, so semantics
// (size/position/anchor/transparency multiplication/rotation relative-to-parent)
// match what would be produced for the XML path.

const { Flags } = require('./Utilities.js');

// Enum mappings.
// Keys are the *property name* used in the Properties dict (mirrors the token cases
// in ConvertObject in main.js). `name` is the Roblox `Enum.<name>` identifier and
// `items` is the array of Roblox enum item names indexed by the value found in
// Properties (which is set via Conversions.<...>.indexOf(...)).
const EnumMaps = {
    ScaleType:           { name: "ScaleType",           items: ["Stretch", "Slice", "Tile", "Fit", "Crop"] },
    DominantAxis:        { name: "DominantAxis",        items: ["Width", "Height"] },
    AspectType:          { name: "AspectType",          items: ["FitWithinMaxSize", "ScaleWithParentSize"] },
    TextTruncate:        { name: "TextTruncate",        items: ["None", "AtEnd", "SplitWord"] },
    TextXAlignment:      { name: "TextXAlignment",      items: ["Left", "Right", "Center"] },
    TextYAlignment:      { name: "TextYAlignment",      items: ["Top", "Center", "Bottom"] },
    HorizontalAlignment: { name: "HorizontalAlignment", items: ["Center", "Left", "Right"] },
    VerticalAlignment:   { name: "VerticalAlignment",   items: ["Center", "Top", "Bottom"] },
    SortOrder:           { name: "SortOrder",           items: ["Name", "Custom", "LayoutOrder"] },
    FillDirection:       { name: "FillDirection",       items: ["Horizontal", "Vertical"] },
    LineJoinModes:       { name: "LineJoinMode",        items: ["Round", "Bevel", "Miter"] },
    ScrollingDirection:  { name: "ScrollingDirection",  items: ["None", "X", "Y"] },
    AutomaticCanvasSize: { name: "AutomaticSize",       items: ["None", "X", "Y", "XY"] },
    ApplyStrokeMode:     { name: "ApplyStrokeMode",     items: ["Contextual", "Border"] },
};

// Property keys to never emit (mirrors the explicit skip cases in ConvertObject).
// `Type` is set on synthetic children like UICorner as an XML-side discriminator
// (Roblox silently ignores it on real instances, but Fusion validates property
// names against the class API and would throw "no assignable property 'Type'").
const SKIP_KEYS = new Set([
    "Node", "Children", "Class", "Type",
    "_IsButton", "_HasGradient", "_HasCorners", "_HasStroke",
]);

const WEIGHT_NAMES = {
    100: "Thin", 200: "ExtraLight", 300: "Light", 400: "Regular",
    500: "Medium", 600: "SemiBold", 700: "Bold", 800: "ExtraBold", 900: "Heavy",
};

function escapeLuaString(value) {
    return '"' + String(value)
        .replace(/\\/g, "\\\\")
        .replace(/"/g, '\\"')
        .replace(/\r/g, "\\r")
        .replace(/\n/g, "\\n")
        .replace(/\t/g, "\\t") + '"';
}

function formatNumber(n) {
    if (n === undefined || n === null || Number.isNaN(n)) return "0";
    if (!Number.isFinite(n)) return "0";
    if (Number.isInteger(n)) return String(n);
    return parseFloat(n.toFixed(6)).toString();
}

function luaColor3(c)  { return `Color3.new(${formatNumber(c.R)}, ${formatNumber(c.G)}, ${formatNumber(c.B)})`; }
function luaUDim(u)    { return `UDim.new(${formatNumber(u.S)}, ${formatNumber(u.O)})`; }
function luaUDim2(u)   { return `UDim2.new(${formatNumber(u.XS)}, ${formatNumber(u.XO)}, ${formatNumber(u.YS)}, ${formatNumber(u.YO)})`; }
function luaVector2(v) { return `Vector2.new(${formatNumber(v.X)}, ${formatNumber(v.Y)})`; }
function luaVector3(v) { return `Vector3.new(${formatNumber(v.X)}, ${formatNumber(v.Y)}, ${formatNumber(v.Z)})`; }
function luaRect(r)    { return `Rect.new(Vector2.new(${formatNumber(r.X0)}, ${formatNumber(r.Y0)}), Vector2.new(${formatNumber(r.X1)}, ${formatNumber(r.Y1)}))`; }

function luaFont(f) {
    // Converters.js wraps the family in literal <url>...</url> tags so the XML
    // emitter produces valid Roblox <Font> markup. Lua's Font.new() takes the
    // bare asset URL, so strip the tags here or Roblox will try to fetch
    // "<url>rbxassetid://...</url>" and fail with "Temp read failed".
    let family = (typeof f.Family === "string" && f.Family.length > 0)
        ? f.Family
        : "rbxasset://fonts/families/SourceSansPro.json";
    family = family.replace(/^<url>/, "").replace(/<\/url>$/, "");
    const weightName = WEIGHT_NAMES[f.Weight] || "Regular";
    const styleName = f.Style === "Italic" ? "Italic" : "Normal";
    return `Font.new(${escapeLuaString(family)}, Enum.FontWeight.${weightName}, Enum.FontStyle.${styleName})`;
}

function luaColorSequence(stops) {
    if (!stops || stops.length === 0) return "ColorSequence.new(Color3.new(1, 1, 1))";
    if (stops.length === 1) return `ColorSequence.new(${luaColor3(stops[0].Colour)})`;
    const keypoints = stops.map(s =>
        `ColorSequenceKeypoint.new(${formatNumber(s.TimePosition)}, ${luaColor3(s.Colour)})`
    ).join(", ");
    return `ColorSequence.new({${keypoints}})`;
}

function luaNumberSequence(stops) {
    // Mirrors the XML path: Stop.Transparency is used as-is (already in Roblox 0=opaque..1=transparent).
    if (!stops || stops.length === 0) return "NumberSequence.new(0)";
    if (stops.length === 1) return `NumberSequence.new(${formatNumber(stops[0].Transparency)})`;
    const keypoints = stops.map(s =>
        `NumberSequenceKeypoint.new(${formatNumber(s.TimePosition)}, ${formatNumber(s.Transparency)})`
    ).join(", ");
    return `NumberSequence.new({${keypoints}})`;
}

function tokenToLua(propKey, value) {
    const map = EnumMaps[propKey];
    if (!map) return "nil";
    const itemName = map.items[value];
    if (itemName === undefined || itemName === "") return "nil";
    return `Enum.${map.name}.${itemName}`;
}

// Convert a single property entry to a Lua literal string. Returns null when the
// property should be skipped from the emitted source.
function propertyToLua(key, value, properties, parentProperties) {
    if (value === null || value === undefined) return null;
    if (SKIP_KEYS.has(key)) return null;
    if (key.charAt(0) === "_") return null;

    if (EnumMaps[key]) {
        return tokenToLua(key, value);
    }

    // MarketplaceFonts is an alias-style enum that the XML path emits as a token,
    // but it does not map cleanly to a Roblox Enum here. Skip silently.
    if (key === "MarketplaceFonts") return null;

    switch (key) {
        case "Text":
            if (typeof value !== "string") return escapeLuaString(String(value));
            return escapeLuaString(value);
        case "Image":
            return escapeLuaString(String(value));
        case "BackgroundTransparency":
        case "Transparency":
        case "TextStrokeTransparency":
        case "TextTransparency":
        case "ImageTransparency":
            if (typeof value === "number") {
                const combined = (properties._Transparency || 1) * value;
                return formatNumber(1 - combined);
            } else if (Array.isArray(value) && value[0] && value[0].Transparency !== undefined) {
                return luaNumberSequence(value);
            }
            return null;
        case "TextSize":
            return formatNumber(value * (Flags.TextSizeAdjustment || 1));
        case "Rotation": {
            let v = value;
            if (parentProperties && parentProperties.Rotation) v = v - parentProperties.Rotation;
            return formatNumber(v);
        }
    }

    if (typeof value === "number") return formatNumber(value);
    if (typeof value === "boolean") return value ? "true" : "false";
    if (typeof value === "string") return escapeLuaString(value);

    if (typeof value === "object") {
        if (value.X !== undefined && value.Y !== undefined && value.Z !== undefined) return luaVector3(value);
        if (value.X !== undefined && value.Y !== undefined) return luaVector2(value);
        if (value.XS !== undefined && value.YS !== undefined) return luaUDim2(value);
        if (value.S !== undefined && value.O !== undefined) return luaUDim(value);
        if (value.R !== undefined && value.G !== undefined && value.B !== undefined) return luaColor3(value);
        if (Array.isArray(value) && value[0] && value[0].Colour) return luaColorSequence(value);
        if (value.Family) return luaFont(value);
        if (value.X1 !== undefined && value.Y1 !== undefined) return luaRect(value);
    }

    return null;
}

function pad(depth) { return "    ".repeat(depth); }

function emitNode(properties, parentProperties, depth, lines, isRoot) {
    if (!properties) return;
    const className = properties.Class || "Frame";
    lines.push(`${pad(depth)}s:New ${escapeLuaString(className)} {`);

    // Stable property emission order: Name first, then alphabetical, so output is
    // diff-friendly across exports.
    const entries = [];
    for (const [key, value] of Object.entries(properties)) {
        const luaVal = propertyToLua(key, value, properties, parentProperties);
        if (luaVal !== null && luaVal !== undefined) entries.push([key, luaVal]);
    }
    entries.sort((a, b) => {
        if (a[0] === b[0]) return 0;
        if (a[0] === "Name") return -1;
        if (b[0] === "Name") return 1;
        return a[0].localeCompare(b[0]);
    });
    for (const [k, v] of entries) {
        lines.push(`${pad(depth + 1)}${k} = ${v},`);
    }

    // Only the outermost instances are parented via the props table; nested
    // children are parented via the [Children] key on their parent.
    if (isRoot) {
        lines.push(`${pad(depth + 1)}Parent = props.Parent,`);
    }

    // Children = synthetic UI* children (Properties.Children) + real figma children
    // gathered into _FusionRealChildren during LoopNodes.
    const synthetic = Array.isArray(properties.Children) ? properties.Children : [];
    const real = Array.isArray(properties._FusionRealChildren) ? properties._FusionRealChildren : [];
    const allChildren = synthetic.concat(real);

    if (allChildren.length > 0) {
        lines.push(`${pad(depth + 1)}[Children] = {`);
        for (const child of allChildren) {
            emitNode(child, properties, depth + 2, lines, false);
        }
        lines.push(`${pad(depth + 1)}},`);
    }

    lines.push(`${pad(depth)}},`);
}

function buildModule(rootProperties) {
    const roots = rootProperties || [];

    const lines = [];
    for (const root of roots) {
        emitNode(root, undefined, 2, lines, true);
    }

    const headerLines = [
        "--!nocheck",
        "-- Generated by Figma to Roblox (Fusion mode)",
        "-- Requires Fusion 0.3+ (Scoped API): https://elttob.uk/Fusion/0.3/",
        "-- Edit the require path below to match where Fusion lives in your project.",
        "",
        "local ReplicatedStorage = game:GetService(\"ReplicatedStorage\")",
        "",
        "local Fusion = require(ReplicatedStorage.Packages.Fusion)",
        "type Scope<T> = Fusion.Scope<T>",
        "type UsedAs<T> = Fusion.UsedAs<T>",
        "",
        "local Children = Fusion.Children",
        "",
        "--[[",
        "    Returns a constructor. Call it with a Fusion scope and a props table;",
        "    it builds the UI under props.Parent and returns the array of root",
        "    Instances (so you can index build[1] for a single-root module).",
        "",
        "    Usage:",
        "        local makeUI = require(script.FusionUI)",
        "        local scope = scoped(Fusion)",
        "        local ui = makeUI(scope, { Parent = someScreenGui })",
        "]]",
        "return function(",
        "    s: Scope<any>,",
        "    props: {",
        "        Parent: UsedAs<Instance>?,",
        "    }",
        ")",
        "    local build = {",
    ];
    const header = headerLines.join("\n");

    const footer = [
        "    }",
        "",
        "    return build",
        "end",
        "",
    ].join("\n");

    return header + "\n" + lines.join("\n") + "\n" + footer;
}

module.exports = {
    buildModule: buildModule,
};
