declare module "bun:ffi" {
  export const FFIType: { i32: unknown; u32: unknown; ptr: unknown; cstring: unknown };
  export function ptr(value: ArrayBufferView): unknown;
  export const read: { i32(pointer: unknown, offset: number): number };
  export function dlopen(path: string, symbols: Record<string, unknown>): {
    symbols: Record<string, (...args: any[]) => any>;
    close(): void;
  };
}
