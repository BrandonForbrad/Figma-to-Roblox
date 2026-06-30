// Postbuild: strip block comments (`/* ... */`) that reference `import`.
//
// Figma's plugin sandbox does a static scan of the bundle source and rejects
// any file that "appears" to use ESM `import(...)` or `@import` expressions —
// even when those tokens live inside JSDoc comments. Modern versions of small
// utility deps (call-bind, get-intrinsic, which-typed-array, etc.) ship lots
// of `/** @type {import('./x')} */` annotations that trip this check.
//
// We match any `/* ... */` block comment (including the empty `/**/` form)
// and drop only the ones that mention `import`. Browserify-style bundles do
// not embed `/* */` inside string literals in any of the modules we depend
// on, so the regex pass is safe for this codebase.

const fs = require("fs");
const path = require("path");

const target = path.resolve(__dirname, "build.js");
const src = fs.readFileSync(target, "utf8");

let stripped = 0;
const out = src.replace(/\/\*[\s\S]*?\*\//g, (match) => {
    if (/\bimport\b/.test(match)) {
        stripped += 1;
        // Preserve a single space so adjacent tokens stay separated.
        return " ";
    }
    return match;
});

fs.writeFileSync(target, out);
console.log(`[postbuild] stripped ${stripped} block comment(s) containing 'import'`);
