// The part of `yaml`'s API that src/loom.ts uses, for the bundled vendor/yaml.js.
export interface ParseOptions { maxAliasCount?: number }
export interface YamlError { message: string }
export interface Document {
  errors: YamlError[]
  get(key: string, keepScalar?: boolean): unknown
  set(key: string, value: unknown): void
  toJS(options?: { maxAliasCount?: number }): unknown
  toString(): string
}
export function parse(source: string, options?: ParseOptions): unknown
export function parseDocument(source: string, options?: ParseOptions): Document
