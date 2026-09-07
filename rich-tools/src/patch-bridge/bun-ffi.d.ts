declare module "bun:ffi" {
  export const FFIType: { i32: unknown; ptr: unknown };
  export function ptr(value: ArrayBufferView): unknown;
  export function dlopen(path: string, symbols: Record<string, unknown>): {
    symbols: Record<string, (...args: any[]) => number>;
    close(): void;
  };
}
