import { compile } from '@inlang/paraglide-js';
await compile({
  project: './packages/i18n/project.inlang',
  outdir: './packages/i18n/src/paraglide',
  strategy: ['cookie', 'baseLocale'],
  cookieName: 'evumi-locale',
  outputStructure: 'locale-modules',
  emitTsDeclarations: true,
});
