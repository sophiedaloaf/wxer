declare module 'jsfive' {
  export class File {
    constructor(buf: ArrayBuffer, name?: string);
    keys: string[];
    get(path: string): { value: unknown; attrs: Record<string, unknown>; shape: number[]; dtype: string };
  }
}
