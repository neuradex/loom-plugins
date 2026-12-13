// The part of `yaml`'s API that src/loom.ts uses, for the bundled vendor/yaml.js.
export interface ParseOptions { maxAliasCount?: number }
export function parse(source: string, options?: ParseOptions): unknown
