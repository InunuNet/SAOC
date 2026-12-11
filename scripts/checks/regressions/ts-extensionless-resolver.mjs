// Lets `node --test` load the real lib/*.ts modules whose imports are extensionless (the app's
// own style, resolved by the bundler). A specifier that Node cannot find is retried with .ts.
// Register it, then import the lib modules dynamically: static imports resolve before this runs.
//   import './ts-extensionless-resolver.mjs';
//   const { fn } = await import('../../../lib/some-module.ts');
import { register } from 'node:module';

const HOOKS_SOURCE = `
export async function resolve(specifier, context, nextResolve) {
  try {
    return await nextResolve(specifier, context);
  } catch (error) {
    const relative = specifier.startsWith('./') || specifier.startsWith('../');
    if (error?.code === 'ERR_MODULE_NOT_FOUND' && relative && !/\\.[a-z]+$/.test(specifier)) {
      return nextResolve(specifier + '.ts', context);
    }
    throw error;
  }
}
`;

register(`data:text/javascript,${encodeURIComponent(HOOKS_SOURCE)}`, import.meta.url);
