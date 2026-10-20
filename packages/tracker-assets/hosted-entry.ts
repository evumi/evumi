/** Hosted script entry: share window.plausible, then run the unchanged upstream legacy script. */
export const hostedEntry = {
  contents: `import { installed } from './src/window-binding';\nimport './vendor/src/plausible.js';\ninstalled();\n`,
  resolveDir: import.meta.dir, sourcefile: 'hosted-entry.js', loader: 'js' as const,
};
